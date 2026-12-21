/**
 * One-off bulk status override (owner instruction 2026-12-21): every HK
 * (192.168.3.99) org_id=2 picking order whose status is not
 * cancelled/shipped/skip → status='skip' + release ALL of its allocations.
 *
 * Uses the same domain logic as the admin status override
 * (overridePickingOrderStatus in src/db/picking.ts):
 *   releaseAllocationsForItemsTx — archiveAllocationDeletes + RESERVE
 *     release ledger rows + recomputeLot (allocated_qty cache) + item
 *     allocated_qty = 0, all in the caller's tx;
 *   logTransition + emitEvent — audit + SSE, same as the override.
 * Status update mirrors the override's field resets (work lock force-clear,
 * labeling/label-printing/label-check pending cleared). allocation_status is
 * intentionally NOT touched (the override relies on the order leaving the
 * open set). Packages / ledger history / label_prints are kept (owner did
 * not ask to remove them).
 *
 * ONLY the `allocations` (picking-side) table is touched — transfer orders'
 * internal_transfer_allocations belong to internal_transfer_orders and are
 * never released here (releaseAllocationsForItemsTx only deletes rows keyed
 * by picking_item_id).
 *
 * Ignore list (exempt, never touched): 15 explicit order numbers + the
 * inclusive range HK2701-0048..HK2701-0088 (41) — owner corrected the prefix
 * from HK2709 to HK2701 on 2026-12-21. Dry-run verifies the 56 exemptions
 * exist before applying.
 *
 * Batches of ~200 orders, one transaction per batch, verified after each
 * commit: batch ids are all status='skip' and hold 0 allocation rows.
 * sync_events rows are produced by the DB triggers on the mutations.
 *
 * Run (dry-run first, prints the plan, writes nothing):
 *   cd apps/backend && DATABASE_URL=postgresql://warehouse:warehouse@192.168.3.99/warehouse_backend \
 *     node_modules/.bin/tsx scripts/bulk-skip-org2-picking-orders.ts
 * Apply:
 *   ... node_modules/.bin/tsx scripts/bulk-skip-org2-picking-orders.ts --apply
 * Optional: ACTOR=<username> for transaction_logs attribution (defaults to
 * NULL actor like the cancel-invoice cron).
 */
import { createDb } from "../src/db/client.js";
import { sql } from "drizzle-orm";
import { logTransition, releaseAllocationsForItemsTx } from "../src/db/picking.js";
import { emitEvent } from "../src/db/events.js";
import { now } from "../src/db/now.js";

const APPLY = process.argv.includes("--apply");
const BATCH_SIZE = 200;
const DRY_RUN_TOLERANCE_NOTE = "guard: stop if any guard fails";

const IGNORE_EXPLICIT = [
  "HK2612-0387", "HK2612-0388", "HK2612-0504", "HK2612-0505", "HK2612-0506",
  "HK2612-0507", "HK2612-0508", "HK2701-0019", "HK2701-0026", "HK2701-0028",
  "HK2701-0029", "HK2701-0030", "HK2701-0031", "HK2701-0032", "HK2701-0033",
];
const IGNORE_RANGE: [string, string] = ["HK2701-0048", "HK2701-0088"];

const { db } = createDb();

type OrderRow = { id: string; order_no: string; status: string };

const ignoreList = (await db.execute(sql`
  SELECT id, order_no, status FROM picking_orders
  WHERE org_id = 2
    AND (order_no = ANY(${sql.raw(`ARRAY[${IGNORE_EXPLICIT.map((n) => `'${n}'`).join(",")}]::text[]`)})
         OR (order_no >= ${IGNORE_RANGE[0]} AND order_no <= ${IGNORE_RANGE[1]}))
  ORDER BY order_no`)) as unknown as OrderRow[];

if (ignoreList.length !== 56) {
  const missing = IGNORE_EXPLICIT.filter(
    (n) => !ignoreList.some((o) => o.order_no === n)
  );
  console.error(`GUARD FAIL: ignore list matched ${ignoreList.length}/56 orders`);
  if (missing.length > 0) console.error(`  explicit not found in org 2: ${missing.join(", ")}`);
  const rangeFound = ignoreList.filter(
    (o) => o.order_no >= IGNORE_RANGE[0] && o.order_no <= IGNORE_RANGE[1]
  ).length;
  console.error(`  range ${IGNORE_RANGE[0]}..${IGNORE_RANGE[1]} matched: ${rangeFound}/41`);
  console.error("  STOP — owner must confirm the ignore list before applying.");
  process.exit(2);
}

const affected = (await db.execute(sql`
  SELECT id, order_no, status FROM picking_orders
  WHERE org_id = 2 AND status NOT IN ('cancelled', 'shipped', 'skip')
    AND id NOT IN (SELECT id FROM (SELECT unnest(${sql.raw(
      `ARRAY[${ignoreList.map((o) => `'${o.id}'`).join(",")}]::text[]`
    )}) AS id) ig)
  ORDER BY order_no`)) as unknown as OrderRow[];

const byStatus = new Map<string, number>();
for (const o of affected) byStatus.set(o.status, (byStatus.get(o.status) ?? 0) + 1);

const allocAgg = (await db.execute(sql`
  SELECT count(*)::int AS rows, COALESCE(SUM(a.qty), 0)::int AS qty
  FROM allocations a
  JOIN picking_items pi ON pi.id = a.picking_item_id
  WHERE pi.picking_order_id IN (SELECT unnest(${sql.raw(
    `ARRAY[${affected.map((o) => `'${o.id}'`).join(",")}]::text[]`
  )}))`)) as unknown as { rows: number; qty: number }[];

