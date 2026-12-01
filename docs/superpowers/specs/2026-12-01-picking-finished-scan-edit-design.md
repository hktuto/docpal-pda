# Picking finished-view scan edit (admin) — design

**Date:** 2026-12-01
**Function:** Admin picking-order detail, `picking_finished` stage view (ADM-026)
**Status:** Delivered

## Problem

After an operator picks an order, the admin `實際揀貨掃描數據` table (one row per
`picking_packages` row, `PickingFinishedView.vue`) shows the pick-time scanned
date code / lot code / COO / COW, but admins cannot correct them — a mis-scanned
label (wrong date code, wrong COO…) can only be fixed with raw SQL. Wrong values
flow straight into the printed labels (`labelPrintParams` reads
`COALESCE(scanned_*, source)`), the pack matcher's batch anchor, and the
cancel-invoice reversal.

## Solution

Add the stock-search lot batch-edit UX (spec 2026-11-19) to the finished view's
scan table:

- **Row selection** — a leading checkbox column (`DataTable selectable` +
  `v-model:selected`, `getRowId` = package id) with a batch bar (selected count /
  批次編輯 / clear) above the table.
- **Per-row edit** — a ✏️ button in the part-no cell opens the single-item edit
  modal; the batch bar opens the same modal in batch mode.
- **Edit modal** — `components/receiving/ItemEditModal.vue` reused unchanged
  (`withLotCode` default true; `withCtnNo: false`, `withDrawingNo: false`).
  Batch mode applies only non-blank fields (tick the field's Clear box to erase
  the scanned value on every selected row); single mode sends all fields (blank
  clears).
- **What is edited** — the package's `scanned_*` pick-truth columns only. The
  effective value everywhere is `COALESCE(scanned_*, source snapshot)`, so
  setting `scanned_*` overrides the source and clearing it (null) falls back to
  the source snapshot. The source snapshot (`date_code`/`lot_code`/`coo`/`cow`)
  is never touched — it is the upstream stock identity; the stock identity
  itself is corrected via the stock-search lot edit (ADM-034).
- **Date-code boundary** — the table displays in the per-brand label format
  (`formatDcLabel`), so the modal pre-fills label format
  (`dcFormat.toDisplay(brand, raw)`) and the save handler converts back to
  canonical YYWW via `toCanonicalDateCode(value, format)` before posting (same
  boundary as the stock-search lot edit).

## Backend

- `PATCH /admin/picking-packages/:id` (`src/routes/admin/flowEdits.ts`) — body
  `{ dateCode?, lotCode?, coo?, cow? }`; `null`/`""` clears the scanned field,
  absent keys unchanged; 400 `no_fields` when nothing known is present.
  The client converts the date code to canonical before posting.
- `updatePickingPackageFields` (`src/db/adminedits.ts`, transaction-wrapped):
  - Loads the package + its order status + its box's `shipped_at`. Rejects with
    409 `picking_order_not_editable` when the order is `shipped`/`cancelled`,
    and 409 `box_already_shipped` when the package's shipping box is stamped
    shipped (cross-order boxes may be shipped while the order is still open).
  - Updates only `scanned_date_code` / `scanned_lot_code` / `scanned_coo` /
    `scanned_cow` + `last_update_date`.
  - One `transaction_logs` audit row per **effectively changed** field
    (`entity_type: 'picking_package'`, `to_state: 'admin_edit'`, metadata:
    pickingOrderId / orderNo / partNo / wclItemNo / field / from / to). The
    `from` value is the effective previous value (`COALESCE(scanned, source)`),
    matching what the admin saw on screen. Setting a scanned value equal to the
    source value writes the column (the pick truth becomes explicit) without an
    audit row — the effective value did not change.
  - Emits SSE `picking_package.edited` on the `/picking-orders` topic so the
    detail page (and PDA list pages) reload.
- Untouched by design: `pack_scans` keep their pack-time copies as historical
  record (the pack matcher re-reads the package anchor from
  `picking_packages`), the PICK `inventory_transactions` ledger rows stay as
  the audit of what physically moved at pick time, and no allocation recompute
  is scheduled (allocations reference lots by id; batch fields are re-read at
  print/scan time).

## Known limitations

- Batch edit applies to the selected rows only (the finished view fetches the
  whole order, so there is no paging caveat).
- Editing a package after pack scans were recorded does not rewrite the
  `pack_scans` copies; the box composition matcher uses the package's
  `COALESCE` anchor, so future scans match against the corrected values.
