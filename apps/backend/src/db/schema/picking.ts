import { sql } from "drizzle-orm";
import { pgTable, text, varchar, integer, bigint, boolean, real, timestamp, index, uniqueIndex, foreignKey, jsonb, check } from "drizzle-orm/pg-core";
import { now } from "../now.js";
import { users, subInventories } from "./master.js";
import { shelfBoxes } from "./inventory.js";
import { receivingInvoiceItems } from "./receiving.js";

export const pickingOrders = pgTable(
  "picking_orders",
  {
    id: text("id").primaryKey(),
    orderNo: text("order_no").notNull(), // 订单/发票/TN 号 — 不唯一；上游 DB 复制同步/dedup key 是 caller-supplied id
    deliveryDate: timestamp("delivery_date", { mode: "date" }),
    poNo: text("po_no"),
    shipTo: text("ship_to"), // 收货方 / 出货目的描述（含目的国家，非结构化地址全文）
    customerCode: text("customer_code"), // 出货客户 — opaque upstream customer text (by convention a customer_accounts.party_name), no FK
    // 出货位置配对（nullable — allocation 只在订单带配对时按位置匹配）
    orgId: integer("org_id"), // 出货办公室, 2: HK
    subInventoryCode: text("sub_inventory_code"), // 从哪一个子库存出货
    prioritySeq: integer("priority_seq").notNull().default(0), // allocation/list order — lower first, admin-reorderable
    commodityInspection: text('commodity_inspection'),
    pickingOrderType: varchar("picking_order_type", { length: 64 }),
    remark: text("remark"),
    // Page-driven work lock: a PDA with this order open keeps its allocations
    // from being wiped by allocateAll. Expires 10 min after working_at.
    workingBy: text("working_by").references(() => users.id),
    workingAt: timestamp("working_at", { mode: "date" }),
    // Optional assignee (username, no FK — survives DocPal re-provisioning):
    // NULL = visible to everyone; set = only that user sees it on PDA.
    assignee: text("assignee"),
    issueReason: text("issue_reason"),
    issueQty: integer("issue_qty"),
    issuePackSize: integer("issue_pack_size"),
    issueNote: text("issue_note"),
    issueRemark: text("issue_remark"),
    issueReportedAt: timestamp("issue_reported_at", { mode: "date" }),
    issueReportedBy: text("issue_reported_by").references(() => users.id),
    status: text("status").notNull().default("pending"), // pending | allocated | skip | picking | issue | picking_finished | shipped
    // Allocation coverage of the order's open items, maintained by allocateAll:
    // unallocated | partial | allocated (Σ allocated_qty vs Σ open qty).
    allocationStatus: text("allocation_status").notNull().default("unallocated"),
    shippedAt: timestamp("shipped_at", { mode: "date" }),
    shippedBy: text("shipped_by").references(() => users.id),
    // Labeling stage (待贴标签, spec 2026-10-28-picking-labeling-step-design.md):
    // set at picking finish when the labeling step is on and the order matches
    // a label print rule; cleared by labeling finish / admin status override.
    labelingPending: boolean("labeling_pending").notNull().default(false),
    labelingDoneAt: timestamp("labeling_done_at", { mode: "date" }),
    labelingDoneBy: text("labeling_done_by"),
    // Label printing stage (打印标签, spec 2026-11-02-label-printing-step-design.md):
    // set at picking finish when the label-printing step is on and the order
    // matches an internal label print rule; cleared by label-printing finish /
    // admin status override. Runs before the labeling stage.
    labelPrintingPending: boolean("label_printing_pending").notNull().default(false),
    labelPrintingDoneAt: timestamp("label_printing_done_at", { mode: "date" }),
    labelPrintingDoneBy: text("label_printing_done_by"),
    // Standalone label-check stage (檢查, spec
    // 2026-12-01-label-check-step-design.md): set at 貼標 finish when the
    // label-check step is on and the order has printed inner labels; cleared
    // by the last verifyLabelApply / admin status override. With the step off
    // the pairing verify happens inside 貼標 (2026-11-28) and this stays false.
    labelCheckPending: boolean("label_check_pending").notNull().default(false),
    // Pack completion (operator feedback 2026-11-21): all units packed is only
    // READY — the operator confirms on the pack page; confirmed stamps here.
    // Correcting a scan after confirmation (remove) re-opens the order.
    packConfirmedAt: timestamp("pack_confirmed_at", { mode: "date" }),
    packConfirmedBy: text("pack_confirmed_by"),
    // Packaging stage (打包, spec 2026-11-10-packaging-shipping-steps-design.md):
    // confirmed per order once every picked package has a shipping_box_id and
    // rescanned_qty >= qty (pack completion, spec 2026-11-20-pack-at-verify).
    // packaged_at IS the packaged truth (status stays 'picking_finished'
    // until shipped); packed_box_count is recomputed server-side at confirm;
    // packed_pallet_count
    // non-NULL = pallet mode (boxes still counted). Weights in kg, ≤3 dp like
    // shipping_boxes gross_weight (dropped in phase 2). No status-column changes.
    // Box/cart input modes (spec 2026-11-16-packaging-box-cart-modes-design.md):
    // packed_input_box_count = operator-entered 打包記錄 box count (box mode) or
    // Σ cart box counts (cart mode); packed_carts = cart-mode array
    // [{boxCount, weight}] (array order = cart number). packed_box_count keeps
    // being the server-recomputed AUTO scan count — the input never overrides it.
    packagedAt: timestamp("packaged_at", { mode: "date" }),
    packagedBy: text("packaged_by").references(() => users.id),
    packedWeight: real("packed_weight"),
    packedBoxCount: integer("packed_box_count"),
    packedPalletCount: integer("packed_pallet_count"),
    packedInputBoxCount: integer("packed_input_box_count"),
    packedCarts: jsonb("packed_carts"),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    statusIdx: index("idx_picking_orders_status").on(t.status),
    subInvFk: foreignKey({ name: "picking_orders_sub_inv_fk", columns: [t.orgId, t.subInventoryCode], foreignColumns: [subInventories.orgId, subInventories.secondaryInventoryName] }),
  })
);

