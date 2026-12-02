# Date-code week convention (Sunday start) — design spec

Date: 2026-12-02
Status: draft
Related: `2026-10-22-datecode-format-config-design.md`, `2026-11-24-brand-datecode-display-design.md`

## Problem

Canonical stored date codes are YYWW computed with **ISO-8601 weeks** (week
starts Monday, week 1 = the week containing the year's first Thursday). A
customer wants the date codes printed/shown on their labels computed with
**Sunday-start weeks where January 1 is always week 1** — the same digits can
drift one week number from ISO for most of a year, so this is not cosmetic.

## Decision — the convention is a render concern, storage stays ISO

No new date library (day.js et al.): the math is ~15 lines either way, the
hard part is pinning the convention — which the library does not decide — and
the repo deliberately keeps three dependency-free mirrored copies of the
date-code helpers (backend `src/db/dateCode.ts`, `apps/pda/utils/dateCode.ts`,
`apps/admin/utils/dateCode.ts`; PDA copy must stay Chrome-101-compatible).

- **Storage, comparisons, allocation date-code gating, supplier scan decode
  (`src/decode/codecs.ts`), and supplier-format label printing
  (`buildKoaLabelRaw`, `/scan/koa-lot-code`) keep ISO weeks, unchanged.**
- The new convention applies only where a canonical code is **rendered for
  people / printed for customers** — the same boundary layer where
  `toLabelDateCode` / `toBrandDateCode` already do the WWYY↔YYWW and
  yymm/yymmdd renders.

## Convention definition — `sunday`

- Week 1 always contains Jan 1 and runs Jan 1 … first Saturday (1–6 days).
- Every following Sunday opens a new week (Sun … Sat).
- Week numbers run 1–53, and a **week 54 is possible** (a leap year starting
  on a Saturday ends on a one-day Sunday week 54); the week-year is always
  the calendar year (no ISO-style year-boundary shift: Dec 31 always belongs
  to its own year's last week). Week 54 is render-only — it is never parsed
  back into canonical storage.
- Formula: `week = 1 + floor((dayOfYear - 1 + jan1Weekday) / 7)` with
  `jan1Weekday = getDay()` of Jan 1 (0 = Sun).

The existing ISO convention is value `"iso"` (default, current behaviour).

## Conversion — exact-date first, Monday-anchor fallback

A week code alone is lossy, and several brands carry **day precision** in
the lot code: KOA month-counter + day-of-month via `resolveKoaLotDate`, NCC
YMMDD lot prefix, COPAL/NIDEC YMMDD serial prefix. For those brands the
exact production date is recoverable, and it must win: an ISO week W's
**Sunday** opens a new week under the Sunday convention, so a week-to-week
anchor conversion would misplace Sunday-produced lots by one.

TE is **not** in this list: its 5-digit YYWWD label code's day digit is
dropped at decode time (only the YYWW pair is stored), so the exact date is
unrecoverable — TE lots always use the Monday-anchor fallback.

- **Exact date available** (the brand's codec can resolve the lot code to a
  calendar date): render the Sunday week of that exact date.
- **Otherwise**: fall back to the deterministic week-to-week conversion —
  canonical ISO YYWW → **Monday** of that ISO week → Sunday-convention
  (year, week). Both conventions agree on every Monday–Saturday block, so
  the anchor is exact for non-Sunday production.
- **Reverse (scan-back)** is ambiguous under exact-date rendering (a
  Sunday-produced lot renders the week after its stored ISO code), so
  scan-back does NOT reverse-convert: the expected printed code is
  recomputed in rendered space from the package's own data (same resolver,
  same convention) and compared against the scanned string.

**Plumbing**: only the backend has the month-counter periods table, so exact
dates are resolved server-side (`src/db/lotExactDate.ts`, backed by the
`src/decode/codecs.ts` resolvers) and ride the existing lot/allocation
payloads as an optional exact-date field (`dateCodeExact`, `YYYY-MM-DD`,
null when the brand has no resolver). Client render helpers accept that
field; the Monday-anchor fallback runs client-side without periods.

## Flow-config knob — `dateCodeWeekConvention`

New top-level flow-config key (per warehouse instance):

```json
"dateCodeWeekConvention": "iso" | "sunday"
```

- Default `"iso"` — existing behaviour, existing rows need no migration.
- Admin-editable on the flow-config page (dropdown, i18n in the three
  locales); boot validation rejects unknown values.

### Render points (Phase 1 — global)

Applied by passing the resolved convention into the render helpers in the
three mirrored `dateCode.ts` copies:

1. **Display render** — `toBrandDateCode`: when convention is `sunday` and the
   resolved format is a week format (`wwyy`/`yyww`), convert canonical ISO →
   Sunday YYWW before the pair swap. Month/day formats (`yymm`/`yymmdd`) are
   unaffected (they render calendar dates, not weeks).
2. **Print render** — `toLabelDateCode` out boundaries that produce the
   customer-facing printed label (picking label print data in
   `usePickingScanQueue.ts`; any label-print payload paths enumerated in the
   plan).
3. **Scan-back rendered-space compare** — boundaries that verify a scanned
   code against a system-printed label (pack label-mode hard-compare,
   picking scan `compareDateCodes` paths where the scanned code came from a
   system label) recompute the expected rendered code from the package data
   (exact date first, Monday-anchor fallback) instead of reverse-converting,
   so a Sunday-rendered printed label always matches its own lot.

Explicitly **not** touched: `dateToDateCode(new Date())` at ad-hoc put-away
(creates a stored canonical code — stays ISO), supplier decode, supplier
label encode, `parseDateCode`/`dateCodeRank` internals (canonical parsing
only), `supplier_profiles`/`brand_config` date-code formats.

### Phase 2 — per-customer override (designed, implemented later)

Picking orders/customer accounts gain an optional
`date_code_week_convention` (`NULL` = inherit global). Resolution order:
customer override → global flow config. Render helpers accept an optional
override parameter; picking screens and picking-label print data resolve it
from the order's customer. Phase 1 must keep the plumbing shape (a convention
value, never a boolean) so Phase 2 is additive.

## Risks / caveats

- **Mixed render in one warehouse**: when the global convention is `sunday`,
  ALL screens/prints render Sunday codes while supplier labels stay ISO —
  operators comparing a supplier reel against a screen see a one-week drift.
  This is the existing display-format problem in a new shape; Phase 2's
  per-customer override is the real fix, Phase 1 global is the stepping
  stone requested.
- **Round-trip safety**: scan-back compares in rendered space (expected code
  recomputed from package data); any new print path that skips the render
  helper — or compare path that skips the resolver — will hard-compare
  wrong. The helpers must stay the single funnel.
- **Week 53**: both conventions admit week 53; conversion across a year where
  one side lacks week 53 returns the calendar date's own code (Monday anchor
  keeps this exact by construction — covered by boundary tests).

## Testing

- Unit tests for the Sunday convention in each mirrored helper (Jan 1 on
  each weekday, leap year, week 53↔1 boundary) and for the exact-date path
  (KOA lot resolving to a Sunday renders the *next* Sunday week vs the
  Monday-anchor fallback rendering the ISO-aligned week).
- Rendered-space scan-back tests: a Sunday-rendered label matches its own
  package; a foreign-week code does not.
- Config parse/validation tests (`config.test.ts`).
- Existing tests unchanged under the default `"iso"`.
