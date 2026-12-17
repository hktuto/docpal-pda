# Label Print Field Mapping (打印對照表) + Print-page MOQ/MPQ Override

Date: 2026-12-02
Status: draft
Area: `apps/backend` label-print conversion (`src/db/labelPrintParams.ts`, `src/db/labelPrint.ts`, `src/db/schema/label-print.ts`), admin label-print-rules UI (`apps/admin`), PDA picking-finish print UI (`apps/pda/components/picking/LabelPrintRulesPanel.vue`)

## Problem

Upstream-synced parts master data (MOQ, MPQ, and similar per-item values) can be wrong. Today the label-print conversion is fully automatic and reads those values straight from `parts` (`lookupMoqByWcl` in `src/db/labelPrintParams.ts`), and every template's field composition is hardcoded in per-template converter code (`yhft-ch-01`, `gd-rfdl-01`) or the default superset builder. Consequences:

1. A wrong upstream MOQ silently produces wrong label counts / printed quantities, with no operator remedy at print time.
2. Adding or changing a template's field mapping (which source field goes into which print param) requires a code change — the customer-facing "mapping" cannot be maintained by users.

## Goal

1. **Admin-maintained mapping (對照表):** a per-rule JSON `printParams` map — print param name → expression string over source fields — so users maintain the mapping themselves. The per-item data needed (MOQ, MPQ, drawing no, cust item no, brand, …) is already resolvable server-side for every item.
2. **Print-page override:** on the PDA print page the operator can review and correct MOQ/MPQ (and, for chunked rules, see the resulting label count) before printing; the corrected values — not the master data — drive the printed rows.

## Non-goals

- No arithmetic / conditionals / loops inside expressions (v1 grammar: substitution + transforms + literal text only — see D2).
- No forced migration of the existing code converters (`yhft-ch-01`, `gd-rfdl-01`) — rules without `printParams` keep working unchanged.
- Overrides are **never** written back to `parts` — upstream data stays as-is; corrections live in the print run.
- `label_type` stays on the rule; no runtime label-type switching within one rule (see D6).
- No per-template mapping storage — the mapping lives per rule (D1).

## Product decisions

