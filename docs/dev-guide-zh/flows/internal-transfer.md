---
tags: [dev-guide-zh, flow, internal-transfer]
aliases: [內部轉倉, 內部調撥, Internal Transfer]
---

# 內部轉倉（Internal Transfer）

> 權威設計：[`2026-12-01-internal-transfer-pda-batch-shelving-design.md`](../../superpowers/specs/2026-12-01-internal-transfer-pda-batch-shelving-design.md)。操作/邊界另見 [`docs/app-docs/flows/internal-transfer/`](../../app-docs/flows/internal-transfer/overview.md)。

內部轉倉是**同一倉庫內**由來源 `(org_id, sub_inventory_code)` 移到目標分區，不會出貨。上游同步提供訂單與行項目；Admin 負責來源分配及 Confirm，PDA 負責實際移動。

## 流程圖

```mermaid
flowchart TD
  SYNC[上游同步內部轉倉單] --> ADMIN[Admin /internal-transfer-orders]
  ADMIN -->|Re-allocate / 手動釘選| ITA[(internal_transfer_allocations)]
  ADMIN -->|Confirm: pending → allocated| QUEUE[PDA /internal-transfer]
  QUEUE --> DETAIL[/PDA /internal-transfer/:id/]
  DETAIL -->|勾選全部餘量| BATCH[本機待調撥批次]
  DETAIL -->|掃真實 QR| BATCH
  DETAIL -->|按日期選擇分批數量| BATCH
  BATCH -->|掃目標貨架| PREVIEW[POST .../batch/preview]
  PREVIEW -->|逐行/批次/來源拆分明細| REVIEW[TransferBatchConfirmModal]
  REVIEW -->|確認| COMMIT[POST .../batch/commit]
  COMMIT -->|同一事務| STOCK[(inventory_lots + packages + ledgers)]
  COMMIT -->|全部已取且承諾已覆蓋| FINISH[Finish core]
  FINISH -->|承諾數量| PICKING[下游揀貨單重新分配]
  FINISH -->|實際未上架餘量| TASK[(put_away_tasks)]
  DETAIL -->|Advanced / exceptions| LEGACY[原有取貨 / 移除 / 異常 / Finish]
```

## 前端入口與職責

| 元件 | 職責 |
|---|---|
| `apps/pda/pages/internal-transfer/index.vue` | 隊列：已確認作業 + 已完成但有實際未上架餘量的單 |
| `pages/internal-transfer/[id].vue` | 頁面狀態、掃描路由、work lock、preview/commit、legacy fallback |
| `components/internal-transfer/TransferGroupList.vue` | WCL 群組卡片、全選、每個日期的分批按鈕、待提交項目 |
| `TransferEntryDialog.vue` | 鎖定料號/日期的分批數量、QR 缺數量補填、QR → manual 明確轉換 |
| `TransferBatchConfirmModal.vue` | 目標貨架與實際來源/日期/批號拆分明細 |
| `utils/internalTransferBatch.ts` | 純函式：群組、日期行（含既有 package）、搜尋、剩餘量、重複選取保護、stale 標記 |

三種輸入只建立**同一個本機 pending batch**，送出前不改庫存：

- **Checkbox / `all`**：該群組尚未被其他 pending entry 佔用的全部可上架餘量。
- **Real QR / `qr`**：標籤數量就是數量，不可自動縮小；日期/批號/COO/COW 會約束來源。缺數量必須補填；主動改數量後改記 `manual`。
- **Manual / Split / `manual`**：展開群組後，每個 canonical 日期有一個「分批數量」按鈕；料號/日期已鎖定，只需輸入本次目的貨架的數量。未指定日期列保留 FIFO。

正常批次的三種模式都由後端自動使用符合條件的已分配來源，**不需掃描來源貨架**。有 pending batch 時，下一個貨架碼一定是**目標貨架**。同一料號/日期要分到多個貨架時，先確認第一批，再輸入下一批數量並掃描另一個目標貨架；每批只有一個目的地。

