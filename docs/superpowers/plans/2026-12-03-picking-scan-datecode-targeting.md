# Plan — picking scan date-code targeting (2026-12-03)

Spec: `docs/superpowers/specs/2026-12-03-picking-scan-datecode-targeting-design.md`

1. Backend `src/db/picking.ts`:
   - Helper: allocation source canonical date code + item-scope exact-match
     lookup + in-scope stock code existence check (Case B).
   - `scanPickingItem`: retarget to exact-match allocation, guards
     (date_code_not_allocated / date_code_newer), case-C package + ledger
     stamping.
   - `scanPickingOrderReel`: source date codes on the allocs query,
     exact-match-first sort, same guards + stamping.
   - `consumeAllocationSource` receiving-order pool: exact-date-first ORDER BY
     (canonical + label-swap variants).
2. i18n: `errors.date_code_not_allocated` in en-US / zh-CN / zh-HK.
3. PDA `usePickingScanQueue.ts`: `findTargets` exact-date-match-first
   ordering (canonical, resolved format).
4. Tests: backend picking.test.ts (targeting / case B / case C / newer), PDA
   usePickingScanQueue.test.ts (exact-first ordering).
5. Run `pnpm --filter @warehouse/backend test` + `pnpm --filter @warehouse/pda
   test` + backend tsc build.
6. Docs: update `docs/backend/verify-measuring.md` (picking scan reference) +
   `docs/app-docs/flows/picking/*` if they describe scan matching.
7. Commit; record CR/bug rows in `docs/uat/` + regenerate xlsx.