- **D1 — mapping per rule, not per template.** `printParams` is a jsonb column on `label_print_rules`. The same upstream template can be driven by different mappings for different customers; rule matching (priority, conditions) already selects which one applies.
- **D2 — expression grammar v1.** A param value is a string composed of: literal text, `[field]` substitution, `[field(transform)]` transforms, `[seq(run|package_id|box_id)]` counters, and `[pipejoin('#',field,'lit',…)]` (join items with the quoted separator, skipping empty field values, quoted literals always render — the converters' QR composition convention, byte-exact). No arithmetic, no conditionals. Examples:
  - `"[wcl_item_no]"`, `"[qty] PCS/箱"` (literal suffix), `"[cus_item_no]#P#[lot_code]#[qty]"` (composed QR), `"[date_code(slashDate)]"`, `"[part_no]-[delivery_date(yymmdd)]-[seq(run)]-[org_id]"`.
- **D3 — row cardinality stays engine-side.** "How many rows / which entity a row is bound to" is NOT an expression concern: it follows `label_type` (`carton` = per shipping box, `item`/`item_box` = per package) plus the **print-time `chunkBy: "moq"` toggle the operator flips on the PDA print page** (generalizes the `gd-rfdl-01` cross-package MOQ chunking: one label per full MOQ the order covers, remainder prints none; no usable MOQ → toggle disabled with a hint). The operator decides per print run — chunking is not locked into the rule. A **reserved `"chunkBy": "moq"` key inside `print_params`** (not a printable param — the engine strips it) defaults the toggle ON per rule, written by the converter migration so the always-chunking `gd-rfdl-01` behavior survives; the operator can still flip it off per run. `page` / `total` / `showTailBox` and the `[seq(...)]` counters are engine-supplied.
- **D8 — converter migration (2026-12-03).** `gd-rfdl-01` (item/item_box) and `yhft-ch-01` (any label type) migrate to print_params via `apps/backend/scripts/migrate-converters-to-mapping.mjs` (dry-run default, `--apply` writes, idempotent; the reserved `chunkBy` key preserves gd-rfdl-01's always-chunk behavior). Byte parity asserted by the converter-parity tests (`labelPrintMapping.test.ts`); `gd-rfdl-01` carton rules are skipped (the converter's carton branch is the plain default builder). Known improvement: the mapping engine resolves reel packages' `drawing_no` (the yhft converter only sees item-bound packages); new prints may differ from previously printed labels of the same order after migration — reprint the order.
- **D4 — fallback to code converters.** `buildLinkedLabelPrintParams` dispatch order: rule with valid `printParams` → mapping engine; otherwise existing behavior (registered converter → default superset builder). Zero behavior change for untouched rules.
- **D5 — override resolution + persistence.** `[moq]` / `[mpq]` (and chunking math) resolve as: **print-page override → parts master → empty**. Overrides ride the print request, land in the `label_prints` payload as the actual printed rows, and the reprint path re-sends the **last recorded payload** (`reuseLastPayload: true`) instead of re-converting — so a reprint never silently reverts to (possibly wrong) master values.
- **D6 — 外箱/內箱 choice at print time.** The operator's choice is expressed by which matched rule they print (each rule carries its own `label_type` + mapping). Outer (carton) labels stay at the **pack page, per box** — boxes only exist after pack scans, and the order-level carton print already 409s (`carton_rule_mismatch`). The PDA print page therefore shows matched 內箱 rules for immediate printing and surfaces a carton-rule hint pointing to the pack page. Alternative rejected: runtime label-type override on one rule — it would fork the row model (per package vs per box) inside one mapping and break the per-`label_type` first-match-wins semantics.
- **D7 — no silent blank labels.** Unknown field names fail at rule save time (validation against the field catalog) and hard-fail at render time (400 with the field list). A typo must never print a blank label.

## Schema changes

`label_print_rules` (migration via `db:generate`):

- `print_params jsonb NULL` — `Record<string, string>` (param name → expression). NULL/empty = code-converter fallback (D4).
- Nothing else. `chunk_by` is deliberately NOT a rule column — it is a print-time request parameter (D3), keeping the rule simple and the decision at the print page.
- `moq_mpq` etc. are NOT stored — no persistence of overrides outside `label_prints`.

## Field catalog

Server-resolved, per printable row (`printablePackages()` already unifies item-bound and reel/scan-record packages; the engine batches all lookups per print call):

| Field | Source | Notes |
|---|---|---|
| `order_no`, `po_no`, `customer_code`, `ship_to`, `org_id`, `sub_inventory_code`, `delivery_date` | picking_orders | `delivery_date` as plain field + `yymmdd`/`slashDate` transforms |
| `part_no`, `wcl_item_no`, `brand` | item identity (reel packages resolved through parts master by scanned wcl item no) | |
| `qty` | package qty (per-row truth; chunked rows print the chunk qty = current MOQ) | not user-overridable (pick truth) |
| `date_code`, `lot_code`, `coo`, `cow`, `shipping_box_id`, `package_id` | package batch snapshot (scanned value preferred, same rule as verify re-scan) | |
| `moq` | print-page override → `parts.moq` / `MOQ=` description parse (`extractMoq`) → empty | |
| `mpq` | print-page override → description `MPQ=` parse (new small parser beside `extractMoq`) → empty | |
| `drawing_no` | `inventory_lots.drawing_no` via package `source_id` (existing `yhftCh01Linked` lookup, batched) | |
| `cus_item_no` | custom-label chain (orderNo → customer → `mtl_cross_references`, `lookupCustItems`) | |
| `seq(run)` / `seq(package_id)` / `seq(box_id)` | engine counters: 1-based within the print run / per package / per box | |
| `page`, `total`, `show_tail_box` | engine, appended last (existing convention) | |

Transforms: `slashDate` (YYWW → YYYY/MM/DD Monday), `yymmdd` / `yyyymmdd` (compact date forms), `upper`, and `pipejoin(sep,…)` (the QR-composition join above).

The catalog is exposed as data (`GET /admin/label-print-rules/field-catalog`) so the admin UI renders a picker instead of free-text field names (D7).

## Expression engine

New `src/db/labelPrintMapping.ts`:

- `parsePrintParams(params)` → validates syntax + field names + transform names + arg arity against the catalog; returns `{ ok, errors }`. Used at rule save (admin CRUD + dedicated validate endpoint) and defensively at render.
- `renderExpression(expr, rowCtx)` → string; unknown field/transform throws a typed error carrying the field name (renders must hard-fail, D7).
- `buildMappedLabelPrintParams(ctx, overrides)`:
  1. `printablePackages(db, order)` — existing unified entries;
  2. batched context enrichment (parts master moq/mpq, drawing_no, cus_item_no — one query each per call);
  3. apply overrides (per wcl_item_no / part key);
  4. row cardinality: `label_type` + the request's `chunkBy` toggle (port the `gd-rfdl-01` cross-package aggregation into a generic step; the label attaches to the package that completes its chunk, remainder prints none — identical semantics, value source switched to the override chain);
  5. render each rule param into the row's `params`;
  6. keep `shippingBoxId`/`packageId` linkage and append `page`/`total` — the payload shape stays exactly what `label_prints`, the labeling apply pairing and pack-scan raw matching consume today (pack verify is payload-driven, so user-corrected values flow through the whole verify chain automatically).

`buildLinkedLabelPrintParams` gains the mapped branch ahead of the code converters (D4).

## API changes

- **Print-service preview proxy** — the upstream print service already offers `POST /api/v1/render/preview` (`{ templateId, outputMode: "png", params }` → `previewImageUrl`/`imagePath`/`pdfPath`, per `docs/backend/print-service.md`) and `POST /api/v1/print/route-preview`, but `/print/*` proxies none of them today. Add `POST /print/preview` (proxy to `render/preview`) in `src/routes/print.ts` + `src/print.ts` so the admin mapping editor can show the actual rendered label image, not just the data rows.
- `POST /admin/label-print-rules/validate-params` — `{ printParams }` → `{ ok, errors }` (catalog-only, no order needed).
- `POST /admin/label-print-rules/preview-params` — `{ printParams, chunkBy, labelType, orderId }` → rendered rows + per-row context, using a real matched order (extends the spirit of `test-match` to the mapping; `chunkBy` is a preview input the admin flips, not a stored setting). Two preview layers: (a) **data preview** — our own rendering engine, no upstream involvement, always available; (b) **image preview** — feed a rendered row into `POST /print/preview` to get the label PNG/PDF, which additionally proves the upstream template accepts the param names.
- `GET /admin/label-print-rules/field-catalog` — the catalog above.
- `GET /picking-orders/:id/label-print-preview?ruleId=&chunkBy=` — per-part rows (`wcl_item_no`, `part_no`, `qty`, resolved `moq`, `mpq`, label count under the requested chunk mode) for the PDA editor; resolved values already include overrides when re-requested. The response carries both plain and chunked counts so the PDA can flip the toggle without a refetch.
- `POST /picking-orders/:id/label-print` — body gains `overrides?: [{ partKey, moq?, mpq? }]`, `chunkBy?: "moq"` (absent = one label per package/box) and `reuseLastPayload?: boolean` (reprint re-sends the last `label_prints` payload for the rule, D5).
- `POST /picking-orders/:id/auto-labeling-job` — same `overrides` + `chunkBy` (the machine path uses the same conversion).

## UI changes

- **Admin (`apps/admin` label-print-rules form):** printParams editor (param-name + expression rows, field picker from the catalog), save-time validation, preview button against a matched order (the preview offers a chunkBy flip so the admin can see both modes; shows the data rows table and a rendered label image via `POST /print/preview` for the first row). Mapping columns stay NULL for rules that keep code-converter behavior.
- **PDA (`LabelPrintRulesPanel.vue`):** each internal matched rule expands to a per-part preview list (part / qty / MOQ / MPQ / resulting label count) with editable MOQ/MPQ cells, plus a per-rule **「按 MOQ 切件」toggle** the operator flips at print time (label counts update live, computed client-side with server re-validation at print; disabled + hint when no usable MOQ); print sends the overrides + chunk mode. External / auto_machine rows keep today's info-row / submit behavior; carton rules keep the pack-page hint (chunking is an item-label concern).

## Risks / notes

- **Silent blank labels** — biggest risk of user-maintained mappings; mitigated by save-time validation (D7), field picker UI, hard-fail render, and the data + image double preview.
- **Upstream template binding gaps:** the image preview also surfaces param names the upstream canvas template doesn't bind (they'd print blank there despite our data being correct) — the preview is the only cheap way to catch that before real prints.
- **QR content changes:** printed QR payloads are recorded per print; after a mapping change, new labels differ from previously printed ones of the same order — recommend a full reprint of the order after editing a mapping (operator note in the admin UI).
- **Pack-scan matching** is unaffected (payload-driven, raw-string equality against the recorded params).
- **Chunk mode is per print run:** a re-print without `reuseLastPayload` re-derives rows under the newly sent chunk mode — a previous run's recorded payload is not modified; the full-reprint-after-mapping-change note applies equally to flipping the chunk toggle.
- **Performance:** all lookups batched per call; the render step is trivial string work.
- **UAT:** update `docs/uat/functions.json` (ADM label-print-rules function gains mapping editing; PDA picking-finish print gains MOQ/MPQ override) with the usual per-record JSON + regenerate xlsx when delivering.

