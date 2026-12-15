# Brand `required_fields`（per-brand 必填欄位）design spec

- 日期：2026-12-17
- 狀態：**spec only — 待 owner 開工**（owner 2026-12-17 demo 後才落實作）
- Owner 拍板：必填欄位集**鎖定四樣**——`date_code`、`coo`、`cow`、`lot_code`（唔做開放式欄位清單）。
- 需求（owner 原話歸納）：`brand_config` 加 per-brand 必填欄位設定；收貨、上架、揀貨掃描時缺欄 → 引導用戶提供（PDA 補輸入後重交）；direct 上傳路徑喺 admin verify screen 攔截（**擋定警告**由 spec 提俾 owner 揀）。**空設定＝現行為**。

## 動機

四個批次欄位（date code／COO／COW／lot code）目前全部「有就存、冇就 NULL」，冇任何缺口提示。影響：

- **過期檢查盲**：outdated check（`brand_config.outdated_limit_months`，2026-12-16 起以 brand 為 limit key）對 date code 缺失嘅 scan **靜默放行**——檢查存在但等於冇檢查。
- **批次溯源斷層**：COO/COW/lot code 缺失令 lot 冇完整批次身份（pack 一箱一 COO 嘅 gate、picking scan date-code targeting 都靠呢啲欄位）。
- 直上架（directPutAway）單冇掃描步驟，缺口只會喺 admin 先發現（甚至冇人發現）。

## 現狀盤點（覆核過嘅 enforce 點 + 現成 UI）

四欄位嘅數據流：label → `parseQrRaw` named groups（`dateCode`/`coo`/`cow`/`lotCode`，`src/decode/codecs.ts`）→ scan payload（顯式 body 欄位**永遠贏** parsed）→ 落地欄位（`receiving_invoice_items(.cn)`、`inventory_lots`、`picking_packages`、`inventory_transactions`）。各行為嘅 effective value 語義已存在：`input.x ?? parsed.x ?? declaration.x`（HK receiving ledger write、put-away `COALESCE(date_code, ...)`）。

| Flow | 後端 enforce 點 | 現成補值 UI | 缺口 |
|---|---|---|---|
| HK 收貨掃描 | `scanReceivingOrder`（`src/db/receiving.ts`，409 結構化錯誤慣例成熟：`no_match`/`multiple_matches`/`drawno_not_found`） | `ReceivingScanReviewModal`（候選 review；input 已收 `dateCode/lotCode/coo/cow`，重交路徑現成） | 冇缺欄 prompt——要新起補值 dialog |
| CN 收貨掃描 | `scanCnTaskAggregate`（`src/db/receivingCnScan.ts`，aggregate event 帶四欄位） | `CnScanBoxDialog`（箱掃 per-line takes）、逐件 credit | 冇缺欄 prompt |
| HK 上架 | `recordPutAwayScan`（`src/db/putaway.ts`；scan 結果已帶 `outdatedWarning` 通道） | 揀貨碼 parse 直接帶 batch；declaration fallback | 冇缺欄 prompt |
| CN 上架 + ad-hoc | `completeCnPutAwayTx`（item 級 label 欄位，label 贏 declaration）；`commitAdHocPutAway`（brand 已鎖 batch） | CN：`CnBoxScanReviewModal` **已有可編輯 dateCode/lotCode**；ad-hoc：item 行 inline dateCode/lotCode input（`resolveBatchDateCode`）現成 | CN modal 冇 coo/cow 欄；ad-hoc 冇 required 阻擋 |
| 揀貨 | `scanPickingItem` / `scanPickingOrderReel`（`src/db/picking.ts`；scanned-truth 欄位 `scannedDateCode` 等 + source snapshot fallback） | client queue-first（`usePickingScanQueue`）；`ManualEntryModal` 已收齊四欄位 + brand | queue 時冇 pre-gate |

Client 端 brand→設定嘅現成通道：`GET /scan-templates`（`src/db/scantemplates.ts`）已 JOIN `brand_config`（symbology 白名單都係度落 PDA，`useLabelScan` 有 session 級 cache）。

Direct 上傳：admin `/receiving-cn/new.vue` step-2 verify/edit（`CnExcelDraftEditor` **已有可編輯 dateCode cell**）；`directPutAway`（spec 2026-12-14）令一般 excel 上傳直落 `in_hand` + CN 上架 task，冇掃描步驟；manifest（車單）本來就直落。admin 單據詳情 `[batchNo].vue` 已有 dateCode/lotCode/coo/cow/ctnNo inline edit（補救路徑現成）。

## 新 schema

`brand_config` 加一欄（冇新表）：

```
required_fields   jsonb     -- string array，每項 ∈ {"date_code","coo","cow","lot_code"}
                            -- NULL / 空陣列 = 現行為（唔 enforce）
```

