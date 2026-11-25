# Internal Transfer — Admin Detail Staged Views + Manual Promise Linking

Date: 2026-11-24
Status: implemented (backend); admin UI staged views follow.
Relation: stage 1 `2026-11-10-internal-transfer-admin-allocate-design.md`,
stage 2 `2026-11-10-internal-transfer-pda-picking-design.md`, supply tier
`2026-11-17-internal-transfer-allocation-supply-design.md`. The admin UI
restructure follows the picking-order staged-views pattern
(`2026-11-12-picking-order-detail-staged-views-design.md`).

## Requirement

The admin internal-transfer detail page renders the same body for every
status. Restructure it like the picking-order detail: a status progress
header plus a **status-driven body view** (`stageViews` map), with
per-stage function. While planning the stages, three gaps surfaced:

1. **No manual link from a transfer item to a picking order (TN).**
   Transfer→picking promises (`allocations` rows with
   `internal_transfer_item_id` + `picking_item_id`) are created only by the
   picking allocation engine (supply tier). Admins need a per-item dialog
   that searches the to_-pair picking orders containing that item and links
   part of the item's qty to one — **partial promises allowed** (the engine
   supports them naturally; several TNs can share one transfer item).
2. **Finished view shows no per-item outcome** — picked qty, linked
   picking orders, put-away shelf stamps.
3. **No audit trail** on the transfer detail (picking/receiving details
   each embed `AuditLogTable`; transfer logs exist in `transaction_logs`
   but have no endpoint).

## Lifecycle recap (drives the stage views)

`pending → allocated` (admin Confirm) → `picking` (first pick scan / lock)
→ `finished` (PDA Finish; linked branch feeds delegated picking orders,
unlinked branch creates a put-away task). `issue` is a side state during
picking. Statuses without a dedicated view fall back per the picking
detail's placeholder convention.

## Stage views (admin UI)

Page keeps the chrome (page-head actions, SSE change notice, banners);
body view per status via `stageViews`:

- **`TransferAllocationStageView`** (`pending`, `allocated`) — items +
  from_-source allocation rows (existing `Allocations*Row` components),
  manual allocate modal, **new: link-to-picking-order dialog** (below),
  Re-allocate / Confirm / Unconfirm.
- **`TransferProgressStageView`** (`picking`, `issue`) — read-only
  allocations as pick guidance, picked progress, issue summary banner.
- **`TransferFinishedView`** (`finished`) — per-item outcome: picked
  (`pickedQty/qty` + package rows with date-code/lot/COO snapshot and
  destination shelf stamp or "at staging"), linked picking orders (promise
  rows → link to the picking order detail), put-away task status. "Picked
  by who" is order-level (`working_by` — the work-lock claimer); per-event
  actors live in the audit log.
- **`AuditLogTable`** renders below the stage views for every status.

New `TransferProgressHeader` mirrors `PickingOrdersOrderProgressHeader`
(pipeline `pending → allocated → picking → finished`, issue branch marker).

## Manual promise linking (new backend)

A promise is an `allocations` row (`picking_item_id`,
`internal_transfer_item_id`, `qty`, `manual: true`). Manual rows survive
picking allocation wipe/rebuilds (the manual-pin rule) and are netted out
of transfer supply availability per-scope, exactly like engine promises.

- `GET /admin/internal-transfer-orders/:id/items/:itemId/pickable-orders?q=`
  — candidate picking orders for the link dialog. A candidate: open demand
  (`picking_orders.status IN ('pending','picking')`, no live work lock),
  item not cancelled, open qty > 0, part match identical to the supply
  tier (`pi.part_no = iti.part_no OR pi.part_no = iti.wcl_item_no`), and
  the transfer's resolved supply pair matches the picking demand pair via
  `transferSupplyPairMatches` (share members widened). Returns order no,
  status, item line, open qty, already-promised qty. Search `q` filters by
  picking order no / po_no.
- `POST /admin/internal-transfer-orders/:id/items/:itemId/promise`
  `{ pickingItemId, qty }` — creates one manual promise row in a tx:
  order row locked, status open (pending/allocated/picking, no live lock —
  409 `lock_held`), picking item re-validated (409 `order_not_open` /
  400 `part_mismatch`), caps: qty ≤ transfer item remaining
  (item qty − Σ all promises → 409 `over_promise`) and ≤ picking item open
  qty (409 `over_promise`). Bumps `picking_items.allocated_qty`, refreshes
  the picking order's allocation status (`refreshAllocationStatus` —
  engine-wide, in-tx), logs `transaction_logs`
  (`internal_transfer_order`, toState `promised`, metadata: picking order
  no + qty), emits `allocation.computed` on
  `/picking-orders` + `/internal-transfer-orders`.
- `DELETE /admin/internal-transfer-orders/:id/items/:itemId/promise/:allocationId`
  — unlinks one manual promise row (must reference this item and be
  promise-shaped — 404 `promise_not_found` otherwise); restores
  `picking_items.allocated_qty`, refreshes statuses, logs the unlink.
- Engine promises (manual flag false) are NOT removable here — they belong
  to the picking allocation engine.

Note: the transfer item's own `allocated_qty` cache stays
from_-reservation-scoped (`internal_transfer_allocations` only) — promise
qty is displayed separately as `promisedQty`/`promisedOrders`, unchanged.

## Admin detail payload extension

`getInternalTransferOrder` gains (read-only, no schema change):
- order: `workingBy` / `workingByName` (work-lock claimer), put-away task
  (`put_away_tasks` row keyed by `internal_transfer_order_id`: id, status).
- per item: `promises: [{allocationId, pickingOrderId, pickingOrderNo,
  pickingStatus, qty, manual, promisedQty?}]` (the promise rows with their
  picking order join) alongside the existing aggregate `promisedQty` /
  `promisedOrders`.
- top level: `packages` — same shape as the PDA detail
  (`getInternalTransferPickingDetail`), so the finished view renders
  shelved vs unshelved without a second call.

## Audit trail

`GET /admin/internal-transfer-orders/:id/logs` — mirror of the
picking/receiving order-log endpoints (`logParams` convention: optional
`page/pageSize/q/sort/dir`; paged → `{rows, total}`). Scope:
`internal_transfer_order` order rows + `internal_transfer_item` item rows
(`logsQueryParts` reused, now exported from `picking.ts`).

## API surface (this spec)

| Route | Purpose |
|---|---|
| `GET  /admin/internal-transfer-orders/:id/items/:itemId/pickable-orders` | link-dialog candidate search |
| `POST /admin/internal-transfer-orders/:id/items/:itemId/promise` | manual partial promise to a picking item |
| `DELETE /admin/internal-transfer-orders/:id/items/:itemId/promise/:allocationId` | unlink a manual promise |
| `GET  /admin/internal-transfer-orders/:id/logs` | audit trail |

## Tests

- pickable-orders: pair matching (own pair / share member / foreign pair
  excluded), part match incl. wcl_item_no, work-locked + closed orders
  excluded, `q` search.
- promise: happy path (row manual, picking allocated_qty bump, log row,
  SSE), partial (two promises coexist), caps (over_promise on both sides),
  part mismatch, closed/work-locked transfer order rejected, unlink
  restores, engine (non-manual) rows not unlinkable.
- logs endpoint: order + item rows returned, paging.
