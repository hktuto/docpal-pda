# Plan: scan part-identity exception map (2026-12-22)

Spec: `docs/superpowers/specs/2026-12-22-scan-part-exceptions-design.md`

1. Migration `drizzle/0111_*.sql` — `scan_part_exceptions` (CHECK key_type,
   partial UNIQUE over active source keys, sync_events_notify trigger) +
   Drizzle schema `src/db/schema/scanPartExceptions.ts`; seed truncate list
   gains the table (no FK → explicit entry).
2. Domain `src/db/scanPartExceptions.ts` — `resolveScanException` (wcl key
   first, exact normalized, use_count in-tx), save-time target validation,
   admin list/CRUD, active-rows read.
3. Integration 1 — ad-hoc put-away: `commitAdHocPutAway` before
   `part_not_found`; `lookupAdHocPutAwayPart` canonical display.
4. Integration 2 — receiving scan: after NCC drawno / TE retries, before
   `no_match` — re-run the union match on the target key.
5. Integration 3 — picking client-side: `GET /scan-part-exceptions`, PDA
   cache composable, `translateMatch` injected into
   `usePickingScanSession` (+ box-pick compare) and `matchPicking`.
6. Admin route `/admin/scan-part-exceptions` (GET/POST/PATCH) + admin page
   `/scan-part-exceptions` + nav + i18n (zh-HK/zh-CN/en-US) + TOC note.
7. Tests: backend `src/db/scanPartExceptions.test.ts` (helper, ad-hoc,
   multi-row-same-wcl premise, receiving, route CRUD) + admin vitest.
8. Docs: `docs/backend/api-design.md`, `docs/backend/schema-tables.md`,
   spec + plan; UAT tracker entry.
