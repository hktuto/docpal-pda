# Label apply + verify at the labeling stage (貼標驗證) — supersedes pack-time MOQ verify

Date: 2026-11-28 · Status: agreed (product decision, Sean) · Supersedes the
pack-time MOQ verify part of `2026-11-28-pack-moq-label-verify-design.md`
(the printablePackages reel support in labelPrintParams stays).
Related: `2026-10-30-label-source-and-label-verify-design.md`, `2026-11-12-auto-labeling-machine-design.md`.

> **Addendum 2026-12-17 (owner decision — explicit inline verify step).** The
> inline mode's "print = apply = verify" shortcut is retired: the loop is
> now FOUR explicit steps — scan the product reel → print ONE label → paste
> it → **scan the pasted label to verify**. The inline print records
> `label_prints` only (no apply record, `label_verified` stays false); its
> progression advances per printed label (un-printed payload rows, not
> un-applied ones). The verify scan calls the SAME
> `POST /labeling/verify-label` engine the labeling stage uses (raw exact
> match, or template reverse-parse when the rule carries verify settings);
> it writes the apply record and flips the package's `label_verified`.
> `finishLabelPrinting` blocks with 409 `inline_verify_incomplete` while
> printed-but-unverified labels remain (inline mode only). PDA: rows show
> 未印 → 已印未驗證（請掃描已貼標籤驗證） → 已驗證; the scanner tries the
> label verify first and falls through to the product decode → print path
> on `label_not_printed` / `label_unparsable` only.

## Product decision (Sean, 2026-11-28)

Inner labels (細標籤, MOQ-qty based, e.g. gd-rfdl-01) must be verified at the
moment they are APPLIED onto the goods (貼label), not at pack:

1. **One label at a time**: each printed label is paired with the goods one
   by one — scan the product reel's label, scan the printed inner label,
   recorded. One scan = one label = one MOQ.
2. **Pack gate**: a labeling-required order that has not finished
   apply+verify CANNOT be packed — pack scans reject until the labeling
   verify completes (labeling must run before pack).
3. **Inline mode option (flow config)**: if the warehouse chooses
   "print-while-applying" (一邊print一邊貼), the pairing happens at the
   label-PRINTING stage instead: at the print step, the operator scans one
   product reel → the system prints ONE label → verifies → apply → next.

## Flow-config knob

`steps.labeling.applyMode` (admin-editable via flow config; default
`"labeling"`):
- `"labeling"` (default): printing prints the full run (as today); the
  labeling stage gains an apply+verify pairing flow; pack stays gated until
  every printed label of the order is applied.
- `"inline"`: the label-PRINTING stage runs the loop — scan product reel →
  print ONE label (single param row) → verify → apply → next reel; when the
  run completes the order is fully applied+verified and pack unlocks. The
  labeling stage has nothing left to do for that order.

Packaging/pack step stays disabled-gated by the same condition either way
(one gate, mode-independent).

## Data model

New table `label_apply_records` (id PK uuidv7, label_print_id FK
label_prints, row_index int, package_id FK picking_packages, product_raw
text NULL — the scanned product reel identity paired at apply time,
applied_by FK users, applied_at, created/last_update). One row per applied
payload label; unique (label_print_id, row_index). `label_verified` on the
picking package flips true when every payload row of that package has an
apply record.

## Backend

- `POST /labeling/verify-label` `{orderId, raw}` — the scanned label QR
  (exact-match a payload row of the order's un-applied prints) + optional
  product raw from the sticky context: validates pairing, records the apply,
  updates `label_verified`. 409s: `label_not_printed` (raw not in prints),
  `label_already_applied`, `product_mismatch`.
- The product reel scan pairs via the SAME part-identity rules as pack
  (normalizePartNo). The MOQ-multiple warning surfaces here: reel qty
  % MOQ ≠ 0 → warning response field (the goods genuinely aren't MOQ
  multiple — data problem, alert only).
- Pack gate (`scanPack`): labeled order (item-type internal rule match) +
  un-applied printed labels remain → 409 `labeling_pending` naming the
  labeling task; verified packages credit FULL qty on the product scan (no
  MOQ chunking at pack — the chunk/remainder sweep from the earlier draft is
  removed). Non-labeled orders unchanged.
- Pack detail: `printedLabels` replaced by apply progress
  (`printedLabels` rows gain `applied` per label; the PDA shows remaining).
- Inline mode: `POST /picking-orders/:id/label-print` accepts `{singleOfPackageId?}`
  (print ONE label of that package's next un-applied row) — same recording,
  plus the apply record inline (print = apply in this mode).

## PDA

- Labeling detail (labeling stage page): apply+verify section — scan the
  product reel (sticky), then scan each printed label QR; progress list
  (applied / total per package); on complete → order verified, pack banner
  clears (SSE).
- Label-printing detail (inline mode): per-reel loop UI — scan reel →
  print+verify one → next; progress = applied / printed.
- Pack page: product scan on a labeling-pending order → 409 dialog "去
  labeling 完成貼標驗證"; verified reels credit in ONE scan (no dialog,
  no chunk loop). The verify-label dialog + MOQ chunk logic from the
  earlier draft are removed.

## Tests

- Backend: apply-record pairing (happy path, one-by-one), pack gate before
  apply completes, pack full-qty credit after verify, inline single-label
  print+apply, MOQ warning.
- PDA: labeling detail progress rendering; pack page gating banner.
