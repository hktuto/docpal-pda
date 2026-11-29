# Plan — labeling apply+verify (貼標驗證), pack gated on it

Spec: `docs/superpowers/specs/2026-11-28-labeling-apply-verify-design.md`

## Phase 1 — backend core
1. **Migration**: `label_apply_records` table (id, label_print_id, row_index,
   package_id, product_raw, applied_by, applied_at; unique
   (label_print_id, row_index)).
2. **Flow config**: `steps.labeling.applyMode` (`"labeling"` default |
   `"inline"`) — validate + document in `docs/backend/flow-config.md`.
3. **Verify endpoint** (`src/routes/labeling.ts` or extend labeling routes):
   `POST /labeling/verify-label {orderId, raw, productRaw?}` — exact payload
   match → apply record (idempotent 409 `label_already_applied`) → package
   `label_verified` when all its labels applied; MOQ-multiple warning field;
   product mismatch 409 `product_mismatch`.
4. **Pack gate** (`scanPack`): labeled order with un-applied printed labels →
   409 `labeling_pending`; verified packages credit FULL qty on the product
   scan — REMOVE the MOQ chunk/remainder logic from the earlier draft
   (keep printablePackages converter support).
5. **Pack detail**: `printedLabels` rows gain `applied` counts.
6. **Inline print**: `POST /picking-orders/:id/label-print` accepts
   `{inlineOfPackageId?}` → prints ONE label (next un-applied row) + records
   the apply in the same tx (inline mode only).
7. **Tests** (pack.test / new labeling.test): pairing happy path, one-by-one
   records, pack gate, full-qty pack credit, inline single print.

## Phase 2 — PDA
8. **Labeling detail** (`pages/labeling/[id].vue`): apply+verify section —
   sticky product scan + label QR scan loop, progress chips; visible when
   applyMode = labeling and prints exist.
9. **Label-printing detail** (`pages/label-printing/[id].vue`): inline mode —
   per-reel loop (scan → print one → verified), visible when applyMode =
   inline.
10. **Pack page**: remove the verify-label dialog + MOQ chunk handling from
    the earlier draft; product scan on a gating order → 409 dialog
    "先去 labeling 完成貼標驗證" (banner when labels pending).
11. **i18n** ×3; **app-docs** flows (labeling / label-printing / pack) +
    feature-registry + code-map.

## Verify
- `pnpm --filter @warehouse/backend test` (pack/labeling suites)
- `pnpm --filter @warehouse/pda test`, `nuxt prepare`
- Manual against `warehouse_hk`: HK2611-0025 — finish → print → labeling
  verify loop → pack single-scan per reel → packaging.
