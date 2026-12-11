# CN receiving scan「掃箱」box credit — design (owner request 2026-12-11)

The PDA CN receiving scan page (`apps/pda/pages/receiving-cn-scan/[id].vue`) gains a
「掃箱」feature: the operator opens a box list (the order's items grouped by `ctn_no`)
or scans a carton QR, and one confirm credits **every still-open line of that box at
once**, each at its remaining qty.

## Data basis

- Box grouping reuses `listCnBoxes` / `resolveCnBox` (`apps/pda/utils/cnBoxQr.ts`,
  the CN put-away numbering): items grouped per invoice, each invoice's distinct
  numeric `ctn_no` values sorted numerically, 1-based `boxSeq` — so the scan page's
  numbering matches the printed carton QRs. This required exposing `invoice_no` on
  the scan-task detail items (`CnScanItemRow.invoiceNo`, join `receiving_invoices_cn`).
- Per-line remaining = `lineQty − scanQty` for open lines; scanned/flagged lines are
  skipped; **lines with a NULL `lineQty` are not box-creditable** (no remaining to
  derive — the operator scans their labels or uses manual entry; shown as a note in
  the confirm). New helper `apps/pda/utils/cnScanBox.ts` (`buildCnScanBoxEntries`).

## Backend: aggregate scan takes mode (`POST /receiving-cn/scan-tasks/:id/scan-aggregate`)

The existing endpoint credits FIFO within ONE part identity. A box spans many parts,
so the body gains an alternative payload — `takes: [{itemId, qty}, ...]` (box-scan
mode, `qty` must be omitted):

- One scan event, one `clientScanId`, one revision bump — same ledger/audit/SSE shape
  as a normal aggregate scan; `qty` on the event = sum of the credited takes.
- Every take is **capped server-side at the line's remaining qty** (NULL `lineQty`
  takes the full amount); resolved lines are skipped; a foreign `itemId` → 404
  `receiving_invoice_item_cn_not_found`; everything resolved → 409
  `no_open_matching_item` (nothing written). Box takes never over-credit
  (`overQty` always 0); per-line `deriveCnCredit` statuses come out as usual.
- Validation: non-empty array, unique itemIds, each qty a positive integer.
- Idempotency: the `takes` (sorted by itemId) join the request hash, so a retry of
  the same request replays without credit and a changed payload conflicts
  (`scan_request_conflict`) — identical semantics to the qty mode.

## PDA flow

1. Footer「掃箱」button opens `components/receiving-cn-scan/CnScanBoxDialog.vue`:
   searchable box list (box no / invoice no), each row showing item count + the live
   "可掃 {qty} 件" sum (fully-credited boxes show 已全部掃晒 ✓ and are disabled).
2. While the dialog is open it owns the hardware scan (CN put-away box-picker
   pattern): a carton QR resolves via `resolveCnBox` against the task's items; a
   plain carton number selects exactly one listed box; anything else → toast, the
   dialog stays. Camera FAB scans route the same way through `handleRawScan`.
3. A selection opens a **confirm** (anti-mis-scan): the box's live item count +
   total qty (+ notes for not-creditable lines). Confirm sends ONE aggregate takes
   event (`source: "scan"`, `raw` = the scanned QR value, or `cn-box:{invoice}:{seq}`
   for a tapped row), then toasts 「箱 {ctn}：{n} 個物料共 {qty} 件已入數」and returns
   to the refreshed list — the operator can scan the next box immediately. Closing
   the dialog returns to the page list, which is already refreshed through the
   shared `applyDetail` (SSE + `useVisibleReload` unchanged).
4. Idempotency/re-runs: a new `clientScanId` per confirm; an unknown outcome drops
   the dialog and shows the shared retry banner (the retry resends the exact takes).
   Rescanning a fully-credited box shows 「已全部掃晒」 without a request; a concurrent
   race that zeroes the remaining between confirm and submit ends in the backend
   409 (nothing written) and a refresh.
5. The confirm's takes are re-derived from every refreshed detail snapshot, so a
   concurrent scan on another PDA can never be confirmed against stale quantities.

## Tests

- Backend (`src/routes/receivingCnScan.test.ts`): one event credits different parts
  at capped remainings (`takes` on the event are the capped amounts, `qty` their
  sum, `overQty` 0, detail rows carry `invoiceNo`); validation 400s (bad entries,
  duplicate ids, `qty` alongside `takes`); foreign itemId 404; resolved-line skip;
  all-done 409 without writes; idempotent replay + payload conflict.
- PDA (`tests/cnScanBox.test.ts`): remaining derivation, grouping/numbering, take
  building with resolved/unknown skips, fully-scanned box rows, entry lookup.
