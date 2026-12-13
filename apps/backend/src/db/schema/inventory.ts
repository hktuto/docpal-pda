import { sql } from "drizzle-orm";
import { pgTable, text, integer, boolean, timestamp, date, jsonb, index, uniqueIndex, foreignKey, check } from "drizzle-orm/pg-core";
import { now } from "../now.js";
import { shelves, subInventories, users } from "./master.js";
import { receivingInvoiceItems, receivingOrders } from "./receiving.js";
import { internalTransferOrders } from "./internal-transfer.js";

export const inventoryLots = pgTable(
  "inventory_lots",
  {
    id: text("id").primaryKey(),
    partNo: text("part_no").notNull(), // plain text (no FK — parts.part_no is not unique)
    wclItemNo: text("wcl_item_no"),
    dateCode: text("date_code"),
    lotCode: text("lot_code"), // lot_no
    coo: text("coo"),
    cow: text("cow"),
    drawingNo: text("drawing_no"),
    shelfCode: text("shelf_code").references(() => shelves.code),
    boxId: text("box_id"),
    // Dock stock is ledger-based (RECEIVE_TO_DOCK rows, qty_type 'dock'),
    // not a lot on a virtual shelf — shelf_code stays NULL until put-away.
    // 库存位置配对（put-away 时从 shelf box 盖章）— 与 org_id 一起识别库存分区
    orgId: integer("org_id"), // 批次所属办公室, 2: HK
    subInventoryCode: text("sub_inventory_code"), // 批次所属子库存
    totalQty: integer("total_qty").notNull().default(0),
    allocatedQty: integer("allocated_qty").notNull().default(0), // 已预留数量
    availableQty: integer("available_qty").generatedAlwaysAs(sql`total_qty - allocated_qty`),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    // Uniqueness only applies once a lot has a location — dock/expected rows
    // (both NULL) are exempt so duplicates there don't collide.
    uniqueLot: uniqueIndex("inventory_lots_unique_lot")
      .on(t.partNo, t.dateCode, t.coo, t.cow, t.shelfCode, t.boxId, t.orgId, t.subInventoryCode)
      .where(sql`shelf_code IS NOT NULL OR box_id IS NOT NULL`),
    partIdx: index("idx_inventory_lots_part").on(t.partNo),
    availIdx: index("idx_inventory_lots_available").on(t.partNo, t.availableQty),
    locationIdx: index("idx_inventory_lots_location").on(t.shelfCode, t.boxId),
    subInvFk: foreignKey({ name: "inventory_lots_sub_inv_fk", columns: [t.orgId, t.subInventoryCode], foreignColumns: [subInventories.orgId, subInventories.secondaryInventoryName] }),
  })
);

export const inventoryLotSources = pgTable(
  "inventory_lot_sources",
  {
    id: text("id").primaryKey(),
    inventoryLotId: text("inventory_lot_id").notNull().references(() => inventoryLots.id, { onDelete: "cascade" }),
    receivingInvoiceItemId: text("receiving_invoice_item_id").notNull().references(() => receivingInvoiceItems.id, { onDelete: "cascade" }),
    qty: integer("qty").notNull(),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    lotItemUq: uniqueIndex("inventory_lot_sources_unique").on(t.inventoryLotId, t.receivingInvoiceItemId),
    itemIdx: index("idx_inventory_lot_sources_receiving_item").on(t.receivingInvoiceItemId),
    lotIdx: index("idx_inventory_lot_sources_lot").on(t.inventoryLotId),
  })
);

export const shelfBoxes = pgTable(
  "shelf_boxes",
  {
    id: text("id").primaryKey(), // server-generated BOX-H-<YYYYMMDD>-<seq>
    shelfCode: text("shelf_code").references(() => shelves.code),
    // Stock location pair for the box's contents — put-away stamps lots with
    // the BOX's pair (moved from shelves 2026-07-23); defaults to the
    // receiving order's pair at creation.
    orgId: integer("org_id"), // 库存所属办公室, 2: HK
    subInventoryCode: text("sub_inventory_code"), // 库存所属子库存
    status: text("status").notNull().default("open"), // open | closed | verified
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    shelfIdx: index("idx_shelf_boxes_shelf").on(t.shelfCode),
    subInvFk: foreignKey({ name: "shelf_boxes_sub_inv_fk", columns: [t.orgId, t.subInventoryCode], foreignColumns: [subInventories.orgId, subInventories.secondaryInventoryName] }),
  })
);