## 2026-12-08 補充：label_mapping 對照表 + print_params `lookups`（owner 決定）

- 新表 `label_mapping`（name unique、description、content jsonb）：用戶自己維護嘅對照表，唔使每個客戶開 table。content 係 flat map：key = `from` 欄位值（wcl_item_no / part_no 等 catalog field），value = 字串/數字，或**全為字串/數字嘅 flat object**（一個 key 可以餵多個虛擬欄位）。
- print_params 加 reserved key `lookups`（同 `chunkBy` 一類，唔係 printable param）：
  `{ "lookups": { "partName": { "table": "rifeng_names", "from": "wcl_item_no", "field": "partName" } }, "pratName": "[partName]" }`
  - `field` 只在 value 係 object 時需要；留空用成個值。
  - 虛擬欄位名唔可以撞 catalog field；expression / pipejoin 入面當普通 field 用。
- Render：每次 print batch load 一次過（`loadLabelMappingContents`），逐 row join。**搵唔到 table / key / sub-field → 印空白**（cus_item_no 慣例，owner 拍板 2026-12-08）——唔會擋成個 print run。
- Save-time：`validatePrintParams` 驗 lookups 形狀；admin CRUD `/admin/label-mapping`（list/get/create/update/delete）驗 content 形狀（400/409）。
- Verify derive：虛擬欄位 derive 出嚟係 custom role（parse+顯示，唔比對）。
- Admin：menu「政策」→「標籤對照表」管理頁（JSON 編輯 + 驗證）；rule editor 加 lookups 列編輯（table 揀選器 + from field 揀選器）。

