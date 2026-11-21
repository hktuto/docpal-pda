# Pack-at-Verify (deferred boxing) — Implementation Plan

Date: 2026-11-20
Spec: `docs/superpowers/specs/2026-11-20-pack-at-verify-design.md` (decisions locked 2026-11-20)

Replaces the 2026-11-19 verify-stage-packing plan (its `packingStage` config was
never implemented — no trace in `config.ts`; this plan removes the old flow
outright, no config mode).

## 0. Plan-time decisions (**user-approved 2026-11-20**)

- [x] **Delete picking-time box endpoints outright** (spec offered delete vs
  keep): `box-each-unboxed`, `add-all-unboxed`, scan-into-box adapter method
  (already dead — no callers), plus `cancelShippingBox`/`updateShippingBox`
  (their only consumers are the deleted box UI / `BoxMeasurementsModal`). The
  new `POST /packages/:id/move` is the correction path; the admin console's
  boxes table is read-only and never called these.
- [x] **Delete `pages/measuring/` in phase 1, not phase 2** (spec says phase 2,
  but phase 1 deletes `MeasureBox.vue` + the measuring backend — the pages
  would not compile. They are unreachable either way: home tile hidden,
  backend gone). Phase 2 then only removes the step key, measuring columns,
  and box size/weight columns.
- [x] **No order-status flip on pack completion.** Today
  `completeVerifyTask` flips `picking_finished → measuring_finished`; with
  verify gone nothing needs it — packaging derivation already accepts
  `picking_finished`, shipping is box-based. New orders never enter
  `measuring_finished`; the enum value stays for historical rows (phase 2
  cleanup).
- [x] **Pack lock reuses `acquireWorkLock`/`releaseWorkLock`**
  (`src/db/picking.ts` L952/L997, 10-min TTL from `src/db/allocate.ts` L84) on
  the picking-order row — zero new columns. The completing scan calls
  `releaseWorkLock`.
