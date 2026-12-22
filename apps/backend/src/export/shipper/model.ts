// Shipper document model (spec
// docs/superpowers/specs/2026-09-21-admin-excel-export-renderer-separation-design.md):
// the semantic structure of the shipper document — what it says, not where
// it lands. Data assembly (data.ts) builds this; renderers (render/*.ts)
// decide row geometry.

export interface ShipperDocument {
  mode: "live" | "finished";
  head: {
    orderId: string; // receiving_orders.id — QR order-link payload
    batchNo: string;
    supplierCode: string | null;
    supplierName: string | null;
    deliveryDate: string; // yyyy-mm-dd or ""
    totalCtn: number | null;
    /** org_id of the order's FIRST receiving_invoice (owner 2026-12-23) +
     *  its org_info.office_code (null when absent) — the header prints
     *  `[orgId]. [office_code]` beside the order-link QR. */
    orgId: number | null;
    orgCode: string | null;
  };
  slotCount: number; // widest group's slot count (0 = no allocations)
  groups: ShipperGroup[];
}

export interface ShipperGroup {
  partKey: string; // COALESCE(wcl_item_no, part_no)
  // one per carton; raw components, the renderer picks/joins the first cell
  blockItems: {
    invoiceNo: string | null;
    drawingNo: string | null;
    ctnNo: string | null;
    qty: number;
    /** `[brand]-[sub_inventory]` tag for the row-end column (owner
     *  feedback 2026-12-23; sub-inventory from the receivingSubInventoryRules
     *  flow config on the item's org_id + po_no); empty when neither
     *  resolves. */
    brandOrg: string;
    slots: ShipperSlot[]; // live: this carton's allocations; empty in finished
  }[];
  slots: ShipperSlot[]; // live: merged per-item slots; finished: package slots
  // live mode only (empty in finished): allocated qty on related orders per
  // source lot (shelf stock only), sorted qty desc then shelf then date_code
  relatedSources: { qty: number; shelfCode: string | null; dateCode: string | null }[];
  totalQty: number;
  allocatedTotal: number;
  orderLevel: {
    // present only when whole-order allocations exist (live)
    slots: ShipperSlot[];
  } | null;
}

export interface ShipperSlot {
  orderId: string; // picking_orders.id — column identity (order_no is NOT unique)
  customer: string; // label ?? code ?? order_no
  orderRef: string; // order_no || po_no
  qty: number;
  prioritySeq: number;
  orderNo: string;
}