## 2026-12-08 補充 2：對照表 type 定義 + 內容行式 CRUD（owner 第二轮）

- `label_mapping` 加 `key_field`（catalog field，內容 key 對應邊個欄位）+ `fields`（jsonb array，每個 key 換返邊幾個欄位）——即 owner 原提案嘅「schema」，由 type 層承擔。
- content 驗證連動 fields 聲明：有聲明 → 每個 value 必須係 object、keys ⊆ 聲明欄位；冇聲明 → 維持 scalar / object 通用。
- Admin：列表頁管 definition（name/keyField/fields，fields 逗號分隔輸入）；**detail 頁 (`/label-mapping/[name]`) 行式 CRUD 內容**——columns = key + 每個聲明欄位，成張 content PUT 儲存（server 再驗證）。
- Rule editor：揀 table 自動帶 keyField 做 from；valueField 輸入有 datalist（全部 mapping fields 聯集）。

## 2026-12-08 最終定案（owner 第三輪 feedback）

- **定義反轉**：`label_mapping` 得 `key_fields`（jsonb array，1–4 個 catalog field）——key 係「用咩嚟攞 value」，可以係多個欄位嘅 **composite key**（值用 "|" 連接，例如 `"TE-A|PO-1"`）；**value 就係 value，冇 value 欄位聲明**。content 驗證回到通用 scalar / flat-object。
- **Rule 側極簡**：`"lookups": { "partName": { "table": "rifeng_names" } }`——淨係虛擬欄位名 + 表名，engine 用表定義嘅 key_fields 自動砌 key 換 value。`from` 降級做 optional 單欄位 override；`field` 照舊揀 object value 入面嘅 entry。
- Migration 合併：0097/0098 從未 push，squash 成一條乾淨 `0097_label_mapping.sql`（本機兩個 DB 已 drop 重 apply）。
- **修咗一個舊 bug**：label-print-rules 嘅 generic CRUD router `GET /:id` 食咗 extras 嘅 `GET /field-catalog`（永遠 404 → rule editor field picker 同新 key 欄位下拉空）——extras route 而家掛喺 CRUD 前面。

