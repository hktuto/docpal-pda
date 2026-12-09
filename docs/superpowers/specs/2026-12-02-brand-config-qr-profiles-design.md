# Brand Config + QR Code Profiles 設計（拆 QR template 出 supplier_profiles）

- 日期：2026-12-02
- 狀態：implemented（全三波，2026-12-02）
  - 第一波：migrations 0090/0091、decode/config/admin 接入、搬遷 script、測試
  - 第二波：builtin seed 重組（seed-brand-profiles.ts，seed 唔再依賴 suppliers 同步）
  - 第三波：PDA symbology 白名單分層（supplier override → brand_config union）；supplier_profiles 舊 QR 欄位清理（seed 停寫 + `--clear-supplier-qr` + receiving scan / labels 全部改行 brand fallback）；admin supplier editor preview cutover 去共用 `POST /admin/qr-template-preview`（admin 端 local codec copy 已移除）
- 動機：QR template 實際上跟 brand 而非 supplier——同一 brand 嘅標籤格式跨 supplier 相同，現時 `supplier_profiles` 1:1 綁 supplier 造成同一條 regex 重複存喺多行；另外新場 init seed 需要喺 suppliers 同步前就 seed 好 QR template（`supplier_profiles.supplier_code` FK 令順序倒轉唔到）。

## 目標

1. QR template 及解碼規則改為 **brand 維度**，一個 brand 可以有 N 條 template（唔 unique）。
2. 開 `brand_config` 存 brand 級營運設定；`qr_code_profiles` FK 掛佢。
3. `supplier_profiles` 瘦身，保留 supplier 級欄位，QR 欄位過渡期留做 override。
4. 新場 init seed 唔再依賴 suppliers 同步先後。

## 新 schema

### `brand_config`

```
id                  text PK (uuid v7)
brand               text NOT NULL UNIQUE      -- 與 parts.brand / profiles.brands 同一字域
barcode_types       text[]                    -- scanner symbology 白名單（由 supplier_profiles 上移）
outdated_limit_months integer                 -- 舊貨上限（由 supplier_profiles 上移，可 null；
                                              -- 2026-12-16 起運行時檢查只讀此欄）
date_code_format    text                      -- per-brand display date-code 格式
                                              -- ("wwyy"|"yyww"|"yymm"|"yymmdd"；
                                              --  由 flow config dateCodeBrandFormats 遷入，可 null)
remark              text
created_date / last_update_date
```

### `dateCodeBrandFormats` 遷入 brand_config（本 spec 一併做）

現況：flow config `dateCodeBrandFormats`（spec 2026-11-24-brand-datecode-display-design.md）以 JSON 物件存 per-brand display 格式（例 `{"NCC":"yymm"}`），要改 flow config 先改到，而且同一個 brand 設定散喺兩個地方。

遷移做法：

- 搬遷 script 把現有 flow config `dateCodeBrandFormats` 每個 entry 寫入對應 `brand_config.date_code_format`（brand 唔存在就順手建行，僅帶 `date_code_format`）。
- `src/config.ts`：`dateCodeBrandFormats()` getter 改為 **read-through 合併**——先讀 flow config 個 map（保留做 override/相容），再疊 `brand_config.date_code_format`（brand_config 值優先，因為佢係新家）；flow config 個 key 保留 parse + validation（舊 config 唔會爆）。
- `GET /config` 對 PDA 嘅輸出契約不變（仲係 `dateCodeBrandFormats` map），客戶端零改動。
- `PUT /admin/flow-config` 個 `dateCodeBrandFormats` key 保留但標 deprecated（照收，寫入時同步 upsert 去 brand_config，避免 admin UI 未改就失靈）。
- Admin brand-config CRUD 提供 `date_code_format` 編輯（dropdown 四個值 + 清空），第二波先考慮將 flow config 嗰個 key 完全退役。

### `qr_code_profiles`

```
id                  text PK (uuid v7)
brand_config_id     text NOT NULL REFERENCES brand_config(id)
name                text NOT NULL             -- 人手辨識名，如 "TE-ban16-v2"
qr_template         text NOT NULL             -- regex with named groups（同現欄位語義）
qr_template_config  jsonb
qr_type             text                      -- isbn / ban 14 / ban 16 …
qty_encoding        text                      -- koa_zeros …
date_code_encoding  text                      -- YYMM / YYWW …
priority            integer NOT NULL DEFAULT 1   -- 同 brand 多 template 的嘗試次序
active              boolean NOT NULL DEFAULT true
created_date / last_update_date
```