- [x] **`cancelInvoice.ts` L227–240** reads `shipping_boxes.status` for a
  transaction-log `fromState`; after the column drop, log `fromState:
  'packed'` (constant). Behavior (empty boxes deleted, boxed packages →
  `put_back_tasks`, box keeps other orders' items) is otherwise unchanged.
- [x] **Inner-label dedupe needs no new table:** a used raw = a raw matching a
  `label_prints` payload row whose linked `packageId` already has
  `label_verified` — derivable from existing data (same raw↔params SQL as
  today's `paramsContainRaw`, `src/db/verify.ts` L55, ported into the pack
  scan).

## 1. Schema migration (`apps/backend/drizzle/0073_*.sql`)

- [ ] Drop table `verify_tasks` + its unique index.
- [ ] Drop columns `shipping_boxes.status`,
  `shipping_boxes.carton_label_verified`, `carton_label_verified_at`,
  `carton_label_verified_by`. (Keep `assignee`, size/weight/destination,
  `source_shelf_box_id` — inert until phase 2.)
- [ ] Keep `picking_packages.rescanned_qty` / `verify_verified` /
  `label_verified` (reused as pack credit + flags; no close/reopen resets —
  delete those resets with their functions).
- [ ] Update `src/db/schema/picking.ts` types (+ `picking_tasks.step` union
  gains `'pack'`), regenerate via `pnpm --filter @warehouse/backend
  db:generate`; update `docs/backend/schema-tables.md` (drop `verify_tasks`,
  box status/carton columns).

## 2. Backend removals

- [ ] Delete `src/routes/verify.ts`, `src/db/verify.ts`, `src/routes/measuring.ts`,
  `src/db/measuring.ts` (port `labeledOrderIds` L45 + `paramsContainRaw` L55
  into `src/db/pack.ts` first).
- [ ] `src/db/picking.ts`: delete `verifyPackage` (L2792), the verify-task
  spawn in `advanceAfterPickingFinish` (L3417–3450), `closeShippingBox`
  (L3344), `reopenShippingBox` (L3671), `cancelShippingBox` (L3305),
  `updateShippingBox`, `prefillShippingBoxFromSources` (L585),
  `claimShelfBox` (L2437), `boxEachUnboxedPackage` (L3193),
  `addAllUnboxedToShippingBox` (L3140), `listOpenShippingBoxes` (L806).
  Keep `assignPackageToBoxTx` / `assertBoxCooCompatible` (L336) — reused by
  pack scan + move.
- [ ] `src/routes/picking.ts`: delete `POST /packages/:id/verify` (L338),
  `POST /picking-orders/:id/claim-shelf-box` (L319), `POST
  /picking-orders/:id/box-each-unboxed`, `POST /shipping-boxes/:id/close`,
  `/reopen`, `/cancel`, `/add-all-unboxed`, `DELETE
  /shipping-boxes/:id/packages/:packageId` (L412), `PATCH /shipping-boxes/:id`,
  `POST /picking-orders/:id/boxes` (superseded by `POST /shipping-boxes`).
- [ ] Grep sweep after deletions: `verify_tasks|closeShippingBox|reopenShippingBox|
  claimShelfBox|listMeasuringBoxes|scanItemCompleteBox|completeVerifyTask`
  must return nothing (watch `src/db/cancelInvoice.ts`, `putback.ts`,
  `taskAssignments.ts`, admin DTOs).

## 3. Backend: new pack domain

New `src/db/pack.ts` + `src/routes/pack.ts` (thin route over tx-wrapped
domain, `actorFrom(c)`):

- [ ] `GET /pack-orders` — derived queue: `status='picking_finished'`, both
  label pendings false, and remaining pack work (any non-cancelled package
  with `rescanned_qty < qty OR shipping_box_id IS NULL`). Progress
  (picked/packed totals), work-lock holder, assignee from `picking_tasks`
  (`step='pack'`) via the existing `assigneeFilter` pattern
  (`src/db/user-scope.ts`).
- [ ] `POST /pack-orders/:id/lock` — acquire/release; reuse
  `acquireWorkLock`/`releaseWorkLock` (409 `lock_held`).
- [ ] `GET /pack-orders/:id` — order header; pick-truth groups per part +
  batch anchor (`scanned_*` fallback source snapshot) with totals /
  rescanned / boxed / remaining / per-package box ids; the order's boxes with
  contents; label-mode on/off (`labeledOrderIds`).
- [ ] `POST /pack-orders/:orderId/scan` `{ raw, boxId, identity, qty? }` —
  one transaction:
  1. Assert work-lock held + box exists + unshipped.
  2. Match: this order's packages with remaining credit first (part + batch
     anchor); else other pack-ready orders' (finished + label stages
     cleared); ambiguous across orders → 409.
  3. Label mode (matched order has ≥1 active internal rule): `raw` must equal
     a param value of that order's `label_prints` payload rows and not be
     already used (linked package already `label_verified`) → stamp
     `label_verified`; hard-compare decoded part/COO/date code vs the
     credited package's `scanned_*` (409 `label_item_mismatch`). Non-label
     raws fall back to plain aggregate matching.
  4. Credit FIFO across the group's packages, capped at remaining (`qty`
     default = decoded label qty); every credited package gets
     `shipping_box_id = boxId`; `verify_verified = true` on first credit.
  5. One-COO-per-box via `assertBoxCooCompatible` on the box's resulting
     composition (409 `box_coo_mismatch` rolls back).
  6. On completion (all non-cancelled packages `rescanned_qty >= qty AND
     shipping_box_id IS NOT NULL`): `releaseWorkLock`.
  7. `emitEvent` `packing.scan_credited` on `/pack-orders` +
     `/shipping-orders`.
- [ ] `GET /shipping-boxes` — rewrite of `listOpenShippingBoxes`: unshipped
  boxes with ≥1 package (id, creator order no, package count, distinct COO,
  last activity). Feeds the pack-page box switcher.
- [ ] `POST /shipping-boxes` — create empty box (creator = pack order;
  `nextBoxId(tx, 'shipping')`; no status/prefill).
- [ ] `DELETE /shipping-boxes/:id` — only when empty + unshipped.
- [ ] `POST /packages/:id/move { boxId | null }` — set `shipping_box_id`
  without touching credits; COO rule enforced when boxing
  (`assertBoxCooCompatible`); re-checks completion (order re-enters queue when
  left incomplete). Emits `packing.box_updated`.
