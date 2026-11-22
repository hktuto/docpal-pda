# Picking Guided Scan Mode — implementation plan

Spec: `docs/superpowers/specs/2026-12-01-picking-guided-scan-mode-design.md`

1. **Failure blocking dialog (both modes).**
   - New `composables/useScanBlockDialog.ts` + `components/ScanBlockDialog.vue`: holds `ref<ScanBlockInfo | null>` (`{ raw, reason }`), exposes `blockScan(raw, messageKey)` and a confirm-only modal.
   - In `pages/picking/unified/[id].vue`: route every `deliverScan` non-ok result (and caught decode/apply errors) into the dialog instead of `showToast`; pause hardware intake while open (`useHardwareScanner.enabled`).
2. **Guided mode state.**
   - New `components/picking/GuidedPickView.vue` + a `useGuidedPicking.ts` helper that derives ordered steps from `order.items` + scan state:
     - shelf steps from `lot.shelfCode` (net of packages/scan record and queued rows), sorted by shelfCode;
     - dock steps from `receivingOrderId + boxId` sorted by `receiving.batchNo` then carton no; carton-less dock = one "receiving area" step;
     - transfer-promise allocations excluded with an info line.
   - localStorage `pda-guided-picking` toggle in the unified footer ("開始揀貨" / list view switch).
3. **Step UI.**
   - Go-to state card (large location name, remaining counts), pick state (parts + qty countdown, PickFromBoxDialog integration), auto-advance when a step's remaining qty hits 0, completion cue / finish button.
4. **i18n** — `layers/i18n/i18n/locales/{zh-HK,zh-CN,en-US}.ts` guided-mode + dialog strings.
5. **Verify** — `pnpm --filter @warehouse/pda test`, `pnpm nuxt prepare`, browser walkthrough (backend :3002, demo login): shelf order, dock order, failure dialog requires manual OK, step auto-advance, finish gate.