// Per-step assignee side table for the labeling / label-printing / pack /
// packaging queues (CR-048, plan 2026-11-06-uat-open-items.md; packaging per
// spec 2026-11-10-packaging-shipping-steps-design.md; pack per spec
// 2026-11-20-pack-at-verify-design.md): picking_orders is upstream-synced,
// so these queue steps can't get a column — their assignee lives here, keyed
// by (order, step). Absent row = unassigned = visible to everyone (same
// convention as the queue assignees). The picking step keeps using
// picking_orders.assignee.
export const pickingTasks = pgTable(
  "picking_tasks",
  {
    id: text("id").primaryKey(),
    pickingOrderId: text("picking_order_id").notNull().references(() => pickingOrders.id, { onDelete: "cascade" }),
    step: text("step").notNull(), // labeling | label-printing | pack | packaging
    assignee: text("assignee"), // optional assignee username, no FK — NULL = visible to everyone
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    orderStepUq: uniqueIndex("idx_picking_tasks_order_step").on(t.pickingOrderId, t.step),
    stepCheck: check("chk_picking_tasks_step", sql`step IN ('labeling', 'label-printing', 'pack', 'packaging')`),
  })
);

export const pickingItems = pgTable(
  "picking_items",
  {
    id: text("id").primaryKey(),
    pickingOrderId: text("picking_order_id").notNull().references(() => pickingOrders.id, { onDelete: "cascade" }),
    partNo: text("part_no").notNull(), // plain text (no FK — parts.part_no is not unique)
    qty: integer("qty").notNull(), // 需求数量（要出货）
    pickedQty: integer("picked_qty").notNull().default(0), // 已扫描装数量
    allocatedQty: integer("allocated_qty").notNull().default(0), // 已预留 Reserved
    // 上游 Oracle 订单行标识（ingest 透传，可空 — 上游缺失时以 part_no reconcile）
    lineId: bigint("line_id", { mode: "number" }),
    lineNumber: integer("line_number"),
    shipmentNumber: integer("shipment_number"),
    // 客戶料號 — the VMI sheet's "Customer Item" cell (spec
    // 2026-11-09-vmi-picking-excel-upload-design.md). Nullable: only VMI
    // uploads populate it; legacy rows keep the additional_data.customerItem
    // passthrough (the export COALESCEs column → passthrough). Already
    // present on the live DBs (HK/SZ/SH + local dev) — added by hand ahead of
    // the repo, so migration 0095 uses an idempotent ADD (pattern of 0006/
    // 0092). Name/casing follows the live column and the existing
    // cust_part_no usage in custRefs.ts / custPartRefs.ts.
    custPartNo: varchar("cust_part_no"),
    // Customer PO number (owner request 2026-12-21: the picked-scan excel's
    // customer_po_no column). Present on the live DBs (HK/SZ/SH) + local dev
    // — added by hand ahead of the repo, so migration 0110 uses an idempotent
    // ADD (pattern of 0095). All-null today (populated by upstream/VMI later);
    // the excel still emits the column with blank values.
    custPoNumber: varchar("cust_po_number"),
    status: text("status").notNull().default("pending"), // pending | picked — backend-maintained from picked_qty vs qty
    additionalData: jsonb("additional_data"), // 上游额外字段透传（无固定结构）
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    orderIdx: index("idx_picking_items_order").on(t.pickingOrderId),
    partIdx: index("idx_picking_items_part").on(t.partNo),
  })
);

