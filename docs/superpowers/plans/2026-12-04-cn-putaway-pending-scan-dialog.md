# Plan — CN put-away 先掃產品後掃架位（暫存 dialog）

Spec: `docs/superpowers/specs/2026-12-04-cn-putaway-pending-scan-dialog-design.md`

1. 新 `components/put-away/CnPendingScanDialog.vue` — 列出所有已掃未上架
   piece（part / wcl item no / qty / date code），總數、逐 row 移除（×）、
   「掃描貨架一次過上架」提示。
2. `pages/put-away/[id].vue` —
   - `handleCnItemScan`：無 shelf 時唔再 toast 拒絕，改為照樣 stage
     （shelf-less）＋開/保持暫存 dialog；
   - `pendingScanDialogOpen` state + remove handler（順便釋放 serial dedup —
     `PutAwayScan` 加 client-only `serialNo` 欄位）；
   - 掃架位 → 照舊 `selectShelf`（CN 已會把 shelf-less pieces 全部派該架）
     ＋收起 dialog；掃車箱 QR → 開 box dialog＋收起暫存 dialog；
   - list 清空時自動收起 dialog。
3. i18n — `putAway.cn.pendingScan.*` 三語。
4. 跑 pda test / build / nuxt prepare + backend tsc regression。
5. Commit + UAT CR-084 + app-docs 更新。