- [ ] `POST /shipping-boxes/:id/print-carton { ruleId, printer? }` — box must
  have ≥1 package; rule active, `label_type='carton'`, matches the box's
  creator order; params = `buildLabelPrintParams` carton branch
  (`src/db/labelPrintParams.ts` L220) filtered to this box; print via the
  `/print/*` proxy; record `label_prints` (payload row carries
  `shippingBoxId`); reprints allowed; emits `packing.carton_printed`.
  Box create/delete emit `packing.box_created` / `packing.box_updated`.

## 4. Backend adjustments

- [ ] `finishPickingOrder`: delete the verify-task spawn — nothing spawns at
  finish; the order is pack-ready when label stages clear. Label-stage
  mechanics (`label_printing_pending` / `labeling_pending` and their finish
  handlers) unchanged.
- [ ] Carton filter at finish: `GET /picking-orders/:id/label-print-rules`
  (route L132–141) filters `label_type='carton'` out of `matches`;
  `POST /picking-orders/:id/label-print` 409s on a carton ruleId.
- [ ] `src/db/packaging.ts` `packagingPendingWhere` (L62–80): replace "no box
  holding its packages with `status <> 'closed'`" + verify-task gate with
  per-package check: every non-cancelled package `shipping_box_id IS NOT NULL
  AND rescanned_qty >= qty`.
- [ ] `src/db/shipping.ts` `readyToShipWhere` (L41–50): `sb.status='closed'` +
  verify-task gate → "has ≥1 package, `shipped_at IS NULL`". Keep the
  packaging gate (unchanged).
- [ ] `src/db/cancelInvoice.ts`: `fromState` constant (see §0).
- [ ] Events (`src/db/events.ts` `emitEvent` + `docs/backend/event-catalog.md`):
  add `packing.scan_credited`, `packing.box_created`, `packing.box_updated`,
  `packing.carton_printed` on `/pack-orders` (+ `/shipping-orders` where box
  contents matter). Nothing to remove — no verify/measuring event types exist
  today.

## 5. PDA (`apps/pda`)

- [ ] `pages/picking/unified/[id].vue` + legacy `pages/picking/[id].vue`:
  remove `<PickingBoxesSection>` / `<ChooseBoxDialog>`, the "Use whole box"
  banner + `claimBox()`, `closeBox`, `boxEachUnboxed`, `scanIntoBoxId`/
  `chosenBox` foreign-box state, and the unused `.armed-banner` CSS. Pick
  scan → Finish, nothing else box-related.
- [ ] Delete `components/picking/PickingBoxesSection.vue`,
  `components/picking/ChooseBoxDialog.vue`, `components/MeasureBox.vue`,
  `components/BoxMeasurementsModal.vue`, `utils/verifyDisplayGroups.ts`,
  `utils/measuringAggregateMatch.ts`, the `matchMeasuring` branch +
  `ScanTask` measuring/verify plumbing in `composables/useScanMatchers.ts`,
  `pages/verify/`, `pages/measuring/`.
- [ ] New `pages/pack/index.vue` — queue list (order no, progress
  picked/packed, lock holder); `useVisibleReload(load, ["/pack-orders"])`.
- [ ] New `pages/pack/[id].vue` — current-box banner, box switcher dialog
  (list from `listShippingBoxes()`, no QR), New Box action, single scan
  stream: hardware scan → `decodeLabel` (`utils/labelDecode.ts`, decode
  authority unchanged) → `POST /pack-orders/:id/scan { raw, boxId, identity
  }` → toast result / show 409 message; per-box contents with
  move-out/move-to (`POST /packages/:id/move`); per-box "Print outer label"
  (`print-carton`); progress header from `GET /pack-orders/:id`; work-lock
  acquire/release on open/leave. Matching is server-side — no client matcher.
- [ ] `pages/index.vue`: verify tile → `/pack` (label Pack/裝箱); hide the
  measuring tile. `useFlowSteps` unchanged (step keys stay parseable).
- [ ] `utils/viewConfig.ts`: restyle the `verify` list key for the pack queue
  (title order no, meta progress, chip catalog gains pack-progress fields);
  leave the parser lenient so stale `measuring` keys in existing configs
  don't break `/config`.