- 一個 brand 多條 profile：decode 時按 `priority` 次序逐條 regex 試，第一條 match 勝出（與現有 template loop 的 context-priority 精神一致）。
- `active=false` 退役舊格式，不刪行。

### `supplier_profiles`（瘦身后）

保留：`supplier_code`（FK）、`name` override、`brands`（supplier↔brand 映射——scan 由 supplier code 找 brand 維度的入口）、`remark`。

QR 欄位（`qr_template`/`qr_template_config`/`qr_type`/`qty_encoding`/`date_code_encoding`）過渡期保留做 **supplier-level override**；新增 `qr_profile_id text REFERENCES qr_code_profiles(id)`（nullable）做硬性指定。lookup 優先序：

1. `supplier_profiles.qr_profile_id` 指定嘅 profile
2. `supplier_profiles` 自帶舊 QR 欄位（override）
3. 該 order items 之 brands 對應的所有 active `qr_code_profiles`，按 `priority` try-in-order

## Decode 接入位

- `src/decode/cache.ts` 的 `getDecodeData` 改為一併載入 `qr_code_profiles`（join brand_config 取 brand），merge 進 `ScanTemplateRow` 序列（supplier 行先行，brand 行按 priority 後隨）。
- `src/decode/template.ts` 的 loop 不變——它本來就是「apply every template in order」，新資料形狀對它透明。
- `src/decode/service.ts` 的 brands resolver dispatch（NCC drawing code、TE MPN）不變，按 matched profile 的 brand 分派。
- brand resolver 行為（`[DECODE-TIME]`、targets gate、ungated rerun）全部不變。

## 資料搬遷

1. 建 `brand_config` + `qr_code_profiles`（migration）。
2. 搬遷 script（一次性，`scripts/`）：
   - 從現有 `supplier_profiles` + `parts.brand` 收集 brand 集合；
   - 每個 brand group 化 QR 欄位 → 生成一條 `qr_code_profiles`（priority=1, active=true）；QR 欄位完全相同嘅 supplier 合併為一條；
   - **brands array 有重疊但 template 不同嘅 group 要人手覆核**（script 列出 conflicts 唔自動揀）；
   - `barcode_types` / `outdated_limit_months` 上移到 `brand_config`（同 brand 多 supplier 值不一致時列 conflicts）。

### 補記（2026-12-16）：outdated 檢查運行時遷移完成

`src/db/outdated.ts` 嘅 `checkPartScanOutdated`（picking scan）同
`checkOutdatedDateCode`（put-away scan）已由 `supplier_profiles`
（`p.brand = ANY(sp.brands)` join / order supplier_code）改為讀
`brand_config.outdated_limit_months`，limit key = `parts.brand`
（經 `partsMasterByWcl` 以 item 嘅 wcl_item_no 查 brand，part_no 後備）。無
brand_config row 或 NULL = 唔檢查。warning row 嘅 `supplier_code` 欄位語義
平移為 brand key（欄名/介面形狀不變，admin resolve 頁 fallback 顯示 raw
code，PDA toast 無改動）。`supplier_profiles.outdated_limit_months` 保留作
歷史數據但程式碼唔再讀。
   - `supplier_profiles` 舊 QR 欄位**暫不清空**，作為 override 存在；等 PDA/admin 驗證穩定後第二波清理。
3. `builtinSupplierProfiles`（seed 來源）重組為 `builtinBrandConfigs` + `builtinQrProfiles`。

## Admin / PDA 影響

- Admin：新增 brand-config / qr-profiles CRUD（`/admin/brand-configs`、`/admin/qr-code-profiles`，CrudTable pattern）；supplier editor 嘅 QR preview 順手 cutover 去共用 `/scan/decode`（佢而家仲係 local copy）。
- PDA：無介面改動；symbology whitelist 的讀取位（`useSupplierSymbologyScope`）改為經 brand_config，行為不變。

## 測試

- decode tests 加 brand-profile try-in-order 案例（同 brand 兩條 template、priority、inactive、supplier override 勝出）。
- 搬遷 script 對 HK clone dry-run，diff 前後 decode 結果（用現有 scan 樣本）。

## 明確不做（本 spec 範圍外）

- 完全收編 `supplier_profiles`（Option B）——瘦身後再評估。
- `dateCodeBrandFormats` 的 flow-config key 完全退役（本 spec 已遷入 `brand_config`，key 暫留做 deprecated 通道）。
