# 2026-12-16 — Allocation history archive (allocation_history)

Owner decision 2026-12-13 (plan A). The `allocations` table physically deletes
rows on release / steal / recompute wipe, so once an allocation leaves, the
RESERVE ledger's `reference_id` dangles and the admin picking detail loses the
released / picked allocation lines entirely (HK order
`01M9A34DJP8NBMGNBX2PWQGSZ6`: allocations 0 rows, 明細數 table empty).

## Storage — migration 0105

`allocation_history` (idempotent `CREATE TABLE IF NOT EXISTS`, pattern of
0097/0100/0103; no FKs — history must survive the deletion of the rows it
references):

- `id` fresh `gen_random_uuid()` (NOT the allocation id; `allocation_id` keeps
  the original for ledger tracing)
- `picking_order_id` / `picking_item_id` (+ btree indexes on both)
- `qty` (full row qty on deletes; the shrunk-away portion on partial qty
  reductions — the surviving row keeps its remainder live), `manual`
- source refs: `inventory_lot_id` / `receiving_invoice_item_id` /
  `receiving_order_id` / `internal_transfer_item_id`
- denormalized display snapshot: `part_no` `shelf_code` `lot_code`
  `date_code` `coo` `cow` (COALESCE lot → receiving item → picking item, same
  order as the ledger rows) — taken at archive time so the row stays readable
  after its source rows are later purged
- `reason` `actor_id` `archived_at`

Remote drift check (2026-12-16, WCL VPN): HK 192.168.3.99 / SZ 192.168.6.99 /
SH 192.168.36.99 all at migration 0104 (`ac115bf8…`), identical `allocations`
columns, no `allocation_history` — clean to apply.

## Archive sites (all inside their own transaction)

Helper `src/db/allocationHistory.ts`:
`archiveAllocationDeletes(tx, { where, reason, actorId })` — one
data-modifying CTE (`DELETE … RETURNING` → `INSERT INTO allocation_history
SELECT … FROM doomed JOIN picking_items/lot/receiving`) so the archive never
sees rows the DELETE didn't remove; `archiveAllocationShrink(tx, …)` for the
qty-reduction sites (archives the `take` portion).

| Site | File | Reason |
|---|---|---|
| Scoped recompute wipe (allocateForPickingOrder / allocateForReceivingOrder) | allocate.ts L810 | `reallocated` |
| Full recompute wipe (allocateAll) | allocate.ts L2201 | `reallocated` |
| Admin per-item allocation remove | allocate.ts L1226 | `released` |
| Override steal (delete + boundary shrink) | allocate.ts L1372 | `stolen` |
| Admin allocation transfer between items (delete + shrink) | allocate.ts L1913 | `reallocated` |
| Status override / cancel-cron release | picking.ts releaseAllocationsForItemsTx L4024 | `released` |
| Picking scan consumption (reduceAllocation) | picking.ts L246 | `picked` |
| Snapshot restore victim releases (delete + shrink) | allocationSnapshot.ts L379 | `reallocated` |
| Admin allocate-form release (delete + shrink) | pickingAllocateForm.ts L298 | `released` |
| Put-away dock auto-release (01M9A34D… incident) | putawayRelease.ts L125 | `auto-released` |
| Transfer promise manual remove | internalTransferAllocate.ts L1320 | `released` |
| Transfer finish manual-pin cleanup | internalTransferPicking.ts L1213 | `released` |
| Transfer line cancel promise wipe (cron, actor NULL) | cancelInvoice.ts L467 | `released` |
| Confirm-arrival re-allocate (delete + shrink) | receivingReallocate.ts L206 | `reallocated` |
| UAT inventory wipe | routes/admin/uatInventoryWipe.ts | `wipe` |

Merge-add sites (`qty = qty + …`) archive nothing — only removals/shrinks do.
`reduceAllocation`'s conditional decrement throws 409 into the caller's
transaction, so a phantom archive is impossible (rolls back with the tx).

## Display

- Backend: `PickingItemDetail.archivedAllocations: PickingArchivedAllocationDetail[]`
  — `getPickingOrderDetail` reads `allocation_history` per order's items
  (flat denormalized rows, `ORDER BY archived_at`).
- Admin `OrderDetailView` (flat + grouped) and `PickingFinishedView`
  明細數 table: archived rows render muted below the live rows via
  `allocations/ArchivedAllocationRow.vue` — source text from the snapshot
  (shelf/date-code/lot, receiving order, transfer), `x qty`, reason in human
  words (`allocReason.*` i18n, three locales) + archived-at time. Grouped
  mode aggregates the member lines' history rows.

## Verification

- `src/db/allocationHistory.test.ts`: one test per reason family
  (released / picked / stolen / auto-released / reallocated) + the detail
  payload test.
- Targeted suites (no full suite per multi-task rule): allocate, picking,
  allocationSnapshot, putaway, cancelInvoice, cancelTransfer,
  internalTransferPicking, internalTransferAllocate, receiving,
  receivingReallocate, reconcileWipeRestore, routes/admin allocation +
  pickingStatusOverride + uatInventoryTools — all green; backend tsc clean;
  admin vitest 141 pass; admin typecheck zero new errors (baseline 37).
- `ALL_TABLES` reseed list gained `allocation_history` (no inbound FK —
  listed explicitly or archived rows leak across re-seeds).