export const shippingBoxes = pgTable(
  "shipping_boxes",
  {
    id: text("id").primaryKey(), // server-generated BOX-S-<YYYYMMDD>-<seq>
    // Informational "created for" order only — a box may hold packages from
    // any open picking order (cross-order packing).
    pickingOrderId: text("picking_order_id").references(() => pickingOrders.id),
    // No open/close status (pack-at-verify, spec 2026-11-20): a box is "a
    // carton with contents" until shipped. Corrections move packages; empty
    // unshipped boxes are deletable. Phase 2 (2026-11-21) dropped the inert
    // size/weight/destination/source-shelf-box/assignee columns.
    // Per-box shipping: stamped by shipShippingBox (admin).
    shippedAt: timestamp("shipped_at", { mode: "date" }),
    shippedBy: text("shipped_by").references(() => users.id),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    orderIdx: index("idx_shipping_boxes_order").on(t.pickingOrderId),
  })
);

export const pickingPackages = pgTable(
  "picking_packages",
  {
    id: text("id").primaryKey(),
    // NULL for aggregate order-level reel scans (2026-11-19 aggregate scan
    // record spec): one scan = one row regardless of item boundaries; item
    // fulfillment is derived FIFO from picking_part_no at read/finish time.
    // Legacy rows keep the item binding.
    pickingItemId: text("picking_item_id").references(() => pickingItems.id, { onDelete: "cascade" }),
    // NOT NULL — the part actually scanned; drives part-level room checks,
    // finish checks and the derived item consumption mapping.
    pickingPartNo: text("picking_part_no").notNull(),
    pickingOrderId: text("picking_order_id").notNull().references(() => pickingOrders.id, { onDelete: "cascade" }),
    sourceType: text("source_type").notNull(), // receiving_invoice_item | inventory_lot
    sourceId: text("source_id").notNull(),
    // For sourceType 'receiving_order' portions: the exact receiving_invoice_item
    // (carton line) this portion was FIFO-consumed from. NULL for legacy rows
    // and other source types — the package reversal restores picked_qty on
    // this line exactly instead of guessing FIFO by picked_qty DESC (the
    // guessed distribution drifted carton picked_qty under scan/remove churn).
    receivingInvoiceItemId: text("receiving_invoice_item_id").references(() => receivingInvoiceItems.id),
    qty: integer("qty").notNull(),
    shippingBoxId: text("shipping_box_id").references(() => shippingBoxes.id),
    dateCode: text("date_code"),
    lotCode: text("lot_code"),
    coo: text("coo"),
    cow: text("cow"),
    // Raw scan string of the physical label this package (portion) came from;
    // NULL for legacy rows and camera/OCR scans — those keep qty matching.
    labelBarcode: text("label_barcode"),
    // Scanned part identity (2026-10-05 scan-truth): the label's
    // itemId / wclItemNo groups as scanned, verbatim. NULL for legacy rows and
    // paths without a parsed label — consumers fall back to the picking item's
    // part (pack detail + aggregate matcher).
    scannedPartNo: text("scanned_part_no"),
    scannedWclItemNo: text("scanned_wcl_item_no"),
    // Pick-time scanned batch fields (2026-10-14): the label's parsed
    // lot/coo/cow as scanned, verbatim, and the date code canonicalized to
    // YYWW (it arrives in the label format and is converted at this in
    // boundary, spec 2026-10-22). Verify/measuring re-scans compare against
    // THESE (falling back to the source snapshot for legacy NULL rows) so
    // matching is anchored to the physical label, not upstream stock data.
    scannedDateCode: text("scanned_date_code"),
    scannedLotCode: text("scanned_lot_code"),
    scannedCoo: text("scanned_coo"),
    scannedCow: text("scanned_cow"),
    // The label's own drawing code as scanned (2026-11-19 scan-truth: NCC's
    // itemId is the numeric drawing code). NULL for legacy rows and labels
    // without a drawing code — consumers fall back to the lot join.
    scannedDrawingNo: text("scanned_drawing_no"),
    // Composite reel-label identity (2026-12 KOA duplicate-scan fix):
    // "part|LOT|SERIAL|qty" (buildReelIdentity) — the duplicate guard matches
    // on this instead of the whole raw string, so the same label scanned
    // through different symbologies/noisy raws is still caught. NULL for
    // legacy rows and scans without a full decoded identity — those fall
    // back to the label_barcode raw comparison. Every portion row of one
    // scan carries the same scan-level identity (the scan's qty, not the
    // portion's).
    reelIdentity: text("reel_identity"),
    verified: boolean("verified").notNull().default(false),
    verifyVerified: boolean("verify_verified").notNull().default(false), // verify-step re-scan flag
    // Aggregate re-scan truth (2026-10-03): credited qty from verify scans —
    // completion when rescanned_qty >= qty; mode-agnostic (both flags ride along).
    rescannedQty: integer("rescanned_qty").notNull().default(0),
    // Item/item-box label verification (2026-10-30 label-aware verify):
    // stamped when the package's printed label is scanned.
    labelVerified: boolean("label_verified").notNull().default(false),
    labelVerifiedAt: timestamp("label_verified_at", { mode: "date" }),
    labelVerifiedBy: text("label_verified_by"),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    itemIdx: index("idx_picking_packages_item").on(t.pickingItemId),
    orderIdx: index("idx_picking_packages_order").on(t.pickingOrderId),
    boxIdx: index("idx_picking_packages_box").on(t.shippingBoxId),
    orderPartIdx: index("idx_picking_packages_order_part").on(t.pickingOrderId, t.pickingPartNo),
  })
);