const locked = (await db.execute(sql`
  SELECT count(*)::int AS n FROM picking_orders
  WHERE id = ANY(${sql.raw(`ARRAY[${affected.map((o) => `'${o.id}'`).join(",")}]::text[]`)})
    AND working_by IS NOT NULL AND working_at >= now() - interval '10 minutes'`)) as unknown as { n: number }[];

console.log(`mode: ${APPLY ? "APPLY" : "DRY-RUN (no writes)"}`);
console.log(`ignore exemptions: ${ignoreList.length}/56`);
console.log(`affected orders (non-cancelled/shipped/skip, org 2): ${affected.length}`);
for (const [s, n] of [...byStatus.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${s}: ${n}`);
}
console.log(`allocations to release: ${allocAgg[0]?.rows ?? 0} rows / ${allocAgg[0]?.qty ?? 0} qty (picking side only)`);
console.log(`work-locked (active PDA within 10 min): ${locked[0]?.n ?? 0}`);

if (!APPLY) {
  console.log("dry-run only — re-run with --apply to execute.");
  process.exit(0);
}

let actorId: string | null = null;
if (process.env.ACTOR) {
  const rows = (await db.execute(sql`SELECT id FROM users WHERE username = ${process.env.ACTOR}`)) as unknown as { id: string }[];
  actorId = rows[0]?.id ?? null;
  if (!actorId) throw new Error(`actor user "${process.env.ACTOR}" not found`);
}

let skippedOrders = 0;
let releasedRows = 0;

/** Postgres error code from a drizzle-wrapped error chain. */
function pgErrorCode(e: unknown): string | undefined {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.cause?.code ?? err?.code;
}

for (let i = 0; i < affected.length; i += BATCH_SIZE) {
  const batch = affected.slice(i, i + BATCH_SIZE);
  const batchLabel = `batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(affected.length / BATCH_SIZE)} (${batch[0].order_no}..${batch[batch.length - 1].order_no})`;

  const runBatchTx = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
    for (const order of batch) {
      // Re-check inside the tx: never touch an order that is no longer a
      // target (cancelled/shipped by upstream sync in the meantime).
      const current = (await tx.execute(
        sql`SELECT status FROM picking_orders WHERE id = ${order.id} FOR UPDATE`
      )) as unknown as { status: string }[];
      const status = current[0]?.status;
      if (!status || status === "cancelled" || status === "shipped" || status === "skip") continue;

      const items = (await tx.execute(
        sql`SELECT id FROM picking_items WHERE picking_order_id = ${order.id}`
      )) as unknown as { id: string }[];
      releasedRows += await releaseAllocationsForItemsTx(
        tx, items.map((r) => r.id), actorId, "bulk skip org 2: release"
      );

      await tx.execute(sql`
        UPDATE picking_orders
        SET status = 'skip',
            working_by = NULL,
            working_at = NULL,
            labeling_pending = false,
            label_printing_pending = false,
            label_check_pending = false,
            last_update_date = ${now()}
        WHERE id = ${order.id}`);

      await logTransition(tx, {
        entityType: "picking_order",
        entityId: order.id,
        fromState: status,
        toState: "skip",
        actorId,
        metadata: { override: true, bulk: "org2-skip-2026-12-21" },
      });
      await emitEvent(tx, {
        type: "picking_order.updated",
        topics: ["/picking-orders"],
        data: { id: order.id, orderNo: order.order_no, actorId },
      });
      skippedOrders++;
    }
  };

  const MAX_ATTEMPTS = 4;
  for (let attempt = 1; ; attempt++) {
    try {
      await db.transaction(runBatchTx);
      break;
    } catch (e) {
      const code = pgErrorCode(e);
      if ((code === "40P01" || code === "40001") && attempt < MAX_ATTEMPTS) {
        const waitMs = 2000 * attempt;
        console.log(`${batchLabel}: deadlock/serialization failure (${code}), retry ${attempt}/${MAX_ATTEMPTS - 1} in ${waitMs}ms`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw e;
    }
  }

  // Per-batch verification after commit.
  const ids = sql.raw(`ARRAY[${batch.map((o) => `'${o.id}'`).join(",")}]::text[]`);
  const bad = (await db.execute(sql`
    SELECT count(*)::int AS orders_not_skip,
           COALESCE((SELECT SUM(a.qty) FROM allocations a
                     JOIN picking_items pi ON pi.id = a.picking_item_id
                     WHERE pi.picking_order_id = ANY(${ids})), 0)::int AS leftover_alloc_qty
    FROM picking_orders
    WHERE id = ANY(${ids}) AND status <> 'skip'`)) as unknown as { orders_not_skip: number; leftover_alloc_qty: number }[];
  if (bad[0].orders_not_skip !== 0 || bad[0].leftover_alloc_qty !== 0) {
    console.error(`${batchLabel}: VERIFICATION FAIL ${JSON.stringify(bad[0])} — stopping.`);
    process.exit(3);
  }
  console.log(`${batchLabel}: ok (skip total ${skippedOrders}, released rows total ${releasedRows})`);
}

console.log(`DONE: ${skippedOrders} orders → skip, ${releasedRows} allocation rows released, ${ignoreList.length} exemptions untouched.`);