- **列舉唔開放**：四個值寫死（TS const + 後端 validate + admin multi-select options 同源）。
- 語義：required 欄位喺對應 scan/commit 嘅 **effective value**（scan 帶入 ?? label parse ?? 既有 declaration）為空（undefined 或 trim 後空字串）就唔過——同「落地時 COALESCE 出嚟係 NULL」同一判斷，避免「label 冇但 declaration 有」誤擋。
- **冇快取**：enforce 點每次 scan 一條 join 讀 `brand_config.required_fields`（同 `outdated_limit_months` 嘅讀法一樣；brand_config 行數少，唔值得 cache + invalidate 鏈）。

Migration（`0106_brand_required_fields.sql`，冪等 pattern 照 0105）：

```sql
ALTER TABLE "brand_config" ADD COLUMN IF NOT EXISTS "required_fields" jsonb;
```

Drizzle schema（`src/db/schema/master.ts` brandConfig）：`requiredFields: jsonb("required_fields").$type<RequiredField[]>()`。

## 通用 enforce helper（`src/db/requiredFields.ts` 新檔）

```ts
export type RequiredField = "date_code" | "coo" | "cow" | "lot_code";

/** brand → 必填集；brand 冇 parts master / 冇 brand_config 行 / 設定空 → [] */
export async function requiredFieldsForBrand(tx: DbOrTx, brand: string | null): Promise<RequiredField[]>;

/** effective value 為空判斷 + 409 結構化錯誤 */
export function missingRequiredFields(required: RequiredField[], effective: {
  dateCode?: string | null; coo?: string | null; cow?: string | null; lotCode?: string | null;
}): RequiredField[];

export function requiredFieldsConflict(missing: RequiredField[]): HTTPException;
// 409, body: { message: "missing_required_fields", requiredFields: missing, ...flow 附註 }
```

- `dateCode` 判斷**喺 canonicalization 之後**（`toCanonicalDateCode` 回 null / 拋錯＝缺）。
- 409 body 慣例照 `matchConflict`（JSON `Response` 塞入 `HTTPException`）。
- Brand 解析：各 flow 已有 item/wcl_item_no → `partsMasterByWcl` 的 join 點（receiving item match、CN rii、put-away rii、picking item/allocation lot），直接帶埋 `pm.brand`。

**PDA 端發現通道**：`GET /scan-templates` brand rows 加 `requiredFields`（每 brand 一行，照 `barcodeTypes` 同一結構）——picking queue pre-gate 同 ad-hoc client gate 用；server 409 仍然係權威兜底。

## 逐 flow enforce 設計

### A. HK 收貨掃描（`scanReceivingOrder`）

- **插入點**：單一 item match 解出之後（`const item = matches[0]`）、dedup pre-check 之前——缺欄 prompt 應該最先見到，唔好被 dedup/qty 噪音蓋過。effective = `input.x ?? parsed.x ?? item.x`（照 ledger write 現有 fallback 鏈，多個 `ro.dateCode` 訂單級 fallback 一併計入）。
- 409 body：`{message:"missing_required_fields", requiredFields:[...], parsed:{...已解到嘅欄位}}`——`parsed` 等返 PDA prefill 補值 dialog。
- **PDA**（`useReceivingScan`）：新 outcome `{status:"missing", missing, parsed}` → 新共用 dialog（見下）→ 補齊後照 `pickCandidate` 模式重交：`{raw, partNo, qty, dateCode, coo, cow, lotCode}`（`ScanReceivingOrderInput` 四欄位**已存在**，重交唔使改 adapter contract）。重交成功先關 dialog；失敗照錯誤處理。
- **新 UI**：`components/RequiredFieldsDialog.vue`（共用）：逐 missing 欄位一個 input（dateCode 用 `resolveBatchDateCode` 同款格式提示），prefill from `parsed`，確認 emit 完整補值 payload。HK receiving / CN 掃描 / HK put-away 三處共用。

### B. CN 收貨掃描（`scanCnTaskAggregate`）

- **插入點**：credit 解析後（逐 item credit 同 takes 兩條路都過到 item），寫 event/credit 之前。
- Effective = event 帶入四欄位（label parse / 顯式）`?? rii declaration`。**takes 箱掃模式**：event 級欄位對所有 credited line 生效——任何一條 credited line 嘅 brand required 缺欄 → 成個 request 409（唔 split；operator 補值後同一 clientScanId 重交——第一次失敗冇寫 event，`scan_request_conflict` 唔會觸發；requestHash 因補值改變，但冇舊 row可比對）。
- 409 body 加 `items` 摘要（有需要時 credit 涉及多 brand，`requiredFields` 取聯集）。
- **PDA**（`pages/receiving-cn-scan/[id].vue`）：catch 409 → `RequiredFieldsDialog` → 帶補值重 post `scanCnTaskAggregate`（input 已收四欄位，零 contract 改動）。