原始 allocation/package 數量包含承諾保護，不可當成該日期的精確可上架上限；preview 會拒絕超出相容庫存的數量，不自動縮小。原有實體來源掃描只保留在 Advanced 的 allocation-row 取貨。

## 後端模組與數量口徑

| 模組 | 職責 |
|---|---|
| `internalTransferAvailability.ts` | WCL group key、每行可上架量、已消耗供應 SQL、訂單鎖 |
| `internalTransferPicking.ts` | legacy flow；共享來源解析/扣減、package split/shelve、finish core |
| `internalTransferBatch.ts` | preview planner、plan hash、atomic commit、auto-finish、receipt replay |
| `internalTransferPutAway.ts` | 按實際未上架 package 建立/完成任務 |
| `routes/internalTransfer.ts` | 薄路由；actor 一律由 JWT 取得 |

每個 active item 的可上架量：

```text
A = 尚餘 internal_transfer_allocations
U = 未上架且未 diverted 的 internal_transfer_packages
R = 尚餘下游揀貨承諾
E = max(0, A + U - R)
```

已完成訂單只看實際 `U`，不可再減 `R`。**不可**用 `qty - picked_qty` 代替：picked 包含未上架、已上架及 diverted；finish 消耗承諾 package 後，picked 仍是歷史進度。

承諾保護與 finish 一致：先保留 `U` 的 FIFO 前段；若 `R > U`，再保留 allocation 數量。自訂數量落在 package 中間時拆行：原行保留未上架餘量，clone 帶目標貨架。群組顯示合併不代表庫存批次可以合併。

## Commit 原子性與重試

1. Preview 重新計算整批來源，不寫 DB，回傳 `planHash`。
2. Commit 鎖定 transfer order、重算並比對 hash；變更則 `plan_changed`，零寫入。
3. 同事務完成來源扣減、allocation shrink、package、目的 lot、PICK/PUT_AWAY ledger、audit、SSE。
4. 只有全部行真正 fully picked 且承諾有 `U` 覆蓋時才 auto-finish；異常短收仍需 Advanced → Finish。
5. `internal_transfer_batch_receipts`（migration 0087）與庫存寫入同事務。網絡未知結果必須以**同一 batch ID + 同一請求 + 同一 hash** 重試；重放只回傳原結果，不會重複移庫。

下游 adoption 只能取 `picking_package_id IS NULL AND shelf_code IS NULL` 的 package。Active transfer supply 也要先扣除 diverted/已上架 package，再減承諾，避免同一批貨同時出現在目的庫存與 transfer supply。

## 常見坑

- `part_no` 不唯一：群組鍵必須 WCL 優先，不可只用 part_no。
- 正常批次的 `all`/`manual`/`qr` 都由 server 決定已分配來源；不要從 request 接受 trusted bypass，也不要把目標掃描當成來源。`pickingShelfScan` 只影響 Advanced legacy 取貨。
- 既有未上架 package 已扣過來源，只能再寫 PUT_AWAY，不能重複寫 PICK。
- finish 消耗承諾 package 後不要再把 `picked_qty` 當剩餘上架量。
- 目的 lot 合併遵循 `inventory_lots_unique_lot`（不含 lot_code）；來源 lot_code 仍保留在 package/ledger 歷史。
- SSE/visibility reload 不可暗中改 pending 數量；只更新 server state 並標記 stale。

## 測試

```bash
pnpm --filter @warehouse/backend test
pnpm --filter @warehouse/pda test
pnpm --filter @warehouse/backend build
pnpm --filter @warehouse/pda exec nuxt prepare
```

重點測試在 `internalTransferBatch.test.ts`、`internalTransferPicking.test.ts`、`internalTransferAllocate.test.ts`、`picking.test.ts` 與 PDA `utils/internalTransferBatch.test.ts` / adapter tests。瀏覽器與真機 UAT 由需求方驗收。
