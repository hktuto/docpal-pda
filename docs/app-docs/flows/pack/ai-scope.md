# Pack — AI scope

- Pages: `pages/pack/index.vue` (derived queue), `pages/pack/[id].vue`
  (scan session). Home tile routes `/verify` → `/pack`.
- Backend contract: `docs/backend/verify-measuring.md` (rewritten for pack)
  + `docs/backend/api-design.md` §Pack. Queue/detail derive from
  `apps/backend/src/db/pack.ts` (`listPackOrders`, `getPackOrderDetail`).
- The client does NOT match. A scan is: decode (`utils/labelDecode.ts`,
  `POST /scan/decode` authority + OCR fallback) → `POST
  /pack-orders/:orderId/scan {raw, boxId, identity}` → toast the credited
  result or render the server's 409 message. The retired client matcher
  (`utils/measuringAggregateMatch.ts`, `matchMeasuring`,
  `utils/verifyDisplayGroups.ts`) is deleted — matching (aggregate per part
  + batch anchor, FIFO partial credits, exact-label hard-compare, cross-order
  candidates, one COO per box, inner-label dedupe + hard-compare) lives in
  `apps/backend/src/db/pack.ts`.
- Work-lock: acquire on open (`POST /pack-orders/:id/lock`), release on
  leave; the completing scan releases server-side.
- Box switching is a list dialog over `GET /shipping-boxes` (no QR).
- Corrections: `POST /packages/:id/move` (boxId or null),
  `POST /pack-scans/:id/move` + `DELETE /pack-scans/:id` (per scan row).
- Box per item（每件一箱，2026-12）: checkboxes on the box-card scan rows +
  a selection bar (全選掃描 / 每件一箱) → `POST
  /pack-orders/:id/box-per-item {scanIds}` — one new box per selected scan
  in one transaction (`boxPerItem` in `src/db/pack.ts`); credits untouched,
  the package pointer follows its scan (same last-write-wins as scan move).
- Outer label: `POST /shipping-boxes/:id/print-carton` with a carton rule
  from `GET /picking-orders/:id/label-print-rules` (carton rules are filtered
  out of the picking-finish prompt).
- SSE: reload on `/pack-orders` (+ `/shipping-orders`) via
  `useVisibleReload`.
- Phase 2 removes the inert box size/weight/destination columns.
