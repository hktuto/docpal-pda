# Scan part-identity exception map (scan_part_exceptions)

Date: 2026-12-22 · Owner decision: confirmed in chat (Pal task brief) · Status: implemented

## Problem

QR scans decode a part key (`part_no` / `wcl_item_no`) that sometimes matches
NO parts-master row — long-tail 1:1 identities the upstream sync never
carries. Today those scans hard-fail (`part_not_found` / `no_match`) and the
only remedy is fixing the master data, which is not always possible for
long-tail labels.

## Decision (owner, 2026-12-22)

A manually maintained exception table maps a scanned identity onto an
EXISTING parts `wcl_item_no`; scan flows consult it as the **last net** after
every normal resolver and before failing.

**Hard rules:**

1. Purely manual — NO automatic learning (unlike wcl_part_drawno).
2. A mapping may only point at an existing `parts.wcl_item_no`; an FK is
   impossible (`wcl_item_no` is NOT unique on upstream-synced DBs), so save
   time backend validation (`validateScanExceptionTarget`) enforces it —
   normalized equality onto ≥1 parts row.
3. Lookups are exact-normalized equality only — no substring/fuzzy.
4. The existing resolvers (KOA / OKAYA / NCC drawno / TE candidates) are
   untouched — the exception fires only after they all miss.
5. `use_count` + `last_used_date` increment inside the consuming transaction.

**Master premise (owner clarification):** parts rows that share one
`wcl_item_no` are the SAME part (upstream fan-out; only MOQ/MPQ-style columns
differ). Matching collapses same-wcl rows — never a `part_ambiguous`.
`part_ambiguous` (different wcl keys sharing one part_no) semantics unchanged.

## Schema

`scan_part_exceptions` — see `docs/backend/schema-tables.md`. `source_key`
stored already-normalized (`normalizePartNo`); partial UNIQUE index keeps one
ACTIVE mapping per source key; `active=false` retires (soft-off, no delete);
`sync_events_notify` trigger follows the `sub_inventory_share_members`
pattern. Migration `drizzle/0111_*.sql`.

## Resolution helper (one implementation, three consumers)

`resolveScanException(tx, {partNo, wclItemNo})` in `src/db/scanPartExceptions.ts`:

- candidate keys in order: normalized wcl key FIRST, then part_no key;
- exact `source_key` match + `active` only;
- first hit → increment `use_count`/`last_used_date` in the caller's tx,
  return the mapping; the caller rewrites its keys onto `target_key` and
  re-runs its NORMAL match chain (wcl-preferred) with all existing guards;
- miss → the caller's original failure stands. An exception never introduces
  new ambiguity.

## Integration points

1. **Ad-hoc put-away** (`src/db/adhocPutaway.ts`): `commitAdHocPutAway`
   tries the exception before `part_not_found`; a hit rewrites the item's
   canonical keys + brand from the target master row (same-wcl fan-out rows
   collapse). `lookupAdHocPutAwayPart` (PDA canonical display) resolves the
   same way (its use_count increment runs in a small transaction).
2. **Receiving scan** (`src/db/receiving.ts` `scanReceivingOrder`): after the
   NCC drawno and TE candidate retries, before the `no_match` 409 — a hit
   re-runs the union match on the target wcl key (order context still
   decides; no match keeps `no_match`).
3. **Picking (PDA client-side)**: `GET /scan-part-exceptions` (active rows,
   `src/routes/scantemplates.ts`) feeds a decode-cache-style client cache
   (`apps/pda/composables/useScanPartExceptions.ts`). The picking scan
   translates the scanned identity BEFORE the allocation compare:
   `translateScanIdentity` (wcl key first) rewrites the match key to the
   target wcl while part_no stays the union fallback — the exception only
   ever widens matching; scan-truth fields (scannedPartNo / reel identity)
   keep the label's own values. Hooks: `usePickingScanSession.handleParsed` /
   `handleBoxPickScan` (+ injected `translateMatch` option) and
   `useScanMatchers.matchPicking`. `matchPutAway` untouched (its
   `filterScannedPartMatches` union already covers it).

## Admin UI

`/scan-part-exceptions` (warehouse master-data nav section): list with
keyword search / active filter / sort-by-use_count review pass; new form =
key_type select + source key + parts-master picker (searches part_no /
wcl_item_no via `GET /admin/parts`, backfills target + brand) + note; row
actions = edit (target revalidated) + active toggle. i18n zh-HK / zh-CN /
en-US. Phase 2 (a "recent failed scans" feed) is explicitly OUT of scope.

## Tests

`src/db/scanPartExceptions.test.ts` (node:test): helper order/fallback/inactive/use_count,
save validation (400 target / 23505 duplicate), ad-hoc integration
(hit rewrites + commit, miss keeps part_not_found, lookup), the owner-premise
multi-row-same-wcl case (constraint dropped temporarily like the upstream
reality), receiving integration (no_match → hit → credit), and route-level
CRUD + public read. Admin vitest `tests/scanPartExceptions.test.ts` guards
nav + i18n keys in all three locales.
