# Put-away auto-release of unconfirmed picking allocations

Date: 2026-11-24
Status: implemented

## Problem

A picking order that is **allocated but not confirmed** (status `pending` or
`picking`, has `allocations` rows but packages not yet finished) holds RESERVE
rows against a
receiving order's dock stock. Those reservations:

1. cap the put-away scan's remaining qty (`received − picked − put_away − allocated
   − staged`, `apps/backend/src/db/putaway.ts` receivable-item formula) — the
   warehouse cannot scan the full qty into put-away; and
2. hard-block `removeScanFromBox` with 409 `lot_has_pick_allocations`.

A stale unconfirmed picking order therefore physically freezes the receiving
order's put-away. Today the only remedy is the admin receiving Re-allocate form
(release per picking item, `src/db/receivingReallocate.ts`) — too slow when the
warehouse is standing at the shelf.

## Decision (product, 2026-11-24)

When the warehouse puts a receiving order away, the put-away flow **automatically
releases** every allocation row of **unconfirmed picking orders** on that
receiving order's dock sources — **manual pins included** ("the put-away must not
be blocked by anything"). Two deliberate limits:

- **Live work locks are skipped.** A picking order whose PDA holder is actively
  scanning (`working_at >= workLockExpiry()`) keeps its rows — releasing them
  mid-scan breaks the operator's session. The lock expires (same rule as every
  reclaim path) and a later put-away action releases the rows.
- Scope is **this receiving order's sources only**: `allocations.receiving_order_id`
  = order, `receiving_invoice_item_id` in the order's invoice items, or
  `inventory_lot_id` of a box lot sourced from the order's items (partial put-away
  then engine-allocated, then unboxed).

Finished orders' rows are consumed into packages at finish (`picking.ts` deletes
the item's allocations on completion); any leftover row on a `picking_finished`
order is a phantom reservation that double-counts `picked_qty` and is released
like the rest.

## Mechanics

New module `apps/backend/src/db/putawayRelease.ts`:
`releaseUnconfirmedDockAllocations(tx, receivingOrderId, actorId)`, called inside
the caller's transaction:

- `recordPutAwayScan` — before the remaining-qty guard (the first warehouse
  action on the flow unblocks the full qty in the same tx).
- `commitPendingScansToShelf` — at tx start (shelf-direct flow).
- `removeScanFromBox` — before the `lot_has_pick_allocations` guard (the guard
  stays as a backstop for live-locked rows).

Per released row: hard delete + one RESERVE-release `inventory_transactions`
ledger row (`qty_type 'reserved'`, negative delta, `txn_reason
"put-away: release unconfirmed picking allocation"`), `recomputeLot` for
lot-sourced rows and `recomputePickingItem` per affected picking item. Per
affected picking order: one `allocation_released` transition-log entry and one
`allocation.computed` SSE event (topic `/picking-orders`, so admin/PDA lists
converge), then one `refreshAllocationStatus` pass.

No route changes: the release rides the existing put-away mutations. The admin
per-item Re-allocate form remains the deliberate/manual escape hatch, and a later
admin Re-allocate may re-book dock stock as usual (manual-only allocation
philosophy is unchanged — nothing schedules the engine).

## Alternatives rejected

- Releasing on the aggregate/detail GET: mutating on a read path.
- One-shot release at confirm-arrival: picking orders can be (re-)allocated
  against dock stock after the receiving order is already in hand.
- Excluding manual pins: leaves the put-away blocked by exactly the rows the
  operator cannot clear themselves.
