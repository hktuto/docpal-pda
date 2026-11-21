# Pack-at-Verify Phase 2 — Retire Measuring Residue

Date: 2026-11-21
Status: **implemented 2026-11-21** (migration 0076 applied to warehouse_sz;
backend tsc + suite green bar the known cross-file flake, PDA/admin builds
green; execution log in `docs/superpowers/plans/2026-11-20-pack-at-verify.md`)
Builds on: `2026-11-20-pack-at-verify-design.md` (phase 1 + amendments A1–A7
implemented, SIT passed 2026-11-21). Phase 2 removes what phase 1 deliberately
left inert.

## Decisions (locked 2026-11-21)

1. **Drop `shipping_boxes` columns**: `gross_weight`, `net_weight`,
   `destination_country`, `box_size`, `source_shelf_box_id`, `assignee`.
   Nothing writes them since phase 1 (box prefill/measuring entry deleted);
   packaging records the weight at order level (`packed_weight`). Box content
   in admin/PDA shrinks to id + package count (+ ship stamps).
2. **`net_weight_formula` + `box_size_list` masters: delete.** Only readers
   were the retired measuring flow and their admin CRUD pages; nothing else
   references them. Tables dropped, seed inserts removed, admin entities +
   nav links removed.
3. **`measuring_finished` retires via data migration**, not code-side
   tolerance: migration flips any remaining rows to `picking_finished`
   (semantically identical post-phase-1 — the pack queue accepts
   `picking_finished` only). Code then removes the value from
   `PICKING_ORDER_STATUSES` and every status filter. warehouse_sz already has
   zero rows; the flip covers any stragglers in other environments.
4. **`measuring` step key removed from `FLOW_STEPS`.** Stored flow configs
   (warehouse_config rows, FLOW_CONFIG env) may still carry `steps.measuring`
   — the validator gains a retired-key list that is silently skipped
   (truly unknown keys still throw). `verify` step key stays: it gates the
   pack home tile. Same treatment for the `measuring` PDA list key
   (`PDA_LIST_KEYS` / chip catalog / view-config parsers stay lenient).
5. **Admin shipping/packaging size/weight/destination columns removed**
   (backend DTOs stop returning them; plan phase-1 §6 left them rendering).
6. **Receiving picking-tab box rows**: phase 1 missed that
   `routes/receiving.ts` still selects the dropped `status` + doomed
   size/weight columns (live 500 on migrated DBs). The tab's box list
   shrinks to id-only rows (no status badge, no weights).
7. **`deleteShippingBox`: keep the endpoint + service, no UI.** Mistake
   boxes are emptied via moves and then vanish from every list; deleting is
   an admin/dev escape hatch, not an operator action.
8. **`packaging.grossWeightHint` removed** (it was Σ `gross_weight`).

## Out of scope

- Renaming the `verify` list/step keys to `pack` (stored configs carry the
  key; renaming is a data migration with zero operator-visible gain).
- `logStates.measuring_finished` i18n label — historical transaction logs
  may still carry the state; the label stays for display.

## Changes

### Migration `0076`

- `UPDATE picking_orders SET status='picking_finished', last_update_date=now()
  WHERE status='measuring_finished'`.
- `ALTER TABLE shipping_boxes DROP COLUMN` the six columns (decision 1).
- `DROP TABLE net_weight_formula, box_size_list`.

### Backend

- `config.ts`: remove `measuring` from `FLOW_STEPS` + `PDA_LIST_KEYS` +
  `defaultPdaListTemplates` + `PDA_LIST_CHIP_FIELDS`; retired-step skip in the
  flow-config validator; retired-list-key skip in the view-config /
  pdaListTemplates validators.
- `db/schema/picking.ts`: shippingBoxes loses the six columns;
  `PICKING_ORDER_STATUSES` loses `measuring_finished` (lives in db/picking.ts).
- `db/schema/master.ts`: drop the two master tables.
- `db/seed.ts`: remove the seed inserts + the two tables from the truncate
  list; HK/SZ flow configs lose `steps.measuring`.
- `db/picking.ts` detail boxes: id + packageCount only; remove
  `measuring_finished` from the statuses union + the finish guard.
- `db/shipping.ts`, `db/packaging.ts`, `db/picking.ts` DTOs/queries: drop the
  removed columns (incl. `grossWeightHint`).
- `db/pack.ts` + `routes/pack.ts`: `measuring_finished` out of the status
  checks / lock openStatuses. Also finish the A6 scans∪pointer derivation in
  `listOrderBoxes` / `listShippingBoxes` (missed in round 7).
- `db/packaging.ts`: packaging status filter simplifies to
  `picking_finished`.
- `db/taskAssignments.ts`: exclusion list drops `measuring_finished`.
- `routes/receiving.ts` picking tab: box rows = id only (decision 6).
- `routes/admin/index.ts`: remove the two master CRUD entities.
- Tests: `config.test.ts`, `shipping.test.ts`, `packaging.test.ts` column
  writes/asserts; flow-edit route comment.

### Admin (`apps/admin`)

- `pages/shipping/index.vue`, `pages/packaging/[id].vue`,
  `components/picking-orders/{OrderDetailView,PickingFinishedView}.vue`:
  drop size/net/gross/destination columns (+ the packaging gross-hint row).
- `pages/flow-config.vue`: `measuring` out of STEPS.
- `pages/pda-view-config.vue` + `utils/listRowTemplate.ts`: `measuring` list
  key out.
- `utils/entities.ts`: remove `box-sizes` + `net-weight-formulas` entities
  and nav links.
- `utils/flowApi.ts`: DTOs updated.

### PDA (`apps/pda`)

- `composables/useFlowSteps.ts`: `measuring` default out.
- `utils/viewConfig.ts` (+ `utils/listRowTemplate.ts`): `measuring` list key
  out of the chip catalog / defaults / STATUS_LABEL_FN / field catalogs.
- `composables/useStatusLabel.ts`: remove the unused `measuring`/`verify`
  mappers.
- `pages/packaging/[orderId].vue`: drop the gross-weight hint.
- `services/types.ts`: `PickingBox`, `PackagingOrderRow/Detail`,
  `ReceivingPickingBox` updated.
- i18n (3 locales): remove `status.measuring`, `status.verify`,
  `status.picking.measuring_finished`, the measuring step/home/assignee
  labels, `no_pending_measure_or_verify_task`.

### Docs

`flow-config.md` (step keys + retired-key tolerance), `schema-tables.md`
(shipping_boxes, dropped masters), `api-design.md` DTOs,
`verify-measuring.md` (hint removal), `dev-guide-zh` + `app-docs` where the
columns/status appear, `AGENTS.md` if it mentions them.

## Verification

`pnpm --filter @warehouse/backend build` + `test`; `pnpm --filter
@warehouse/pda test` + `build`; boot against warehouse_sz (auto-migration
flips nothing — zero rows — and drops the columns), reload the receiving
picking tab + admin shipping/packaging/order-detail pages.

## Risks

- Stored flow configs with `steps.measuring` must not fail boot or the admin
  PUT round-trip — the retired-key skip is load-bearing; test both paths.
- `FLOW_STEPS_DISABLED=measuring` legacy env values stay parseable (the
  parse filters through the retired list too).
