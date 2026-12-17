// Reconcile picking + internal-transfer allocations after the nightly HK
// upstream stock re-import (wipe). The external sync service wipes the
// reservation layer daily (GPD schedule under review: wipe starts 21:00 HKT;
// observed on prod 2026-12-07 at ~18:30 HKT): `allocations` and
// `internal_transfer_allocations` are bulk-deleted (lot FKs cascade),
// `inventory_lots` is fully rebuilt with NEW ids, `inventory_transactions` is
// cleared — but the `allocated_qty` caches (inventory_lots, picking_items,
// internal_transfer_items) and the allocation_status columns are NOT
// recomputed, so picking/transfer orders carry reservations with no backing
// (409 transfer_source_pending / stale allocated>0).
//
// This script snapshots the reservation layer BEFORE the wipe and restores it
// AFTER, rematching rows by business key (never by lot id — the wipe rebuilds
// lots with new UUIDs), then recomputes every allocated_qty cache and both
// allocation_status columns set-based. Missing sources (lot no longer exists,
// receiving row gone) are SKIPPED and reported — never guessed.
//
// The wipe also CLEARS inventory_transactions (the stock ledger that the
// nightly goods-verify tasks are generated from), so the snapshot additionally
// captures the full transaction table and restore reinserts every wiped row
// with its ORIGINAL id (idempotent) and rematched lot / receiving-item FKs.
// The synthetic 'wipe restore: reserve' rows the allocation restore writes
// are removed again whenever the original RESERVE row they stand in for was
// reinserted — the ledger ends up identical to the pre-wipe state.
//
// Modes:
//   node scripts/reconcile-allocations-after-wipe.mjs backup
//       Snapshot all allocations + internal_transfer_allocations + all
//       inventory_transactions with full business-key identity into
//       <dir>/backup-<HKT-date>.json (same-day re-runs replace the file).
//       Run ~30 min before the wipe (GPD schedule: 20:30 HKT for a 21:00
//       HKT wipe start).
//   node scripts/reconcile-allocations-after-wipe.mjs restore [--apply]
//       Restore the latest (or --file) snapshot: rematch picking/transfer
//       items by id → order+line_id → line_number+part → part, rematch
//       sources by id → natural lot key / batch+invoice+part+po+ctn, reinsert
//       with the ORIGINAL allocation ids (re-runs are no-ops), write RESERVE
//       ledger rows, recompute allocated_qty caches + allocation statuses,
//       then reinsert the wiped inventory_transactions rows (original ids,
//       rematched FKs) and drop the synthetic reserve rows they replace.
//       Without --apply this is a DRY-RUN (prints the plan, writes nothing).
//       A fresh capture of the current (post-wipe) state is written as a
//       rollback point before any mutation.
//   node scripts/reconcile-allocations-after-wipe.mjs status
//       Report the current backing gap (allocated>0 without allocation rows,
//       cache mismatches), the transaction count and the latest snapshot.
//
// Safety:
//   - restore validates open qty and source availability and never silently
//     reduces quantity; conflicting/missing rows are skipped with a reason.
//   - work-locked orders (a PDA holds the order open) are skipped.
//   - transactions whose lot / receiving item cannot be rematched (or whose
//     shelf no longer exists) are skipped, never guessed; a missing actor
//     user is nulled rather than dropping the ledger row.
//   - everything runs in one transaction — an unexpected error rolls back.
//
// Usage (DATABASE_URL points at the target DB):
//   DATABASE_URL=postgres://warehouse:***@192.168.3.99/warehouse_backend \
//     node apps/backend/scripts/reconcile-allocations-after-wipe.mjs backup
//   ... node apps/backend/scripts/reconcile-allocations-after-wipe.mjs restore --apply
//
// GPD schedule (HKT): backup 20:30 daily; restore 21:30 daily (wipe starts
// 21:00; observed prod lot rebuild takes ~5 min, upstream re-import +
// reconcile completes within ~30 min). Earlier observation: wipe ~18:30 HKT,
// rebuild complete ~18:35.
//
// AFTER this restore, the nightly chain continues with the NCC date-code
// conversion — upstream re-import writes NCC lots as MMYY and the restore
// matches lots by business key (incl. date_code), so the conversion must run
// LAST. Pass the same backup instant as --after so the upstream-sync gate can
// decide (no sync since backup → exit 3, owner notified by the scheduler):
//   node_modules/.bin/tsx scripts/convert-ncc-datecodes-after-restore.ts \
//     --warehouse hk --after <same 20:30 backup ISO> --apply
// See that script's header for the full contract.

import postgres from "postgres";
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SNAPSHOT_VERSION = 2;
const BACKUP_KIND = "allocation-wipe-backup";
const ROLLBACK_KIND = "allocation-wipe-rollback";
const WORK_LOCK_MINUTES = 10;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIR = path.join(SCRIPT_DIR, "allocation-backups");

const OPEN_PICKING_STATUSES = ["pending", "picking", "allocated"];
const OPEN_TRANSFER_STATUSES = ["pending", "allocated", "picking"];
const TRANSFER_SOURCE_STATUSES = ["allocated", "picking", "issue"];
const RECEIVING_SOURCE_STATUSES = ["in_hand", "provisional_received"];

// ---------------------------------------------------------------------------
// args
// ---------------------------------------------------------------------------

function usage() {
  console.log(`Usage:
  reconcile-allocations-after-wipe.mjs backup  [--dir <dir>]
  reconcile-allocations-after-wipe.mjs restore [--dir <dir>] [--file <path>] [--apply]
  reconcile-allocations-after-wipe.mjs status  [--dir <dir>]

restore without --apply is a dry-run (prints the plan, writes nothing).`);
}

function parseArgs(argv) {
  const args = { mode: null, dir: DEFAULT_DIR, file: null, apply: false };
  const rest = [...argv];
  while (rest.length > 0) {
    const arg = rest.shift();
    if (arg === "--dir") args.dir = rest.shift();
    else if (arg === "--file") args.file = rest.shift();
    else if (arg === "--apply") args.apply = true;
    else if (arg === "--help" || arg === "-h") { usage(); process.exit(0); }
    else if (!arg.startsWith("--") && args.mode === null) args.mode = arg;
    else { console.error(`unknown argument: ${arg}`); usage(); process.exit(1); }
  }
  if (!args.mode) { usage(); process.exit(1); }
  if (!["backup", "restore", "status"].includes(args.mode)) {
    console.error(`unknown mode: ${args.mode} (backup | restore | status)`);
    process.exit(1);
  }
  return args;
}

function hktStamp(d = new Date()) {
  // HKT is UTC+8 (no DST) — derive the local date label from the UTC instant.
  if (typeof d === "string") d = new Date(d);
  const shifted = new Date(d.getTime() + 8 * 3600_000);
  const date = shifted.toISOString().slice(0, 10);
  const time = shifted.toISOString().slice(11, 19).replaceAll(":", "");
  return { date, time, label: `${date} ${shifted.toISOString().slice(11, 19)} HKT` };
}

function connectionLabel(url) {
  try {
    const u = new URL(url);
    return `${u.hostname}/${u.pathname.replace(/^\//, "")}`;
  } catch {
    return "(DATABASE_URL)";
  }
}

// ---------------------------------------------------------------------------
// capture (shared by backup and the pre-restore rollback point)
// ---------------------------------------------------------------------------

