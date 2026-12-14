# CN receiving「直接上架」flow config switch — design spec

Owner 拍板：2026-12-14。Scope：全倉一個 switch，admin `/flow-config` 頁面可設。

## 需求

新 flow config switch `receivingCn.directPutAway`（boolean，**default false**，全倉一個）：

- **開**＝所有 CN excel 上傳的**一般逐 invoice 上傳**（mode-less 單 invoice file）照 HK truck-manifest 款：上傳即建單 `received_qty = line_qty`、狀態 `in_hand`、同一 tx 開 CN 上架 task（`put_away_tasks_cn`）。唔等 admin 確認 → PDA 收貨掃描。
- **關（default）**＝現狀：一般上傳建 pending order，走 admin 確認 → PDA 收貨掃描 → finalize 鏈。

## 現狀核實（實作前的三個必答）

1. **DocPal / upstream 處理**：2026-11-08 local-upload cutover 後，一般 excel 上傳**已經唔再 forward DocPal**（`createCnUpload` 的 excel phase 冇任何 route 用；只係 domain 留低）。上傳直接本地寫 pending trio + `receiving_cn_workflows` tracking row（status `completed`、`docpal_process_id` NULL），**冇 upstream 記帳**。所以 switch 開咗時冇嘢可以 forward、亦冇 workflow_running row 會被 `receivingCnSync` cron 輪詢——cron 同直接上架完全無交集，**天然冇 double-task / 重置 received_qty 風險**。仍加兩道守衛（防禦性）：
   - `finalizeCnOrder`（cron 域）：matched order 唔係 `pending`（in_hand / clear / scanning）就唔會翻去 `scanning`——workflow 照樣 complete，order 唔郁。
   - `receivingCnSync` cron：workflow 完成 + 本地 order 已「in_hand + 有上架 task」＝已直接上架（`cnOrderDirectlyPutAway`）→ 用 `completeCnWorkflowForDirectOrder` 直接 complete workflow，**唔 park 入 verify**。
   - Double task 本身有 `idx_put_away_tasks_cn_order`（UNIQUE on `receiving_order_cn_id`）兜底。
   - **batch_no 撞號**：一般 excel 嘅 batch_no 係本地 `nextCnBrandedNo`（advisory lock，計晒共用 namespace 三張表）生成，upstream 永遠唔會寫返同一個號（冇 DocPal workflow 帶佢出去），唔會撞。
2. **Excel 結構差異**：一般上傳 payload 已經係 admin verify screen 送出的**已驗證 rows**（冇 per-row 待審概念），直接上架照 manifest 語義收：`received_qty = line_qty`、`ctn_no`/`date_code` 照存、訂單號 group 照 `deriveCnManualOrgSub` 分 org/sub；缺貨/審核唔過嘅行根本唔會入 payload。批次號照舊 `[WH]-[brand]-yyyymmdd-seq`（本地 tx 內生成），invoice_no = batch_no。
3. **Flow config**：加 top-level `receivingCn: { directPutAway }`（default false）——`config.ts` interface + `defaultFlowConfig` + `mergeFlowConfigJson` 驗證 + `receivingCnDirectPutAway()` accessor + `GET /config` 暴露 `receivingCn`。Admin `/flow-config` 加「客戶收貨 (CN)」section checkbox（三語）。照現有 flow config 慣例：`PUT /admin/flow-config` runtime apply（`FLOW_CONFIG` env override 時照舊唔 apply）。

## 範圍決定

- **只影響 mode-less 一般 excel file**。Truck-manifest（`mode: "manifest"`）本來就係直接上架，行為不變；KOA packlist（`mode: "packlist"`）係刻意 pending 嘅多 invoice 掃描 flow，**照舊不受 switch 影響**。
- PDF upload / DocPal workflow / upstream sync / remote pull：全部不變。

## 實作

- `apps/backend/src/db/receivingCn.ts`：`insertCnExcelOrderTx(tx, file, actor, direct)` — direct 時 order `in_hand` + `arrived_at/arrived_by`、item `received_qty = line_qty`、tx 內建 `put_away_tasks_cn`（pair rule 照 manifest：uniform item pair，否則 order org + NULL sub）+ 兩條 audit log（order log metadata 帶 `directPutAway: true`）。`createCnExcelUploads` 按 switch 分流；SSE `/put-away-tasks` topic 一併發。
- `apps/backend/src/jobs/receivingCnSync.ts` + `receivingCn.ts`：上面兩道守衛。
- `apps/backend/src/config.ts` / `routes/config.ts`：switch 本體 + `GET /config`。
- `apps/admin`：flow-config.vue checkbox + `flowApi.ts` type + i18n（en-US / zh-CN / zh-HK）。

## 測試

- `config.test.ts`：parse/validate（default false、true、type errors）。
- `routes/admin/receivingCn.test.ts`：switch ON 一般上傳 → in_hand + received as-declared + task 同 tx + logs；mixed po groups → task org/sub 規則；switch ON 時 packlist 照舊 pending。Switch OFF 現狀由既有測試回歸覆蓋。
- `jobs/receivingCnSync.test.ts`：cron 遇上已直接上架 order → workflow completed、order/qty/task 冇 double。
