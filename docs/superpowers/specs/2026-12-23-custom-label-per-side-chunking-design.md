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

## Box grouping (`chunkMode: "box"`) — owner revision 2026-12-23

**Revision (owner 2026-12-23, same day): box boundaries come from the
**箱序列** column, NOT 物品序列 = 1.** 物品序列 counts items per ORDER —
an order spanning several boxes never resets to 1, so the original
"物品序列 = 1 opens a box" detection broke on multi-box orders. New
semantics:

1. **Sort first.** Rows are sorted by (單號 → 箱序號 → 物品序列). 箱序號 =
   the front number parsed from the 箱序列 column (format `"N of M"`, e.g.
   `"1 of 2"`; case-insensitive `of`, a bare `"N"` also accepted); 箱序號
   and 物品序列 sort numerically. 單號 is the outermost key because
   物品序列 resets per order — without it rows could interleave across
   orders. Stable ties keep upload order.
2. **Box boundaries.** After sorting, a (單號, 箱序號) change opens a new
   box. 物品序列's role is in-box ordering only — it never detects boxes.
   The grouping key is **(單號 × 箱序號 × 物料號 × lot_code)** — the same
   box index under a different order never merges.
3. Everything else unchanged: qty = the group's quantity sum, other fields
   from the group's first row, and the sort makes same part+lot rows of a
   box adjacent so previously non-adjacent uploads still merge.

The admin parser canon-izes the English headers `Item Sequence` →
`物品序列` and `Box Sequence` → `箱序列`.

Within one box, every **(物料號 × lot_code)** combination = ONE outer
label (lot via the canon-ized `lot_code` column — `LOTNO` is mapped by the
parser; a file without it groups under lot `""`):

- `[qty]` = the group's **quantity sum** (each row's 數量 must be a
  positive number, else 400 `qty_invalid` with `{part, qty, row}`).
- Every other field value = the group's **first row** (單號 included).
- Two different parts/lots in one box → two labels; the same part+lot
  split across two boxes → two labels.
- Enriched fields (`part_no`, `brand`, `moq`, `mpq`, `cus_item_no`,
  `delivery_date`, `print_date`) resolve from the first row's
  (單號, 物料號) chain as usual; `mpq` is informational (not the qty).
- Required columns (box mode): **both 物品序列 AND 箱序列**. Missing
  物品序列 → 400 `item_sequence_missing`; missing 箱序列 → 400
  `box_sequence_missing` (structured `{error, detail:{part:"",row:0,qty:0}}`
  body; i18n keys `itemSequenceMissingError` / `boxSequenceMissingError`
  三語). A 箱序列 value that parses as neither `"N of M"` nor a bare
  number → 400 `box_sequence_invalid` with `{part, qty, row}` (upload-row
  index, pre-sort) instead of silently mis-grouping.

## Owner-confirmed example (7 rows, 3 boxes, 2 orders, upload out of order)

One order spans two boxes with 物品序列 **continuous across boxes**
(per-order reset — the case that broke the old detection); a second order
reuses the same box index and must NOT merge. Rows are listed in upload
order (deliberately shuffled):

| 單號 | 物料號 | 數量 | 物品序列 | 箱序列 | LOTNO |
|---|---|---|---|---|---|
| HK2612-0902 | P1 | 3000 | 1 | 1 of 1 | L1 |
| HK2612-0901 | P1 | 1000 | 5 | 2 of 2 | L2 |
| HK2612-0901 | P1 | 4000 | 1 | 1 of 2 | L1 |
| HK2612-0901 | P1 | 500 | 6 | 2 of 2 | L2 |
| HK2612-0901 | P2 | 1500 | 3 | 1 of 2 | L2 |
| HK2612-0901 | P1 | 2000 | 2 | 1 of 2 | L1 |
| HK2612-0901 | P1 | 1000 | 4 | 1 of 2 | L1 |

After sorting (單號 → 箱序號 → 物品序列): order 0901 box 1 = the 4000,
2000, 1500, 1000 rows (物品序列 1,2,3,4); 0901 box 2 = the 1000, 500 rows
(物品序列 5,6 — continuous, no reset); order 0902 box 1 = the 3000 row.
Outer labels (box mode, MPQ ignored):

1. 0901 — P1 / L1 — qty **7000** (non-adjacent merge inside box 1)
2. 0901 — P2 / L2 — qty **1500**
3. 0901 — P1 / L2 — qty **1500** (box 2)
4. 0902 — P1 / L1 — qty **3000** (same box index as 0901's box 1 —
   separate label because the grouping key includes 單號)

Inner labels (mpq mode, MPQ 500/250): 8+4+2+2+1 (P1 0901) + 6 (P2) + 6
(P1 0902) = **29** chunks — the inner side is untouched.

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
  (owner revision: upload-order validation pass → sort (單號 → 箱序號 →
  物品序列, `parseBoxSeq` for `"N of M"`) → group by (單號 × 箱序號 ×
  物料號 × lot_code); sync, over a shared `enrichRows` map), per-side
  contexts in `buildCustomLabelPayload` (inner mpq → `chunkRows`; outer
  box → `boxGroupRows`, outer mpq → the inner contexts as before),
  `sourceRows` in the payload, per-side re-render in
  `rerenderCustomLabelPayload` (same sort+group path as generate),
  `outerLabelCount` on the generate result, error codes
  `item_sequence_missing` / `box_sequence_missing` /
  `box_sequence_invalid`, `renderSide` skips the reserved key when
  rendering.
- `apps/backend/src/routes/admin/customLabelPrints.ts`: the /generate
  structured-error mapping includes the three codes above.
- Admin: `utils/customLabelCsv.ts` parse union + `Box Sequence` →
  `箱序列` header alias + page error banner + i18n
  `itemSequenceMissingError` / `boxSequenceMissingError` /
  `boxSequenceInvalidError` (zh-HK / zh-CN / en-US); rule editor
  excludes `chunkMode` from the QR-param dropdown.
- Tests: `src/routes/admin/customLabelEngine.test.ts` — box grouping
  (owner example incl. continuous 物品序列 across boxes, out-of-order
  upload, non-adjacent merge, cross-order same box index kept separate),
  serial-per-outer-label with a dedicated counter, missing-column 400s
  (`item_sequence_missing` / `box_sequence_missing`),
  `box_sequence_invalid` 400, edit-path outer stability, and chunkMode
  save validation. `labelPrintMapping.test.ts` /
  `labelMapping.test.ts` / `labelPrintRules.test.ts` stay green.
