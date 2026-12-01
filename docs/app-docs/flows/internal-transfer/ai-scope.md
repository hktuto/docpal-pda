# Internal Transfer — AI Scope and Remarks

## In scope

- Read-only admin list/server paging over upstream-synced
  `internal_transfer_orders` / `internal_transfer_items`.
- Per-order Re-allocate (`allocateForInternalTransferOrder`): order-scoped
  wipe/rebuild of `internal_transfer_allocations`, sources restricted to the
  `from_` pair, shelf FIFO then dock FIFO, manual pins survive.
- Manual source add/remove with ledger + counter maintenance.
- Per-item picking promises through `allocations.internal_transfer_item_id`;
  availability and stock-search views net those promises plus packages already
  diverted or directly shelved.
- Admin Confirm/Unconfirm (`pending ↔ allocated`) — the PDA queue gate.
- PDA queue/detail and work lock. Legacy allocation-capped scans, package
  removal, issue reporting, explicit finish, and native finished-order shelving
  remain backend/service contracts only; their Advanced PDA controls are removed.
- Direct grouped batch preview/commit: WCL-item grouping, checkbox remainder,
  real-label quantity/batch input, per-date-code Split quantity rows (including
  package-only remainders), automatic allocated-source resolution for all
  normal modes, destination review, one atomic pick-and-shelve transaction,
  automatic finish when fully picked, and durable retry receipts.
- Promise protection across unshelved packages and remaining allocations;
  package splits at custom/promise boundaries. Adoption excludes packages with
  a destination shelf.

## Out of scope

- Dock pre-passes (PO/perfect-match pinning) in transfer runs.
- Cross-table steal: a picking override-steal never reclaims transfer rows.
- `part-demand` does not list transfer demand.
- Boxes / measuring / verify / shipping for transfer packages (transfers never
  ship).
- Assignee routing on the transfer queue.
- Persistent local batch drafts across app restart, multiple destinations in
  one batch, and a new wrong-destination reversal endpoint.
- No new on/off setting: the grouped UI is the complete operator flow everywhere;
  no Advanced / exceptions section remains on the PDA detail.

## Key files

- `apps/backend/src/db/internalTransferAllocate.ts` — source engine + manual
  actions/promise helpers.
- `apps/backend/src/db/internalTransferAvailability.ts` — WCL group identity,
  authoritative per-item shelfable quantities, consumed-package supply SQL,
  and transfer-order lock helpers.
- `apps/backend/src/db/internalTransferPicking.ts` — queue/detail, shared source
  resolution/debit, package scan/split/shelve primitives, finish core, legacy
  endpoints.
- `apps/backend/src/db/internalTransferBatch.ts` — batch planner, preview/hash,
  atomic commit, auto-finish, receipt replay.
- `apps/backend/src/db/internalTransferPutAway.ts` — task lifecycle from actual
  unshelved, undiverted packages.
- `apps/backend/src/routes/internalTransfer.ts` — PDA legacy + batch routes.
- `apps/backend/src/db/schema/internalTransferBatch.ts` — app-owned commit
  receipts (migration 0087).
- `apps/pda/pages/internal-transfer/[id].vue` — continuous batch page with no
  Advanced/legacy operator controls.
- `apps/pda/components/internal-transfer/` — grouped list, quantity editor,
  multi-entry review.
- `apps/pda/utils/internalTransferBatch.ts` — pure grouping/date-row/filter/pending logic.

## Remarks

- Active per-item shelfable quantity is `max(0, A + U - R)`: remaining source
  allocations + unshelved/undiverted packages − outstanding picking promises.
  Finished remainder is exactly `U`. Never substitute `qty - picked_qty` and
  never net promises across grouped lines.
- Finish protects/consumes unshelved packages FIFO. The batch planner protects
  the same prefix before offering a remainder. Existing package shelving writes
  only PUT_AWAY; new allocation picks also write the source PICK pair.
- `picked_qty` includes unshelved, shelved, and diverted packages and remains
  historical after finish consumes promised packages. Do not recompute it as a
  post-finish shelving quantity.
- Active transfer supply for new promises subtracts packages where
  `picking_package_id IS NOT NULL OR shelf_code IS NOT NULL`, then outstanding
  promises. Otherwise destination stock would also be offered as future supply.
- Normal `all`/`manual`/`qr` batches all use server-resolved allocated sources;
  the server-derived bypass is not a request field. Only destination is scanned.
  Legacy source fields remain accepted/hashed for receipt compatibility. Legacy
  `pickingShelfScan` endpoints are unchanged but no longer exposed on this PDA page.
- Split dates are canonical in detail/date-row helpers, converted to warehouse
  label/manual format for the request, and rendered with brand formats only for
  display. Raw allocation/package quantities are not exact per-date eligible
  limits; backend preview rejects insufficient compatible stock without clamping.
- Batch previews write nothing. Commit replans under the order-row lock and
  rejects a changed hash with `plan_changed`. Stable batch IDs and
  `internal_transfer_batch_receipts` make a lost-response retry safe.
- `put_away_tasks` is created only for actual finished `U > 0`; direct active
  shelving creates no task and the last remainder completes it.
- Destination shelf-lot merge follows `inventory_lots_unique_lot` (which does
  not include `lot_code`); package/ledger history retains the source lot code.
- Sync is insert-only on upstream-owned columns; all app state/receipts stay in
  app-owned tables.
