# Label Check — AI Scope and Remarks

## In scope

- Flow step `label-check` in `FLOW_STEPS`
  (`apps/backend/src/config.ts`, **default disabled** — opt-in like
  `receiving-cn`/`packaging`; `mergeFlowConfigJson` starts from
  `defaultFlowConfig()`, so stored rows without the key keep the default and
  no migration is needed). Served on `GET /config` `flowSteps`; PDA home tile
  gated on `flowSteps["label-check"]`.
- `picking_orders.label_check_pending` boolean (migration 0089). Set by
  `finishLabeling` (`apps/backend/src/db/picking.ts`) when the step is on AND
  the order has ≥ 1 printed inner label (`listPrintedLabels` non-empty) —
  under the step the `labeling_apply_incomplete` gate is SKIPPED (貼標 is
  confirm-only). Cleared by `verifyLabelApply`
  (`apps/backend/src/db/labelApply.ts`) when the order's last printed label
  is paired (same tx: transition log `label_check_pending → label_check_done`
  + SSE). Admin picking status override / order reset / cancel-invoice
  cancel clear the flag alongside `labeling_pending`.
- Queue list `GET /label-check-orders` (`listLabelCheckOrders`,
  `apps/backend/src/db/picking.ts`) — mirror of `listLabelingOrders` over
  `label_check_pending` with live `labelMatches`; assignee via `picking_tasks`
  `step='label-check'` rows + `assigneeFilter`. Admin task-assignments gains
  the `label-check` flow (`listTaskAssignments` case + `FLOW_TABLES` entry in
  `apps/backend/src/db/taskAssignments.ts`).
- Pairing scans REUSE the labeling endpoints (`GET /labeling/:id/apply-list`,
  `POST /labeling/verify-label`) — the pairing engine (`labelApply.ts`) is
  stage-agnostic; `verifyLabelApply` additionally clears the check flag when
  complete AND the step is on (no-op when off).
- Pack/packaging queue derivations (`listPackOrders` in
  `apps/backend/src/db/pack.ts`, `packagingPendingWhere` in
  `apps/backend/src/db/packaging.ts`) require
  `label_check_pending = false`; the pack-scan apply gate (409
  `labeling_pending` + unapplied count) is mode-independent. The PDA pack
  page picks the toast text by the flow step (`pack.errors.label_check_pending`
  when on).
- SSE `picking.label_check_pending` / `picking.label_check_finished`
  (topics `["/picking-orders", "/labeling-orders", "/label-check-orders"]`,
  finished adds `/pack-orders`).
- PDA: `pages/label-check/index.vue` + `[id].vue`
  (`composables/useLabelCheckOrders.ts`, sticky product scan + per-label
  pairing list, no print panel, no finish button — bounce to the list when
  `labelCheckPending` flips false), `useFlowSteps` default
  `"label-check": false`, labeling detail hides its apply section under the
  step (`applyVisible`). The check list reuses the `pdaViewConfig.lists.labeling`
  row rendering (same order shape).
- Tests: `apps/backend/src/db/labelCheck.test.ts` (check on: finish is
  confirm-only + queues the task; last pairing clears it; nothing printed →
  straight to pack; check off: unchanged gate).
- EXTERNAL (customer label) rules — pair flow (owner 2026-12-11, spec
  `docs/superpowers/specs/2026-12-11-external-label-check-pair-design.md`):
  the engine (`verifyLabelApplyTemplate`) already accepts `{raw, productRaw}`
  for external rules — the label raw selects the target by identity +
  remaining budget, `productRaw` must decode to the target's part keys (409
  `product_mismatch` otherwise), the parsed qty credits the package budget.
  The PDA drives the product-first scan order via
  `composables/useExternalPairScan.ts` (shared with the labeling page):
  label-first scans still work (budget flow); a `label_unparsable` scan is
  decoded as the product reel and held 待配對; a second reel re-selects;
  `product_mismatch` toasts and KEEPS the pending product. The check page's
  external section shows PER-PART totals (已配對 qty / 需要量 — externalTargets
  summed over the part's packages) with a 待配對 badge on the held part.
  External-target totals and the pack gate stay budget-based (unchanged).

## Out of scope

- No new order status value; per-order bookkeeping only.
- No admin queue page for the check queue (PDA queue + admin
  task-assignments only) — add later if needed.
- pdaViewConfig has no dedicated `label-check` list key (reuses `labeling`).

## Related specs

- `docs/superpowers/specs/2026-12-01-label-check-step-design.md`
- `docs/superpowers/specs/2026-11-28-labeling-apply-verify-design.md`
- `docs/superpowers/specs/2026-12-04-label-verify-template-decode-design.md`
- `docs/backend/event-catalog.md` §label-check events

## Template reverse-parse (spec 2026-12-04)

- The check page reuses the SAME stage-agnostic pairing engine — when the
  order's verify rule carries `label_print_rules.verify_config`, scans are
  parsed by the rule's reverse-parse template (`apps/backend/src/db/
  labelVerify.ts`) and compared against the package's expected values
  (identity hard gates; batch fields compare only when both sides carry a
  value; qty is a hard compare — payload-row equality for internal labels,
  the package's remaining qty budget for external ones).
- `GET /labeling/:id/apply-list` carries `verifyMode`/`codeType` and the
  external rule's per-package qty-budget `externalTargets` (progress rows,
  scan-driven only); `verifyLabelApply` 409s render the per-field diff
  (`components/labeling/VerifyDiffDialog.vue` + `utils/labelVerifyDiff.ts`),
  parse failures toast `labeling.apply.unparsable`.
- Tests: `apps/backend/src/db/labelVerify.test.ts` (grammar),
  `apps/backend/src/db/labelVerifyEngine.test.ts` (internal + external +
  fallback branches), `apps/backend/src/routes/admin/labelPrintRules.test.ts`
  (validate-verify + CRUD normalize hook).