const PICKING_CAPTURE_SQL = `
  SELECT a.id AS "allocationId", a.picking_item_id AS "itemId", a.qty, a.manual,
         po.id AS "orderId", po.order_no AS "orderNo", po.status AS "orderStatus",
         pi.line_id AS "lineId", pi.line_number AS "lineNumber", pi.part_no AS "partNo",
         CASE WHEN a.inventory_lot_id IS NOT NULL THEN 'inventory_lot'
              WHEN a.receiving_invoice_item_id IS NOT NULL THEN 'receiving_invoice_item'
              WHEN a.receiving_order_id IS NOT NULL THEN 'receiving_order'
              ELSE 'internal_transfer_item' END AS "sourceType",
         il.id AS "lotId", il.part_no AS "lotPartNo", il.wcl_item_no AS "lotWclItemNo",
         il.date_code AS "dateCode", il.lot_code AS "lotCode", il.coo, il.cow,
         il.shelf_code AS "shelfCode", il.box_id AS "boxId", il.org_id AS "orgId",
         il.sub_inventory_code AS "subInventoryCode", il.total_qty AS "lotTotalQty",
         rii.id AS "receivingInvoiceItemId", rii.part_no AS "receivingPartNo",
         rii.po_no AS "poNo", rii.po_line AS "poLine", rii.ctn_no AS "ctnNo",
         ri.invoice_no AS "invoiceNo", ro_s.id AS "receivingOrderId", ro_s.batch_no AS "receivingBatchNo",
         iti_s.id AS "transferSourceItemId", ito.id AS "transferOrderSourceId", ito.order_no AS "transferOrderNo",
         iti_s.line_id AS "transferLineId", iti_s.line_number AS "transferLineNumber",
         iti_s.part_no AS "transferPartNo"
  FROM allocations a
  JOIN picking_items pi ON pi.id = a.picking_item_id
  JOIN picking_orders po ON po.id = pi.picking_order_id
  LEFT JOIN inventory_lots il ON il.id = a.inventory_lot_id
  LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
  LEFT JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
  LEFT JOIN receiving_orders ro_s ON ro_s.id = ri.receiving_order_id
  LEFT JOIN internal_transfer_items iti_s ON iti_s.id = a.internal_transfer_item_id
  LEFT JOIN internal_transfer_orders ito ON ito.id = iti_s.transfer_order_id
  ORDER BY a.created_date, a.id`;

const TRANSFER_CAPTURE_SQL = `
  SELECT a.id AS "allocationId", a.transfer_item_id AS "itemId", a.qty, a.manual,
         ito.id AS "orderId", ito.order_no AS "orderNo", ito.status AS "orderStatus",
         ti.line_id AS "lineId", ti.line_number AS "lineNumber", ti.part_no AS "partNo",
         CASE WHEN a.inventory_lot_id IS NOT NULL THEN 'inventory_lot'
              WHEN a.receiving_invoice_item_id IS NOT NULL THEN 'receiving_invoice_item'
              ELSE 'receiving_order' END AS "sourceType",
         il.id AS "lotId", il.part_no AS "lotPartNo", il.wcl_item_no AS "lotWclItemNo",
         il.date_code AS "dateCode", il.lot_code AS "lotCode", il.coo, il.cow,
         il.shelf_code AS "shelfCode", il.box_id AS "boxId", il.org_id AS "orgId",
         il.sub_inventory_code AS "subInventoryCode", il.total_qty AS "lotTotalQty",
         rii.id AS "receivingInvoiceItemId", rii.part_no AS "receivingPartNo",
         rii.po_no AS "poNo", rii.po_line AS "poLine", rii.ctn_no AS "ctnNo",
         ri.invoice_no AS "invoiceNo", ro_s.id AS "receivingOrderId", ro_s.batch_no AS "receivingBatchNo"
  FROM internal_transfer_allocations a
  JOIN internal_transfer_items ti ON ti.id = a.transfer_item_id
  JOIN internal_transfer_orders ito ON ito.id = ti.transfer_order_id
  LEFT JOIN inventory_lots il ON il.id = a.inventory_lot_id
  LEFT JOIN receiving_invoice_items rii ON rii.id = a.receiving_invoice_item_id
  LEFT JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
  LEFT JOIN receiving_orders ro_s ON ro_s.id = ri.receiving_order_id
  ORDER BY a.created_date, a.id`;

const TRANSACTION_CAPTURE_SQL = `
  SELECT t.id, t.inventory_lot_id AS "lotId", t.part_no AS "partNo", t.shelf_code AS "shelfCode",
         t.box_id AS "boxId", t.txn_type AS "txnType", t.qty_type AS "qtyType", t.qty_delta AS "qtyDelta",
         t.date_code AS "dateCode", t.lot_code AS "lotCode", t.coo, t.cow,
         t.reference_type AS "referenceType", t.reference_id AS "referenceId",
         t.receiving_invoice_item_id AS "receivingInvoiceItemId",
         t.actor_id AS "actorId", t.txn_reason AS "txnReason", t.metadata::text AS "metadata",
         t.txn_at::text AS "txnAt", t.created_date::text AS "createdDate",
         il.part_no AS "lotPartNo", il.wcl_item_no AS "lotWclItemNo",
         il.date_code AS "lotDateCode", il.lot_code AS "lotLotCode", il.coo AS "lotCoo", il.cow AS "lotCow",
         il.shelf_code AS "lotShelfCode", il.box_id AS "lotBoxId", il.org_id AS "lotOrgId",
         il.sub_inventory_code AS "lotSubInventoryCode",
         rii.part_no AS "recvPartNo", rii.po_no AS "poNo", rii.po_line AS "poLine", rii.ctn_no AS "ctnNo",
         ri.invoice_no AS "invoiceNo", ro.id AS "receivingOrderId", ro.batch_no AS "receivingBatchNo"
  FROM inventory_transactions t
  LEFT JOIN inventory_lots il ON il.id = t.inventory_lot_id
  LEFT JOIN receiving_invoice_items rii ON rii.id = t.receiving_invoice_item_id
  LEFT JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
  LEFT JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
  WHERE t.txn_reason IS NULL OR t.txn_reason NOT LIKE 'wipe restore%'
  ORDER BY t.txn_at, t.id`;

async function captureState(db) {
  const pickingAllocations = await db.unsafe(PICKING_CAPTURE_SQL);
  const transferAllocations = await db.unsafe(TRANSFER_CAPTURE_SQL);
  const transactions = await db.unsafe(TRANSACTION_CAPTURE_SQL);
  const meta = {
    pickingOrders: (await db.unsafe(
      `SELECT count(*)::int AS n FROM picking_orders WHERE status IN ('pending','picking','allocated')`
    ))[0].n,
    transferOrders: (await db.unsafe(
      `SELECT count(*)::int AS n FROM internal_transfer_orders WHERE status IN ('pending','allocated','picking')`
    ))[0].n,
    lots: (await db.unsafe(`SELECT count(*)::int AS n FROM inventory_lots`))[0].n,
    transactions: (await db.unsafe(`SELECT count(*)::int AS n FROM inventory_transactions`))[0].n,
    // Earliest surviving lot — after a full wipe rebuild this is the rebuild
    // start (the previous wipe's lots are all gone).
    lotRebuildAt: (await db.unsafe(`SELECT min(created_date)::text AS t FROM inventory_lots`))[0]?.t ?? null,
  };
  return { pickingAllocations, transferAllocations, transactions, meta };
}

function backupDocument(state) {
  const { pickingAllocations, transferAllocations, transactions, meta } = state;
  const stamp = hktStamp();
  return {
    kind: BACKUP_KIND,
    version: SNAPSHOT_VERSION,
    capturedAt: new Date().toISOString(),
    capturedAtHkt: stamp.label,
    meta,
    pickingAllocations,
    transferAllocations,
    transactions,
  };
}

function writeJson(dir, name, doc) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  return file;
}

// ---------------------------------------------------------------------------
// backup mode
// ---------------------------------------------------------------------------

