# Picking finished-view scan edit — plan

Spec: `docs/superpowers/specs/2026-12-01-picking-finished-scan-edit-design.md`

1. Backend `updatePickingPackageFields` in `src/db/adminedits.ts` (edit-window
   guards, scanned-field update, audit rows, SSE event).
2. Route `PATCH /admin/picking-packages/:id` in `src/routes/admin/flowEdits.ts`.
3. Backend tests in `src/db/adminedits.test.ts` (set/clear + audit, edit-window
   guards, no_fields/404).
4. Admin API helper `updatePickingPackageScan` in `apps/admin/utils/flowApi.ts`.
5. Admin UI: selection + batch bar + ✏️ edit (single/batch) in
   `PickingFinishedView.vue`, reusing `ItemEditModal` (no ctn-no / drawing-no
   fields, label-format date-code conversion on save).
6. Docs: `docs/backend/api-design.md` route catalog entry; UAT functions.json
   ADM-026 name update.
7. Verify: backend tests + typecheck, `pnpm nuxt prepare`, manual browser check.
