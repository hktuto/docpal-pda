# Admin stock-search delete stock (刪除庫存) — design

Date: 2026-12-18 · Status: delivered

## Goal

From the admin stock-search lots table (`apps/admin/pages/stock-search.vue`):

1. **批次刪除 (whole-lot delete)** — rows get checkboxes (already selectable);
   a batch-bar 「刪除庫存」 button opens a confirm dialog listing the selected
   lots (lots with allocations listed and blocked) and confirms the delete of
   every selected lot.
2. **行級刪除 (partial delete)** — a per-row 🗑 action opens a dialog to enter
   the qty to remove; a second confirm dialog (double confirm) states exactly
   what will happen; on confirm the qty is deducted from that lot.

Both write **negative `inventory_transactions` ADJUST rows** as the audit
trail (no separate log table). The lot row is deleted when its total reaches
0.

## Undo (delayed commit, client-side)

- After the confirm click the UI runs a **10-second countdown toast** with a
  撤銷 (undo) button. During the countdown **nothing has been sent** — the
  server holds nothing and the data is untouched; 撤銷 simply cancels.
- When the countdown expires the client POSTs to the backend; only then is
  the delete real. Leaving the page / refreshing during the countdown
  cancels the pending delete (never commits) — the pending state lives only
  in component memory, and the commit timer is cleared on unmount.
- Because the request fires at commit time, the server's own validation IS
  the "re-validate at commit" step (lot still exists, still enough
  available).

## Backend

New domain `src/db/adminStockDelete.ts`, thin route in
`src/routes/admin/flowEdits.ts` (admin-group gated like every `/admin/*`
route):

- `POST /admin/inventory-lots/delete-stock` body
  `{ items: [{ lotId, qty? }] }` — one endpoint for both modes:
  `qty` absent = the whole lot (batch mode), `qty` = positive integer =
  partial deduct (row mode). Response
  `{ results: [{ lotId, ok, error?, deletedQty, lotDeleted, remainingTotal, remainingAvailable }] }`
  — per-item outcomes so batch callers never half-fail silently: failed
  items are reported with an error code, not skipped quietly.
- Whole lot (`qty` absent): requires `allocated_qty = 0` — any allocation
  (picking `allocations` or `internal_transfer_allocations` referencing the
  lot) blocks the delete with `lot_has_allocations`.
- Partial: `qty` must be a positive integer ≤ `available_qty`
  (`total − allocated`); otherwise `insufficient_available`. Only
  `total_qty` is reduced — reservations are never touched.
- When the remaining total reaches 0 (whole-lot delete, or a partial that
  empties the lot): existing `inventory_transactions` rows are detached
  (`inventory_lot_id = NULL`, the FK has no ON DELETE — same precedent as
  the put-away emptied-lot delete and the shelf-move merge) and the lot row
  is deleted. `inventory_lot_sources` and allocation rows cascade. Any
  `shelf_exchanges` rows referencing the lot are deleted — the columns are
  NOT NULL with `no action` FKs and cannot be detached; the table is audit
  visibility only, and the authoritative trail (ledger) survives.
- Ledger: one `ADJUST` / `on_hand` row per deleted lot, `qtyDelta` negative,
  `referenceType: "admin_stock_delete"`, `referenceId` = a deletion-batch id
  shared by all items of one request, reason `admin stock delete`, metadata
  `{ lotTotalBefore, deletedQty, lotDeleted, wclItemNo }`. The row carries
  the lot's shelf/box/date-code snapshot; `inventory_lot_id` is NULL when
  the lot row is gone.

## Admin UI

- Batch bar: new 「刪除庫存」 button (rows selected) → confirm dialog: each
  selected lot listed with its qty; lots with `allocatedQty > 0` shown
  blocked (「已分配 N 件 — 不可刪除」) and excluded from the request; if all
  are blocked the confirm button stays disabled. One dialog + confirm button
  (the dialog IS the second confirmation of the toolbar click).
- Per-row 🗑 in the part cell → qty dialog (input capped at the row's
  `availableQty`, hint spells out the allocated qty) → **second confirm
  dialog** summarizing the exact deduction → 10 s countdown.
- One pending deletion at a time; the countdown toast shows the remaining
  seconds + 撤銷. On expiry the request fires, per-item failures surface in
  the error banner, successes reload the search; on undo a cancelled notice
  replaces the toast.
- Selection stays within the current result set (a fresh search clears it —
  unchanged existing behavior); no cross-page selection.
- i18n keys `stockSearch.delete*` in en-US / zh-CN / zh-HK.

## Tests

`src/routes/admin/deleteStock.test.ts` (route-level, same auth/fixture
pattern as the other admin tests): whole-lot delete removes the lot + writes
the negative ledger row; partial deduct reduces total and keeps the lot;
partial reaching 0 deletes the lot; `allocated > 0` blocks both modes;
insufficient available rejected; unknown lot reported per-item; a batch with
one bad lot still deletes the good one (per-item results).

## Risks / owner-visible notes

- Deleting a lot removes any `shelf_exchanges` rows that reference it (see
  Backend) — shelf-move audit history for that lot is lost, while the
  ledger survives.
- No SSE event is emitted (same as the shelf move); other admin sessions
  refresh on their own change-notice events only.
