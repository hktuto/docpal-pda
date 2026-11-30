# Admin stock-search shelf move + split (轉架位 / 分架) — design

Date: 2026-12-08 · Status: delivered

## Goal

From the admin stock-search table (`apps/admin/pages/stock-search.vue`):

1. **轉架位 (batch move)** — with rows selected, a batch-bar button moves every
   selected lot to one target shelf. The WHOLE lot moves, including its
   allocated qty: allocations reference the lot id, so a same-id shelf update
   keeps every picking reservation valid.
2. **分架 (split)** — a per-row ✂️ action opens a small form to move a partial
   qty of one lot to another shelf. Only unallocated stock may move (input
   capped at the row's `availableQty`); reserved stock stays put so open
   picking orders keep finding it.

Both operations stay within the lot's org + sub-inventory — only `shelf_code`
changes.

## Backend

New domain `src/db/adminShelfMove.ts`, thin routes in
`src/routes/admin/flowEdits.ts`:

- `POST /admin/inventory-lots/:id/move-shelf` body `{ targetShelfCode }`
  - Locks the lot `FOR UPDATE`; 404 `inventory_lot_not_found`, 400
    `lot_not_on_a_shelf` (dock rows), 400 `same_shelf`, 404 `shelf_not_found`.
  - **Merge**: when the target shelf already holds a lot with the same
    identity (part/wcl/dateCode/lotCode/coo/cow, `box_id` NULL, same
    org + sub-inventory — the unique-lot index key), the lots merge:
    `allocations.inventory_lot_id` and `inventory_lot_sources` rows remap
    onto the survivor (sources fold by the `(lot, item)` unique index,
    summing qty), totals add, and the source lot row is deleted. Before the
    delete its `inventory_transactions` rows detach (`inventory_lot_id =
    NULL`) — same precedent as the put-away emptied-lot delete; the rows keep
    their part/shelf/qty snapshot.
  - **No merge**: a plain `shelf_code` UPDATE on the same lot id.
  - Audit: a `shelf_exchanges` row + two MOVE ledger rows
    (`referenceType: "shelf_exchange"`, reason `admin shelf move`). In the
    merge case both legs point at the surviving lot id (the
    `shelf_exchanges` lot FKs are NOT NULL and the source lot row is gone),
    and the −qty ledger row carries `inventory_lot_id = NULL`.
- `POST /admin/inventory-lots/:id/split-shelf` body `{ targetShelfCode, qty }`
  - Thin wrapper: reads the lot's shelf, then delegates to
    `commitShelfExchange` (`db/shelfExchange.ts`) — the scan-driven PDA flow
    already implements find-or-create target lot + `insufficient_available_qty`
    cap + audit/ledger. 404 `inventory_lot_not_found`, 400
    `lot_not_on_a_shelf`, 409 `insufficient_available_qty` when qty exceeds
    the unallocated stock.

## Admin UI

- Batch bar: new 轉架位 button (visible when rows are selected) → dialog with
  a target-shelf `SearchableSelect`; the move loops over the selected lots
  like the batch edit (per-lot failures collect into the error banner), then
  reloads the search.
- Per-row ✂️ in the part cell → split dialog: shows the part + current shelf,
  a qty input capped at `availableQty` (hint text spells out the allocated
  qty), and a target-shelf select.
- i18n keys `stockSearch.move*` / `stockSearch.split*` in en-US / zh-CN /
  zh-HK.

## Tests

`src/db/adminShelfMove.test.ts`: same-id move keeps lot id + allocations;
merge folds qty/allocated/sources and deletes the source lot; error paths
(same shelf / unknown shelf / unknown lot); split caps at available qty and
splits totals correctly.
