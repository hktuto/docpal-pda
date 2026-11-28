# Plan — picking carton-picker dialog (揀箱) replaces the「所有barcode」toggle

Spec: `docs/superpowers/specs/2026-11-28-picking-carton-picker-dialog-design.md`

1. **Picking scan queue** (`apps/pda/composables/usePickingScanQueue.ts`)
   - Expose a derived **carton list**: distinct `allocation.boxId` over open
     allocations with remaining qty — `{ ctn, parts: n, remaining, total }[]`;
     blank/whitespace ctn filtered.
2. **Scan session** (`apps/pda/composables/usePickingScanSession.ts`)
   - Add a dialog-scoped scan handler: carton match → `queueCarton` +
     `{ kind: "carton", closeDialog: true }`; `warehouse://` → navigate signal;
     else `{ ok: false, message: "no_match" }` with the dialog kept open.
3. **Unified picking page** (`apps/pda/pages/picking/unified/[id].vue`)
   - Remove the `scanAllTypes` footer toggle + its i18n key.
   - Add the「揀箱 (N)」footer button (N from the carton list; hidden when 0).
   - New dialog component `components/picking/unified/CartonPickerDialog.vue`:
     list rows (ctn, parts count, remaining/total, dimmed when fully queued),
     row tap → queue, scan banner mirroring the pick-from-box dialog's style.
   - `symbologyScopeBrands` → `[]` while the dialog is open (restores on
     close/unmount via the existing `useBrandSymbologyScope`).
   - `deliverScan` routes into the dialog handler while open, before the
     page's label/carton/shelf routing; order-link nav stays via
     `useOrderScanNav` (skip-guard already keeps it off the page handler).
4. **i18n** (`layers/i18n/i18n/locales/{zh-HK,zh-CN,en-US}.ts`)
   - Add: `picking.cartonPicker.title` (揀箱), `scanHint`, `empty`,
     `noBarcodeHint`; remove `picking.scanSession.scanAllTypes`.
5. **Tests** (`apps/pda/tests/`)
   - Carton list derivation; row-tap queue; dialog scan routing
     (carton/order-link/other); button hidden for shelf-only orders;
     symbology brands = [] while dialog open.
6. **Docs** (`docs/app-docs/flows/picking/`)
   - `steps.md`: replace the「All barcode types」paragraph with the carton
     picker dialog flow; `ai-scope.md` + `feature-registry.md` entries.
7. **Verify**: `pnpm --filter @warehouse/pda test`, `nuxt prepare`, manual
   browser run against `warehouse_hk` backend (HK2611-0025 shelf-lot order
   shows no button; a dock/carton order shows it; KOA carton Code128 scans
   inside the dialog without the toggle).
