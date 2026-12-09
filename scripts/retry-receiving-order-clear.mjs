#!/usr/bin/env node
// One-off repair: receiving orders stuck "in_hand" although every item's
// remaining ≤ 0 — the picking-finish auto-clear discovery query (PR #37) never
// matched order-level reel-scan packages (picking_item_id NULL) or dock-typed
// allocations carrying receiving_invoice_item_id with receiving_order_id NULL
// (HK 12 stuck orders, 2026-12-17).
//
// The wrapper does NOT patch rows itself: it pre-checks each order against the
// SAME guard conditions tryMarkReceivingOrderClear enforces (putaway.ts),
// backs up the order's related rows, then runs the real retryReceivingOrderClear
// through apps/backend/scripts/retry-clear-orders.ts (tsx), and verifies the
// status + transaction_logs transition afterwards. Orders failing the guard
// are skipped and reported — never force-cleared.
//
// Usage:
//   node scripts/retry-receiving-order-clear.mjs <DATABASE_URL> --detect
//   node scripts/retry-receiving-order-clear.mjs <DATABASE_URL> <order-id>... [--dry-run] [--actor <username>]
//   node scripts/retry-receiving-order-clear.mjs postgres://warehouse:warehouse@192.168.3.99:5432/warehouse_backend --detect
//
// Backups: apps/backend/scripts/allocation-backups/<timestamp>-retry-clear/<order-id>.json
// (gitignored) — receiving_orders / receiving_invoices / receiving_invoice_items
// / allocations / picking_packages / put_away_tasks / transaction_logs rows of
// the order. The clear itself only writes status + one transaction_log (+ the
// put-away-task completion when one was pending), but the backup keeps an
// audit snapshot regardless.

import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";

const require = createRequire(new URL("../apps/backend/package.json", import.meta.url));
const postgres = require("postgres");

const ROOT = path.dirname(fileURLToPath(import.meta.url)); // repo-root scripts/
const BACKUP_DIR = path.join(ROOT, "../apps/backend/scripts/allocation-backups");

const args = process.argv.slice(2);
const detect = args.includes("--detect");
const dryRun = args.includes("--dry-run");
const actorFlag = args.indexOf("--actor");
const actor = actorFlag >= 0 ? args[actorFlag + 1] : undefined;
const positional = args.filter((a, i) => !a.startsWith("--") && (actorFlag < 0 || i !== actorFlag + 1));

const [connectionString] = positional;
const orderIds = positional.slice(1);
if (!connectionString || (detect ? false : orderIds.length === 0)) {
  console.error(
    "Usage:\n" +
      "  node scripts/retry-receiving-order-clear.mjs <DATABASE_URL> --detect\n" +
      "  node scripts/retry-receiving-order-clear.mjs <DATABASE_URL> <order-id>... [--dry-run] [--actor <username>]"
  );
  process.exit(1);
}

const sql = postgres(connectionString, { max: 1 });

/** Same conditions tryMarkReceivingOrderClear enforces, evaluated in SQL:
 *  status in_hand, no unresolved putaway outdated warnings, ≥1 invoice item,
 *  and every item's remaining (received − picked − put_away − allocated −
 *  staged-in-staging-box) ≤ 0. */
async function guardCheck(orderId) {
  const rows = await sql`
    WITH item_rem AS (
      SELECT ri.receiving_order_id AS roid, rii.id AS item_id,
             (rii.received_qty - rii.picked_qty - rii.put_away_qty
              - COALESCE((SELECT SUM(a.qty) FROM allocations a WHERE a.receiving_invoice_item_id = rii.id), 0)
              - COALESCE((SELECT SUM(sbi.qty) FROM shelf_box_items sbi
                          JOIN shelf_boxes sb ON sb.id = sbi.shelf_box_id
                          WHERE sbi.receiving_invoice_item_id = rii.id AND sb.shelf_code IS NULL), 0))::int AS remaining
      FROM receiving_invoice_items rii
      JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
      WHERE ri.receiving_order_id = ${orderId}
    )
    SELECT ro.id, ro.batch_no, ro.status,
           (SELECT COUNT(*)::int FROM outdated_scan_warnings w
            WHERE w.order_kind = 'putaway' AND w.order_id = ro.id AND w.resolved_at IS NULL) AS warnings,
           (SELECT COUNT(*)::int FROM item_rem) AS items,
           (SELECT COALESCE(MAX(remaining), 0)::int FROM item_rem) AS max_remaining
    FROM receiving_orders ro WHERE ro.id = ${orderId}`;
  const row = rows[0];
  if (!row) return { pass: false, reason: "order not found" };
  if (row.status !== "in_hand") return { pass: false, reason: `status is "${row.status}" (expected in_hand)`, row };
  if (row.warnings > 0) return { pass: false, reason: `${row.warnings} unresolved outdated warnings`, row };
  if (row.items === 0) return { pass: false, reason: "no invoice items", row };
  if (row.max_remaining > 0)
    return { pass: false, reason: `an item still has ${row.max_remaining} pcs remaining (allocated/staged)`, row };
  return { pass: true, row };
}