## 2026-12-18 補充：value_fields 多欄位 value（owner 拍板解讀 a）

可行性研究（admin label-mapping multiple value，2026-12-18）三種解讀評估後，owner 揀解讀 a——同一 key 多個「欄位→值」pair（engine 本身早已支援：`lookups` 條目用 `field` 揀 object entry），只補聲明＋UI。

- **Schema**：`label_mapping` 加 `value_fields` jsonb（可選，migration `0108_loud_marvex.sql`）——聲明每 key 對應嘅 value 欄位名（次序＝詳情頁欄位次序）。規則：1–16 個、非空、≤64 字、無重複、唔含 `|`（composite key 分隔符）。**冇聲明＝scalar 模式**（現狀：scalar／legacy flat object 照用）；**有聲明＝multi-field 模式**：每個 content value 必須係 flat object、keys ⊆ 聲明、至少一個 entry、sub-value 非空。
- **防打扁**：scalar 模式下 string-encoded object（`'{"a":"b"}'` 形狀嘅 string）一律拒收——舊 admin UI 曾把 object value JSON.stringify 塞入單一 input、儲存打扁做 string（2026-12-18 發現嘅 latent bug）；UI 修復：scalar 模式 input 載入時 stringify 顯示、儲存時若 parse 得到 flat object 就送返 object（round-trip 保住）。現有 prod 數據（SZ 兩張 scalar 表）完全唔受影響，**唔做自動 migration**。
- **Admin**：列表頁定義 dialog 加 value fields 輸入（逗號分隔）＋「value 欄位」欄（scalar 模式顯示標記）；detail 頁 multi-field 模式每個聲明欄位一欄（空白欄位＝唔用，儲存時略過；至少一欄要填）。Row 邏輯抽入 `utils/labelMappingRows.ts`（vitest）。
- **Rule editor**：lookups 嘅 `field` 揀 entry 加 datalist（揀咗嘅表有聲明就用 `value_fields`）；**同場修一個 latent bug**——editor 讀 `keyField`/`fields`（round-2 舊形狀），backend 回傳嘅係 `keyFields`，由 round-3 定義反轉起 `from` prefill 同 value-field 建議一直靜默失效；而家改讀 `keyFields`（單欄位 key 先 prefill `from`，composite 留空由 engine 自動砌）。
- **Engine 零改動**：`resolveLabelLookup`／`buildMappedLabelPrintParams` 唔掂。
- **Tests**：backend（value_fields 校驗、declared content 形狀、string-encoded 拒收、CRUD route round-trip＋declared 拒收）；admin vitest（多欄 CRUD、flatten-bug regression、i18n parity）。並行規矩：唔跑 full suite。
