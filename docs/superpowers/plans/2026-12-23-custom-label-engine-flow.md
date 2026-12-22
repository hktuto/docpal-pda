# Custom Print Label — engine flow implementation plan — 2026-12-23

Spec: `docs/superpowers/specs/2026-12-23-custom-label-engine-flow-design.md`.
Delivered in one pass (worktree cindy/upbeat-mclean):

1. Backend engine adapter — `apps/backend/src/db/customLabelEngine.ts`
   (chunk, enrich, render 內外箱, serial blocks) + `labelPrintMapping.ts`
   tokenizer/validation/catalog changes + `labelPrint.ts` custom_* filter +
   rules CRUD `label_type` acceptance + `normalizePrintParams` custom
   allowance.
2. Backend archive v2 — schema columns (migration `0112`),
   `customLabelPrints.ts` create/summary/update, route additions
   (`/generate`, `/mpq-lookup`, `PUT /:id/rows`, payload v2 validation).
3. Print proxy — `GET /print/a4-template-runtime/:templateId`
   (`src/print.ts` + `src/routes/print.ts`, 10-min cache, miss →
   slotCount null).
4. Admin upload util — `customLabelCsv.ts`: delimiter param +
   `detectLabelDelimiter`, `decodeLabelFileBytes` (UTF-8 → GB18030),
   `chunkRows`, v2 types + error parser; retired `convertToPrintData`,
   `lookupCustPartNos`, `parseCustomLabelAoa`, `nextSeqValues` (Excel gone).
5. Admin pages — `custom-print-label.vue` rewritten (upload → rules pick →
   MPQ table → generate → print/PDF, early-return bug fixed);
   `custom-label-prints.vue` (reprint via runtime slotCount + stored
   templates, cell-edit dialog for v2, legacy hardcoded path kept);
   `label-print-rules/[id].vue` + `utils/entities.ts` label types.
6. i18n — en-US / zh-CN / zh-HK new keys (rules pick, MPQ table, MPQ
   errors 三語, edit dialog).
7. Tests — backend `customLabelEngine.test.ts` (8 cases) + targeted reruns
   of the label/sequence suites; admin vitest (203 passing incl. new
   encoding/delimiter/v2 cases).
