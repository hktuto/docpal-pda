# Pack label verify — MOQ-chunked inner-label flow (mandatory for printed orders)

Date: 2026-11-28 · Status: proposed · Owner: Sean
Related: `2026-10-30-label-source-and-label-verify-design.md`, `2026-11-20-pack-at-verify-design.md`,
`2026-10-29-backend-label-print-conversion-design.md`, `2026-11-28` UAT (HK2611-0025 / gd-rfdl-01)

## Problem

Label-mode pack verification is advisory today: a scan that matches a printed
inner label pins + verifies its package, but any other raw (the supplier's
product label, a stray QR) falls back to plain aggregate credit — the order
can be packed end-to-end without a single inner-label scan, and the MOQ label
economics (each label = MOQ pcs, `floor(qty/MOQ)` labels per package) are not
reflected in the pack flow.

## Goal (product decision, 2026-11-28)

For orders whose packages have PRINTED inner labels (item-type internal rule,
e.g. gd-rfdl-01 — labels are printed in MOQ units):

1. Operator opens a box and scans the **product** reel label.
2. The product scan does NOT credit. The system checks the reel's qty against
   MOQ — not a MOQ multiple → **warning** (acknowledge and continue).
3. Operator scans the printed **inner-label QR** — hard-compared against the
   print record → no problem → auto into box, crediting **MOQ pcs** per scan.
4. Repeat until the package's qty is fully packed.

## Design

### Which packages are gated

Per package, not per order: a package is **label-gated** when the order is a
labeled order (item-type internal rule match — existing `labeledOrderIds`)
AND the package has printed-label rows in `label_prints` (payload rows carry
`packageId`). Packages with NO printed rows (e.g. qty < MOQ → zero labels
printed) keep the current plain-credit path — otherwise they could never be
packed.

### Product scan (reel label, no print-row match)

- Matches a part that has label-gated packages → **no credit**. Structured
  409 `product_scan_scan_label` naming the part + expected MOQ; when the
  reel's qty is not a MOQ multiple the payload adds
  `moqWarning: true, qty, moq` (the PDA shows the warning dialog; the
  operator acknowledges and scans the inner labels).
- Matches nothing at all → existing errors (`no_pack_match`,
  `label_belongs_to_other_order`) unchanged.

### Inner-label scan (matches a print row)

- Identifies exactly one package via the print payload (existing behavior),
  hard-compares part keys (existing), then credits **MOQ pcs** of that part
  (the printed label's qty — the operator's scanned qty is not used; MOQ
  comes from the parts master via the existing master join).
- `label_verified` set on the FIRST verified chunk of the package (whole-
  package flag, recorded once).
- **Remainder sweep** (decision pending Sean's review): when this scan
  consumes the LAST unused label of the package (credited labelled qty
  reaches `floor(qty/MOQ) * MOQ`), the unlabelled remainder
  (`qty - floor(qty/MOQ) * MOQ`) is swept into the same credit so the
  package completes; the pack-scan row's qty records `MOQ + remainder` in
  that case. Without the sweep the remainder would be unpackable.
- Label already used (`label_verified` + full) → existing
  `label_already_used`.
- Credit is capped at the package's remaining; over-scan of the same label
  → `label_already_used`.

### Completion

Unchanged (`rescanned_qty >= qty AND shipping_box_id IS NOT NULL`) — the gate
is that credits for label-gated packages only happen through inner-label
scans.

### PDA

- Pack page maps the new structured response `product_scan_scan_label` to a
  blocking-dialog-style warning (part + MOQ + the optional not-a-multiple
  warning), guiding the operator to scan the inner-label QR next.
- Everything else (boxes, carton label printing, moves) untouched.

## Out of scope

- Default superset builders (no print rows for non-registered templates)
  keep today's behavior.
- Reprint flows unchanged.