/** Stuck-order detection: in_hand + no unresolved warnings + every item
 *  remaining ≤ 0 — i.e. orders the auto-clear should have taken. */
async function detectStuck() {
  const rows = await sql`
    WITH item_rem AS (
      SELECT ri.receiving_order_id AS roid,
             (rii.received_qty - rii.picked_qty - rii.put_away_qty
              - COALESCE((SELECT SUM(a.qty) FROM allocations a WHERE a.receiving_invoice_item_id = rii.id), 0)
              - COALESCE((SELECT SUM(sbi.qty) FROM shelf_box_items sbi
                          JOIN shelf_boxes sb ON sb.id = sbi.shelf_box_id
                          WHERE sbi.receiving_invoice_item_id = rii.id AND sb.shelf_code IS NULL), 0))::int AS remaining
      FROM receiving_invoice_items rii
      JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
    )
    SELECT ro.id, ro.batch_no,
           (SELECT COUNT(*)::int FROM item_rem WHERE roid = ro.id) AS items,
           (SELECT COALESCE(MAX(remaining), 0)::int FROM item_rem WHERE roid = ro.id) AS max_remaining
    FROM receiving_orders ro
    WHERE ro.status = 'in_hand'
      AND EXISTS (SELECT 1 FROM item_rem WHERE roid = ro.id)
      AND (SELECT COUNT(*) FROM outdated_scan_warnings w
           WHERE w.order_kind = 'putaway' AND w.order_id = ro.id AND w.resolved_at IS NULL) = 0
      AND (SELECT COALESCE(MAX(remaining), 1) FROM item_rem WHERE roid = ro.id) <= 0
    ORDER BY ro.created_date`;
  return rows;
}

/** Full row snapshot of one order → JSON file (gitignored backups dir). */
async function backupOrder(orderId, backupDir) {
  const snapshot = {
    savedAt: new Date().toISOString(),
    receiving_orders: await sql`SELECT * FROM receiving_orders WHERE id = ${orderId}`,
    receiving_invoices: await sql`SELECT ri.* FROM receiving_invoices ri WHERE ri.receiving_order_id = ${orderId}`,
    itemIds: (await sql`
      SELECT rii.id FROM receiving_invoice_items rii
      JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
      WHERE ri.receiving_order_id = ${orderId}`).map((r) => r.id),
  };
  snapshot.receiving_invoice_items =
    await sql`SELECT * FROM receiving_invoice_items WHERE id IN ${sql(snapshot.itemIds.length ? snapshot.itemIds : ["∅"])}`;
  snapshot.allocations =
    await sql`SELECT * FROM allocations WHERE receiving_invoice_item_id IN ${sql(snapshot.itemIds.length ? snapshot.itemIds : ["∅"])}`;
  snapshot.picking_packages =
    await sql`SELECT * FROM picking_packages WHERE receiving_invoice_item_id IN ${sql(snapshot.itemIds.length ? snapshot.itemIds : ["∅"])}`;
  snapshot.put_away_tasks = await sql`SELECT * FROM put_away_tasks WHERE receiving_order_id = ${orderId}`;
  snapshot.transaction_logs = await sql`
    SELECT * FROM transaction_logs
    WHERE (entity_type = 'receiving_order' AND entity_id = ${orderId})
       OR (entity_type = 'put_away_task' AND entity_id IN
            (SELECT id FROM put_away_tasks WHERE receiving_order_id = ${orderId}))
    ORDER BY created_date`;
  fs.mkdirSync(backupDir, { recursive: true });
  const file = path.join(backupDir, `${orderId}.json`);
  fs.writeFileSync(file, JSON.stringify(snapshot, null, 2));
  return { file, counts: Object.fromEntries(Object.entries(snapshot).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.length])) };
}

