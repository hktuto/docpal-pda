# Plan — 手動輸入收貨

Spec: `docs/superpowers/specs/2026-11-25-manual-entry-receiving-design.md`

1. `components/ManualEntryModal.vue` — shared manual-entry modal (part dropdown,
   date code, COO/COW, QTY/盒; 箱數 mode + per-box scan mode; async `commit`
   prop so each flow supplies its own endpoint call).
2. Wire into `pages/receiving/[id].vue` — header action 手動收貨 (pending /
   provisional_received), commit = `warehouse.scanReceiving` explicit fields.
3. Wire into `pages/receiving-cn-scan/[id].vue` — 手動輸入 button, commit =
   `warehouse.scanCnTaskAggregate` (no raw), reload the task detail per commit.
4. i18n keys (`manualEntry.*`) in layers/i18n (zh-HK / zh-CN / en-US).
5. Verify: `pnpm --filter @warehouse/pda nuxt prepare`, pda tests, manual check.