async function runBackup(db, args) {
  const state = await captureState(db);
  const doc = backupDocument(state);
  const stamp = hktStamp(doc.capturedAt);
  const file = writeJson(args.dir, `backup-${stamp.date}.json`, doc);
  console.log(`allocation wipe backup captured at ${doc.capturedAtHkt}`);
  console.log(`  database:            ${connectionLabel(process.env.DATABASE_URL ?? "")}`);
  console.log(`  picking allocations: ${doc.pickingAllocations.length}`);
  console.log(`  transfer allocations:${doc.transferAllocations.length}`);
  console.log(`  open picking orders: ${doc.meta.pickingOrders}`);
  console.log(`  open transfer orders:${doc.meta.transferOrders}`);
  console.log(`  inventory lots:      ${doc.meta.lots}`);
  console.log(`  transactions:        ${doc.transactions.length} (excl. synthetic wipe-restore rows)`);
  if (doc.pickingAllocations.length === 0 && doc.transferAllocations.length === 0) {
    console.log("  WARNING: nothing to snapshot — is this the right time / database?");
  }
  console.log(`  file:                ${file}`);
  return doc;
}

// ---------------------------------------------------------------------------
// restore — item resolution
// ---------------------------------------------------------------------------

async function resolvePickingItem(tx, row) {
  let orders = await tx.unsafe(
    `SELECT id FROM picking_orders WHERE id = $1 OR order_no = $2
     ORDER BY (id = $1) DESC, id`,
    [row.orderId, row.orderNo]
  );
  const exactOrder = orders.find((o) => o.id === row.orderId);
  if (exactOrder) orders = [exactOrder];
  if (orders.length === 0) return { reason: "picking_order_not_found" };
  if (orders.length > 1) return { reason: "ambiguous_picking_order" };
  const orderId = orders[0].id;

  const exact = await tx.unsafe(
    `SELECT id FROM picking_items WHERE id = $1 AND picking_order_id = $2`,
    [row.itemId, orderId]
  );
  if (exact.length > 0) return { itemId: exact[0].id, orderId };

  const match = async (condition, params) => {
    const items = await tx.unsafe(
      `SELECT id FROM picking_items WHERE picking_order_id = $1 AND ${condition} ORDER BY id`,
      [orderId, ...params]
    );
    if (items.length === 1) return { itemId: items[0].id, orderId };
    return { reason: items.length === 0 ? "picking_item_not_found" : "ambiguous_picking_item" };
  };
  if (row.lineId != null) return match(`line_id = $2`, [row.lineId]);
  if (row.lineNumber != null) {
    const byLine = await match(`line_number = $2 AND part_no = $3`, [row.lineNumber, row.partNo]);
    if (!byLine.reason || byLine.reason === "ambiguous_picking_item") return byLine;
  }
  return match(`part_no = $2`, [row.partNo]);
}

async function resolveTransferItem(tx, row) {
  let orders = await tx.unsafe(
    `SELECT id FROM internal_transfer_orders WHERE id = $1 OR order_no = $2
     ORDER BY (id = $1) DESC, id`,
    [row.orderId, row.orderNo]
  );
  const exactOrder = orders.find((o) => o.id === row.orderId);
  if (exactOrder) orders = [exactOrder];
  if (orders.length === 0) return { reason: "transfer_order_not_found" };
  if (orders.length > 1) return { reason: "ambiguous_transfer_order" };
  const orderId = orders[0].id;

  const exact = await tx.unsafe(
    `SELECT id FROM internal_transfer_items WHERE id = $1 AND transfer_order_id = $2`,
    [row.itemId, orderId]
  );
  if (exact.length > 0) return { itemId: exact[0].id, orderId };

  const match = async (condition, params) => {
    const items = await tx.unsafe(
      `SELECT id FROM internal_transfer_items WHERE transfer_order_id = $1 AND ${condition} ORDER BY id`,
      [orderId, ...params]
    );
    if (items.length === 1) return { itemId: items[0].id, orderId };
    return { reason: items.length === 0 ? "transfer_item_not_found" : "ambiguous_transfer_item" };
  };
  if (row.lineId != null) return match(`line_id = $2`, [row.lineId]);
  if (row.lineNumber != null) {
    const byLine = await match(`line_number = $2 AND part_no = $3`, [row.lineNumber, row.partNo]);
    if (!byLine.reason || byLine.reason === "ambiguous_transfer_item") return byLine;
  }
  return match(`part_no = $2`, [row.partNo]);
}

// ---------------------------------------------------------------------------
// restore — source resolution (id first, then stable business keys)
// ---------------------------------------------------------------------------

async function resolveSource(tx, row) {
  if (row.sourceType === "inventory_lot") {
    const byId = await tx.unsafe(
      `SELECT id, shelf_code AS "shelfCode",
              (shelf_code IS NULL OR EXISTS (SELECT 1 FROM shelves s WHERE s.code = shelf_code)) AS "shelfKnown"
       FROM inventory_lots WHERE id = $1`,
      [row.lotId ?? ""]
    );
    if (byId.length > 0) return byId[0];
    const lots = await tx.unsafe(
      `SELECT id, shelf_code AS "shelfCode",
              (shelf_code IS NULL OR EXISTS (SELECT 1 FROM shelves s WHERE s.code = shelf_code)) AS "shelfKnown"
       FROM inventory_lots
       WHERE part_no = $1
         AND date_code IS NOT DISTINCT FROM $2 AND lot_code IS NOT DISTINCT FROM $3
         AND coo IS NOT DISTINCT FROM $4 AND cow IS NOT DISTINCT FROM $5
         AND shelf_code IS NOT DISTINCT FROM $6 AND box_id IS NOT DISTINCT FROM $7
         AND org_id IS NOT DISTINCT FROM $8 AND sub_inventory_code IS NOT DISTINCT FROM $9
       ORDER BY id`,
      [row.lotPartNo ?? row.partNo, row.dateCode, row.lotCode, row.coo, row.cow,
       row.shelfCode, row.boxId, row.orgId, row.subInventoryCode]
    );
    if (lots.length === 1) return lots[0];
    return { reason: lots.length === 0 ? "inventory_lot_not_found" : "ambiguous_inventory_lot" };
  }

  if (row.sourceType === "receiving_invoice_item") {
    const byId = await tx.unsafe(
      `SELECT rii.id, ri.receiving_order_id AS "receivingOrderId"
       FROM receiving_invoice_items rii JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
       WHERE rii.id = $1`,
      [row.receivingInvoiceItemId ?? ""]
    );
    if (byId.length > 0) return byId[0];
    const items = await tx.unsafe(
      `SELECT rii.id, ro.id AS "receivingOrderId"
       FROM receiving_invoice_items rii
       JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
       JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
       WHERE ro.batch_no = $1 AND ri.invoice_no = $2 AND rii.part_no = $3
         AND rii.po_no IS NOT DISTINCT FROM $4 AND rii.po_line IS NOT DISTINCT FROM $5
         AND rii.ctn_no IS NOT DISTINCT FROM $6
       ORDER BY rii.id`,
      [row.receivingBatchNo ?? "", row.invoiceNo ?? "", row.receivingPartNo ?? row.partNo,
       row.poNo, row.poLine, row.ctnNo]
    );
    if (items.length === 1) return items[0];
    return { reason: items.length === 0 ? "receiving_item_not_found" : "ambiguous_receiving_item" };
  }

  if (row.sourceType === "receiving_order") {
    const byId = await tx.unsafe(`SELECT id FROM receiving_orders WHERE id = $1`, [row.receivingOrderId ?? ""]);
    if (byId.length > 0) return byId[0];
    const orders = await tx.unsafe(
      `SELECT id FROM receiving_orders WHERE batch_no = $1 ORDER BY id`,
      [row.receivingBatchNo ?? ""]
    );
    if (orders.length === 1) return orders[0];
    return { reason: orders.length === 0 ? "receiving_order_not_found" : "ambiguous_receiving_order" };
  }

  // internal_transfer_item — a picking allocation promised by a transfer item.
  const byId = await tx.unsafe(
    `SELECT iti.id, iti.transfer_order_id AS "transferOrderId"
     FROM internal_transfer_items iti WHERE iti.id = $1`,
    [row.transferSourceItemId ?? ""]
  );
  if (byId.length > 0) return byId[0];
  const items = await tx.unsafe(
    `SELECT iti.id, ito.id AS "transferOrderId"
     FROM internal_transfer_items iti JOIN internal_transfer_orders ito ON ito.id = iti.transfer_order_id
     WHERE ito.order_no = $1
       AND (iti.line_id = $2
            OR (iti.line_id IS NULL AND iti.line_number IS NOT DISTINCT FROM $3 AND iti.part_no = $4))
     ORDER BY iti.id`,
    [row.transferOrderNo ?? "", row.transferLineId ?? null, row.transferLineNumber ?? null,
     row.transferPartNo ?? row.partNo]
  );
  if (items.length === 1) return items[0];
  return { reason: items.length === 0 ? "transfer_source_item_not_found" : "ambiguous_transfer_source_item" };
}