/** Run the real retryReceivingOrderClear through the tsx runner (one batch). */
function runRetry(passing, backupDir) {
  // node_modules/.bin/tsx is a shell shim on some platforms — resolve the real
  // JS entry so it runs under plain node.
  const tsxCli = require.resolve("tsx/cli", { paths: [path.join(ROOT, "../apps/backend")] });
  const res = spawnSync(process.execPath, [tsxCli, "scripts/retry-clear-orders.ts"], {
    cwd: path.join(ROOT, "../apps/backend"),
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: connectionString, ORDER_IDS: JSON.stringify(passing), ...(actor ? { ACTOR: actor } : {}) },
  });
  fs.writeFileSync(path.join(backupDir, "runner-output.txt"), res.stdout + (res.stderr ? `\nSTDERR:\n${res.stderr}` : ""));
  return { stdout: res.stdout || "", stderr: res.stderr || "", status: res.status };
}

async function verify(orderId) {
  const status = (await sql`SELECT status FROM receiving_orders WHERE id = ${orderId}`)[0];
  const log = (await sql`
    SELECT to_state, actor_id, created_date FROM transaction_logs
    WHERE entity_type = 'receiving_order' AND entity_id = ${orderId} AND to_state = 'clear'
    ORDER BY created_date DESC LIMIT 1`)[0];
  const task = (await sql`
    SELECT id, status FROM put_away_tasks WHERE receiving_order_id = ${orderId}`)[0];
  return { status: status?.status, clearLog: log ?? null, task };
}

try {
  const backupDir = path.join(BACKUP_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}-retry-clear`);

  if (detect) {
    const stuck = await detectStuck();
    if (stuck.length === 0) {
      console.log("0 stuck orders — no in_hand order is fully consumed without unresolved warnings.");
    } else {
      console.log(`${stuck.length} stuck order(s):`);
      for (const s of stuck) console.log(`  ${s.id}  ${s.batch_no}  (items ${s.items}, max remaining ${s.max_remaining})`);
      console.log("\nRun with these ids to repair:");
      console.log(`  node scripts/retry-receiving-order-clear.mjs <DATABASE_URL> ${stuck.map((s) => s.id).join(" ")}`);
    }
    process.exit(0);
  }

  // 1. Pre-check the guard per order.
  const passing = [];
  const skipped = [];
  for (const id of orderIds) {
    const check = await guardCheck(id);
    if (check.pass) {
      passing.push(id);
      console.log(`PASS ${id} (${check.row.batch_no}) — guard satisfied, will clear`);
    } else {
      skipped.push({ id, reason: check.reason });
      console.log(`SKIP ${id} — ${check.reason}`);
    }
  }
  if (passing.length === 0) {
    console.log("\nNothing to clear — every order was skipped.");
    process.exit(0);
  }

  // 2. Backup the order rows (also in dry-run, so the snapshot can be reviewed
  //    without running anything).
  for (const id of passing) {
    const { file, counts } = await backupOrder(id, backupDir);
    console.log(`BACKUP ${id} → ${path.relative(process.cwd(), file)} (${Object.entries(counts).map(([k, v]) => `${k}:${v}`).join(", ")})`);
  }
  if (dryRun) {
    console.log(`\nDry-run — would retry clear for ${passing.length} order(s): ${passing.join(", ")}`);
    process.exit(0);
  }

  // 3. Run retryReceivingOrderClear per passing order (full guard inside).
  console.log(`\nRunning retryReceivingOrderClear for ${passing.length} order(s)…`);
  const run = runRetry(passing, backupDir);
  process.stdout.write(run.stdout);
  if (run.stderr.trim()) console.error(run.stderr);
  if (run.status !== 0) console.error(`runner exited ${run.status} — see runner-output.txt in the backup dir`);

  // 4. Verify status + the →clear transition log.
  console.log("\nVerification:");
  for (const id of passing) {
    const v = await verify(id);
    const ok = v.status === "clear" && !!v.clearLog;
    const logAt = v.clearLog?.created_date ? new Date(v.clearLog.created_date).toISOString() : null;
    console.log(`${ok ? "OK  " : "FAIL"} ${id} — status "${v.status}"${v.clearLog ? `, →clear log at ${logAt}` : ", NO →clear transaction_log"}${v.task ? `, put-away task "${v.task.status}"` : ", no put-away task"}`);
  }
  if (skipped.length > 0) {
    console.log(`\nSkipped (not force-cleared): ${skipped.map((s) => `${s.id} (${s.reason})`).join("; ")}`);
  }
} catch (err) {
  console.error("Failed:", err.message);
  process.exitCode = 1;
} finally {
  await sql.end();
}
