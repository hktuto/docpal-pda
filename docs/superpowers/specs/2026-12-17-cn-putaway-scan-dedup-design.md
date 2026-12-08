# CN put-away scan dedup — server-side (design)

Date: 2026-12-17
Flow: CN put-away (PDA `pages/put-away/[id].vue`, backend `/put-away-cn/*`)

## Problem

CN put-away stages scanned pieces **locally** in the PDA (`scans[]`) and commits
them in one batch (`POST /put-away-cn/tasks/:id/complete`). The only
duplicate-scan guard is the page's in-memory `cnSeenSerials` set (plus the
session-local `cartonScannedRaws`). When the operator leaves the page (home →
back) the sets reset, and a physical label that was **already committed in an
earlier session** can be scanned again. As long as its invoice line still has
`remaining > 0`, the qty guard passes and the same physical reel/carton is
double-counted into stock. The standard put-away flow does not have this hole —
its per-scan backend writes carry `raw`/`serial_no` with a server-side
`label_already_scanned` dedup (migration 0060).

## Design

Persist the scanned-label identity server-side at commit time and hand it back
on the task detail, so both the commit and the PDA's scan-time toast survive
sessions.

### New table: `put_away_cn_scan_events`

One row per **committed physical label** — a label split FIFO across several
lines of the same part, and a whole-carton scan, are each ONE row with
per-line `takes` (mirrors `receiving_cn_scan_events`, CR-046):

- `id`, `receiving_order_cn_id` (FK cascade → `receiving_orders_cn`),
  `qty` (= sum of takes), `takes` jsonb `[{itemId, qty}]`
- `raw` — verbatim scanned label string (item QR or carton barcode); NULL for
  raw-less labels (camera OCR without a barcode value)
- `serial_no` — decoded supplier serial (raw-less labels)
- `part_no` — serial-fallback scope; NULL for carton events spanning parts
- `scanned_by` / `scanned_at` / audit dates

Unique indexes (the hard backstop; a pre-check throws the clean 409 first):

- `(receiving_order_cn_id, raw)` WHERE `raw IS NOT NULL` — the physical-label
  identity; a committed repeat is a double-scan regardless of serial presence
- `(receiving_order_cn_id, part_no, serial_no)` WHERE `raw IS NULL AND
  serial_no IS NOT NULL` — the KOA caveat (serial segment values repeat across
  parts of one delivery) scopes the serial fallback to the same part, same as
  the standard put-away rule

Unlike the CN receiving scan events there is no `removed_at`: a committed CN
put-away piece is physical stock and is never un-scanned.

### Complete endpoint

`CompleteCnPutAwayItemInput` gains `raw?: string | null` and
`serialNo?: string | null`, carried on **every** split portion of a label
(identical values — the backend groups by equality, no ordering assumption).
In the tx, before any mutation:

1. Group the items by identity `(raw, serialNo)`; identity-less entries
   (manual) are not deduplicated.
2. Pre-check each identified group against existing events →
   `409 label_already_scanned` (whole tx aborts, nothing half-commits).
3. After the per-item put-away writes, insert one event per group with its
   `takes`.

Unique-violation mapping (`23505` on either index) also maps to
`label_already_scanned` (covers a racing second device).

### Task detail

`GET /put-away-cn/tasks/:id` gains `scannedLabels: [{raw, serialNo, partNo}]`
— the committed label identities. The PDA seeds its session sets from this on
every load, so an already-committed label is rejected at **scan time** with
the usual toast instead of failing the operator's whole batch at commit.

### PDA

- `cnSeenRaws` set added next to `cnSeenSerials`; both seeded from
  `detail.cnScannedLabels` in `load()`.
- Every staging path threads the raw string through to `addCnPieces`
  (hardware scan, box-dialog scan incl. camera QR path, carton scan); each
  staged piece carries `raw` + `serialNo` for the commit payload.
- `commitCn` passes `raw`/`serialNo` per item; on success the sets are kept
  (no longer cleared — the labels are now committed) and `load()` reseeds.
- Removing a staged piece releases its raw/serial only when no sibling piece
  still carries them.

Out of scope: the standard (HK) put-away flow already dedups server-side;
no change there.
