# Plan — SZ picking per-line display + picking-list order/date-code options

Spec: `docs/superpowers/specs/2026-12-15-sz-picking-per-line-and-picking-list-options-design.md`

1. Backend config (`apps/backend/src/config.ts`): `PdaDetailViewConfig.mergeByPart`
   (default true, pickingDetail only) + new top-level `pickingList`
   (`itemOrder: "line"|"partNo"`, `dateCodeLayoutOption: boolean`) with
   validation, defaults, accessor; expose `pickingList` on GET /config.
2. Picking-list backend: `data.ts` item ordering option; `model.ts`
   `dateCodeLayout`; route `?dateCodes=` param (400 on bad value) stamps the
   document and passes the order option; `render/sz.ts` same-row branch.
3. Admin: `viewConfig.ts` mergeByPart mirror; `pda-view-config.vue` checkbox;
   `flow-config.vue` picking-list section; `picking-orders/[id].vue`
   date-code selector + param plumbing; `flowApi.getPickingListDocument`
   param; `documentPrintPicking.ts` SZ same-row branch; i18n ×3 locales.
4. PDA: `utils/viewConfig.ts` mergeByPart; `PickingItemsSection` config-driven
   toggle default; `PickingUnifiedItems` mergeByPart prop + unmerged rows;
   unified page water-fill `displayItems` + footer toggle; i18n.
5. Tests: backend config validation + picking-list route/data/renderer tests;
   PDA vitest for the new display utils if extracted; typecheck both apps.
6. Docs: `docs/backend/flow-config.md` new keys; app-docs picking flow touch-up.
7. SZ rollout (after deploy): PUT /admin/flow-config adding
   `pdaViewConfig.pickingDetail.mergeByPart=false` + `pickingList` block to
   the stored row (merged JSON provided in the handoff).
