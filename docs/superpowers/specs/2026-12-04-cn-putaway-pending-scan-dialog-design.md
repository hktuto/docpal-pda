# CN put-away — scan-products-first pending dialog (batch onto one shelf)

Date: 2026-12-04 · App: pda only (no backend change) · Function: PDA-010 (put-away)
Builds on: `2026-11-18-cn-putaway-box-qr-design.md` (box dialog),
`2026-12-04-cn-putaway-box-picker-exact-qty-design.md` (box picker).

## Problem

Today the CN free-scan path is shelf-first: with no shelf scanned yet, a
product scan is rejected with "請先掃描貨架" (`handleCnItemScan`,
`pages/put-away/[id].vue`). The warehouse wants the reverse order: the
operator can pick up products and **keep scanning them first** — an
accumulating list of everything scanned — and only at the end scan the
shelf, putting every scanned piece onto that shelf in one go.

## Decision (user request 2026-12-04)

**Pending-scan dialog (掃描暫存), client-side over the existing local
staging.** No new staging semantics — the pieces already stage locally with
`shelfCode = null` (the whole-carton path does exactly this today, and
`selectShelf` already claims shelf-less pieces onto the just-scanned shelf);
what changes is that the label path no longer blocks when no shelf is set,
and the shelf-less pieces get a visible working list.

1. **Product scan with no shelf → dialog opens.** In CN mode
   (`handleCnItemScan`), when no sticky shelf is set, a matched label stages
   shelf-less as today's carton path does and the pending dialog opens /
   stays up (replacing the `shelfRequired` rejection toast). A supplier
   carton barcode scanned shelf-less also stages shelf-less
   (`handleCnCartonScan`) and keeps the dialog open.
2. **Dialog contents = everything scanned but not yet shelved.** The dialog
   lists the locally staged shelf-less pieces (`scans` with `shelfCode`
   null), **collapsed to one row per part** (warehouse display feedback,
   2026-12-04): the part's row shows the scanned-piece count and the summed
   qty — `item a — 3 件 / 30K` — and a ▾ chevron expands that part's
   individual scans (`item a (2612) — 10K` + per-row ×). Removing a CN
   piece releases its serial dedup (CN pieces now carry an optional
   client-side `serialNo` on `PutAwayScan` — client-only field, the commit
   payload is unchanged). Qtys ≥ 1000 render compact (`10000 → 10K`,
   `10500 → 10.5K`). When the list empties the dialog closes itself;
   closing the dialog keeps the staged pieces (the bottom batch commit
   still requires a shelf, so nothing can be committed shelf-less by
   accident).
3. **Shelf scan while the dialog is open → all in one go.** The shelf scan
   falls through to the existing sticky-shelf branch: CN `selectShelf`
   assigns the shelf to every shelf-less piece (existing behavior), the
   dialog closes, and the shelf banner selects for any further direct
   staging. The batch-commit footer is unchanged.
4. **Scan routing precedence while the dialog is open** (checked after the
   box-dialog and box-picker branches): product labels and carton barcodes
   keep staging shelf-less into the dialog; a carton QR still opens the box
   dialog (the pending dialog closes — the staged pieces stay and are
   claimed by the next shelf scan); a shelf code claims everything as in
   (3); `BOX-*` scans keep the ignore toast.

Out of scope / untouched: the box dialog's own flow (selection by item QR),
the camera/OCR path (per-group review still requires a shelf first), the
standard non-CN put-away flow, commit semantics, backend.

## Files

- `apps/pda/components/put-away/CnPendingScanDialog.vue` — new dialog
  (list + total + per-row remove + hint).
- `apps/pda/pages/put-away/[id].vue` — `handleCnItemScan` shelf-less
  staging instead of the rejection toast; `pendingScanDialogOpen` state +
  remove handler (releases serial dedup); shelf/carton-QR routing closes
  the dialog; auto-close watch on an empty list.
- `apps/pda/services/types.ts` — `PutAwayScan.serialNo?: string | null`
  (client-side only, CN staging).
- `layers/i18n/i18n/locales/{en-US,zh-CN,zh-HK}.ts` —
  `putAway.cn.pendingScan.*`.

## Verification

- `pnpm --filter @warehouse/pda test`, `pnpm --filter @warehouse/pda build`
  (+ `pnpm nuxt prepare`), `pnpm --filter @warehouse/backend build` as
  regression.
- Manual against a CN task: with no shelf scanned, scan two product labels
  → dialog lists both with running total; remove one → total updates;
  scan the shelf → banner selects, dialog closes, both pieces carry that
  shelf; the batch-commit footer shows the combined qty; commit.
