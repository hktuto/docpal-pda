# Transfer promise adopts the transfer's already-picked packages (design)

Date: 2026-11-30
Status: implemented
Related: `2026-11-23-transfer-promise-direct-pick-design.md` (direct pick / divert),
`2026-11-17-internal-transfer-allocation-supply-design.md` (supply pool + finish fan-out)

## Problem

The 2026-11-23 direct pick lets a picking-order scan consume a transfer promise
mid-flight — but only while the transfer's reservation rows
(`internal_transfer_allocations`) still hold qty. Whoever scans first wins:

- picking order scans first → divert works, no finish needed;
- **the transfer's own picking scans first** (its dock reservation drained, an
  unshelved `internal_transfer_packages` row created) → the picking-order scan
  found nothing to consume, hit the transfer item's packaged-qty cap, and
  409ed a misleading `scan_qty_exceeds_required` (real case: HK2612-0148 /
  SZ-26110244, 240k pcs). The only way forward was finishing the transfer,
  which defeats the point of promising a picking order against it.

## Decision

When a promise scan's lot/dock consumption falls short (`left > 0`) because the
reservation rows are drained, the divert path now **adopts** the transfer
item's already-picked, unshelved, unlinked packages
(`internal_transfer_packages` with `picking_package_id IS NULL`, FIFO by
`created_date`) — those rows ARE the physical stock the promise points at.

### Adoption mechanics (`divertTransferPromiseSource`, apps/backend/src/db/picking.ts)

Per adoptable package row, `take = min(row.qty, left)`:

- **Whole-package take** → the caller's divert marker flips the row's
  `picking_package_id` to the new picking package (net-zero for the transfer
  item: same qty, same source, now excluded from finish/shelving).
- **Partial take** → the row is split: original shrinks (guarded, only while
  still unlinked) by `take`, a clone carries the taken qty and receives the
  divert marker. The remainder stays with the transfer's own pick and still
  shelves/arrives normally at finish.
- Portion fields mirror a fresh divert's: lot-sourced rows take the lot's
  snapshot (shelf/box/date/lot/COO/COW; `inventoryLotId` set for the PICK
  ledger pair), receiving-sourced rows take the itp snapshot with the line's
  `receiving_invoice_item_id` and carton `boxId`.
- No transfer-side counters change: picked_qty derives from the package SUM
  (net-zero), `recomputeTransferItem` needs no extra call, no source/ita
  writes — the transfer's own pick already debited the source.

### Packaged-qty cap moved to the end

The upfront `packagedQty + qty > item.qty` check (which fired before any
consumption and produced the misleading error) is replaced by an end-of-tx
check over the FINAL package sum: `SUM(internal_transfer_packages.qty) ≤
item.qty`, else 409 `scan_qty_exceeds_required` (tx rolls back). Adoption is
net-zero, fresh divert portions consume real reservations — the final-state
check is the honest invariant, and a blocked scan now surfaces as
`transfer_source_pending` (naming the transfer) instead of a qty error.

### Reversal needs no new case

`reverseScannedPackageTx`'s per-itp branches are source-driven and symmetric:
an adopted lot-sourced row restores the lot qty + (re)creates the ita
reservation; an adopted receiving-sourced row restores the line's picked_qty +
ita. Either way the goods return to the transfer's PENDING-PICK reservation
state (same semantics as a fresh divert's reversal), the promise allocation is
bumped back, and the itp row is deleted. Verified by test
("adopted package removal restores the transfer's pre-pick state").

### Auto-finish interplay (UAT 2026-11-28 unchanged)

An adoption that leaves the transfer item fully picked still triggers the
auto-finish hook. The finish sees the promise allocation already consumed
(promise row 0/deleted) and the adopted packages excluded
(`picking_package_id IS NOT NULL`), so nothing materializes for the adopted
qty; a partial adoption's SPLIT remainder materializes/shelves normally.
Fully-adopted transfers finish cleanly with no put-away task.

## Error contract

- The misleading upfront `scan_qty_exceeds_required` is gone: a promise whose
  stock is on the transfer reports `transfer_source_pending` (with order no +
  shelves) unless adoption can cover the scan.
- `scan_qty_exceeds_required` survives only as the post-state invariant
  violation (concurrency over-pick on the transfer item).

## Tests

`src/db/picking.test.ts` (dock-source fixtures built inline — the demo seed
has no receiving line for the transfer part):

1. full adoption after the transfer's own pick — scan succeeds, the transfer's
   package row flips to the picking package, receiving picked_qty untouched,
   transfer auto-finishes cleanly;
2. partial adoption splits the row — remainder stays unlinked and the finish
   creates the 200-qty put-away shelving task;
3. removal of an adopted package returns the goods to the transfer's
   reservation state (itp deleted, ita recreated, promise bumped).

Also removed a leftover `console.log("DEBUG promise branch…")` from the reel
scan's promise branch.

## Out of scope / unchanged

- The transfer's own picking flow, finish fan-out, shelving — untouched.
- Promise allocation bookkeeping (reduceAllocation / bumpTransferPromiseAllocation) —
  untouched; the caller reduces the promise exactly as for a fresh divert.
