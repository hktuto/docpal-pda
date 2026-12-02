# Date-code week convention (Sunday start) — implementation plan

Date: 2026-12-02
Spec: `docs/superpowers/specs/2026-12-02-datecode-week-convention-design.md`
Status: **Phase 1 implemented 2026-12-02.** Phase 2 per-customer override
is a follow-up (the enum-based config shape is already additive-ready).
Implemented adjustments vs the original draft:
- Exact-date brands are **KOA / NCC / COPAL / NIDEC only** — TE's YYWWD day
digit is dropped at decode, so TE always uses the Monday-anchor fallback.
- Sunday week **54 is possible** (render-only; leap year starting Saturday).
- Pack scan-back does **not** compare date codes (raw string equality only),
  so step 5's only live compare surface was re-scoped to picking scans of
  system labels; rendered-space recompute remains available for Phase 2.

1. Backend config — `src/config.ts`: `FlowConfig.dateCodeWeekConvention`
   (`"iso" | "sunday"`, default `"iso"`) + boot validation + accessor;
   `GET /config` exposes it; `PUT /admin/flow-config` accepts it.
2. Conversion helpers — mirrored into the three `dateCode.ts` copies (backend
   `src/db/dateCode.ts`, `apps/pda/utils/dateCode.ts`,
   `apps/admin/utils/dateCode.ts`): `WeekConvention` type, Sunday-week
   formula, Monday-of-ISO-week inverse (fallback anchor), applied inside
   `toLabelDateCode`/`toBrandDateCode` (week formats only; yymm/yymmdd
   untouched) behind an optional convention parameter defaulting to `"iso"`,
   plus an optional exact-date input that wins over the anchor when present.
3. Exact-date plumbing (backend) — a resolver (`src/db/lotExactDate.ts`) that
   maps a lot row (brand + lotCode) to a calendar date via the existing
   codecs (`resolveKoaLotDate` + DB periods; NCC/COPAL/NIDEC YMMDD prefix),
   exposed as an optional `dateCodeExact` (`YYYY-MM-DD`) field on the
   picking lot/package and stock-lot payloads that feed print data and
   display screens (null for brands without a resolver).
4. Render plumbing — PDA resolves the convention from `/config` where
   `dateCodeFormat` is resolved today and passes convention + exact date
   through the `toBrandDateCode` call sites (picking screens, internal
   transfer, shelf exchange, put-back, stock search, guided pick, receiving
   tab, OutdatedWarningDialog) and the picking-label print data in
   `usePickingScanQueue.ts`.
5. Scan-back rendered-space compare — backend pack label compare + the
   system-label compare paths recompute the expected rendered code from the
   package data (same resolver + convention) and compare against the scanned
   string; no reverse conversion.
6. Admin — flow-config page dropdown (ISO Monday / Sunday, Jan 1 = week 1)
   saving through `PUT /admin/flow-config`; i18n keys in en-US, zh-CN,
   zh-HK; admin date-code display mirrors the render change.
7. Tests — Sunday-formula unit tests in each app (Jan 1 on each weekday,
   leap year, week 53↔1 boundary); exact-date path tests (Sunday-produced
   KOA lot renders next Sunday week vs anchor fallback); rendered-space
   scan-back tests; `config.test.ts` parse/validation; existing suites green
   under the default. Builds: backend tsc + node:test, PDA nuxt prepare +
   vitest, admin build.
8. UAT — add a CR record (`docs/uat/features/CR-*.json`) citing this spec;
   regenerate `UAT-Test-Tracking.xlsx`.