// ---------------------------------------------------------------------------
// restore — availability (nets BOTH allocation tables everywhere)
// ---------------------------------------------------------------------------

async function sourceAvailability(tx, row, source) {
  if (row.sourceType === "inventory_lot") {
    const r = await tx.unsafe(
      `SELECT il.total_qty
              - COALESCE((SELECT SUM(qty) FROM allocations WHERE inventory_lot_id = il.id), 0)
              - COALESCE((SELECT SUM(qty) FROM internal_transfer_allocations WHERE inventory_lot_id = il.id), 0)
              AS available
       FROM inventory_lots il WHERE il.id = $1`,
      [source.id]
    );
    return { available: r[0]?.available ?? 0 };
  }
  if (row.sourceType === "receiving_invoice_item") {
    const r = await tx.unsafe(
      `SELECT rii.received_qty - rii.picked_qty
              - COALESCE((SELECT SUM(a.qty) FROM allocations a JOIN picking_items pi ON pi.id = a.picking_item_id
                          WHERE (a.receiving_invoice_item_id = rii.id
                                 OR (a.receiving_order_id = ro.id AND pi.part_no = rii.part_no))), 0)
              - COALESCE((SELECT SUM(ita.qty) FROM internal_transfer_allocations ita
                          JOIN internal_transfer_items ti ON ti.id = ita.transfer_item_id
                          WHERE (ita.receiving_invoice_item_id = rii.id
                                 OR (ita.receiving_order_id = ro.id AND ti.part_no = rii.part_no))), 0)
              AS available, ro.status
       FROM receiving_invoice_items rii
       JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
       JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
       WHERE rii.id = $1`,
      [source.id]
    );
    if (r.length === 0 || !RECEIVING_SOURCE_STATUSES.includes(r[0].status)) {
      return { available: 0, reason: "source_unavailable" };
    }
    return { available: r[0].available };
  }
  if (row.sourceType === "receiving_order") {
    const r = await tx.unsafe(
      `SELECT COALESCE((SELECT SUM(GREATEST(rii.received_qty - rii.picked_qty, 0))
                        FROM receiving_invoice_items rii JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
                        WHERE ri.receiving_order_id = ro.id
                          AND (rii.part_no = $1 OR rii.wcl_item_no = $1)), 0)
              - COALESCE((SELECT SUM(a.qty) FROM allocations a JOIN picking_items pi ON pi.id = a.picking_item_id
                          WHERE pi.part_no = $1
                            AND (a.receiving_order_id = ro.id OR a.receiving_invoice_item_id IN (
                              SELECT rii2.id FROM receiving_invoice_items rii2
                              JOIN receiving_invoices ri2 ON ri2.id = rii2.receiving_invoice_id
                              WHERE ri2.receiving_order_id = ro.id))), 0)
              - COALESCE((SELECT SUM(ita.qty) FROM internal_transfer_allocations ita
                          JOIN internal_transfer_items ti ON ti.id = ita.transfer_item_id
                          WHERE ti.part_no = $1
                            AND (ita.receiving_order_id = ro.id OR ita.receiving_invoice_item_id IN (
                              SELECT rii2.id FROM receiving_invoice_items rii2
                              JOIN receiving_invoices ri2 ON ri2.id = rii2.receiving_invoice_id
                              WHERE ri2.receiving_order_id = ro.id))), 0)
              AS available, ro.status
       FROM receiving_orders ro WHERE ro.id = $2`,
      [row.partNo, source.id]
    );
    if (r.length === 0 || !RECEIVING_SOURCE_STATUSES.includes(r[0].status)) {
      return { available: 0, reason: "source_unavailable" };
    }
    return { available: r[0].available };
  }

  // internal_transfer_item — the transfer item's remaining promise.
  const r = await tx.unsafe(
    `SELECT ti.qty
            - COALESCE((SELECT SUM(pkg.qty) FROM internal_transfer_packages pkg WHERE pkg.transfer_item_id = ti.id), 0)
            - COALESCE((SELECT SUM(a.qty) FROM allocations a WHERE a.internal_transfer_item_id = ti.id), 0)
            AS available, ito.status
     FROM internal_transfer_items ti JOIN internal_transfer_orders ito ON ito.id = ti.transfer_order_id
     WHERE ti.id = $1`,
    [source.id]
  );
  if (r.length === 0 || !TRANSFER_SOURCE_STATUSES.includes(r[0].status)) {
    return { available: 0, reason: "source_unavailable" };
  }
  return { available: r[0].available };
}

// ---------------------------------------------------------------------------
// restore — per-row reconcile
// ---------------------------------------------------------------------------

