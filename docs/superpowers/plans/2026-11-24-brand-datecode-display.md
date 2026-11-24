# Per-brand date-code display format — implementation plan

Date: 2026-11-24
Spec: `docs/superpowers/specs/2026-11-24-brand-datecode-display-design.md`

1. Backend — `src/config.ts`: `FlowConfig.dateCodeBrandFormats` + validation +
   `dateCodeBrandFormats()` accessor; `routes/config.ts` `GET /config` exposes
   it; `db/shelfExchange.ts` preview response gains `brand`.
2. Client utils — `toBrandDateCode` + `BrandDateCodeFormat` mirrored into
   `apps/pda/utils/dateCode.ts` and `apps/admin/utils/dateCode.ts` (YYWW →
   wwyy/yyww/yymm/yymmdd; the week's Thursday is the yymm/yymmdd fixed point).
3. PDA — `useFlowSteps` resolves `dateCodeBrandFormats` and exposes
   `dateCodeFormatFor(brand)`; stock-search batch label and the
   shelf-exchange confirm modal render through it.
4. Admin — `useDateCodeDisplay.formatLabel(fields, brand?)` resolves the
   override; display-config page gains the per-brand editor card (rows +
   add/remove + live preview) saving through `PUT /admin/flow-config`;
   i18n keys in the three locales.
5. Tests — backend `config.test.ts` parse/validation cases; PDA vitest
   `toBrandDateCode` conversions. Builds: backend tsc, PDA nuxt build +
   vitest, admin nuxt build.
