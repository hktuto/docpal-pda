# Plan — NCC drawno fallback scan (2026-12-11)

Spec: `docs/superpowers/specs/2026-12-11-ncc-drawno-fallback-scan-design.md`

1. Backend `db/drawnoLearn.ts` + export `DRAWNO_ORG_ID` from `db/partDrawno.ts`.
2. Backend route `POST /scan/drawno-learn` (JWT, not public) + scan_events audit.
3. PDA service interface/adapter/types `learnDrawnoPart`.
4. PDA composable `useDrawnoFallback`.
5. Picking unified page: fallback routing in `deliverScan`, banner + cancel,
   symbology widening, blocking-dialog prompt on the first failure.
6. i18n three locales (app `picking.scanSession.*` + shared `errors.*`).
7. Tests: `db/drawnoLearn.test.ts`, `tests/drawnoFallback.test.ts` — targeted
   only (no full suite per repo rule).
8. Docs: this plan, the spec, `docs/backend/api-design.md` + scan-decode-api
   route rows, picking ai-scope note, UAT CR-096.