- [ ] `services/adapters/backendWarehouse.ts` + `services/warehouse.ts`:
  delete verify/measuring/box-lifecycle methods (see §2); add
  `getPackOrders`, `lockPackOrder`, `getPackOrder`, `scanPack`,
  `listShippingBoxes` (rewritten), `createShippingBox`, `deleteShippingBox`,
  `movePackage`, `printCartonLabel`.
- [ ] i18n (`layers/i18n/i18n/locales/{en-US,zh-CN,zh-HK}.ts`): add `pack.*`;
  remove `verify.*`, `measuring.*`, `boxMeasurementsModal.*`, the
  `picking.boxesSection.*` / `picking.chooseBoxDialog.*` /
  `picking.detail.boxMatch*` / dead `picking.scanSession.scanIntoBox*` keys.

## 6. Admin (`apps/admin`)

- [ ] `pages/shipping/index.vue`: box size/weight columns stop populating
  (backend no longer writes them) — leave rendering, phase 2 removes columns.
- [ ] Task assignments (`pages/task-assignments.vue`,
  `composables/useStepAssignees.ts`, backend `src/db/taskAssignments.ts`):
  `measuring`/`verify` flows → `step='pack'` side rows on `picking_tasks`.
- [ ] `components/picking-orders/OrderDetailView.vue` boxes table +
  `PickingFinishedView.vue`: drop the measuring/verify assignee columns and
  `verifyTaskId` DTO field; keep the read-only box list.
