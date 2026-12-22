# Custom Print Label — engine flow (config-driven rules) — 2026-12-23

Owner decision 2026-12-23. Replaces the admin Custom Print Label's hardcoded
converters (`a4-lwxy-3-4` small labels + `rohs-7` box labels, client-side
MOQ math in `convertToPrintData`) with the `label_print_rules` engine: the
operator uploads TXT/CSV, picks 內箱 + 外箱 rules and per-part MPQ, and the
backend renders the labels from the rule's `print_params` expressions.

## Flow

1. **Upload (TXT/CSV only, no Excel)** — `.txt`/`.csv`; client-side encoding
   detection: UTF-8 (with/without BOM) first (`TextDecoder` fatal), fallback
   GB18030 (covers GBK / most Big5); delimiter auto-sniffed (tab = txt,
   comma = csv, majority wins). Parser: `apps/admin/utils/customLabelCsv.ts`
   (RFC4180 state machine, delimiter parameter; English headers still
   normalize to the canonical Chinese keys).
2. **Confirm dialog** — pick 內箱 rule + 外箱 rule (source:
   `label_print_rules`, active + `label_source='internal'`, label_type
   `custom_inner` / `custom_outer` — new types; the rules carry
   `print_template_id` + `print_params`); per-part MPQ prefilled from the
   parts master (POST `/admin/custom-label-prints/mpq-lookup`), editable.
3. **Generate** (POST `/admin/custom-label-prints/generate`) —
   `src/db/customLabelEngine.ts` runs the rows through the engine: one CSV
   row = one row context (fields resolved by CSV column name; enriched with
   parts master + the same CUST_ITEM_NUMBER chain: `part_no`, `brand`,
   `moq`, `mpq`, `cus_item_no`, `delivery_date`, `print_date`); **MPQ
   chunk** (qty ÷ MPQ rows per label); **qty not divisible by MPQ → 400**
   `{error:"mpq_not_divisible", detail:{part, mpq, qty, row}}` — the user
   fixes the MPQ, no fractional tail label; serials via engine-side
   `[seq(counter:<key>,pad)]` (seq_counters; `custom_label_weekly_serial`
   keeps its weekly reset).
4. **Print / PDF** — `printDynamic` / `downloadPdf` with the picked rule's
   template id. A4 grid pagination reads
   `GET /print/a4-template-runtime/:templateId` (new print-service proxy,
   slotCount cached backend-side); label-canvas templates (no runtime
   entry) print one flat row per page. Also fixed: the `print()` debug
   early-return (console.log + `return`) that never sent print jobs.
5. **Archive v2** — `custom_label_prints` gains rule/template columns
   (內外箱各一) and the payload becomes versioned:
   `{version:2, header, rows, overrides, inner, outer}` — `rows` are the
   MPQ-chunked cell-edit contexts, `inner`/`outer` carry rule + template +
   mapping + serial blocks (`[{key, blocks:[{start,count}]}]`) + rendered
   printingParams. **Re-output** reprints the rendered rows as-is.
   **Cell-level edit** (history page) PUTs edited rows to
   `PUT /admin/custom-label-prints/:id/rows`, which re-renders: same row
   count → same serials; grown → append a fresh serial block per key (old
   serials never invalidated); shrunk → tail serials simply unused.
   order_no conflict / hash reuse logic unchanged (hash first, then
   overlap); last-write updates, audit in the transaction log.
6. **Back-compat** — legacy `{smalllabel, boxLabels}` records reprint via
   the hardcoded template path (12-per-page grid + rohs-7 flat), never
   migrated; editing them is rejected (409 `legacy_payload_not_editable`).

## Engine adapter notes

- `labelPrintMapping.ts`: the tokenizer field charset now accepts CJK +
  dash (expressions reference CSV headers like `[物料號]`);
  `validatePrintParams` gained `{customFields?, allowAnyField?}` — custom
  rules accept unknown fields at save time (validated against the real
  header at generate time); field catalog gained the `custom` group
  (`csv_col` reminder entry); `collectSeqCounterKeys` exported.
- `resolveLabelPrintRulesForOrder` filters out `label_type LIKE 'custom_%'`
  so the upload rules never match picking orders.
- `label_type` validation now accepts `custom_inner` / `custom_outer`
  (rules CRUD + editor + entities options).

## Tests

Backend `src/routes/admin/customLabelEngine.test.ts`: CSV resolve +
transforms + serial block, MPQ override, non-divisible/missing MPQ 400
detail, unknown CSV field 400, archive reuse/conflict, row edit serial
semantics (same/grown/shrunk + legacy 409), weekly counter reset. Admin
`tests/customLabelCsv.test.ts`: delimiter detection, A4 chunking, payload
v2 guard, MPQ error parse, encoding detection (UTF-8 ±BOM, GBK bytes,
ASCII-as-utf-8).
