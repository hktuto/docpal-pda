# Shelf Exchange — batch (multi-item) moves

Date: 2026-12-03

Extends the shelf-exchange flow (spec `2026-10-12-shelf-exchange-design.md`,
one item per confirm) to **accumulate mode**: the operator scans several item
labels on the source shelf into a list, then scans the target shelf once and
confirms — the whole list moves in one backend transaction. Motivation: today
scanning a second label silently replaces the first preview, and moving
several items means repeating the target-scan + confirm cycle per item.

## Operator flow

1. **Scan the source shelf** QR — unchanged (banner + clear button).
2. **Scan item labels** — each label goes through the same
   `POST /shelf-exchange/preview` as today; on success the resolved lot is
   **appended to the scanned-items list** (the page now renders the list, not
   a single card). Manual entry appends the same way.
   - **Same lot scanned twice**: quantities merge into the existing list row
     (toast confirms the merge), capped at the lot's available qty — the
     preview's lot-level `availableQty` is still fully unallocated because
     queued rows have not moved yet.
   - A ✕ button on each list row removes it before the confirm.
3. **Scan the target shelf** QR (only possible while the list is non-empty —
   with an empty list a shelf scan still (re)sets the source shelf, as
   today). Confirm dialog opens with the full list.
4. **Confirm** → `POST /shelf-exchange/batch` moves every queued row
   atomically; success toast with item count; list + target clear, **source
   shelf stays selected** (repeat from step 2).
   - Failure is all-or-nothing: the list stays so the operator can remove
     the offending row (e.g. a drifted/allocated lot) and retry.
5. Cancel in the confirm dialog keeps the list and clears the target shelf
   only — mis-scanned target can be retried without rescanning labels.

## Backend

**New domain function `commitShelfExchangeBatch`** in
`src/db/shelfExchange.ts` + route `POST /shelf-exchange/batch`. The single
`POST /shelf-exchange` route stays (admin split-shelf reuses it server-side).

- Request: `{sourceShelfCode, targetShelfCode, items: [{lotId, qty}]}`.
- **Aggregation**: duplicate `lotId`s are summed server-side (the PDA merges
  client-side too; the server must not double-decrement).
- Validation (400 `same_shelf`, empty/non-positive-integer qty; 404
  `shelf_not_found` for the target; 409 `no_stock_at_location` for a
  missing/drifted lot; 409 `insufficient_available_qty` when the aggregated
  qty exceeds the lot's available) happens **before any write**; the whole
  batch is one transaction, so a bad row rolls everything back.
- Per lot: source `total_qty -= qty`; find-or-create the target lot on the
  unique-lot index key (same merge semantics as the single move — two source
  lots with the same batch key merge into one target lot, the second
  find-or-create sees the first's row inside the transaction); one
  `shelf_exchanges` audit row + two MOVE ledger rows per lot (referenceId =
  that lot's audit row id).
- Lots are locked `ORDER BY il.id FOR UPDATE` (deterministic lock order,
  no deadlock between concurrent batches).
- The per-lot move is refactored into a shared private helper used by both
  `commitShelfExchange` and the batch.
- Response: `{items: [{lotId, id, partNo, qty, sourceRemaining, targetTotal}],
  totalQty}` (`totalQty` = sum of moved qty).

## PDA

- **Page `pages/shelf-exchange/index.vue`**: `preview` ref → `items` array of
  `ShelfExchangePreview` rows. `previewItem` appends (or merges same-lot
  qty); list card per row with ✕ remove; the single "matched item" card is
  gone. Step hints: after ≥1 row the next shelf scan is the target; the
  manual-entry button stays available for more items.
- **`components/ShelfExchangeConfirmModal.vue`**: renders the list (part,
  wcl, batch fields, qty per row) + a total-qty footer; props change from a
  single `preview` to `items` + route codes.
- **Service**: `commitShelfExchangeBatch()` in `WarehouseService` +
  `backendWarehouse` adapter + `ShelfExchangeBatchItem`/`ShelfExchangeBatchResult`
  DTOs in `services/types.ts`.

## i18n

`shelfExchange.itemsTitle` (掃描清單), `removeItem`, `confirm.totalQty`,
`itemQtyMerged` toast (同款貨品數量已合併), `batchDone`
(`已將 {count} 項共 {qty} 件移動到 {shelf}`) — en-US / zh-CN / zh-HK.

## Docs / tracking

`docs/backend/api-design.md` (§Shelf exchange gains the batch endpoint),
`docs/app-docs/flows/shelf-exchange/{overview.md,steps.md,ai-scope.md}`,
UAT tracker `CR-081` against `PDA-012`.

## Out of scope

- Mixed-source batches (all queued rows share the source shelf, per the
  source-banner state machine).
- Editing a queued row's qty on the PDA (remove + rescan instead; manual
  entry already allows a custom qty at scan time).

## Tests

Backend `src/db/shelfExchange.test.ts` — new "batch commit" group:

- Moves two different lots in one call; per-lot audit + 2×2 ledger rows.
- Duplicate lotId entries aggregate (and 409 when the sum exceeds available).
- Two source lots with the same batch key merge into one target lot.
- Atomic failure: one bad item → nothing moved.
- 400 same shelf / empty items / bad qty; 404 unknown target shelf;
  409 drifted lot.
