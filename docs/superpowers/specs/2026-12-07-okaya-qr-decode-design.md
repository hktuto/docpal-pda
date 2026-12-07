# OKAYA 品牌 QR decode（supplier QR profile + codec）

- 日期：2026-12-07
- 狀態：implemented
- 來源：owner 提供兩條 OKAYA reel QR 真實樣本，要求照現有 supplier codec pattern 新增 OKAYA decode。

## 樣本

1. `T6M-0971{RA-362M-V7-Y!3600`
2. `C26X30-4476{02LE334MXXT[LE334-MX      XT!4000^2026/12/1+0967058`

分隔符語法（owner 解讀）：

- `{` 之左 = lot_code；`{` 之右到下一個分隔 = part_no（無空格版）
- `[` 之後 = part_no 帶空格版（變體 2 先有；`LE334-MX      XT` 內是多個空格）
- `!` 之後 = qty
- `^` 之後 = other（變體 2 才有；例子 `2026/12/1+0967058` = date + serial）
- 變體 1 冇 `[...]` 同 `^...` 段——兩段皆可選。

## Template

```
^(?<lotCode>[^{]+)\{(?:[^!\[]+\[)?(?<itemId>[^!\^]+?)!(?<qty>\d+)(?:\^(?<dateCode>\d{4}/\d{1,2}/\d{1,2})(?:\+(?<serialNo>\S+))?)?$
```

一條 regex 蓋兩個變體：`[...` 段可選；`^YYYY/M/D+serial` 尾段可選。lot = lotCode，qty 純整數（無 qtyEncoding），dateCode = `^` 段的 `YYYY/M/D`，serialNo = `+` 後串。

## 歧異處理：變體 2 嘅 part_no

變體 2 嘅 `{`-右段係 `02LE334MXXT`：同 `[` 段 `LE334-MX      XT` 除空格外仲差一個前綴 `02`（同 `[` 段有連字號、`{`-右段冇）。兩者唔係純粹「有空格 vs 無空格」。

決定：**`[` 段（印刷 part no）做身份**，`[` 段存在時完全唔用 `{`-右段；變體 1（冇 `[` 段）先至用 `{`-右段。理由：

1. `[` 段係標籤上人類可讀嘅印刷 MPN（fixed-width 對齊空格），scan-truth 慣例同 repo 其他 label 一致。
2. `02LE334MXXT` 帶 `02` 前綴又冇連字號，似內部裝箱/條碼代碼而非 MPN——攞佢做身份會注入一個 master 冇嘅假前綴。
3. `normalizePartNo` 會折疊所有空白：`LE334-MX      XT` → `LE334-MXXT`，同 parts.part_no 帶空格嘅慣例一致（例 `LE474-FX 4131`）。

資料點查證：HK/SZ/SH prod parts master + HK receiving_invoice_items 都冇 `LE334-MXXT` 或 `02LE334MXXT`（最近的 OKAYA LE334 系列係 `LE334-MX`、`LE334-MX-30-C3.5` 等）。即係變體 2 decode 出嚟嘅身份現時 match 唔到任何 parts row——可能是新料未入 master 或標籤印法待確認（`XT` 同多個空格嘅語義 owner 未確認）。decode 照印嘅值輸出，match 唔到會走 no_match/手動流程；呢個係資料問題唔係 codec 問題。

## dateCode encoding：新 codec `ymd_slash`

現有 encoding 冇一個啱 `YYYY/M/D`（完整月日年）——新加 `ymd_slash`（`decodeYmdSlashDateCode`，codecs.ts）：解析 `YYYY/M/D`，因為標籤有確實日子，直接由該日算 ISO week → canonical YYWW → label format（例 `2026/12/1` = 2026-12-01 = ISO week 49 → `wwyy` label `4926`）。不可能日子（13 月、2 月 30）同其他 decoder 一樣：match 保持，dateCode 變 undefined（唔硬 fail 成個 scan）。serial `0967058` 入 serialNo 群組（put-away duplicate check 用）。

## Profile / seed / 部署

- `seed-supplier-profiles.ts` 新增 OKAYA_TEMPLATE + profile（supplierCode `47` = OKAYA HONG KONG TRADING LIMITED、qrType `qrcode`、`dateCodeEncoding: "ymd_slash"`、barcodeTypes `["QR CODE"]`、brands `["OKAYA"]`）。supplier_profiles insert 依然 FK-safe（suppliers 冇 47 就唔寫 supplier row，brand row 照 seed）。
- `seed-brand-profiles.ts` 自動由新 profile 群組出 `brand_config` OKAYA + `qr_code_profiles`（priority 1）——fresh DB 零改動。
- 現有倉（HK/SZ/SH prod + 本地 clones）：brand_config 只喺 fresh DB seed，所以新加一次性 script `apps/backend/scripts/add-okaya-brand-profile.mjs`（照 fix-copal-subkiloohm pattern）：upsert supplier_profiles(47)（冇 row 先寫）、brand_config OKAYA（冇先建）、qr_code_profiles OKAYA-47（brand 冇 active profile 先寫）；可重跑。跑完要 restart backend 清 decode template cache。
- `new_seed/check-seed-templates.mjs` 改為 SQL→TS 單向檢查（SQL 8 條必須全數喺 TS 出現；TS 可以多出非 BVS 嘅後加 template）。順手修一個 pre-existing drift：TE template 嘅 BX 段 2026-12-02 改咗可為空（`BX[^…]*`），TS 有但 SQL restore script 冇——已同步（checker 喺 master 上本來已經紅）。

## /dev/lab builder

`lab/labelBuilders.ts` 加 OKAYA builder（supplier `47`）：fields partNo / wclItemNo（= `[` 段印刷 part no，可選）/ qty / date / lotCode / serialNo。有 wclItemNo 出變體 2 形態，冇就變體 1 形態；`^YYYY/M/D+serial` 尾段照 builder date/serial 輸出。輸出全部經真 decoder round-trip（labelBuilders.test.ts 有兩條 round-trip 測試）。

## 測試

- `decode/template.test.ts`：兩條真實樣本 fixture（sample gate）round-trip：變體 1 出 partNo/qty/lot；變體 2 出 printed partNo `LE334-MXXT`、qty 4000、lot、dateCode `4926`、serial `0967058`；targets gate 用 part_no 形式通過；不可能日期 → dateCode undefined 但 scan 保持 match。
- `lab/labelBuilders.test.ts`：兩個變體 builder→decoder round-trip。
- `new_seed/check-seed-templates.mjs` 全綠（8/8 + 全部 compile）。

## 已知限制

- 變體 2 嘅身份現時 match 唔到 parts master（見上）——等 owner 確認 `02`/`XT`/多空格語義後再定。
- deriveWclItemNo 會為單 brand profile 推導 `OKAYA/<mpn>`，但 OKAYA master 慣例係連字號 `OKAYA-<mpn>`——推導值 match 唔到；receiving commit 嘅 wcl-preference 第一層落空後會 fallback 用 partNo union match（行為正確，只係多一步）。targets gate 亦以 partNo 通過。若將來 OKAYA 訂單出現同 MPN 多 wcl key 需要靠 label disambiguation，要再諗（label 本身冇 WCL item no 段）。
- OKAYA supplier（code 47）喺現有倉未必有 supplier_profiles row——script 補寫；brand fallback（scan decode 全 template 嘗試）保底。
