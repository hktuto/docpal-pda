# Internal-transfer allocation source — display + scan gating (design)

Date: 2026-11-21
Status: implemented
Related: `2026-11-17-internal-transfer-allocation-supply-design.md` (supply pool), `2026-11-10-internal-transfer-pda-picking-design.md` (transfer PDA flow)

## Problem

The 2026-11-17 supply-pool change made confirmed internal transfer items a
first-class picking-allocation source (`allocations.internal_transfer_item_id`),
but only wired the allocation engine. The display layers and the
scan-consumption paths were never updated:

- `getPickingOrderDetail` never selected/joined the transfer columns, so
  transfer-sourced allocation rows arrived at clients with `lot: null` and no
  receiving identity — the admin allocation tooltip rendered the source as
  "—" and suppressed the popup, and the PDA showed them as "receiving area"
  with no box, which is misleading (the goods are still on the transfer).
- `consumeAllocationSource` had no transfer branch → scanning against a
  transfer-sourced allocation failed with a bare 409
  `allocation_has_no_source`.
- The order-level reel scan consumes allocations FIFO by `created_date`, so an
  older transfer promise blocked scans even when a real lot allocation further
  down the list could satisfy them — 用戶執唔到貨.

## Decision

Keep the standard transfer flow as designed: the transfer is picked/finished on
its own PDA flow; at finish the promised qty materializes as unshelved lots at
the promised order's (org, sub-inventory) pair and the per-order re-allocation
swaps the promise for real lot allocations — the operator then picks directly
from the arrival area without waiting for put-away. This change only makes the
promise **visible** and its refusal **explicit** before finish:

1. **Detail payload** (`getPickingOrderDetail`): transfer-sourced allocation
   rows carry `transfer: { orderId, orderNo, status } | null` (join
   `internal_transfer_items` → `internal_transfer_orders`).
2. **Admin**: the picking-order detail allocation list + tooltip show
   "Internal transfer <order_no>" with a purple dot, linked to the transfer
   order detail page; grouped mode merges transfer rows per transfer order.
   The promise also surfaces where the goods physically sit — the transfer
   item's from-side `internal_transfer_allocations` lots, as
   `transfer.shelves` (distinct shelf display names, FIFO by date code) and
   `transfer.dateCodes` — rendered after the order no in the cell/tooltip and
   in the PDA source row (2026-11-22, BUG-060 follow-up).
3. **PDA**: the planned-allocations section shows
   "Internal transfer <order_no>" (merged per transfer order); the collapsed
   chip shows `IT <orderNo>`.
4. **Scan gating**: `consumeAllocationSource` rejects transfer-sourced rows
   with a structured 409 `transfer_source_pending` naming the transfer order;
   the reel FIFO walk **skips** transfer promises (so older promises never
   block real sources) and only throws `transfer_source_pending` when no real
   source could cover the scanned qty. The PDA translates the structured error
   into a localized "finish the transfer first" toast.
5. **Manual pins**: `finishInternalTransferOrder` deletes manual
   picking-allocation pins on its items (RESERVE-release ledger rows, mirroring
   the engine wipe in `allocate.ts`) before the post-finish per-order
   re-allocation rebuilds against the materialized lots — a surviving pin
   would point at an already-consumed transfer item forever and be unscannable.

## Error contract

```json
{ "error": "transfer_source_pending", "message": "transfer_source_pending",
  "transferOrderId": "…", "transferOrderNo": "ITO-…", "shelves": ["S-30"] }
```

HTTP 409, same structured-`res` pattern as `no_room_for_part`. The PDA
`useErrorMessage()` translates `ApiError` bodies whose `error`/`message` is a
snake_case code with an existing `errors.*` key, passing the remaining body
fields as i18n params — this also fixes the other structured scan 409s
(`no_room_for_part`, `duplicate_reel_scan`) previously surfacing as raw JSON.

## Non-goals

- No change to the allocation engine's supply model or to the finish
  materialization/cross-dock fan-out.
- No "pick from the transfer in transit" capability — the goods become
  scannable only when the transfer finishes and the lots materialize.
