# Standalone label-check step (檢查) — pairing verify moves out of 貼標

Date: 2026-12-01 · Status: implemented (2026-12-01)
Related: `2026-10-28-picking-labeling-step-design.md` (labeling step),
`2026-11-28-labeling-apply-verify-design.md` (apply+verify at 貼標).

## Problem

Since 2026-11-28 the labeling stage's 貼標 section pairs every printed inner
label with its product reel (one scan = one label = one MOQ) and pack stays
gated until all labels are applied. Some warehouses want the OLD shape: apply
labels quickly (confirm only), then verify label↔product pairing in a
**standalone check step** before pack.

## Product decision (Sean, 2026-12-01)

A new opt-in flow step **`label-check` (檢查)**:

**With 獨立檢查 enabled:**

```
picking finish → 打標籤 task (rules match) → 貼標籤 task (confirm only)
  → 檢查 task (item-label orders: piece-by-piece pairing) → 裝箱 pack → 打包 packaging
picking finish → (no label rules) → 裝箱 pack
```

- 貼標籤 task: print list + confirm button only — NO pairing section.
- Orders with printed inner labels (item/item_box prints) move into the
  檢查 queue after 貼標 confirm; the operator pairs product reel + printed
  label one by one (same scans as today's 貼標 apply).
- Completion is automatic: the last pairing clears the check task and the
  order surfaces in the pack queue.
- No printed item labels (carton-only match, nothing printed) → 貼標 confirm
  goes straight to pack (same as today's no-item-label path).

**Without 獨立檢查 (default):** everything is exactly today's behavior
(apply+verify inside 貼標; confirm-only when nothing printed).

Packaging (打包) and the pack gate are unchanged and mode-independent: pack
still 409s until every printed label of the order is applied.

## Config

- New flow step `label-check` in `FLOW_STEPS` — **default disabled**
  (opt-in like `receiving-cn`/`packaging`); each warehouse flips it on via
  `/admin/flow-config` (`steps["label-check"].enabled`). `mergeFlowConfigJson`
  starts from `defaultFlowConfig()`, so stored rows without the key keep the
  disabled default (old rows need no migration).
- Served on `GET /config` `flowSteps` automatically; PDA tiles/pages gate on
  it. Admin task-assignments gains the `label-check` step row.

## Data model

- `picking_orders.label_check_pending` boolean NOT NULL DEFAULT false
  (migration via `db:generate`). Set by 貼標 finish (label-check on + ≥1
  printed item label); cleared by the last `verifyLabelApply`. Admin status
  overrides clear it alongside `labeling_pending`.

## Backend

- `finishLabeling` (`src/db/picking.ts`): when `isStepEnabled("label-check")`
  the `labeling_apply_incomplete` gate is SKIPPED (貼標 is confirm-only).
  After clearing `labeling_pending`, if the order has ≥1 printed item label
  (`listPrintedLabels` non-empty) → set `label_check_pending = true`, log
  `labeling_done → label_check_pending`, emit
  `picking.label_check_pending` (topics `/picking-orders`, `/labeling-orders`,
  `/label-check-orders`). Otherwise unchanged (straight to pack).
- `verifyLabelApply` (`src/db/labelApply.ts`): after recording an apply, when
  every printed label of the order is applied AND the label-check step is
  enabled → clear `label_check_pending`, log
  `label_check_pending → label_check_done`, emit `picking.label_check_finished`
  (topics as above + `/pack-orders`). With the step disabled nothing changes.
- `verifyLabelApply` / `GET /labeling/:id/apply-list` are REUSED as-is by the
  check page (the pairing engine is stage-agnostic).
- New `GET /label-check-orders` (`listLabelCheckOrders`) — mirror of
  `listLabelingOrders` over `label_check_pending` (same row shape incl. live
  `labelMatches`); assignee side rows via `picking_tasks` step
  `label-check` + `assigneeFilter`.
- Pack queue derivation `listPackOrders`: add
  `AND po.label_check_pending = false` (orders awaiting 檢查 don't show in
  pack). The pack-scan gate (`labeling_pending` 409 naming the unapplied
  count) already blocks early packers — mode-independent.
- Admin status overrides clear `label_check_pending` wherever they clear
  `labeling_pending`.

## PDA

- `useFlowSteps`: `"label-check": false` default; config-driven like other
  steps.
- Home tile 檢查 (gated by the step) → `pages/label-check/`:
  - `index.vue` — queue list (mirror of the labeling list; topics
    `/label-check-orders`, `/picking-orders`).
  - `[id].vue` — pairing UI moved from the labeling detail: sticky product
    reel scan → scan each printed label QR → grouped progress list. No print
    panel, no finish button — completion is server-side automatic; when the
    order's `labelCheckPending` flips false (other operator finished it) the
    page bounces back to the list.
- `pages/labeling/[id].vue`: the 貼標 apply+verify section renders only when
  the label-check step is OFF (with it on, the page is print + 確認 only).
- Pack page `labeling_pending` 409 toast: when the check step is on the text
  points at the 檢查 queue (new key `pack.errors.label_check_pending`), else
  today's 貼標 text.

## Admin

- `/admin/flow-config` gains the `label-check` step toggle.
- `/admin/task-assignments` gains the `label-check` step (assignee side rows
  on `picking_tasks`).

## i18n

`layers/i18n` en-US / zh-CN / zh-HK: home tile, meta titles, `labelCheck.*`
page keys, pack error, admin step label.

## Tests

- Backend `labelCheck.test.ts`:
  - check ON: rule + print → 貼標 finish succeeds with unapplied labels and
    sets `label_check_pending`; `listLabelCheckOrders` lists it;
    `listPackOrders` hides it; pack scan 409s; last `verifyLabelApply` clears
    the flag → pack lists it and scan proceeds.
  - check ON + nothing printed: 貼標 finish goes straight to pack.
  - check OFF: 貼標 finish with unapplied labels still 409s
    `labeling_apply_incomplete` (existing behavior unchanged).
- Config: unknown-step rejection unchanged; `label-check` accepted.

## Docs

- `docs/backend/flow-config.md` step key line.
- `docs/backend/event-catalog.md`: `picking.label_check_pending` /
  `picking.label_check_finished`.
- `docs/app-docs/flows/labeling/` (+ new `label-check` flow doc),
  `ai/feature-registry.md`, `ai/code-map.md`.