async function reconcilePickingRow(tx, row) {
  const outcome = { allocationId: row.allocationId, side: "picking", orderNo: row.orderNo,
                    partNo: row.partNo, sourceType: row.sourceType, qty: row.qty, outcome: "skipped" };
  const existing = await tx.unsafe(`SELECT id FROM allocations WHERE id = $1`, [row.allocationId]);
  if (existing.length > 0) { outcome.outcome = "existing"; return outcome; }

  const item = await resolvePickingItem(tx, row);
  if (item.reason) { outcome.reason = item.reason; return outcome; }
  outcome.orderId = item.orderId;
  outcome.itemId = item.itemId;

  const source = await resolveSource(tx, row);
  if (source.reason) { outcome.reason = source.reason; return outcome; }

  // Idempotency: an allocation row with the same item/source/qty identity
  // (different id) already exists — e.g. a partial wipe or a manual re-create.
  const dup = await tx.unsafe(
    `SELECT id FROM allocations
     WHERE picking_item_id = $1 AND qty = $2 AND manual = $3
       AND inventory_lot_id IS NOT DISTINCT FROM $4
       AND receiving_invoice_item_id IS NOT DISTINCT FROM $5
       AND receiving_order_id IS NOT DISTINCT FROM $6
       AND internal_transfer_item_id IS NOT DISTINCT FROM $7`,
    [item.itemId, row.qty, row.manual,
     row.sourceType === "inventory_lot" ? source.id : null,
     row.sourceType === "receiving_invoice_item" ? source.id : null,
     row.sourceType === "receiving_order" ? source.id : null,
     row.sourceType === "internal_transfer_item" ? source.id : null]
  );
  if (dup.length > 0) { outcome.outcome = "existing"; outcome.reason = "same_allocation_present"; return outcome; }

  const state = await tx.unsafe(
    `SELECT po.status,
            (po.working_by IS NOT NULL AND po.working_at >= now() - interval '${WORK_LOCK_MINUTES} minutes') AS locked,
            (pi.qty - COALESCE((SELECT SUM(pkg.qty) FROM picking_packages pkg WHERE pkg.picking_item_id = pi.id), 0)
              - COALESCE((SELECT SUM(a.qty) FROM allocations a WHERE a.picking_item_id = pi.id), 0))::int AS openQty
     FROM picking_items pi JOIN picking_orders po ON po.id = pi.picking_order_id
     WHERE pi.id = $1`,
    [item.itemId]
  );
  if (state.length === 0 || !OPEN_PICKING_STATUSES.includes(state[0].status)) {
    outcome.reason = "order_not_open"; return outcome;
  }
  if (state[0].locked) { outcome.reason = "lock_held"; return outcome; }
  if (state[0].openQty < row.qty) { outcome.reason = "open_qty_exceeded"; return outcome; }

  const availability = await sourceAvailability(tx, row, source);
  if (availability.reason) { outcome.reason = availability.reason; return outcome; }
  if (availability.available < row.qty) { outcome.reason = "insufficient_source_availability"; return outcome; }
  if (row.sourceType === "inventory_lot" && !source.shelfKnown) { outcome.reason = "invalid_lot_shelf"; return outcome; }

  await tx.unsafe(
    `INSERT INTO allocations (id, picking_item_id, inventory_lot_id, receiving_invoice_item_id,
                              receiving_order_id, internal_transfer_item_id, qty, manual)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [row.allocationId, item.itemId,
     row.sourceType === "inventory_lot" ? source.id : null,
     row.sourceType === "receiving_invoice_item" ? source.id : null,
     row.sourceType === "receiving_order" ? source.id : null,
     row.sourceType === "internal_transfer_item" ? source.id : null,
     row.qty, row.manual]
  );
  if (row.qty !== 0) {
    await tx.unsafe(
      `INSERT INTO inventory_transactions
         (id, inventory_lot_id, part_no, txn_type, qty_type, qty_delta, date_code, lot_code, coo, cow,
          shelf_code, box_id, reference_type, reference_id, receiving_invoice_item_id, actor_id, txn_reason, txn_at)
       VALUES ($1, $2, $3, 'RESERVE', 'reserved', $4, $5, $6, $7, $8, $9, $10, 'allocation', $11, $12, NULL,
               'wipe restore: reserve', now())`,
      [crypto.randomUUID(), row.sourceType === "inventory_lot" ? source.id : null,
       row.sourceType === "inventory_lot" ? (row.lotPartNo ?? row.partNo) : row.partNo,
       row.qty, row.dateCode, row.lotCode, row.coo, row.cow,
       row.sourceType === "inventory_lot" && source.shelfKnown ? source.shelfCode : null,
       row.sourceType === "inventory_lot" ? row.boxId : row.ctnNo,
       row.allocationId,
       row.sourceType === "receiving_invoice_item" ? source.id : null]
    );
  }
  outcome.outcome = "restored";
  return outcome;
}

async function reconcileTransferRow(tx, row) {
  const outcome = { allocationId: row.allocationId, side: "transfer", orderNo: row.orderNo,
                    partNo: row.partNo, sourceType: row.sourceType, qty: row.qty, outcome: "skipped" };
  const existing = await tx.unsafe(`SELECT id FROM internal_transfer_allocations WHERE id = $1`, [row.allocationId]);
  if (existing.length > 0) { outcome.outcome = "existing"; return outcome; }

  const item = await resolveTransferItem(tx, row);
  if (item.reason) { outcome.reason = item.reason; return outcome; }
  outcome.orderId = item.orderId;
  outcome.itemId = item.itemId;

  const source = await resolveSource(tx, row);
  if (source.reason) { outcome.reason = source.reason; return outcome; }

  const dup = await tx.unsafe(
    `SELECT id FROM internal_transfer_allocations
     WHERE transfer_item_id = $1 AND qty = $2 AND manual = $3
       AND inventory_lot_id IS NOT DISTINCT FROM $4
       AND receiving_invoice_item_id IS NOT DISTINCT FROM $5
       AND receiving_order_id IS NOT DISTINCT FROM $6`,
    [item.itemId, row.qty, row.manual, row.sourceType === "inventory_lot" ? source.id : null,
     row.sourceType === "receiving_invoice_item" ? source.id : null,
     row.sourceType === "receiving_order" ? source.id : null]
  );
  if (dup.length > 0) { outcome.outcome = "existing"; outcome.reason = "same_allocation_present"; return outcome; }

  const state = await tx.unsafe(
    `SELECT ito.status,
            (ito.working_by IS NOT NULL AND ito.working_at >= now() - interval '${WORK_LOCK_MINUTES} minutes') AS locked,
            (ti.qty - COALESCE((SELECT SUM(pkg.qty) FROM internal_transfer_packages pkg WHERE pkg.transfer_item_id = ti.id), 0)
              - COALESCE((SELECT SUM(a.qty) FROM internal_transfer_allocations a WHERE a.transfer_item_id = ti.id), 0))::int AS openQty
     FROM internal_transfer_items ti JOIN internal_transfer_orders ito ON ito.id = ti.transfer_order_id
     WHERE ti.id = $1`,
    [item.itemId]
  );
  if (state.length === 0 || !OPEN_TRANSFER_STATUSES.includes(state[0].status)) {
    outcome.reason = "transfer_order_not_open"; return outcome;
  }
  if (state[0].locked) { outcome.reason = "lock_held"; return outcome; }
  if (state[0].openQty < row.qty) { outcome.reason = "open_qty_exceeded"; return outcome; }

  const availability = await sourceAvailability(tx, row, source);
  if (availability.reason) { outcome.reason = availability.reason; return outcome; }
  if (availability.available < row.qty) { outcome.reason = "insufficient_source_availability"; return outcome; }
  if (row.sourceType === "inventory_lot" && !source.shelfKnown) { outcome.reason = "invalid_lot_shelf"; return outcome; }

  await tx.unsafe(
    `INSERT INTO internal_transfer_allocations (id, transfer_item_id, inventory_lot_id,
                                               receiving_invoice_item_id, receiving_order_id, qty, manual)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [row.allocationId, item.itemId,
     row.sourceType === "inventory_lot" ? source.id : null,
     row.sourceType === "receiving_invoice_item" ? source.id : null,
     row.sourceType === "receiving_order" ? source.id : null,
     row.qty, row.manual]
  );
  if (row.sourceType === "inventory_lot" && row.qty !== 0) {
    await tx.unsafe(
      `INSERT INTO inventory_transactions
         (id, inventory_lot_id, part_no, txn_type, qty_type, qty_delta, date_code, lot_code, coo, cow,
          shelf_code, box_id, reference_type, reference_id, actor_id, txn_reason, txn_at)
       VALUES ($1, $2, $3, 'RESERVE', 'reserved', $4, $5, $6, $7, $8, $9, $10, 'allocation', $11, NULL,
               'wipe restore: reserve (transfer)', now())`,
      [crypto.randomUUID(), source.id, row.lotPartNo ?? row.partNo, row.qty, row.dateCode, row.lotCode,
       row.coo, row.cow, source.shelfKnown ? source.shelfCode : null, row.boxId, row.allocationId]
    );
  }
  outcome.outcome = "restored";
  return outcome;
}

// ---------------------------------------------------------------------------
// restore — inventory_transactions (the wipe clears the whole ledger)
// ---------------------------------------------------------------------------

