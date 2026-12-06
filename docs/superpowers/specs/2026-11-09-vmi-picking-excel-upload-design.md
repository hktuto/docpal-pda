# VMI picking-order Excel upload — design

Date: 2026-11-09 · Status: implemented · Admin function: ADM-025 (picking order list) / new CR-053

## Goal

A second source of picking orders: the operator uploads a `VMI_Template_*.xlsx`
(华为 VMI 出货通知) from the admin picking-order list ("New VMI" button). One
VMI Ref.No = one picking order; its rows become the order's items. After
creation the admin lands back on the picking-order list with the new rows.

## Sheet contract (fixed tabular layout)

Header row with the columns `VMI Ref.No | Customer Code | Customer Name | Ship
To Address | Customer PO | PO Line | Customer Item | Item | Qty | Sub
Inventory` (matched case/whitespace-insensitively; column order free). Rows
below it are data until the sheet ends. Required headers: VMI Ref.No, Item,
Qty, Sub Inventory — anything else maps to nullable columns.

## Field mapping

| Excel | Target |
|---|---|
| VMI Ref.No | `picking_orders.order_no` (group key, first-seen order) |
| Customer Code | `customer_code` (sheet's Customer Name is dropped — re-derivable from the code) |
| Ship To Address | `ship_to` |
| Customer PO | `po_no` (first non-blank in the group) |
| Sub Inventory | `sub_inventory_code`; `org_id` resolved client-side via `GET /admin/sub-inventories` (unique name match) |
| Item | `picking_items.part_no` (wcl_item_no form) |
| Qty | `picking_items.qty` (positive integer) |
| PO Line | `picking_items.line_number` when the cell is a positive integer; otherwise the text (e.g. `18/1`, `1.1`) rides `picking_items.additional_data.poLine` and `line_number` falls back to the row sequence |
| Customer Item | `picking_items.cust_part_no` (2026-12-19 owner request — the SZ picking list's Cust Part No column prints it; the legacy `additional_data.customerItem` passthrough is still written and stays the fallback for pre-column rows) |
| Customer PO | order-level `po_no` keeps the group's first non-blank cell; each row's own cell additionally rides `picking_items.additional_data.customer_po` (2026-12-19 owner request — the SZ picking list's Cust PO No column prints it, falling back to `po_no` on rows without it) |

`picking_order_type` is fixed to `'vmi'` by the backend. deliveryDate/priority
defaults (null / 0). Visibility: `pickingOrderOrgFilter` (db/picking.ts) rides
`vmi` on the invoice branch — allowedOrgIds + the caller's exact
(org, sub-inventory) scope pairs; without that branch VMI orders are hidden
from every picking list/detail query.

### SZ picking-list print (2026-12-19 owner alignment)

On the SZ per-line layout a VMI order prints the upload-sourced refs, not the
DocPal oracle lookup (VMI orders don't exist in Oracle): the per-line
**Order No stays blank** (no real order no — it used to print the Customer
PO), **Cust PO No** = the row's `additional_data.customer_po` (legacy rows
fall back to the order-level `po_no`), and **Cust Part No** =
`picking_items.cust_part_no` (legacy rows fall back to
`additional_data.customerItem`). `enrichCustRefs` only fills what the upload
left null, so non-VMI orders keep the DocPal lookup behavior unchanged. The
header's Delivery Date prints `picking_orders.delivery_date` — the admin
detail page auto-saves date changes (composable
`useDeliveryDateAutoSave`, owner request: edits used to be lost when the
Save button was forgotten).

## Flow (mirrors the CN Excel upload, spec 2026-11-08)

1. `pages/picking-orders/vmi.vue`: file → `XLSX.read` client-side → `utils/vmiExcel.ts`
   parses AOA into per-ref order drafts.
2. Gates before anything is created: parts-master existence for every Item
   (`usePartsBrandCheck` batch), unique Sub Inventory → org_id resolution,
   positive-integer Qty. Any issue → shown, nothing created.
3. Clean upload shows a summary table + "Create N orders" button (irreversible
   bulk stock demand gets one review click; CN auto-creates only because its
   orders are editable drafts).
4. `POST /admin/picking-orders/vmi-create` (`{orders:[…]}`, routes/admin/
   vmiPickingOrder.ts): field validation + batch duplicate-order_no guard
   (409 — re-uploading the same file must not double-reserve stock), all
   orders+items in one tx, then per-order scoped allocation exactly like
   test-create. Unlike test-create there is no `[TEST]` remark — these are
   real orders.
5. Return to `/picking-orders` (remount reload picks the new rows up; a
   whole-file batch is one workflow, not a drill into one order).

## Deliberate limits

- No edit UI: wrong/ambiguous sheets surface as gate issues and fall back to
  the manual create page; upgrade path is a draft table like the CN wizard.
- Group header fields (customer/PO/sub-inventory) come from the group's first
  row; later rows differing in those cells keep the first value.
- Sub Inventory codes spanning several orgs are NOT a blocker: every preview
  row gets an `org · SUBINV` dropdown limited to the orgs that actually have
  the sheet's code, plus one "apply to all orders" picker over every
  (org, sub-inventory) pair (the usual VMI case is one pair for the whole
  file — it pre-selects when the sheet resolves uniformly). A code no org has
  is a hard issue until apply-to-all replaces it (never guess a shipping
  location).