// Pack scan record (operator feedback 2026-11-21): one row per credited scan
// portion — the pack page lists these per box (summary on top, one row per
// scan below), moves/removes operate on them. The raw carries the pack-time
// batch fields (they may differ from the pick-time anchor) and the unique
// (order, raw) pair is the duplicate-scan guard.
export const packScans = pgTable(
  "pack_scans",
  {
    id: text("id").primaryKey(),
    pickingOrderId: text("picking_order_id").notNull().references(() => pickingOrders.id, { onDelete: "cascade" }),
    pickingPackageId: text("picking_package_id").notNull().references(() => pickingPackages.id, { onDelete: "cascade" }),
    // Nullable: a scan moved "out of a box" (package-level correction) has no
    // box; deletion is the other way out.
    shippingBoxId: text("shipping_box_id").references(() => shippingBoxes.id),
    raw: text("raw").notNull(),
    partNo: text("part_no").notNull(),
    wclItemNo: text("wcl_item_no"),
    dateCode: text("date_code"),
    lotCode: text("lot_code"),
    coo: text("coo"),
    cow: text("cow"),
    // The label's decoded supplier serial (owner rule 2026-12-13): raw dedup
    // applies only to serial-bearing scans — the pack_scans dup guard and
    // the (order, package, raw) unique index are both serial-conditional.
    serialNo: text("serial_no"),
    qty: integer("qty").notNull(),
    actorId: text("actor_id"),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    orderIdx: index("idx_pack_scans_order").on(t.pickingOrderId),
    boxIdx: index("idx_pack_scans_box").on(t.shippingBoxId),
    // One physical scan can credit SEVERAL packages (FIFO split) — one row
    // per credited portion, all carrying the same raw. The order-level "one
    // barcode credits once" rule lives in scanPack's dup guard; this index
    // only backs the per-package half of it (same label can't credit the
    // same package twice). Owner rule (2026-12-13): serial-bearing scans
    // only — serial-less labels (OKAYA) share byte-identical raws across
    // different reels and are exempt (remaining-qty cap protects).
    orderRawUq: uniqueIndex("idx_pack_scans_order_raw")
      .on(t.pickingOrderId, t.pickingPackageId, t.raw)
      .where(sql`${t.serialNo} IS NOT NULL`),
  })
);

