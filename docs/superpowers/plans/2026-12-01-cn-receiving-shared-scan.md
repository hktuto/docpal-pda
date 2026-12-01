# CN receiving shared scan — phase 1 implementation plan

Date: 2026-12-01
Spec: `docs/superpowers/specs/2026-12-01-cn-receiving-shared-scan-design.md`

## 1. Schema and concurrency primitives

- Extend `receiving_orders_cn` with monotonic `scan_revision`.
- Extend `receiving_cn_scan_events` with request ID/hash, source, serial,
  over-quantity and removal actor/time. Existing quantities stay untouched;
  backfill source from raw presence.
- Add partial unique indexes for request IDs (including tombstones) and active
  exact raw labels with decoded serials. Generate/review the Drizzle migration.
- Add `cnScanConcurrency.ts` using `DbOrTx`: lock the order row, recheck status,
  validate reviewed revisions and bump the revision once per state-changing
  operation. Both scan and admin order code use it without a circular import.

## 2. Aggregate scan safety

- Add `clientScanId`, `source` and optional `serialNo` to the route/domain/DTO.
- Trim before hashing/storage/dedup; hash a canonical fixed-field request.
- Under the order lock: replay an identical active request without credit;
  reject conflicting IDs and removed requests; reject an active exact raw label
  only when a serial was decoded. Translate named unique violations after tx
  rollback.
- Preserve part-only FIFO, over-receipt and scanned batch overwrite behavior.
- Distinguish `no_matching_item` from `no_open_matching_item`.
- Store event request/source/serial/over-quantity and return their identities in
  `lastScan`.

## 3. Atomic corrections, finalize and admin interactions

- Replace per-item PDA flag/reset with `scan-groups/flag|reset`, accepting the
  displayed line IDs and `expectedRevision`, returning full detail.
- Prevalidate the complete group flag before writing; skip resolved lines and
  reject an entirely resolved group. Group reset handles legacy credit,
  tombstones intersecting events and is a no-op when genuinely untouched.
- Reverse an individual event once; retain tombstones for idempotency/audit.
  Keep the existing no-batch-restoration limitation. Clear `mismatch_text` in
  all reset/reversal paths.
- Finalize locks first, checks status/revision, retains CR-047/BUG-044 behavior,
  and emits revision/operator identity. Admin reset shares the lock and keeps
  revisions monotonic.
- Admin item edits take the same lock. While scanning, reject changes to part,
  WCL identity, line quantity, PO number and PO line; non-structural edits bump
  revision and emit `receiving_cn.updated`.

## 4. Coherent detail and SSE

- Add `scanRevision` plus event request/source/serial/over-quantity/operator
  name to detail DTOs; normal detail includes active events only.
- Read the complete detail in a read-only `REPEATABLE READ` transaction.
- Extend existing item-updated/completed/reset payloads with revision and
  mutation/actor data; retain topics and the 500 ms trailing debounce.

## 5. PDA services and shared detail state

- Update `services/types.ts`, `services/warehouse.ts` and
  `adapters/backendWarehouse.ts` with new inputs, group methods and exact
  revision/request wire contracts.
- In `pages/receiving-cn-scan/[id].vue`, route every detail response through a
  revision-aware apply path; ignore older snapshots and reconcile active request
  IDs. Delete the local raw duplicate set.
- Capture revisions for flag/reset/removal/finalize reviews; reset gains a
  confirmation. Newer shared work closes review-sensitive dialogs but leaves
  manual entry open.
- Handle both I18nError and structured ApiError forms for duplicates, no-open
  parts, stale reviews, removed requests/events and terminal order states.
- Observe current-order completion/reset through `useWarehouseEvents`; suppress
  queue navigation for the page's own successful finalize so `/put-away` wins.
  A missed terminal event falls back to a clean inactive-task exit.

## 6. Request retry and shared history

- Add a Chrome-101-safe UUID utility with `getRandomValues` fallback.
- Adapt internal transfer's frozen-request retry pattern, additionally treating
  5xx as uncertain. Network/timeout/unreadable-success/5xx retain the exact body
  and ID; confirmed domain/validation failures clear them.
- Add opt-in request-ID/retry support to `ManualEntryModal` for CN only. Freeze
  uncertain edits/scans/close until reconciliation or explicit post-refresh
  discard. Other modal callers remain unchanged.
- Show actor, source, serial and over-quantity in scan history. Add all new copy
  to en-US, zh-HK and zh-CN.

## 7. Tests and documentation

- Extend `routes/receivingCnScan.test.ts` with concurrent same-line scans,
  request replay/conflict, serial/no-serial dedup, correction races, stale
  revisions, scan-vs-finalize and duplicate finalizers.
- Update admin reset/edit tests for tombstones, monotonic revisions and
  scanning-edit restrictions.
- Add PDA adapter, revision, UUID and pure pending-request tests without adding
  a component-test dependency.
- Fold implementation clarifications into the design spec. Update backend
  API/schema/SSE docs, receiving app docs/Chinese guide and AI registries.
- After delivery add a UAT feature record against the existing CN scan function
  and regenerate the workbook.

## Verification

```bash
pnpm --filter @warehouse/backend test
pnpm --filter @warehouse/backend build
pnpm --filter @warehouse/pda test
pnpm --filter @warehouse/pda nuxt prepare
pnpm --filter @warehouse/pda build
pnpm --filter @warehouse/admin test
pnpm --filter @warehouse/admin build
```

Manual two-client check on one unassigned CN order: normal scan + manual entry
converge with actor history; a serial raw label credits once; a newer scan
interrupts stale finalize review; completion closes the other client and blocks
later writes.

No production deployment, production data reset or APK release is included.
