# Plan: label-print MPQ chunking

Spec: `docs/superpowers/specs/2026-12-04-label-print-mpq-chunking-design.md`

1. **Schema:** declare `mpq numeric("mpq")` on `parts` (`schema/master.ts`);
   `db:generate` → hand-edit the migration to `ADD COLUMN IF NOT EXISTS`.
2. **Engine:** `labelPrintMapping.ts` — `extractMpq` (column → `parseMpq`),
   enrichment SELECT + resolution, reserved `chunkBy` accepts `"mpq"`, mpq
   chunk branch (qty = MPQ chunk, moq field informational, remainder none,
   no usable MPQ → no rows), `summarizeMappedRule.chunkedMpqCount`.
3. **Routes:** pick `chunkBy ∈ {moq, mpq}` validation in `picking.ts`
   (label-print + auto-labeling-job) and `admin/labelPrintRules.ts`
   (`preview-params`).
4. **PDA:** `LabelPrintRulesPanel.vue` mode-aware toggle (default from the
   rule's stored `chunkBy`, mode-specific label/hint, per-part counts,
   print payload), i18n keys in 3 locales, `MappedPartSummary` type.
5. **Admin:** `[id].vue` preview checkbox sends the draft's stored chunkBy.
6. **Rule data:** update the SZ 广东日丰 rule (`chunkBy` → `mpq`, `[moq]`
   → `[qty]` in qty/mpn/qrcode1); update
   `scripts/migrate-converters-to-mapping.mjs` `GDRFDL_MAPPING` to match.
7. **Tests:** new mpq chunk tests + parity with the [qty] mapping; full
   backend suite; `db:generate`/`nuxt prepare` type hygiene.
8. **Docs:** `docs/backend/label-printing.md`, `docs/backend/api-design.md`
   chunkBy lines, `docs/app-docs/ai/feature-registry.md` +
   `flows/label-printing/ai-scope.md`, spec/plan files committed.
