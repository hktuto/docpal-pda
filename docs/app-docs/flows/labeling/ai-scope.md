# Labeling — AI Scope and Remarks

## In scope

- Labeling queue list (`/labeling`): picking orders with
  `status = 'picking_finished' AND labeling_pending`, served by
  `GET /labeling-orders?search=&limit=&offset=` → `{rows, total}`
  (org-scoped + per-user sub-inventory scope + assignee filter like the
  picking list — the queue reads `picking_tasks` assignee rows for
  `step='labeling'` (CR-048), NOT `picking_orders.assignee`, spec
  `docs/superpowers/specs/2026-11-01-task-assignee-design.md`, ordered
  `last_update_date` DESC; rows carry the picking-list aggregates plus
  `labelMatches` = the LIVE `resolveLabelPrintRulesForOrder` result per row).
  Page conventions follow the picking list: `useVisibleReload(load,
  ["/labeling-orders", "/picking-orders"])`, search box, 50-row load-more.
  List-row rendering comes from `pdaViewConfig.lists.labeling` (chip catalog
  `status`/`allocation_status`/`working_by_name`/`labelCount`/`none`; default
  `{title:"[order_no]", meta:["[customer_code] · [ship_to]"], chip:"labelCount"}`).
- Queue entry is **snapshotted** at stage entry: `finishPickingOrder`
  (`apps/backend/src/db/picking.ts`) sets `picking_orders.labeling_pending =
  true` (+ a `labeling_pending` transition log with the matched rule ids)
  directly when the `label-printing` step does not apply (disabled, or no
  internal match) AND the `labeling` flow step is enabled AND the order
  matches ≥ 1 active `label_print_rules` row of any source (first match per
  label type); otherwise `finishLabelPrinting` sets the flag when the
  printing stage is finished (guaranteed by the finish-time snapshot, spec
  2026-11-02 — see [Label Printing](../label-printing/ai-scope.md)). Later
  rule edits do not move orders in/out of the queue. When entered directly at
  picking finish the response carries
  `labelingPending` so the PDA routes to `/labeling/[id]` after the immediate
  print prompt instead of `/verify` (see the picking flow).
- Labeling detail (`/labeling/[id]`): order header + the print UI reused from
  the picking-finish prompt — the per-rule rows (Print with job polling,
  errors as toasts) live in the shared
  `components/picking/LabelPrintRulesPanel.vue`, embedded by both
  `components/picking/LabelPrintPrompt.vue` and this page. Data:
  `GET /picking-orders/:id/label-print-rules` (each match carries the
  backend-computed `labelCount`) + `POST /picking-orders/:id/label-print`
  (backend-side param conversion, spec 2026-10-29) + job polling via
  `utils/print.ts`. Zero live matches → an info
  line ("rules no longer match") replaces the print rows; finishing stays
  available.
- **Finish labeling** → `POST /picking-orders/:id/labeling-finish`
  (`finishLabeling`): 404 `picking_order_not_found`, 409
  `labeling_not_pending` unless `picking_finished` + pending (the PDA treats
  that 409 as already-done); clears the flag, stamps
  `labeling_done_at`/`labeling_done_by`, logs `labeling_done`, runs the
  deferred post-finish progression (the shared `advanceAfterPickingFinish`
  helper — the measuring-off verify-task spawn) and emits SSE
  `picking.labeling_finished` (topics `["/picking-orders",
  "/labeling-orders"]`).
- **Label source (2026-10-30, spec
  `docs/superpowers/specs/2026-10-30-label-source-and-label-verify-design.md`)**:
  `label_print_rules.label_source` (`internal` default | `external` —
  customer-provided). External matches render in the print panel as info rows
  ("label provided by customer", no print button, excluded from print-all) and
  `POST /picking-orders/:id/label-print` rejects them with 409
  `label_rule_external`; external-only orders still enter the labeling queue
  (finishing attests the customer's labels are stuck) but count as
  **unlabeled** in verify.
- **Print records**: every successful print (reprints included) inserts a
  `label_prints` row (rule/template/printer, `expected_label_count`, jsonb
  `payload` — per-label params linked via `packageId` (item/item_box) or
  `shippingBoxId` (carton), `printed_by`). The recorded content drives
  label-mode verify (see [Verify](../verify/ai-scope.md)).
- Downstream gates while pending: `listMeasuringBoxes`
  (`apps/backend/src/db/measuring.ts`) and the verify-task spawn both require
  `labeling_pending = false` for EVERY order in the box — a cross-order box
  waits for all its orders to clear labeling, mirroring the
  all-orders-picking-complete gate.
- Flow step: `labeling` in `FLOW_STEPS` (`apps/backend/src/config.ts`),
  default enabled (with zero rules configured nothing changes). The PDA home
  tile is gated on `flowSteps.labeling`; the step is edited like any other
  via `GET/PUT /admin/flow-config`.
- Admin: picking order detail shows a read-only labeling state line; any
  admin picking status override clears `labeling_pending` (keeps
  `labeling_done_at/by` as audit).
- **Standalone label-check branch (檢查, spec
  `docs/superpowers/specs/2026-12-01-label-check-step-design.md`)**: with the
  `label-check` flow step ENABLED, `finishLabeling` skips the
  `labeling_apply_incomplete` gate (貼標 is confirm-only) and sets
  `picking_orders.label_check_pending` when the order has pairing work
  (printed inner labels OR external verify targets — spec 2026-12-04) — the
  order moves to the [Label Check](../label-check/ai-scope.md) queue instead
  of pack, and this page's apply+verify section is hidden (`applyVisible` =
  the step is off). With the step off everything above is unchanged.
