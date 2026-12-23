# Custom Print Label — per-side chunking (rule declares its own mode) — 2026-12-23

Owner decision 2026-12-23 (example confirmed). Supersedes the shared-context
behavior of the 2026-12-23 engine flow spec
(`2026-12-23-custom-label-engine-flow-design.md`): the 內箱 and 外箱 rules no
longer render from the same chunked row set — **each rule declares its own
row-chunking mode**, and each side builds its own contexts.

## Rule declares the chunk mode

Reserved `print_params` key (same convention as the picking engine's
`chunkBy` / the lookups block — no migration):

```
print_params: { ..., "chunkMode": "mpq" }   // default, 內箱 behavior
print_params: { ..., "chunkMode": "box" }   // 外箱 box grouping
```

- `"mpq"` (default; anything but `"box"` falls back to it — backward
  compatible with every existing rule): per-part MPQ chunking exactly as
  before — `qty ÷ MPQ` rows per label, not divisible → 400
  `mpq_not_divisible` with `{part, mpq, qty, row}`, per-part MPQ overrides
  apply.
- `"box"`: box grouping (below). MPQ overrides / divisibility checks do not
  apply — box labels carry the summed quantity.
- The key is validated at rule save AND generate time (`chunkMode` must be
  exactly `"mpq"` or `"box"`; `validatePrintParams` treats it as a reserved
  config key, not an expression). It is NOT a printable param — it is
  skipped when rendering (`renderSide`) and stripped from the picking
  engine's rendered params (`buildMappedLabelPrintParams`), but it stays
  stored on the side's `printParams` so the archive/edit path can read the
  mode back.

## Box grouping (`chunkMode: "box"`)

The CSV **物品序列** column detects box boundaries — a row whose value is
exactly `"1"` opens a new box; other rows continue the current box (rows
stay in upload order; the rows before any `"1"` open an implicit first
box). The admin parser already canon-izes the English header
`Item Sequence` → `物品序列`.

Within one box, every **(物料號 × lot_code)** combination = ONE outer
label (lot via the canon-ized `lot_code` column — `LOTNO` is mapped by the
parser; a file without it groups under lot `""`):

- `[qty]` = the group's **quantity sum** (each row's 數量 must be a
  positive number, else 400 `qty_invalid` with `{part, qty, row}`).
- Every other field value = the group's **first row** (單號 included).
- Non-adjacent rows of the same part+lot inside one box merge
  (combination semantics, first-appearance order).
- Two different parts/lots in one box → two labels; the same part+lot
  split across two boxes → two labels.
- Enriched fields (`part_no`, `brand`, `moq`, `mpq`, `cus_item_no`,
  `delivery_date`, `print_date`) resolve from the first row's
  (單號, 物料號) chain as usual; `mpq` is informational (not the qty).
- A box-mode file **without the 物品序列 column fails loudly** — 400
  `item_sequence_missing` (structured `{error, detail:{part:"",row:0,qty:0}}`
  body; i18n key `itemSequenceMissingError` 三語) instead of silently
  printing one label per row.

## Owner-confirmed example (6 rows, 2 boxes)

| 單號 | 物料號 | 數量 | 物品序列 | LOTNO |
|---|---|---|---|---|
| HK2612-0901 | P1 | 4000 | 1 | L1 |
| HK2612-0901 | P1 | 2000 | 2 | L1 |
| HK2612-0901 | P2 | 1500 | 3 | L2 |
| HK2612-0901 | P1 | 1000 | 4 | L1 |
| HK2612-0901 | P1 | 1000 | **1** | L2 |
| HK2612-0901 | P1 | 500 | 2 | L2 |

→ 物品序列=1 at rows 1 and 5 ⇒ box 1 = rows 1–4, box 2 = rows 5–6.
Outer labels (box mode, MPQ ignored):

1. P1 / L1 — qty **7000** (rows 1+2+4: non-adjacent merge inside box 1)
2. P2 / L2 — qty **1500** (row 3)
3. P1 / L2 — qty **1500** (rows 5+6, box 2)

Inner labels (mpq mode, MPQ 500/250): 8+4+2+2+1 (P1) + 6 (P2) = **23**
chunks — the inner side is untouched.

## Serials, archive and cell edits

- Serials stay per side (`CustomLabelSerials`): every rendered row of a
  side consumes one number from each counter its rule references (e.g.
  `kyokuto_box_serial`) — one number per outer box label. Reservation
  order is inner first, then outer.
- Payload v2 gains `sourceRows` = the ORIGINAL uploaded rows (pre-chunking).
  `payload.rows` remains the 內箱-side chunked contexts — the cell-edit
  surface.
- **Cell-level edit** (`PUT /admin/custom-label-prints/:id/rows`) per side:
  the edited rows re-render the 內箱 side (same count keeps serials; grown
  appends a fresh block; shrunk leaves tails unused — unchanged). A box-mode
  外箱 re-derives its groups from `sourceRows` on every re-render, so the
  edit surface never redefines the physical boxes — its rendered rows and
  serial blocks roll over unchanged. v2 payloads archived before this
  change (no `sourceRows`) keep the old shared-context behavior.
- Generate response adds `outerLabelCount` (the 外箱 rendered count; 0
  without an outer rule). The archived record keeps `label_count` = inner
  count and `serial_start` = first inner serial (no migration); the admin
  confirm dialog already shows both sides from
  `payload.inner/outer.rendered.length`, the history page reprints each
  side from its stored `rendered` rows.

## Implementation

- `apps/backend/src/db/labelPrintMapping.ts`: exported
  `RESERVED_CHUNK_MODE_KEY = "chunkMode"`; `validatePrintParams` accepts
  and shape-checks it; `buildMappedLabelPrintParams` strips it from the
  picking engine's rendered params.
- `apps/backend/src/db/customLabelEngine.ts`: `chunkModeOf`, `boxGroupRows`
  (sync, over a shared `enrichRows` map), per-side contexts in
  `buildCustomLabelPayload` (inner mpq → `chunkRows`; outer box →
  `boxGroupRows`, outer mpq → the inner contexts as before), `sourceRows`
  in the payload, per-side re-render in `rerenderCustomLabelPayload`,
  `outerLabelCount` on the generate result, new error code
  `item_sequence_missing`, `renderSide` skips the reserved key when
  rendering.
- `apps/backend/src/routes/admin/customLabelPrints.ts`: the /generate
  structured-error mapping includes `item_sequence_missing`.
- Admin: `utils/customLabelCsv.ts` parse union + page error banner +
  i18n `itemSequenceMissingError` (zh-HK / zh-CN / en-US); rule editor
  excludes `chunkMode` from the QR-param dropdown.
- Tests: `src/routes/admin/customLabelEngine.test.ts` — box grouping
  (owner example incl. non-adjacent merge), serial-per-outer-label with a
  dedicated counter, missing-column 400, edit-path outer stability, and
  chunkMode save validation. `labelPrintMapping.test.ts` /
  `labelMapping.test.ts` / `labelPrintRules.test.ts` stay green.