async function reconcileTransactionRow(tx, row) {
  const outcome = { txnId: row.id, txnType: row.txnType, qtyType: row.qtyType,
                    partNo: row.partNo, outcome: "skipped" };
  const existing = await tx.unsafe(`SELECT id FROM inventory_transactions WHERE id = $1`, [row.id]);
  if (existing.length > 0) { outcome.outcome = "existing"; return outcome; }

  // Rematch the lot FK by id first, then the same natural key the allocation
  // restore uses (the wipe rebuilds lots with NEW ids).
  let lotId = null;
  if (row.lotId != null) {
    const byId = await tx.unsafe(`SELECT id FROM inventory_lots WHERE id = $1`, [row.lotId]);
    if (byId.length > 0) lotId = byId[0].id;
    else {
      const lots = await tx.unsafe(
        `SELECT id FROM inventory_lots
         WHERE part_no = $1
           AND date_code IS NOT DISTINCT FROM $2 AND lot_code IS NOT DISTINCT FROM $3
           AND coo IS NOT DISTINCT FROM $4 AND cow IS NOT DISTINCT FROM $5
           AND shelf_code IS NOT DISTINCT FROM $6 AND box_id IS NOT DISTINCT FROM $7
           AND org_id IS NOT DISTINCT FROM $8 AND sub_inventory_code IS NOT DISTINCT FROM $9
         ORDER BY id`,
        [row.lotPartNo ?? row.partNo, row.lotDateCode, row.lotLotCode, row.lotCoo, row.lotCow,
         row.lotShelfCode, row.lotBoxId, row.lotOrgId, row.lotSubInventoryCode]
      );
      if (lots.length === 1) lotId = lots[0].id;
      else { outcome.reason = lots.length === 0 ? "inventory_lot_not_found" : "ambiguous_inventory_lot"; return outcome; }
    }
  }

  // Rematch the receiving-invoice-item FK the same way.
  let receivingInvoiceItemId = null;
  if (row.receivingInvoiceItemId != null) {
    const byId = await tx.unsafe(`SELECT id FROM receiving_invoice_items WHERE id = $1`, [row.receivingInvoiceItemId]);
    if (byId.length > 0) receivingInvoiceItemId = byId[0].id;
    else {
      const items = await tx.unsafe(
        `SELECT rii.id
         FROM receiving_invoice_items rii
         JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
         JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
         WHERE ro.batch_no = $1 AND ri.invoice_no = $2 AND rii.part_no = $3
           AND rii.po_no IS NOT DISTINCT FROM $4 AND rii.po_line IS NOT DISTINCT FROM $5
           AND rii.ctn_no IS NOT DISTINCT FROM $6
         ORDER BY rii.id`,
        [row.receivingBatchNo ?? "", row.invoiceNo ?? "", row.recvPartNo ?? row.partNo,
         row.poNo, row.poLine, row.ctnNo]
      );
      if (items.length === 1) receivingInvoiceItemId = items[0].id;
      else { outcome.reason = items.length === 0 ? "receiving_item_not_found" : "ambiguous_receiving_item"; return outcome; }
    }
  }

  // Shelves are reference data and survive the wipe, but a stale code must
  // not abort the insert — skip, never guess (same policy as allocations).
  if (row.shelfCode != null) {
    const shelf = await tx.unsafe(`SELECT 1 AS ok FROM shelves WHERE code = $1`, [row.shelfCode]);
    if (shelf.length === 0) { outcome.reason = "unknown_shelf"; return outcome; }
  }

  // The actor user may be gone after upstream re-provisioning — NULL the
  // audit column rather than dropping the ledger row.
  let actorId = row.actorId;
  if (actorId != null) {
    const actor = await tx.unsafe(`SELECT id FROM users WHERE id = $1`, [actorId]);
    if (actor.length === 0) { actorId = null; outcome.note = "actor_missing_nulled"; }
  }

  await tx.unsafe(
    `INSERT INTO inventory_transactions
       (id, inventory_lot_id, part_no, shelf_code, box_id, txn_type, qty_type, qty_delta,
        date_code, lot_code, coo, cow, reference_type, reference_id, receiving_invoice_item_id,
        actor_id, txn_reason, metadata, txn_at, created_date, last_update_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb,
             $19::timestamp, COALESCE($20::timestamp, $19::timestamp), now())`,
    [row.id, lotId, row.partNo, row.shelfCode, row.boxId, row.txnType, row.qtyType, row.qtyDelta,
     row.dateCode, row.lotCode, row.coo, row.cow, row.referenceType, row.referenceId,
     receivingInvoiceItemId, actorId, row.txnReason, row.metadata ?? "{}", row.txnAt, row.createdDate]
  );
  outcome.outcome = "restored";
  outcome.lotId = lotId;
  return outcome;
}

// The allocation restore writes synthetic 'wipe restore: reserve' ledger rows
// so the restored reservations are documented even before the original
// transaction rows are reinserted. Once an original RESERVE row for the same
// allocation exists again, the synthetic duplicate is deleted (count in
// plan mode, actual DELETE in apply mode).
const SYNTHETIC_RESERVE_DUPE_SQL = `
  SELECT count(*)::int AS n FROM inventory_transactions t
  WHERE t.txn_reason LIKE 'wipe restore%' AND t.reference_type = 'allocation'
    AND EXISTS (SELECT 1 FROM inventory_transactions o
                WHERE o.reference_type = 'allocation' AND o.reference_id = t.reference_id
                  AND o.txn_type = 'RESERVE'
                  AND (o.txn_reason IS NULL OR o.txn_reason NOT LIKE 'wipe restore%'))`;

async function countSyntheticReserveDupes(tx) {
  return (await tx.unsafe(SYNTHETIC_RESERVE_DUPE_SQL))[0].n;
}

async function deleteSyntheticReserveDupes(tx) {
  const r = await tx.unsafe(
    `DELETE FROM inventory_transactions t
     WHERE t.txn_reason LIKE 'wipe restore%' AND t.reference_type = 'allocation'
       AND EXISTS (SELECT 1 FROM inventory_transactions o
                   WHERE o.reference_type = 'allocation' AND o.reference_id = t.reference_id
                     AND o.txn_type = 'RESERVE'
                     AND (o.txn_reason IS NULL OR o.txn_reason NOT LIKE 'wipe restore%'))`
  );
  return r.count;
}

// ---------------------------------------------------------------------------
// restore — set-based cache recompute (ALL rows, matching the engines)
// ---------------------------------------------------------------------------

async function cacheMismatchCounts(tx) {
  const lots = await tx.unsafe(
    `SELECT count(*)::int AS n FROM inventory_lots il
     WHERE il.allocated_qty IS DISTINCT FROM (
             COALESCE((SELECT SUM(qty) FROM allocations WHERE inventory_lot_id = il.id), 0)
             + COALESCE((SELECT SUM(qty) FROM internal_transfer_allocations WHERE inventory_lot_id = il.id), 0))
       AND (il.shelf_code IS NULL OR EXISTS (SELECT 1 FROM shelves s WHERE s.code = il.shelf_code))`
  );
  const pickingItems = await tx.unsafe(
    `SELECT count(*)::int AS n FROM picking_items pi
     WHERE pi.allocated_qty IS DISTINCT FROM COALESCE((SELECT SUM(qty) FROM allocations WHERE picking_item_id = pi.id), 0)`
  );
  const transferItems = await tx.unsafe(
    `SELECT count(*)::int AS n FROM internal_transfer_items ti
     WHERE ti.allocated_qty IS DISTINCT FROM COALESCE((SELECT SUM(qty) FROM internal_transfer_allocations WHERE transfer_item_id = ti.id), 0)`
  );
  const pickingOrders = await tx.unsafe(
    `SELECT count(*)::int AS n FROM picking_orders po
     WHERE po.status IN ('pending','picking','allocated') AND po.allocation_status IS DISTINCT FROM (
       CASE WHEN COALESCE((SELECT SUM(pi.allocated_qty) FROM picking_items pi WHERE pi.picking_order_id = po.id AND pi.status <> 'cancelled'), 0)
                 = COALESCE((SELECT SUM(pi.qty) FROM picking_items pi WHERE pi.picking_order_id = po.id AND pi.status <> 'cancelled'), 0)
                 - COALESCE((SELECT SUM(pkg.qty) FROM picking_packages pkg JOIN picking_items pi2 ON pi2.id = pkg.picking_item_id WHERE pi2.picking_order_id = po.id), 0)
            THEN 'allocated'
            WHEN COALESCE((SELECT SUM(pi.allocated_qty) FROM picking_items pi WHERE pi.picking_order_id = po.id AND pi.status <> 'cancelled'), 0) > 0
            THEN 'partial' ELSE 'unallocated' END)`
  );
  const transferOrders = await tx.unsafe(
    `SELECT count(*)::int AS n FROM internal_transfer_orders ito
     WHERE ito.status IN ('pending','allocated','picking') AND ito.allocation_status IS DISTINCT FROM (
       CASE WHEN COALESCE((SELECT SUM(ti.allocated_qty) FROM internal_transfer_items ti WHERE ti.transfer_order_id = ito.id), 0)
                 = COALESCE((SELECT SUM(ti.qty) FROM internal_transfer_items ti WHERE ti.transfer_order_id = ito.id), 0)
                 - COALESCE((SELECT SUM(pkg.qty) FROM internal_transfer_packages pkg JOIN internal_transfer_items ti2 ON ti2.id = pkg.transfer_item_id WHERE ti2.transfer_order_id = ito.id), 0)
            THEN 'allocated'
            WHEN COALESCE((SELECT SUM(ti.allocated_qty) FROM internal_transfer_items ti WHERE ti.transfer_order_id = ito.id), 0) > 0
            THEN 'partial' ELSE 'unallocated' END)`
  );
  return {
    lots: lots[0].n, pickingItems: pickingItems[0].n, transferItems: transferItems[0].n,
    pickingOrders: pickingOrders[0].n, transferOrders: transferOrders[0].n,
  };
}

