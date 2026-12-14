import { boolean, index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { now } from "../now.js";

// Allocation history archive (owner decision 2026-12-13, plan A): the
// allocations table physically deletes rows on release / steal / recompute
// wipe, so the RESERVE ledger's reference to the allocation id breaks and the
// admin picking detail loses the released/picked allocation lines entirely
// (example: HK order 01M9A34DJP8NBMGNBX2PWQGSZ6 — allocations 0 rows, detail
// table empty). Every removal site now archives the removed (or shrunk-away)
// portion here inside the same transaction, denormalizing the display fields
// (part/shelf/lot/date-code/COO/COW) from the lot / receiving item snapshot so
// the row stays readable even after the source rows are later purged.
//
// No FKs on purpose — history must survive the deletion of the referenced
// rows. `id` is a fresh UUID (not the allocation id; gen_random_uuid() v4 in
// the archive SQL, v7 elsewhere is not required for an append-only log);
// `allocation_id` keeps the original row's id for tracing.
export const allocationHistory = pgTable(
  "allocation_history",
  {
    id: text("id").primaryKey(),
    /** The archived allocation row's original id. */
    allocationId: text("allocation_id").notNull(),
    pickingOrderId: text("picking_order_id").notNull(),
    pickingItemId: text("picking_item_id").notNull(),
    /** Archived qty — the full row qty on deletes, the shrunk-away portion on
     *  partial qty reductions (the surviving row keeps its remainder live). */
    qty: integer("qty").notNull(),
    manual: boolean("manual").notNull().default(false),
    inventoryLotId: text("inventory_lot_id"),
    receivingInvoiceItemId: text("receiving_invoice_item_id"),
    receivingOrderId: text("receiving_order_id"),
    internalTransferItemId: text("internal_transfer_item_id"),
    // Denormalized display snapshot (taken at archive time).
    partNo: text("part_no"),
    shelfCode: text("shelf_code"),
    lotCode: text("lot_code"),
    dateCode: text("date_code"),
    coo: text("coo"),
    cow: text("cow"),
    /** Why the allocation left: released | picked | stolen | reallocated |
     *  auto-released | wipe. */
    reason: text("reason").notNull(),
    actorId: text("actor_id"),
    archivedAt: timestamp("archived_at", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    itemIdx: index("idx_allocation_history_picking_item").on(t.pickingItemId),
    orderIdx: index("idx_allocation_history_picking_order").on(t.pickingOrderId),
  })
);
