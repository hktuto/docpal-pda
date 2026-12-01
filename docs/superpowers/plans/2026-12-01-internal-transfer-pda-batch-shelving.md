# Internal Transfer PDA — grouped batch pick-and-shelve implementation plan

Date: 2026-12-01
Design: `docs/superpowers/specs/2026-12-01-internal-transfer-pda-batch-shelving-design.md`

## 1. Backend safety integrations

- Add a shared transfer-order row-lock helper and apply it to transfer-own writes and transfer-promise mutations.
- Add `shelf_code IS NULL` to promise adoption candidates and guarded whole/partial updates.
- Correct active transfer supply in allocator, manual-promise guard, stock search, and admin availability by subtracting diverted/directly-shelved packages before outstanding promises.
- Base finished-order put-away task synchronization on actual unshelved, undiverted package quantity.
- Extend existing transfer/picking/allocation/stock-search tests before adding the new writer.

## 2. Shared transaction primitives

In `internalTransferPicking.ts`, extract transaction-scoped source resolution/debit, package creation, package split/shelve, destination-lot credit, and finish-core helpers. Keep all public legacy response shapes and post-commit allocation behavior unchanged.

Align shelf-located destination-lot merge with the effective inventory unique key while retaining source lot-code snapshots on package/ledger history.

## 3. Batch planner, preview, commit, receipts

- New `internalTransferBatch.ts`: request normalization, authoritative detail eligibility, whole-batch planner, canonical plan hash, atomic execution, and receipt replay.
- Add preview/commit routes and snake_case errors in `routes/internalTransfer.ts`.
- Add `internal_transfer_batch_receipts` schema/export and generate one migration.
- Extend the transfer detail DTO with group keys, per-line shelfable quantities, and package `pickingPackageId`.
- New `internalTransferBatch.test.ts` plus integration regressions.

## 4. PDA services and pure state helpers

- Extend `services/types.ts`, `services/warehouse.ts`, and `adapters/backendWarehouse.ts`.
- Add `utils/internalTransferBatch.ts` for grouping, filtering, pending quantities, QR/manual conversion, and stale detection.
- Add focused Vitest and adapter tests.

## 5. PDA components and page

- Add `TransferGroupList.vue`, `TransferEntryDialog.vue`, and `TransferBatchConfirmModal.vue` under `components/internal-transfer/`.
- Rework `pages/internal-transfer/[id].vue` around one pending batch, retaining the advanced legacy flow and issue reporting.
- Wire hardware/camera scan routing, separate source/destination contexts, work lock, SSE/visibility reload, frozen retry, and uncommitted-work warnings.
- Add all three locale files' transfer/manual/error text.

## 6. References and delivery

- Update internal-transfer app docs, AI registry/code map, Chinese handoff guide, and backend API/schema/allocation/event/flow-config references.
- Keep UAT `PDA-029` stable, add the next CR record, regenerate `UAT-Test-Tracking.xlsx` from JSON.
- Run backend tests/typecheck and PDA tests/Nuxt prepare.
- Commit only this feature's files, leaving unrelated working-tree changes untouched.
- Stakeholder performs browser/device UAT after development.

## 7. Simplified per-date destination splitting (same-day revision)

- Remove the normal source-shelf card and generic custom-quantity actions. Expand each WCL group to one Split action per canonical date, including unshelved package-only remainders.
- Reuse the entry dialog with locked item/date; convert canonical detail dates back to warehouse label/manual format before preview. Exact per-date compatibility remains backend-authoritative.
- Auto-resolve allocated sources for all normal `all`/`manual`/`qr` entries. Keep physical source verification scoped to Advanced legacy allocation picks.
- Keep one destination per atomic commit; repeated Split → destination → confirm cycles split an item/date across shelves without a multi-destination API.
- Add date-row and no-source manual/QR regressions, update operator/developer references, add CR-075 under `PDA-029`, and regenerate the UAT workbook.

## 8. Remove Advanced / exceptions UI (same-day revision)

- Delete the entire Advanced details panel from `pages/internal-transfer/[id].vue`: source-shelf controls, allocation-row picks, package list/removal, issue form, and explicit Finish.
- Remove the associated state, scanner source branch, actions, unused imports/types, CSS, and obsolete source/Advanced translation keys.
- Keep backend routes and service contracts unchanged for compatibility; retain the read-only existing-issue banner.
- Update the design/operator/developer references and add CR-077 under stable `PDA-029`; CR-076 belongs to the separate CN receiving work.
