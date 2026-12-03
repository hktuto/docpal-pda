---
tags: [dev-guide-zh, flow]
aliases: [裝箱, Pack, 打包裝箱, 复核, Verify, 二次重扫]
---

# 裝箱 Pack 流程

揀貨只掃貨不裝箱(pick 產生的 `picking_packages` 一律 `shipping_box_id = NULL`);**裝箱搬到原 verify 環節做**:裝箱掃描一次過完成「復核重掃 + 記箱」——掃描命中揀貨真相(料號 + 批次權益、總量聚合)才記 `rescanned_qty`,同事務寫 `shipping_box_id`。完成口徑:每個未取消包裹 `rescanned_qty >= qty AND shipping_box_id IS NOT NULL`。舊的 verify/measuring 流程已整體移除(無 flow-config 開關,2026-11-20 pack-at-verify)。

**權威細節**:**[docs/backend/verify-measuring.md](../../backend/verify-measuring.md)**(已改寫為 pack)· [ai-scope](../../app-docs/flows/pack/ai-scope.md) · [steps](../../app-docs/flows/pack/steps.md)。

## 1. 流程圖(節點標注入口)

```mermaid
flowchart TD
  A["揀貨完成 finishPickingOrder<br/>(不建箱、不派任務;標籤兩站清完即 pack-ready)"] --> B
  B["Pack 隊列(派生,無任務表)<br/>pages/pack/index.vue<br/>GET /pack-orders(status=picking_finished + 標籤清 + 有剩餘)"] --> C["開單鎖定 work-lock<br/>POST /pack-orders/:id/lock(10min)"]
  C --> D["掃描流 pages/pack/[id].vue<br/>decode(POST /scan/decode)→ POST /pack-orders/:orderId/scan<br/>{raw, boxId|newBox, identity} — 服務端匹配+記賬+記箱"]
  D --> E{"命中?"}
  E -- "本單 / 跨單命中" --> F["FIFO 部分記賬(封頂剩餘) + 寫箱<br/>一箱一 COO(409 box_coo_mismatch)<br/>label 模式:內標一次掃 = 查重 + 硬比對 + 記賬 + 裝箱"]
  E -- "兩單都命中" --> G["409 ambiguous_pack_match"]
  F --> H{"全部包裹完成?"}
  H -- 否 --> D
  H -- 是 --> I["完成:釋放鎖、退隊、packaging/shipping 接手"]
```

## 2. 關鍵檔案

- 後端:`apps/backend/src/db/pack.ts`(隊列/詳情/掃描/箱/移箱/外箱標列印)+ `apps/backend/src/routes/pack.ts`。
- 匹配器在**服務端**(`db/pack.ts` `matchCandidates`,移植自舊客戶端 `measuringAggregateMatch`):料號 + 批次權益(scanned_* 回退來源快照)、WCL 優先、雙邊有才比對、日期碼按 flow 格式正規化、精確標籤 raw 閘(硬比對,409 label_item_mismatch)、FIFO 封頂。
- 工作鎖複用 picking 的 `acquireWorkLock`(`openStatuses` 接受 finished 訂單);完成掃描自動放鎖。
- 箱無開關狀態(0073 起無 `status`/`carton_label_verified*`);空箱可刪;`GET /shipping-boxes` 只列有貨未出箱。
- 外箱標:`POST /shipping-boxes/:id/print-carton`(每箱一張,可重印;carton 規則在揀貨完成提示中被過濾、走單級列印 409 `carton_rule_mismatch`)。
- 糾正:`POST /packages/:id/move`(不動記賬;移出致未完成會重新入隊);掃描行級:`POST /pack-scans/:id/move` + `DELETE /pack-scans/:id`(刪除回滾 credit、箱跟最新 scan)。
- **每件一箱**:兩個入口 — ① 模式開關(`pack_box_per_item` localStorage):開咗之後每個 scan POST `{newBox: true}`,`scanPack` 同事務開新箱(`boxId` 互斥,409 拒絕唔會留低空箱);② 已掃描行補救:箱卡掃描行 checkbox + 全選掃描 → `POST /pack-orders/:id/box-per-item {scanIds}` 一個 transaction 每行一個新箱(不動 credit,package 指針跟 scan,last-write-wins)。