- [ ] `docs/uat/functions.json`: rename PDA-021 → pack queue, PDA-022 → pack
  order page (ids stay stable; measuring PDA-019/020 become unreachable —
  mark in name, don't remove).

## 7. Tests

Backend (`node:test`; delete `src/db/verify.test.ts`,
`src/db/measuring.test.ts`; new `src/db/pack.test.ts`):

- [ ] Pack scan: aggregate credit + box write; FIFO spanning; remaining cap;
  batch-anchor mismatch 409.
- [ ] Label mode: inner-label dedupe (second scan of same raw 409),
  `label_item_mismatch`, non-label raw fallback on a label-matched order.
- [ ] Cross-order: credits another finished order's package; rejects
  unfinished / label-pending orders; ambiguity 409.
- [ ] COO mix 409; box create; empty-box delete guard; package move (credits
  unchanged, COO enforced).
- [ ] Completion: completing scan releases the lock + order leaves the queue;
  order re-enters when a package is moved out of its box.
- [ ] Carton rules filtered from finish print rules; carton ruleId 409;
  per-box carton print recorded in `label_prints`, reprint allowed.
- [ ] `packaging.test.ts` / `shipping.test.ts`: derivations on the new
  definitions (boxed+rescanned / ≥1 package unshipped); `picking.test.ts`:
  finish no longer spawns tasks; `cancelInvoice` put-back behavior unchanged.

Web (`vitest`): delete `verifyDisplayGroups.test.ts`,
`measuringAggregateMatch.test.ts`; new pack scan-dispatch + page-state tests
mirroring the backend cases at the client boundary; adjust
`useScanMatchers` tests.

## 8. Docs + UAT

- [ ] `docs/app-docs/flows/`: replace `verify/` with `pack/` (overview,
  steps, ai-scope), rewrite `picking/` (no boxing), touch `packaging/`,
  `label-printing/`, `measuring/`; `ai/feature-registry.md`,
  `ai/code-map.md`.
- [ ] `docs/backend/`: rewrite `verify-measuring.md` → pack flow; update
  `label-printing.md`, `flow-config.md` (step keys), `event-catalog.md`,
  `schema-tables.md`.
- [ ] `AGENTS.md` verify/measuring summary line; `docs/dev-guide-zh/flows/`
  picking + verify chapters.
- [ ] UAT tracker: feature row `docs/uat/features/CR-066.json` citing this
  spec/plan; regenerate `node scripts/gen-uat-xlsx.mjs`.

## Execution log (kept current — read this first after context compression)

**Status: phase 1 IMPLEMENTED + SIT round 1 feedback applied (2026-11-21).
Uncommitted working tree. Backend 591/591, PDA 464/464, builds clean.**

- Migrations: `0073` (drop verify_tasks, box status/carton columns, picking_tasks
  `pack` step), `0074` (`pack_scans`), `0075` (`picking_orders.pack_confirmed_at/by`).
- Backend: `src/db/pack.ts` + `src/routes/pack.ts` — queue, detail (incl.
  `order.cartonRule`, `scans[]`, `packConfirmedAt`), lock, scan (part-level
  matcher + raw-equality physical-label gate + duplicate guard + pack_scan
  insert + COO by scan), `confirmPackComplete`, `movePackScan`/`removePackScan`,
  boxes create/delete (guard counts packages AND scans), package move (scan
  rows follow), per-box carton print. Packaging box set = scans ∪ packages.
- PDA: `pages/pack/index.vue` + `[id].vue` — queue, work-lock
  (`usePackWorkLock`), no banner, New/Import box buttons, tap-to-select box
  cards (Current badge/highlight), grouped scan summaries + one row per scan
  (Move/Remove), confirm-completion panel, `pack.errors.*` i18n.
- Deviations beyond spec §amendments A1–A7: `useLabelScanReview` not reused
  (server-side matching made it moot); `deleteShippingBox` has service+endpoint
  but no UI; serial-attribution gate from the morning round was folded into
  the general raw-equality gate (serial is informational — raw equality is the
  proof).
- SIT base: local `warehouse_sz` clone (verify_tasks emptied, the one
  measuring_finished order flipped). Order GZ2610-0104
  (id `01M4TBNH99VA92KZACMWNAZY79`) reset via resetPickingOrderProgress +
  re-allocate + status→allocated for retests. **Backend restart needed after
  each pull (auto-migrations).**
- SIT round 7 (2026-11-21): admin picking-order detail 入箱記錄 packageCount
  was last-write-wins like the packaging box count — generalized amendment A6
  to ALL box-content derivations: admin detail, packaging per-box count,
  shipping feed/gates/ship-actions/detail, carton-label param builders
  (`PickingOrderDetail.packScans[]` + `boxContents()` helper in
  labelPrintParams.ts), pack `box_empty` guard, cancel-invoice empty-box
  detection (+ deletes the cancelled packages' scan rows), and Reset order
  (+ deletes the order's/boxes' scan rows, clears `pack_confirmed_*`).
  Backend 591/591.
- Known: backend serial test suite has an order-dependent flake (deleting 3
  test files shifted glob order; failures rotate across untouched domains,
  all pass in isolation; suite green repeatedly). Pre-existing PDA/admin
  vue-tsc errors (~79) unrelated.
- Phase 2 (2026-11-21, spec 2026-11-21-pack-at-verify-phase2-design.md):
  migration 0076 flips `measuring_finished` rows to `picking_finished`, drops
  the six inert `shipping_boxes` columns and the `box_size_list` /
  `net_weight_formula` masters (+ seed, admin entities/pages/nav, DTOs,
  columns in admin/PDA, i18n). The `measuring` step/list keys become
  silently-skipped retired keys in the config validators (stored
  warehouse_config rows still carry them); legacy default `verify` templates
  no longer override the pack-queue default; the box chip remnant
  (`box_status` chip + box labelFn) is gone. Applied to warehouse_sz on
  2026-11-21 (zero measuring_finished rows, tables/columns gone). Backend
  tsc clean + 590/591 (the one failure is the known cross-file flake —
  internalTransferPicking FIFO order, passes in isolation; pre-existing),
  PDA 464/464 + build, admin build. Docs sweep: api-design / schema-tables /
  allocation / flow-config / event-catalog / README / verify-measuring,
  dev-guide-zh picking+packaging, app-docs (feature-registry, code-map,
  concepts, components, composables, setup) + regenerated user/admin guides
  (md → html → pdf).

## Verification

`pnpm --filter @warehouse/backend build` + `test`; `pnpm --filter
@warehouse/pda test` + `nuxt prepare` + `build`; manual browser pass of the
full flow (pick → labels → pack with box switching + cross-order + outer
label → packaging → shipping) per the manual check list in AGENTS.md.

## Risks

- The pack scan transaction is the riskiest piece (label dedupe + cross-order
  matching + COO + completion in one tx) — port the raw↔params SQL and the
  batch-anchor semantics from `db/verify.ts` carefully instead of rewriting
  from scratch.
- UAT databases carry `shipping_boxes.status` rows and pending `verify_tasks`;
  the spec says no data migration (re-seeded / upstream-synced) — confirm
  with the user before running 0073 against any shared UAT db.
