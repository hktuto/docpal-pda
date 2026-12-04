# Plan — CN put-away 選箱 dialog + 箱內掃描 qty 一一對應

Spec: `docs/superpowers/specs/2026-12-04-cn-putaway-box-picker-exact-qty-design.md`

1. `utils/cnBoxQr.ts` — 加 `listCnBoxes()`：用同一條 resolveCnBox 規則（per invoice、
   數字序排 ctn、1-based seq）由任務 items 列出全部可選箱。
2. `utils/putAwayScan.ts` — `findCnPutAwayTargets` 加 `{ exactQtyFirst }` option：
   先搵 remaining qty 完全等於掃描 qty 嘅行，成個 label 派該行；搵唔到先照舊 FIFO。
3. 新 `components/put-away/CnBoxPickerDialog.vue` — 參考 picking CartonPickerDialog：
   箱列表 row 可㩒、完成箱劃線 disabled、冇 barcode 嘅箱靠㩒 row 揀。
4. `pages/put-away/[id].vue`（CN mode）—
   - 加「選箱 (N)」toggle button（冇可選箱時隱藏），開關 picker dialog；
   - picker 開住時掃描路由：車箱 QR / 車箱 barcode（matchPutAwayCarton 規則、
     唯一 ctn 命中）→ 開該箱 CnBoxDialog 並收起 picker；其他掃描 → toast、picker 唔關；
   - `applyBoxScan` 改為先將箱內 lines 扣走本地 staged 再配對，並開 `exactQtyFirst`。
5. i18n — `putAway.cn.boxPicker.*` 三語。
6. 測試 — `cnBoxQr.test.ts` 加 `listCnBoxes` cases；matcher 測試加 exact-qty-first
   cases；跑 `pnpm --filter @warehouse/pda test` + `build` + `nuxt prepare`。
7. Commit + 更新 UAT tracker（PDA-013 feature row）。
