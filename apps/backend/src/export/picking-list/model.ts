// Picking-list document model (spec
// docs/superpowers/specs/2026-09-21-admin-excel-export-renderer-separation-design.md):
// the semantic structure of the picking list — what it says, not where it
// lands. The unallocated shortfall (qty − Σ allocs.qty) is NOT pre-baked
// into the model — the renderer derives it.

export interface PickingListDocument {
  head: {
    orderId: string; // picking_orders.id — QR order-link payload
    orderNo: string;
    poNo: string | null;
    customerCode: string | null;
    deliveryDate: string | null; // picking_orders.delivery_date (YYYY-MM-DD)
    shipTo: string | null;
    orgId: number | null;
    subInventoryCode: string | null;
    status: string;
    allocationStatus: string;
    remark: string | null;
  };
  generatedAt: string; // ISO timestamp, set by data assembly
  groups: PickingListGroup[]; // items already merged by part_no, first-seen order
  // Rendering option stamped by the route from ?dateCodes= (default
  // "per-row"). NOT semantic data — data assembly ignores it; renderers
  // branch on it. "same-row" = a line's allocations collapse into its single
  // product row (SZ layout; the default renderer ignores the option).
  dateCodeLayout?: "per-row" | "same-row";
}

export interface PickingListGroup {
  // picking_items.part_no — the WCL item no (business key), NOT the
  // manufacturer's part no; mfrPartNo carries that.
  partNo: string;
  mfrPartNo: string | null; // parts master part_no (real manufacturer part no)
  // parts.brand via the deduped parts master — the per-brand date-code
  // DISPLAY render already applied to the lot allocs' dateCode by data
  // assembly (carried for renderers / the admin print document).
  brand: string | null;
  qty: number;
  allocatedQty: number;
  pickedQty: number;
  allocs: PickingListAlloc[]; // already merged by location/date-code/COO key
  // Unmerged per picking-item rows (orderNo from additional_data->>'order_no',
  // lineNumber from picking_items.line_number). The default (HK) layout merges
  // same-part lines into one block and ignores this; warehouse variants that
  // print one product row per order line (e.g. SZ) use it.
  lines: PickingListLine[];
}

export interface PickingListLine {
  orderNo: string | null; // upstream customer order no (additional_data passthrough)
  lineNumber: number | null; // upstream Oracle line number
  mfrPartNo: string | null; // same parts-master lookup as the group's
  // Customer refs for the SZ layout: pre-filled from the VMI upload columns
  // (additional_data.customer_po / picking_items.cust_part_no) by data
  // assembly — the VMI line's orderNo is blank (no real order no), so VMI
  // lines never reach the DocPal lookup — then the route-level enrich
  // (custRefs.ts) fills what is still null from the DocPal oracle
  // order-item-refs API; null when unfillable (no order_no / API down). On
  // legacy VMI rows without per-row customer_po the order-level po_no
  // pre-fills custPoNo instead.
  custPoNo: string | null;
  custPartNo: string | null;
  qty: number;
  allocatedQty: number;
  pickedQty: number;
  allocs: PickingListAlloc[]; // this line's allocations, merged by location key
}

export type PickingListAlloc =
  | {
      kind: "lot";
      shelfCode: string | null;
      boxId: string | null;
      dateCode: string | null;
      lotCode: string | null;
      coo: string | null;
      cow: string | null;
      orgId: number | null;
      subInventoryCode: string | null;
      qty: number;
    }
  | { kind: "receiving"; receivingBatchNo: string | null; qty: number };