export const shelfBoxItems = pgTable(
  "shelf_box_items",
  {
    id: text("id").primaryKey(),
    shelfBoxId: text("shelf_box_id").notNull().references(() => shelfBoxes.id, { onDelete: "cascade" }),
    receivingInvoiceItemId: text("receiving_invoice_item_id").references(() => receivingInvoiceItems.id),
    partNo: text("part_no").notNull(), // plain text (no FK — parts.part_no is not unique)
    wclItemNo: text("wcl_item_no"),
    qty: integer("qty").notNull(),
    // supplier-label serial (e.g. iC-Haus LTS) — fallback dedup key per part
    // per receiving order when the scan carried no raw (409
    // label_already_scanned on a repeat of the same part's serial)
    serialNo: text("serial_no"),
    // Full scanned QR string (first split portion of one label only) — the
    // primary put-away dedup key per order, mirroring receiving_scan_labels
    // (raw-keyed since migration 0060; serial alone false-rejects KOA reels
    // that share segment-6 S-keys across lots).
    raw: text("raw"),
    verified: boolean("verified").default(false),
    verifiedAt: timestamp("verified_at", { mode: "date" }),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    boxIdx: index("idx_shelf_box_items_box").on(t.shelfBoxId),
    // Raw = full label string, globally one row (only the first split
    // portion of a label carries it). NULL raw rows (serial-only / manual
    // scans) are never deduped here — pre-check only, as before.
    // Owner rule (2026-12-13): raw dedup applies ONLY to scans that decoded
    // a serial (OKAYA serial-less labels share byte-identical raws across
    // different reels); the remaining-qty cap is the over-receipt protection.
    rawUq: uniqueIndex("idx_shelf_box_items_raw")
      .on(t.raw)
      .where(sql`${t.raw} IS NOT NULL AND ${t.serialNo} IS NOT NULL`),
  })
);

// Daily goods-verify tasks (concept 7, redesigned 2026-10-17): generated at
// day end from inventory_transactions — one task per SHELF with net on-hand
// movement that day. The `movements` jsonb carries the per-part summary:
// [{ partNo, wclItemNo, description, qtyChange, currentTotal }]. Only parts
// with a non-zero net delta are included. Verify is a pure confirmation
// (no countedQty, no adjustment). Idempotent via (task_date, shelf_code).
export const goodsVerifyTasks = pgTable(
  "goods_verify_tasks",
  {
    id: text("id").primaryKey(),
    taskDate: date("task_date", { mode: "date" }).notNull(), // the day being counted
    inventoryLotId: text("inventory_lot_id"), // legacy, nullable after redesign
    shelfCode: text("shelf_code").references(() => shelves.code).notNull(),
    boxId: text("box_id"), // legacy, nullable after redesign
    partNo: text("part_no"), // legacy, nullable after redesign
    expectedQty: integer("expected_qty"), // legacy, nullable after redesign
    // Per-part movement summary: [{ partNo, wclItemNo, description, qtyChange, currentTotal }]
    movements: jsonb("movements"),
    status: text("status").notNull().default("pending"), // pending | verified | skipped
    verifiedBy: text("verified_by").references(() => users.id),
    verifiedAt: timestamp("verified_at", { mode: "date" }),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    shelfDayUq: uniqueIndex("goods_verify_tasks_shelf_day_unique").on(t.taskDate, t.shelfCode),
    statusIdx: index("idx_goods_verify_tasks_status").on(t.status),
  })
);

// Per-line blind-count submissions in "count" mode (spec
// 2026-11-18-goods-verify-count-mode-design.md): the operator saves the qty
// they found on the shelf per moved part; the admin compares these against
// live shelf totals. Unique (task_id, part_no) — re-counts overwrite.
export const goodsVerifyTaskCounts = pgTable(
  "goods_verify_task_counts",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull().references(() => goodsVerifyTasks.id),
    partNo: text("part_no").notNull(), // must exist in the task's movements jsonb
    countedQty: integer("counted_qty").notNull(), // physical count (>= 0)
    countedBy: text("counted_by").references(() => users.id),
    countedAt: timestamp("counted_at", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    taskPartUq: uniqueIndex("goods_verify_task_counts_task_part_unique").on(t.taskId, t.partNo),
    taskIdx: index("idx_goods_verify_task_counts_task").on(t.taskId),
    qtyCheck: check("chk_goods_verify_task_counts_qty", sql`counted_qty >= 0`),
  })
);

// Put-away tasks (spec 2026-08-10-put-away-tasks-design.md): one task per
// receiving order, auto-created on arrival when FLOW_CONFIG
// steps.put-away.autoCreateTasks is on; completed by the auto-clear in
// putaway.ts. The pair is derived from the order's items (uniform pair;
// NULL when mixed — suggestion query convenience). No assignee/lock columns
// in v1 (mirrors verify_tasks).
// Also the move-to-stock target for finished internal transfer orders with no
// delegated picking order (spec 2026-09-28-internal-transfer-order-design.md):
// exactly one of receiving_order_id / internal_transfer_order_id is set.
export const putAwayTasks = pgTable(
  "put_away_tasks",
  {
    id: text("id").primaryKey(),
    receivingOrderId: text("receiving_order_id").references(() => receivingOrders.id, { onDelete: "cascade" }),
    internalTransferOrderId: text("internal_transfer_order_id").references(() => internalTransferOrders.id, { onDelete: "cascade" }),
    orgId: integer("org_id"), // 收货/移入办公室, 2: HK
    subInventoryCode: text("sub_inventory_code"), // 收货/移入子库存
    status: text("status").notNull().default("pending"), // pending | completed
    assignee: text("assignee"), // optional assignee username — NULL = visible to everyone
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    sourceCheck: check(
      "chk_put_away_tasks_source",
      sql`num_nonnulls(receiving_order_id, internal_transfer_order_id) = 1`
    ),
    receivingOrderUq: uniqueIndex("idx_put_away_tasks_receiving_order").on(t.receivingOrderId),
    transferOrderUq: uniqueIndex("idx_put_away_tasks_transfer_order").on(t.internalTransferOrderId),
    statusIdx: index("idx_put_away_tasks_status").on(t.status),
  })
);