async function recomputeCaches(tx) {
  await tx.unsafe(
    `UPDATE inventory_lots il
     SET allocated_qty = t.qty, last_update_date = now()
     FROM (SELECT il2.id,
                  (COALESCE((SELECT SUM(qty) FROM allocations WHERE inventory_lot_id = il2.id), 0)
                   + COALESCE((SELECT SUM(qty) FROM internal_transfer_allocations WHERE inventory_lot_id = il2.id), 0))::int AS qty
           FROM inventory_lots il2) t
     WHERE il.id = t.id AND il.allocated_qty IS DISTINCT FROM t.qty
       AND (il.shelf_code IS NULL OR EXISTS (SELECT 1 FROM shelves s WHERE s.code = il.shelf_code))`
  );
  await tx.unsafe(
    `UPDATE picking_items pi
     SET allocated_qty = t.qty, last_update_date = now()
     FROM (SELECT pi2.id, COALESCE((SELECT SUM(qty) FROM allocations WHERE picking_item_id = pi2.id), 0)::int AS qty
           FROM picking_items pi2) t
     WHERE pi.id = t.id AND pi.allocated_qty IS DISTINCT FROM t.qty`
  );
  await tx.unsafe(
    `UPDATE internal_transfer_items ti
     SET allocated_qty = t.qty, last_update_date = now()
     FROM (SELECT ti2.id, COALESCE((SELECT SUM(qty) FROM internal_transfer_allocations WHERE transfer_item_id = ti2.id), 0)::int AS qty
           FROM internal_transfer_items ti2) t
     WHERE ti.id = t.id AND ti.allocated_qty IS DISTINCT FROM t.qty`
  );
  // picking_orders.allocation_status (mirrors refreshAllocationStatus)
  await tx.unsafe(
    `UPDATE picking_orders po
     SET allocation_status = agg.new_status, last_update_date = now()
     FROM (
       SELECT po2.id,
              CASE
                WHEN COALESCE(SUM(pi.allocated_qty), 0) = COALESCE(SUM(pi.qty), 0) - COALESCE(SUM(pkg.qty), 0) THEN 'allocated'
                WHEN COALESCE(SUM(pi.allocated_qty), 0) > 0 THEN 'partial'
                ELSE 'unallocated'
              END AS new_status
       FROM picking_orders po2
       LEFT JOIN picking_items pi ON pi.picking_order_id = po2.id AND pi.status <> 'cancelled'
       LEFT JOIN (SELECT picking_item_id, SUM(qty)::int AS qty FROM picking_packages GROUP BY picking_item_id) pkg
         ON pkg.picking_item_id = pi.id
       WHERE po2.status IN ('pending', 'picking', 'allocated')
       GROUP BY po2.id
     ) agg
     WHERE po.id = agg.id AND po.allocation_status IS DISTINCT FROM agg.new_status`
  );
  // internal_transfer_orders.allocation_status (mirrors the transfer engine)
  await tx.unsafe(
    `UPDATE internal_transfer_orders ito
     SET allocation_status = agg.new_status, last_update_date = now()
     FROM (
       SELECT ito2.id,
              CASE
                WHEN COALESCE(SUM(ti.allocated_qty), 0) = COALESCE(SUM(ti.qty), 0) - COALESCE(SUM(pkg.qty), 0) THEN 'allocated'
                WHEN COALESCE(SUM(ti.allocated_qty), 0) > 0 THEN 'partial'
                ELSE 'unallocated'
              END AS new_status
       FROM internal_transfer_orders ito2
       LEFT JOIN internal_transfer_items ti ON ti.transfer_order_id = ito2.id
       LEFT JOIN (SELECT transfer_item_id, SUM(qty)::int AS qty FROM internal_transfer_packages GROUP BY transfer_item_id) pkg
         ON pkg.transfer_item_id = ti.id
       WHERE ito2.status IN ('pending', 'allocated', 'picking')
       GROUP BY ito2.id
     ) agg
     WHERE ito.id = agg.id AND ito.allocation_status IS DISTINCT FROM agg.new_status`
  );
}

// ---------------------------------------------------------------------------
// restore mode
// ---------------------------------------------------------------------------

function loadSnapshot(args) {
  let file = args.file;
  if (!file) {
    if (!fs.existsSync(args.dir)) throw new Error(`no backup dir: ${args.dir} (run backup first)`);
    const candidates = fs.readdirSync(args.dir)
      .filter((f) => f.startsWith("backup-") && f.endsWith(".json")).sort();
    if (candidates.length === 0) throw new Error(`no backup-*.json in ${args.dir} (run backup first)`);
    file = path.join(args.dir, candidates[candidates.length - 1]);
  }
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  if (doc.kind !== BACKUP_KIND) throw new Error(`${file} is not a ${BACKUP_KIND} document`);
  // v1 snapshots predate the inventory_transactions capture — restore the
  // allocation layer only (transactions default to none).
  if (doc.version !== 1 && doc.version !== SNAPSHOT_VERSION) {
    throw new Error(`${file} has unsupported version ${doc.version}`);
  }
  return { doc, file };
}

function summarizeOutcomes(outcomes) {
  const restored = outcomes.filter((o) => o.outcome === "restored").length;
  const existing = outcomes.filter((o) => o.outcome === "existing").length;
  const skipped = outcomes.filter((o) => o.outcome === "skipped");
  const byReason = {};
  for (const o of skipped) byReason[o.reason ?? "unknown"] = (byReason[o.reason ?? "unknown"] ?? 0) + 1;
  return { restored, existing, skipped, byReason };
}

function printOutcomes(side, outcomes) {
  const { restored, existing, skipped, byReason } = summarizeOutcomes(outcomes);
  console.log(`\n${side}: ${restored} restored, ${existing} already present, ${skipped.length} skipped`);
  if (Object.keys(byReason).length > 0) {
    console.table(Object.entries(byReason).map(([reason, count]) => ({ reason, count })));
  }
  const detail = skipped.slice(0, 20);
  if (detail.length > 0) {
    console.table(detail.map((o) => ({
      orderNo: o.orderNo, partNo: o.partNo, sourceType: o.sourceType, qty: o.qty, reason: o.reason,
    })));
    if (skipped.length > detail.length) console.log(`  ... ${skipped.length - detail.length} more skipped rows`);
  }
}

function printTransactionOutcomes(outcomes) {
  if (!outcomes || outcomes.length === 0) return;
  const restored = outcomes.filter((o) => o.outcome === "restored").length;
  const existing = outcomes.filter((o) => o.outcome === "existing").length;
  const skipped = outcomes.filter((o) => o.outcome === "skipped");
  const byReason = {};
  for (const o of skipped) byReason[o.reason ?? "unknown"] = (byReason[o.reason ?? "unknown"] ?? 0) + 1;
  console.log(`\ntransactions: ${restored} restored, ${existing} already present, ${skipped.length} skipped`);
  if (Object.keys(byReason).length > 0) {
    console.table(Object.entries(byReason).map(([reason, count]) => ({ reason, count })));
  }
  const detail = skipped.slice(0, 20);
  if (detail.length > 0) {
    console.table(detail.map((o) => ({
      txnId: o.txnId, txnType: o.txnType, partNo: o.partNo, reason: o.reason,
    })));
    if (skipped.length > detail.length) console.log(`  ... ${skipped.length - detail.length} more skipped rows`);
  }
}