### C. HK 上架（`recordPutAwayScan`）

- **插入點**：scan 寫入（staging / active-box / shelf-direct 三路共用的落點）之前；effective = input batch `?? rii declaration`（同 `COALESCE` 寫入語義一致——declaration 已有值＝唔缺）。
- 409 → **PDA**（`pages/put-away/[id].vue`）：HK label 掃描路 catch 409 → `RequiredFieldsDialog` → 逐 portion 重 post（注意 split portion 嘅 serial/raw 只落第一段嘅現狀照搬）。carton 掃描 / pending-scan 批次路徑同樣過 recordPutAwayScan，自動一齊 enforce。

### D. CN 上架（`completeCnPutAwayTx`）＋ ad-hoc（`commitAdHocPutAway`）

- **CN**：item 級 enforce（label 欄位贏 declaration，照 `CompleteCnPutAwayItemInput` 現有語義）；server 端 409 兜底。
- **PDA client pre-gate**（brand 喺 item 上已知）：`CnBoxScanReviewModal` 加 coo/cow 可編輯欄（dateCode/lotCode 已有）＋ required 欄位紅星標示；`apply` 時 required 空就擋喺 client（同 label 一致）。箱掃 review flow / 逐件 complete 兩路都過同一 modal 或直接 item payload。
- **Ad-hoc**：batch brand 已鎖（first-product rule）→ client 端拿 `GET /scan-templates` 嘅 requiredFields 對 item 行做即時 gate：item dateCode/lotCode inline input 已存在，補 coo/cow 顯示＋required 標示；缺欄 item 阻止「確認上架」。Server 端 `commitAdHocPutAway` 逐 item（wcl/partNo → parts.brand）重查 409 兜底。

### E. 揀貨（`scanPickingItem` / `scanPickingOrderReel`）

- **Server 插入點**：package 建立前；effective = scanned 欄位 `?? source snapshot（allocation lot / rii）`。409 body 同款。
- **Client pre-gate（重點——揀貨係 queue-first）**：`usePickingScanQueue` queue 時用 `GET /scan-templates` requiredFields（brand 由 label decode 命中嘅 template brands 或 item brand）判缺欄 → 缺就即刻開 `RequiredFieldsDialog`，補齊先入 queue；唔到 commit 先爆（operator 掃完成堆先見錯最傷）。`ManualEntryModal` 已收四欄位＋brand：required 欄位空 → commit 前標紅擋住（client 驗證；server gate 同一兜底）。
- **不變**：picking 扣既有 `inventory_lots`（含 legacy NULL dateCode 舊 lot）唔受影響——required 只 gate「今次 scan 帶入嘅批次欄位 effective 值」，唔追溯舊 lot 內容。

## Direct 上傳路徑（admin verify screen）— 兩個選項俾 owner 揀

適用：CN excel 上傳（`receiving-cn/new.vue` step-2 verify/edit，`CnExcelDraftEditor`）喺 `receivingCn.directPutAway` 開 / manifest / packlist-direct 場合（上傳即 `in_hand`，冇掃描補值機會）。Excel 而家淨帶 `dateCode` 一個批次欄位（`CnUploadItem`），coo/cow/lotCode 根本冇得輸入。

**選項 A — 擋（hard block）**：
- `CnExcelDraftEditor` 逐行判 missing（brand 由已解 master 帶出 → requiredFields）→ 缺欄 cell 紅框 + 頂部 error banner（同 invalidQty 嘅「錯誤唔過」通道）；`submit` disabled。
- editor 加 coo/cow/lotCode 可編輯 cell（照 dateCode cell 款），operator 可喺 verify step 補齊先出單。
- 優點：直落單零缺口、outdated 檢查唔盲。缺點：operator 冇資料時成批卡死（COO/COW 好多時係標籤先有，excel source 冇）。

**選項 B — 警告（warn + allow）**：
- 缺欄行照出單，verify step 出 warning banner（照 ambiguousPart 通道，`2026-11-18 always-verify` 慣例：warning 同 error 兩種 banner 唔混）。
- **直落 finalize warning chip**：admin CN 單詳情／列表出「缺必填批次欄位 N 行」chip——**同「dateCode 缺失令過期檢查盲」舊討論合流**：chip 語義統一做「呢張單有批次欄位缺口，outdated 檢查對佢盲」；點入去 `[batchNo].vue` inline edit（現成）補救。Backend：item 查詢帶 `missing_required_fields` 計數（effective value 判斷同 scan 端同 helper）。
- 優點：唔阻營運。缺點：缺多遠靠 chip 提醒，補救係事後。