// 保留兼容，装箱真相以 picking_packages 为准
export const shippingBoxItems = pgTable(
  "shipping_box_items",
  {
    id: text("id").primaryKey(),
    shippingBoxId: text("shipping_box_id").notNull().references(() => shippingBoxes.id, { onDelete: "cascade" }),
    pickingItemId: text("picking_item_id").references(() => pickingItems.id),
    partNo: text("part_no").notNull(), // plain text (no FK — parts.part_no is not unique)
    qty: integer("qty").notNull(),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    boxIdx: index("idx_shipping_box_items_box").on(t.shippingBoxId),
  })
);

// Per-box packaging entries (spec 2026-11-23-packaging-per-box-entries):
// per-box mode at the packaging confirm — every physical box gets its
// size (box_size_list code or free text), net weight (suggested from
// net_weight_formula, editable), gross weight and COO (pre-filled from
// the box's packages, editable). Re-confirm replaces the order's rows
// (delete + insert in the confirm tx) — snapshot semantics like the
// packed_weight/count overwrite. Only some warehouses enable this via
// flow config steps.packaging.boxEntries.
export const packagingBoxEntries = pgTable(
  "packaging_box_entries",
  {
    id: text("id").primaryKey(),
    pickingOrderId: text("picking_order_id").notNull().references(() => pickingOrders.id, { onDelete: "cascade" }),
    boxId: text("box_id").notNull().references(() => shippingBoxes.id),
    boxSize: text("box_size").notNull(), // dropdown code (box_size_list.code) or free text
    netWeight: real("net_weight").notNull(), // kg
    grossWeight: real("gross_weight").notNull(), // kg — Σ becomes packed_weight
    coo: text("coo"),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    orderBoxUq: uniqueIndex("uq_packaging_box_entries_order_box").on(t.pickingOrderId, t.boxId),
    boxIdx: index("idx_packaging_box_entries_box").on(t.boxId),
  })
);
