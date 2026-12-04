# Label print MPQ chunking (chunkBy: "mpq") — design

Date: 2026-12-04
Area: `apps/backend` label-print mapping (`src/db/labelPrintMapping.ts`, `src/db/schema/master.ts`, routes `src/routes/picking.ts` + `src/routes/admin/labelPrintRules.ts`), PDA print panel (`apps/pda/components/picking/LabelPrintRulesPanel.vue`), i18n, gd-rfdl-01 rule data, admin preview (`apps/admin/pages/label-print-rules/[id].vue`).

## Problem / product decision

The mapped-rule chunking engine (`labelPrintMapping.ts`, spec 2026-12-02) only
supports `chunkBy: "moq"` — one label per full MOQ aggregated across the
order's packages (the migrated gd-rfdl-01 behavior). 广东日丰 (gd-rfdl-01)
labels should be cut by **MPQ (最小包裝)**, not MOQ: one label per full MPQ.
Product decision confirmed 2026-12-04:

1. MPQ chunking: one label per full MPQ; the remainder (qty not an MPQ
   multiple) prints none — same convention as MOQ chunking.
2. No usable MPQ → nothing prints for that part (same convention as MOQ
   mode); the operator supplies an MPQ override on the print page.
3. The PDA chunk toggle stays a checkbox. The rule's stored
   `print_params."chunkBy"` picks the mode; ON sends that mode, OFF prints
   one label per package. The gd-rfdl-01 rule's stored default becomes
   `"mpq"`.

## MPQ resolution

`parts` physically carries an upstream-synced `mpq` numeric column (present
on HK/SZ/SH prod; the Drizzle schema never declared it). Today the engine
only parses `MPQ=` from `parts.description` (`parseMpq`). New resolution,
mirroring `extractMoq` (column wins, description fallback):

```
override (print page, per part key)
  → parts.mpq column (numeric)
  → parseMpq(description)  — "MPQ=14K/BOX" → 14000, "MPQ=500" → 500
  → null
```

Data note (SZ 2026-12-04): column populated for 33,641/263,603 parts;
description `MPQ=` for 158,554 (127k desc-only, 8k column-only, ~1k both
with different values — column wins, same precedence as MOQ).

## Changes

### Backend

- `schema/master.ts`: declare `mpq: numeric("mpq")` on `parts`; migration
  uses `ADD COLUMN IF NOT EXISTS` (pattern of 0002/0006/0007) so it is a
  no-op on the prod DBs where the column already exists.
- `labelPrintMapping.ts`:
  - `extractMpq(mpq, description)` helper; `enrichPartContexts` reads the
    column and resolves MPQ through it.
  - `buildMappedLabelPrintParams`: the reserved `chunkBy` key accepts
    `"moq"` | `"mpq"`; an `mpq` chunk branch mirrors the MOQ branch —
    cross-package accumulation, chunk = resolved MPQ, `qty` field =
    chunk size (via `packageValues(pkg, mpq)`), `mpq` field = chunk MPQ,
    `moq` field = the informational resolved MOQ, remainder prints none,
    no usable MPQ → no rows for the part.
  - `summarizeMappedRule` adds `chunkedMpqCount` (floor(qty/mpq)) next to
    the existing MOQ-based `chunkedCount`.
- Routes: `POST /picking-orders/:id/label-print`, `POST
  /picking-orders/:id/auto-labeling-job` (chunkBy validation) and `POST
  /admin/label-print-rules/preview-params` accept `"moq"` | `"mpq"`.

### Field expressions

Chunked rows already set the `qty` field to the chunk size in MOQ mode, so
the gd-rfdl mapping expressions switch from `[moq]` to `[qty]` (qty / mpn /
qrcode1) — chunked-MOQ output stays byte-identical (parity tests), and the
same mapping then prints the MPQ chunk under `chunkBy: "mpq"` and the
package qty when the toggle is off. No new catalog field needed.

### gd-rfdl-01 rule data (SZ prod)

The 广东日丰 (item, gd-rfdl-01) rule's `print_params` is updated in place:
`chunkBy: "moq" → "mpq"` + the three `[moq]` expressions → `[qty]`.
`migrate-converters-to-mapping.mjs`'s `GDRFDL_MAPPING` constant is updated
to the same shape so a future re-run writes the current semantics
(already-mapped rules are skipped, idempotent).

### PDA

`LabelPrintRulesPanel.vue`: the chunk toggle keeps its checkbox UX;
- the default comes from the rule's stored `chunkBy` (`"mpq"` → ON with
  MPQ mode; `"moq"` → ON with MOQ mode, unchanged legacy default);
- the toggle label and "no usable value" hint are mode-specific
  (`chunkToggleMoq` / `chunkToggleMpq`, `chunkNoMoqHint` / `chunkNoMpqHint`);
- the per-part label count uses the effective MOQ or MPQ by mode;
- print sends `chunkBy: <mode>` when ON.

### Admin

`pages/label-print-rules/[id].vue`: the mapping preview's chunk checkbox
sends the draft mapping's reserved `chunkBy` value (`"moq"` or `"mpq"`)
instead of hardcoding `"moq"`.

## Tests

- `labelPrintMapping.test.ts`: chunkBy='mpq' mirrors the aggregation
  (chunks by the resolved MPQ, [qty] = MPQ, remainder none); column-vs-
  description precedence; no usable MPQ → no rows (override supplies one);
  parity gd-rfdl mapping ([qty] variant) ≡ converter output under
  chunkBy='moq'; parseMpq suite unchanged.
- Full backend suite + `pnpm --filter @warehouse/backend build` typecheck.

## Out of scope

- Auto-labeling machine rows use the same engine — chunkBy passes through
  unchanged; no machine-side change.
- Pack-at-verify credits the printed label's qty (payload-driven), so MPQ
  chunk labels credit one MPQ each — no pack-scan change.