async function runRestore(db, args) {
  const { doc, file } = loadSnapshot(args);
  const pickingRows = doc.pickingAllocations ?? [];
  const transferRows = doc.transferAllocations ?? [];
  const txnRows = doc.transactions ?? [];
  console.log(`restore from ${file}`);
  console.log(`  snapshot captured at ${doc.capturedAtHkt} (${doc.capturedAt})`);
  console.log(`  rows: ${pickingRows.length} picking + ${transferRows.length} transfer + ${txnRows.length} transactions`);

  // ---- dry-run plan -------------------------------------------------------
  const plan = await db.begin(async (tx) => {
    const outcomes = [];
    for (const row of pickingRows) outcomes.push(await reconcilePickingRow(tx, row));
    for (const row of transferRows) outcomes.push(await reconcileTransferRow(tx, row));
    await recomputeCaches(tx);
    const txnOutcomes = [];
    for (const row of txnRows) txnOutcomes.push(await reconcileTransactionRow(tx, row));
    const syntheticDupes = await countSyntheticReserveDupes(tx);
    const cachePlan = await cacheMismatchCounts(tx);
    // The whole plan phase only reads/validates — roll it back so a dry-run
    // leaves nothing behind and apply re-executes inside a single real tx.
    throw { __plan: true, outcomes, txnOutcomes, syntheticDupes, cachePlan };
  }).catch((err) => {
    if (err && err.__plan) return err;
    throw err;
  });

  console.log(`\nPLAN (dry-run):`);
  printOutcomes("picking allocations", plan.outcomes.filter((o) => o.side === "picking"));
  printOutcomes("transfer allocations", plan.outcomes.filter((o) => o.side === "transfer"));
  printTransactionOutcomes(plan.txnOutcomes);
  console.log(`\nsynthetic reserve rows the transaction restore would remove: ${plan.syntheticDupes}`);
  console.log(`cache recompute would touch: ${plan.cachePlan.lots} lots, ${plan.cachePlan.pickingItems} picking items, ${plan.cachePlan.transferItems} transfer items, ${plan.cachePlan.pickingOrders} picking statuses, ${plan.cachePlan.transferOrders} transfer statuses`);

  if (!args.apply) {
    console.log(`\nDRY-RUN only — add --apply to execute.`);
    return plan;
  }

  // ---- apply --------------------------------------------------------------
  const stamp = hktStamp();
  const rollbackState = await captureState(db);
  const rollbackFile = writeJson(args.dir, `rollback-pre-restore-${stamp.date}-${stamp.time}.json`,
    { kind: ROLLBACK_KIND, version: SNAPSHOT_VERSION, capturedAt: new Date().toISOString(),
      capturedAtHkt: stamp.label, restoredFrom: path.basename(file),
      pickingAllocations: rollbackState.pickingAllocations,
      transferAllocations: rollbackState.transferAllocations,
      transactions: rollbackState.transactions });
  console.log(`\nrollback point written: ${rollbackFile}`);

  const applied = await db.begin(async (tx) => {
    const outcomes = [];
    for (const row of pickingRows) outcomes.push(await reconcilePickingRow(tx, row));
    for (const row of transferRows) outcomes.push(await reconcileTransferRow(tx, row));
    await recomputeCaches(tx);
    const txnOutcomes = [];
    for (const row of txnRows) txnOutcomes.push(await reconcileTransactionRow(tx, row));
    const syntheticRemoved = await deleteSyntheticReserveDupes(tx);
    const cache = await cacheMismatchCounts(tx);
    return { outcomes, txnOutcomes, syntheticRemoved, cache };
  });

  console.log(`\nAPPLIED:`);
  printOutcomes("picking allocations", applied.outcomes.filter((o) => o.side === "picking"));
  printOutcomes("transfer allocations", applied.outcomes.filter((o) => o.side === "transfer"));
  printTransactionOutcomes(applied.txnOutcomes);
  console.log(`\nsynthetic reserve rows removed: ${applied.syntheticRemoved}`);
  console.log(`cache recompute residual mismatches: ${applied.cache.lots} lots, ${applied.cache.pickingItems} picking items, ${applied.cache.transferItems} transfer items, ${applied.cache.pickingOrders} picking statuses, ${applied.cache.transferOrders} transfer statuses`);

  const report = {
    kind: "allocation-wipe-restore-report",
    version: SNAPSHOT_VERSION,
    appliedAt: new Date().toISOString(),
    appliedAtHkt: stamp.label,
    snapshotFile: path.basename(file),
    outcomes: applied.outcomes,
    txnOutcomes: applied.txnOutcomes,
    syntheticRemoved: applied.syntheticRemoved,
    cacheResidual: applied.cache,
  };
  const reportFile = writeJson(args.dir, `restore-report-${stamp.date}-${stamp.time}.json`, report);
  console.log(`report written: ${reportFile}`);
  return applied;
}

// ---------------------------------------------------------------------------
// status mode
// ---------------------------------------------------------------------------

async function runStatus(db, args) {
  const gaps = await db.unsafe(`
    SELECT
      (SELECT count(*) FROM picking_items pi WHERE pi.allocated_qty > 0
         AND NOT EXISTS (SELECT 1 FROM allocations a WHERE a.picking_item_id = pi.id)) AS picking_items_unbacked,
      (SELECT COALESCE(SUM(allocated_qty), 0) FROM picking_items pi WHERE pi.allocated_qty > 0
         AND NOT EXISTS (SELECT 1 FROM allocations a WHERE a.picking_item_id = pi.id)) AS picking_unbacked_qty,
      (SELECT count(*) FROM internal_transfer_items ti WHERE ti.allocated_qty > 0
         AND NOT EXISTS (SELECT 1 FROM internal_transfer_allocations a WHERE a.transfer_item_id = ti.id)) AS transfer_items_unbacked,
      (SELECT count(*) FROM allocations) AS picking_allocations,
      (SELECT count(*) FROM internal_transfer_allocations) AS transfer_allocations,
      (SELECT count(*) FROM inventory_transactions) AS transactions`);
  console.log(`database: ${connectionLabel(process.env.DATABASE_URL ?? "")}`);
  console.table(gaps);
  const mismatch = await db.begin(async (tx) => cacheMismatchCounts(tx));
  console.log(`allocated_qty / allocation_status cache mismatches:`);
  console.table([mismatch]);
  if (fs.existsSync(args.dir)) {
    const latest = fs.readdirSync(args.dir).filter((f) => f.startsWith("backup-")).sort().pop();
    if (latest) {
      const doc = JSON.parse(fs.readFileSync(path.join(args.dir, latest), "utf8"));
      console.log(`latest snapshot: ${latest} — captured ${doc.capturedAtHkt}, ${doc.pickingAllocations.length} picking + ${doc.transferAllocations.length} transfer rows, ${doc.transactions?.length ?? 0} transactions`);
    } else {
      console.log(`no snapshot files in ${args.dir}`);
    }
  } else {
    console.log(`no backup dir ${args.dir} yet`);
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is required");
    process.exit(1);
  }
  const db = postgres(process.env.DATABASE_URL, { max: 2, prepare: false });
  try {
    if (args.mode === "backup") await runBackup(db, args);
    else if (args.mode === "restore") await runRestore(db, args);
    else await runStatus(db, args);
  } finally {
    await db.end();
  }
}

const invokedDirectly = (() => {
  if (!process.argv[1]) return false;
  try {
    // realpath both sides — tmp dirs (/tmp → /private/tmp) would otherwise
    // mismatch and skip main().
    return fs.realpathSync(fileURLToPath(import.meta.url))
        === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
})();
if (invokedDirectly) {
  await main();
}