**建議**：A/B 可以混合——dateCode（影響 outdated 判斷）擋、coo/cow/lotCode 警告；但落實前等 owner 揀。spec 兩邊都寫到可落地粒度。

**Out of scope（direct 路徑）**：VMI picking excel upload——佢本來就冇批次欄位欄（揀貨時先掃標籤），由 E（揀貨）gate，verify screen 冇嘢可攔。PDA 手動收貨（`CnManualReceiptItemInput`）已收四欄位，行 B/D 同一 server gate＋client required 標示即可，唔另開 UI。

## 邊界

- **存量舊 lot 唔追溯**：唔跑任何 backfill；required 只影響新 scan/commit。
- **Legacy NULL 欄位 lot**：allocation / picking consume 照用（picking gate 判 scan effective 值，唔判 source lot 舊值；source 值仲係 fallback）。
- **Brand 冇解到**（parts master 冇 brand / 冇 brand_config 行 / required_fields 空或 NULL）＝不 enforce＝現行為。
- **空字串＝缺**（trim 後判斷）；顯式 body 欄位照舊贏 parsed。
- **Mixed-brand order**（HK receiving 多 brand 車單、picking aggregate 多 part）：逐 matched/credited item 各自判自己 brand。
- **Manual entry**：全部行同一 server gate；client 端 modal 必填欄位標示＋擋（`ManualEntryModal` 四欄位＋brand 齊晒，只加 required 邏輯）。
- **Admin 直改**（`[batchNo].vue` inline edit、HK admin 收貨詳情）：唔 enforce——事後補錄係合法修復路徑，唔會被擋。
- **409 唔返 candidates**：缺欄同 match 衝突係兩種狀態；若兩者都錯，match 衝突先拋（插入點喺 match 之後，天然成立）。

## i18n 三語清單（en-US / zh-CN / zh-HK）

- `errors.missing_required_fields`（PDA 全域 errors.*，409 message 轉譯慣例）
- PDA dialog：`scan.requiredFields.title`、`scan.requiredFields.field.dateCode|coo|cow|lotCode`、`scan.requiredFields.hint`（dateCode 格式提示照 `dateCodeFormat`）
- Admin：`admin.fields.requiredFields`＋hint、`admin.pages.receivingCn.missingBatchFields`（warning banner / chip 文案）、editor required 標示
- 三語檔同步 `layers/i18n`（共用）＋ app 級檔案按現有放置慣例。

## 測試計劃

- **Migration**：冪等重跑；NULL/空陣列讀返 `[]`。
- **Helper**（`requiredFields.test.ts`）：enum validate、brand 缺 row／空設定 → []、effective 空值判定（undefined/空字串/canonical 失敗）。
- **Admin CRUD**（routes/admin/index.ts 測試慣例）：`required_fields` create/update 帶 enum 驗證、壞值 400；寫入照 `refreshBrandDerivedCaches`（今日冇 cache 需求，動作照舊無害）。
- **HK receiving**：required 開＋label 缺 dateCode → 409（結構 body）；顯式重交補值 → 成功；declaration 已有值唔擋；match 衝突優先；空設定回歸。
- **CN 掃描**：aggregate 缺欄 409；takes 模式多 brand 聯集；同 clientScanId 重交成功。
- **Put-away HK/CN/ad-hoc**：declaration fallback 判定；CN modal 補值 payload；ad-hoc brand 鎖定下 gate。
- **Picking**：scan-reel 缺欄 409 兜底；source snapshot fallback 判定；manual entry required 驗證。
- **Direct**：選項 A — editor 擋 + 缺欄 cell；選項 B — 上傳成功 + order 查詢帶 missing 計數 + chip 資料。兩選項測試分開寫，按 owner 揀邊個留邊個。
- **`GET /scan-templates`**：brand rows 帶 requiredFields。
- 回歸：空 required_fields 下全部現有測試照綠（行為零改變）。

## 工程量分段（可分 PR）

1. **PR-1 設定層**：migration + schema + `requiredFields.ts` helper + admin brand-configs multi-select + `GET /scan-templates` requiredFields + i18n + helper/CRUD 測試。獨立可上（零行為改變）。
2. **PR-2 掃描 flow enforce**：五個後端 enforce 點 + 409；PDA `RequiredFieldsDialog` + 逐 flow 接線（HK receiving → CN 掃描 → put-away 三路 → picking pre-gate）＋各 flow 測試。內部可再拆 2a（收貨兩條）／2b（上架三路）／2c（揀貨）三個 PR，dialog 共用由 2a 起。
3. **PR-3 direct 路徑**：verify screen 攔截（按 owner 揀 A/B/混合）＋ finalize warning chip＋admin 測試。

每段完可以逐個上 prod（設定空＝零行為改變，風險遞進）。
