# Picking scan date-code targeting — 掃到咩就扣咩

Date: 2026-12-03 · Status: proposed · Owner: Sean
Related: `2026-11-23` reel-scan carton targeting (ctnNo, BUG-062),
`2026-10-14` batch validation (date equal-or-earlier tolerance),
`2026-10-22` datecode-format-config.

## Problem

One order line is often allocated across several date codes (e.g. 3826 / 4026 /
4126). The operator's physical scan order is NOT oldest-first, and the physical
reel's date code can be older than anything the system allocated. Today:

1. **Scan order is forced oldest-first.** The PDA queue picks the FIRST
   allocation with room (`findTargets`, list = FIFO order); the label date code
   is only checked as "must not be newer than the target". Scanning 4126 first
   hits the 3826 target → rejected `date_code_newer`.
2. **Older-than-allocated labels silently deduct the WRONG lot.** Scanning a
   3626 reel (no such code allocated) passes the equal-or-earlier tolerance
   against 3826, and the backend deducts the 3826 lot — the package and PICK
   ledger record 3826 while the physical 3626 reel left the shelf.
3. **Aggregate mode has no date check at all.** Label rows post to
   `scan-reel` without an allocationId; the backend consumes FIFO
   (created_date) with zero date-code awareness — scanning 4126 first simply
   deducts 3826, silently.

## Goal

"掃到咩就扣咩" — the scanned label's date code drives consumption:

- **A. Exact match** — the scanned code equals one of the order's allocation
  source codes → consume THAT allocation (any scan order). Same mechanism as
  the 2026-11-23 ctnNo carton targeting, one level softer.
- **B. Code exists in stock but is not allocated to this order** → strict
  reject `date_code_not_allocated`; an admin must re-allocate (simple, safe —
  chosen over auto-swap).
- **C. Code exists nowhere in stock (only ever EARLIER than system data)** →
  tolerate (2026-10-14 policy): consume the OLDEST allocated lot (keeps
  remaining system codes == remaining physical codes), and record the SCANNED
  code as the package's / PICK ledger's date code (scan truth — the shipped
  label follows the physical reel). The system lot row's date_code is never
  rewritten.
- Scanned code NEWER than the target and not an exact match anywhere →
  reject `date_code_newer` (now enforced server-side too, closing hole 3).

## Design

### Shared rules (backend is the authority)

`scannedCanonical = toCanonicalDateCode(input.dateCode, dateCodeFormat())`,
comparable when `dateCodeRank` parses it. Allocation source code = the lot's
`date_code` (canonical) or the receiving item's `date_code` canonicalized
(receiving enclave stores label format). Receiving-order (dock pool) and
transfer-promise sources have no single code — they participate only via the
pool ordering below.

For a scan with comparable scanned code over part P on order O:

1. **Exact targeting** — allocations (lot/rii sources) whose source code equals
   the scanned code are consumed FIRST (exact match, then FIFO
   created_date — ctnNo targeting still wins when a carton is scanned).
2. **Case B guard** — when NO allocation of P on O carries the scanned code:
   if any in-scope stock row carries it (inventory_lots of the item's source
   scope with `date_code = scanned AND total_qty > 0`, or any
   receiving_invoice_item with remaining qty and that code) →
   `409 date_code_not_allocated`.
3. **Case C** — no allocation match and the stock lookup found nothing:
   consume as today (oldest first) but the package's `date_code` and the PICK
   ledger rows record the SCANNED code (not the consumed lot's). The existing
   supplier outdated-warning flow (`checkPartScanOutdated`) still flags it.
4. **Newer rejection** — no allocation match and scanned > the target's source
   code (item-bound) / the oldest allocated code (reel) →
   `409 date_code_newer`.

### Backend (`src/db/picking.ts`)

- `scanPickingItem`: before consuming, when scanned comparable — load the
  alloc's source code + the item's other allocations' codes; retarget to an
  exact-match allocation with room when the posted allocationId is not one;
  apply guards 2–4; case-C flag flips `dateCode = caseC ? scanned :
  (p.dateCode ?? scanned)` for the package INSERT and the ledger base.
- `scanPickingOrderReel`: extend the allocs query with source date codes; sort
  exact-match first (stable, after the ctnNo sort); apply guards 2–4; same
  case-C package/ledger stamping.
- `consumeAllocationSource` receiving-order pool branch: ORDER BY
  `date_code IN (scanned canonical, scanned label-swap)` first, then
  `date_code ASC` (both format variants accepted — the enclave may store
  either).

### PDA (`usePickingScanQueue.ts`)

- `findTargets`: per item, iterate allocations **exact-date-match first**
  (canonical compare via the resolved dateCodeFormat), then list order.
  Spanning still FIFO-fills after the exact portion.
- Batch checks unchanged for non-exact portions: scanned-newer vs the target
  still rejects client-side; scanned-earlier still queues (the backend's
  Case B guard is the authority for "exists elsewhere" — the client cannot
  know). New backend 409 `date_code_not_allocated` surfaces via the existing
  `errorMessage` snake-code mapping.

### i18n

- `errors.date_code_not_allocated`: en-US / zh-CN / zh-HK
  （「掃描日期代碼（{scanned}）在庫存中存在，但未分配俾呢張揀貨單——請通知管理員重新分配」）.

## Non-goals / notes

- No auto-swap of allocations (strict reject chosen — admin re-allocate only).
- The consumed lot row's date_code is never rewritten in case C.
- Spanning a single label across allocations of different codes stays allowed
  (qty bookkeeping exact); spill-over portions keep their source codes and the
  scanned-newer check applies to them.

## Verification

- Backend: `pnpm --filter @warehouse/backend test` — new cases: out-of-order
  exact targeting (item-bound + reel), case B 409, case C package records the
  scanned code, server-side date_code_newer.
- PDA: `pnpm --filter @warehouse/pda test` — findTargets exact-first ordering.
- Manual: multi-date-code order, scan 4126 → 3826 → 4026 in any order; scan an
  unallocated-but-in-stock code (expect reject message); scan an older-than-
  system code (expect success + outdated warning + package shows scanned code).