- **Label verify template reverse-parse (template 反推, spec
  `docs/superpowers/specs/2026-12-04-label-verify-template-decode-design.md`)**:
  when the resolved verify rule (`label_print_rules.verify_config` — first
  matched item/item_box rule carrying settings, internal preferred over
  external) is present, `verifyLabelApply` parses the scanned label with the
  rule's reverse-parse template (`labelVerify.ts`) and compares the parsed
  fields against the package's expected values — one engine for internal AND
  customer labels; rules without settings keep the raw-exact-match branch.
  `GET /labeling/:id/apply-list` carries `verifyMode` (`raw` | `template` |
  `external-template`), `codeType` and the external rule's per-package
  qty-budget `externalTargets`. Failure 409s: `label_verify_mismatch`
  (per-field diff rendered by `components/labeling/VerifyDiffDialog.vue` via
  `utils/labelVerifyDiff.ts`) and `label_unparsable` (toast). External
  pairing consumes a per-package qty budget (each label ≤ remaining, package
  verified when the cumulative applied qty reaches the package qty; a
  no-qty-field template falls back to one apply per package).
  EXTERNAL (customer label) pair flow (owner 2026-12-11, spec
  `docs/superpowers/specs/2026-12-11-external-label-check-pair-design.md`):
  scans run through `composables/useExternalPairScan.ts` (shared with the
  label-check page) — label-first scans still work; a `label_unparsable`
  scan is decoded as the product reel (POST /scan/decode, order-part gated)
  and held 待配對; a second reel re-selects; `product_mismatch` toasts 錯 part
  and KEEPS the pending product. The external section shows PER-PART totals
  (已配對 qty / 需要量 — externalTargets summed over the part's packages) with
  a 待配對 badge on the held part. Budget semantics and the pack gate are
  unchanged.

## Out of scope

- No new order status value — `status` stays `picking_finished` through the
  stage; `labeling_pending` is orthogonal bookkeeping.
- No per-box labeling state — labeling is per-order.
- No enforcement that anything was actually printed — finishing is an
  operator attestation.
- No pending-count badge on the home tile (v1).
- Label print rule CRUD is unchanged (admin `/label-print-rules`).
- Reprinting after the stage is done lives on the picking detail page
  ("Print labels" header action), not here.

## Key files

- `apps/pda/pages/labeling/index.vue` — the queue list.
- `apps/pda/pages/labeling/[id].vue` — the labeling detail (print panel +
  Finish labeling action).
- `apps/pda/components/picking/LabelPrintRulesPanel.vue` — shared per-rule
  print rows + the printer dropdown (agent printers, `label_printer`
  localStorage, empty = template default; used by both).
- `apps/pda/pages/index.vue` — home tile (`v-if="flowSteps.labeling"`).
- `apps/pda/composables/useFlowSteps.ts` — `labeling: true` default.
- `apps/backend/src/routes/picking.ts` — `POST
  /picking-orders/:id/labeling-finish`, `GET /labeling-orders`.
- `apps/backend/src/db/picking.ts` — `finishPickingOrder` (sets the flag,
  defers the spawn, returns `labelingPending`), `finishLabeling`,
  `listLabelingOrders`, `advanceAfterPickingFinish` (shared deferred
  progression), `getPickingOrderDetail` (`labelingPending` /
  `labelingDoneAt` / `labelingDoneBy` / `labelingDoneByName`).
- `apps/backend/src/db/measuring.ts` — `listMeasuringBoxes` labeling gate.
- `apps/backend/src/routes/admin/flowEdits.ts` — status override clears the
  flag.
- `apps/backend/src/config.ts` — `FLOW_STEPS` + `pdaViewConfig` `labeling`
  list entry.

## Known limitations

- The queue membership snapshot means deactivating a rule after finish does
  NOT unqueue the order — the operator marks it done (the detail page says
  the rules no longer match).
- SSE reload only; no push of live print-job state to the list.

## Related specs/plans

- `docs/superpowers/specs/2026-11-02-label-printing-step-design.md` (+ [Label Printing AI scope](../label-printing/ai-scope.md))
- `docs/superpowers/specs/2026-10-28-picking-labeling-step-design.md`
- `docs/superpowers/specs/2026-10-30-label-source-and-label-verify-design.md`
- `docs/superpowers/plans/2026-10-28-picking-labeling-step.md`
- `docs/superpowers/specs/2026-10-27-picking-finish-label-print-prompt-design.md`
- `docs/superpowers/specs/2026-09-16-label-print-rules-design.md`
- `docs/backend/api-design.md` §Picking
- [Picking AI scope](../picking/ai-scope.md)
- [Measuring AI scope](../measuring/ai-scope.md)
- [Verify AI scope](../verify/ai-scope.md)
