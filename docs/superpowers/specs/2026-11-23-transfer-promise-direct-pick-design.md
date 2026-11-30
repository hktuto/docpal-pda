# Transfer promise direct pick — scan the transfer's shelf without finishing the transfer (design)

Date: 2026-11-23
Status: implemented (superseded in part by
`2026-11-30-transfer-promise-adopt-picked-packages-design.md` — dock-sourced
promises CAN divert, and promises whose transfer was already picked adopt its
packages)
Related: `2026-11-17-internal-transfer-allocation-supply-design.md` (supply pool),
`2026-11-21-transfer-allocation-source-display-design.md` (display + 409 gating)

## Problem

A transfer-sourced picking allocation (promise) is only display: the operator
sees "Internal transfer TR-TEST-001 · S-39" but scanning the reel on shelf
S-39 still 409s `transfer_source_pending` — the goods must first be picked and
finished through the transfer's own PDA flow, then re-allocated. Two walks for
one physical trip.

## Decision

The picking-order scan consumes the transfer promise DIRECTLY from the
transfer's from-side allocated lots — the same lots the transfer's own PDA
picking would consume. The transfer's books stay consistent: the diverted qty
counts as picked on the transfer item, and the transfer finish never
materializes it (those units ship with the picking order instead of arriving
at the destination pair).

### Scan-time flow (`consumeAllocationSource` transfer branch)

For a promise whose transfer item has from-side LOT allocations
(`internal_transfer_allocations` FIFO by date code):

1. Candidate lots = the transfer item's ita lot rows (`qty > 0`). A
   dock-sourced promise (no ita lots) still 409s `transfer_source_pending`
   — there is no shelf to fetch from.
2. Label match mirrors the normal lot-pick rules: scanned shelf/box must
   match the lot in require-* shelf-scan modes (physical truth: the lot is
   chosen among the item's ita lots AT the scanned location), the scanned
   date code must be equal-or-older than the lot's, the lot code hard-matches
   unless the synced code is blank.
3. Consumption per lot (all inside the caller's tx):
   - `inventory_lots.total_qty -= take` (guarded decrement — a concurrent
     scan can drain the reel);
   - shrink the ita row (`qty -= take`, delete at 0) + `recomputeLot` — the
     union recompute drops the released reservation from `allocated_qty`;
   - INSERT an `internal_transfer_packages` row (source lot snapshot, qty,
     `picking_package_id` = the picking package this consumption lands in —
     the divert marker) and `recomputeTransferItem` — `picked_qty` counts it,
     the item flips to `picked` when fully consumed;
   - the transfer order flips `allocated → picking` like its own first pick;
   - the picking portion is a plain `inventory_lot` portion — the picking
     package, PICK ledger pair (reserved/on_hand −take, referenced to the
     picking item) and every downstream display work unchanged.
4. No work-lock check on the transfer order (the user opted for steal): a
   concurrent transfer picking session simply sees the remaining qty shrink
   on its next load; every counter is guarded/recomputed.

The picking allocation row still shrinks via `reduceAllocation` (caller) —
the promise's remaining qty stays visible until fully consumed.

### Package ↔ divert linkage

`internal_transfer_packages.picking_package_id` (new column, migration 0079)
links a diverted package to its picking package. Reel scans may mix sources:
divert portions get their OWN unbound `picking_packages` rows (one per
portion) so the linkage stays exact; normal portions keep the single-package
behavior.

### Reversal (`reverseScannedPackageTx`)

Remove-scan / remove-package / admin order reset look up
`internal_transfer_packages WHERE picking_package_id = package.id` and, per
row: restore the ita row (`qty += `, recreate when the re-allocation wiped
it), delete the divert row (recomputeTransferItem drops picked_qty),
recomputeLot. The picking side bumps the PROMISE allocation
(`internal_transfer_item_id`) instead of creating a lot allocation; ledger
PICK +qty pairs as usual. The standard lot-branch `bumpAllocation` is skipped
for fully diverted packages.

### Finish / put-away exclusions

Diverted packages never materialize at the destination: `takeTransferPackages`
(finish cross-dock), the put-away remainder count, the shelving candidates and
the queue's `unshelvedQty` all add `picking_package_id IS NULL`. The
transfer's own package-removal endpoint refuses diverted rows (409
`diverted_package`).

## Error contract

Unchanged `transfer_source_pending` (409) for dock-sourced promises and for
reel-scan shortage covered only by promises. New client behavior: the PDA
shelf scan now MATCHES transfer promises (shelf codes join the box-match
lookup) so scanning S-39 sets the pending shelf and the reel scan commits
through the divert path.

## Non-goals

- No divert for dock-sourced (receiving) transfer supplies — the transfer's
  own picking handles those; the 409 naming the transfer stays. (2026-11-30:
  dock-sourced divert landed via the recvRows branch, and the
  transfer-already-picked case adopts its packages — see the follow-up spec.)
- The picking order's finish / pack flows are untouched (a diverted package
  is a normal lot-sourced package).
