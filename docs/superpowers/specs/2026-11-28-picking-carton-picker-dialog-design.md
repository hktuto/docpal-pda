# Picking carton-picker dialog (掃箱號) — replaces the "All barcode types" toggle

Date: 2026-11-28 · Status: proposed · Owner: Sean
Related: `2026-11-23-reel-scan-carton` (strict per-carton reel scans, BUG-062),
`2026-09-04-supplier-barcode-type-whitelist-design.md`, `2026-10-02-excel-order-barcode-scan-to-open-design.md`

## Problem

On the picking unified detail page, receiving-carton barcodes use symbologies
outside the order brands' item-label whitelist (e.g. a KOA carton's Code128 vs
its PDF417 item labels). Today the operator must toggle the footer
「掃描所有barcode」 switch to let carton scans through — easy to forget to turn
off, and the page gives no overview of WHICH cartons the order needs. Some
cartons carry no barcode at all, so scanning alone can never select them.

## Goal

Replace the toggle with a **carton-picker dialog (揀箱)**: a list of the
order's cartons that is ALSO the scan target — while it is open the hardware
scanner accepts any barcode type, so a carton scan selects the box directly;
every row can also be tapped, which covers barcode-less cartons.

## Design

### Button

- Footer button「揀箱 (N)」(N = carton count) on the picking unified detail page,
  replacing the「掃描所有barcode」toggle (removed entirely).
- Visible only when the order has at least one open allocation with a carton:
  `allocations[].boxId` non-blank and `allocation.qty > 0` (net of queued rows).
  Pure shelf-lot orders show no button.

### Dialog

- Lists the order's DISTINCT cartons (from `allocation.boxId`), one row each:
  ctn no, number of parts still needed from it, remaining / total qty.
  Fully queued cartons render dimmed but stay tappable-no-op (toast).
- **Row tap** = queue that carton (same semantics as scanning its barcode —
  `usePickingScanSession.queueCarton`; strict per-carton matching per BUG-062),
  then close the dialog and show the existing `cartonQueued` toast
  (parts count + qty). Covers barcode-less cartons.
- No confirmation step — identical to a direct carton scan today.

### Scanning while the dialog is open

The dialog owns the scan (page-level `deliverScan` short-circuits into the
dialog handler first):

1. `matchCartonAllocations(raw)` → **queue that carton** via `queueCarton`
   (aggregate or per-row mode as today), close the dialog, `cartonQueued` toast.
2. `warehouse://` order-link QR (`resolveOrderScanRoute`) → navigate to the
   order as today (the order-link nav stays mounted; the dialog merely
   short-circuits before the page's own label/shelf routing).
3. Anything else → `no_match` toast; the dialog stays open.

The pick-from-box / label / shelf routing does NOT run while the dialog is
open — the operator explicitly opened a carton context.

### Symbology

- While the dialog is open, `symbologyScopeBrands` returns `[]` (no decoder
  restriction) — the exact semantic the「所有barcode」toggle used, but scoped
  to the dialog's lifetime. `useBrandSymbologyScope(brands, { withShelfCodes:
  true })` already restores the order-brand whitelist when the value changes
  and on unmount, so closing the dialog / leaving the page restores
  automatically. No new native plumbing.
- The footer toggle (`scanAllTypes` + its i18n label) is removed.

### Errors

- Backend reel-scan guards stay untouched: `carton_not_allocated`,
  `carton_allocation_insufficient`, duplicate-reel guard — surfaced as toasts
  exactly like a direct carton scan.
- Cartons whose `ctn_no` is blank/whitespace never enter the list.

## Out of scope

- Any change to carton matching semantics (`matchCartonAllocations` stays:
  exact first, then containment for ≥4-char ctn values).
- Label-printing / pack flows' own symbology scopes.

## Test plan

- PDA unit tests (`tests/`): dialog list derivation (dedupe, blank filter,
  per-carton remaining), row-tap queues the carton, scan-inside-dialog routes
  (carton → queue+close, order-link → navigate, label → no_match toast,
  dialog stays open), button hidden for shelf-only orders.
- Manual: KOA carton (Code128) scans while dialog open WITHOUT the old
  toggle; barcode-less carton via row tap; order-link scan inside dialog
  navigates; symbology restored after close (xcheng broadcast log).
