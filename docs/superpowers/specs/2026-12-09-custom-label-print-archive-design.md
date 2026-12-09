# Custom Label Print Archive (印過批次存底) — Design

Date: 2026-12-09 · Owner decision 2026-12-09 · Branch `feat/custom-label-print-archive`

## Problem

`apps/admin/pages/custom-print-label.vue` reserves a fresh block of weekly
serials (`POST /admin/sequences/next`, key `custom_label_weekly_serial`,
Monday reset) every time the confirm button builds the print payload —
every reprint of the same batch burns new REEL NO / QR serials, and nothing
records what was already printed.

## Owner decisions

1. **Order no is the lock.** Re-uploading ANY order number that exists in a
   stored print record → 409 「此訂單已有列印記錄，請先刪除舊記錄」
   (`order_already_printed`), regardless of content changes. The user must
   delete the old record (history page) before re-uploading — only then do
   the orders get fresh serials.
2. **Same batch reprints reuse the same numbers.** Re-uploading the same
   content (same hash), plus every reprint / range print / PDF download
   within that batch, prints the ARCHIVED payload — no new serials.
3. **History page** listing archived batches with reprint / PDF download /
   delete (delete releases the order-no lock).

## Table `custom_label_prints` (migration 0103, idempotent)

| column | notes |
|---|---|
| id | UUID v7 text PK |
| order_nos | text[] — every 單號 in the CSV (truck manifests span several); GIN index |
| content_hash | 64-bit FNV-1a (two lanes, hex) over canonical JSON of `[header, rows]`; client-computed, deterministic; btree index |
| filename | upload filename (null ok) |
| payload | jsonb `{smalllabel[], boxLabels[]}` — the exact printingParams source sent to `/print/dynamic` |
| serial_start | first weekly serial (= last 6 digits of the first small label's REEL NO; 0 for box-only batches) |
| label_count | small labels in the batch (= serials consumed) |
| created_by | JWT username (no FK) |
| created_date / last_update_date | standard convention |

Additive-only migration — no wipe, no remote-DB schema conflict.

## API (`apps/backend/src/routes/admin/customLabelPrints.ts` → `/admin/custom-label-prints`)

- `POST /resolve` `{orderNos, contentHash}` → `{mode: reuse|conflict|new, record?}`.
  Order of checks (owner decision): **same hash first**, then order_no
  overlap (`order_nos && :order_nos`, newest blocking record).
- `POST /` `{orderNos, contentHash, filename, payload, serialStart, labelCount}`
  → 201 created / 200 reuse (same hash — returns the stored record) / 409
  `order_already_printed` `{record}`. The create-time guard repeats the
  resolve checks so a resolve→create race still cannot double-archive.
- `GET /` — history list without the payload column.
- `GET /:id` — full record incl. payload (reprint source).
- `DELETE /:id` — releases the order-no lock.

## Client flow (`custom-print-label.vue`)

1. Confirm → `extractOrderNos` + `hashCustomLabelRows` → `POST /resolve`.
   - conflict → error banner + link to the history page; nothing printed,
     NO serials reserved (resolve runs BEFORE the serial reservation).
   - reuse → `GET /:id`, open the confirm dialog on the archived payload;
     range print / PDF subsets it like a fresh conversion would.
   - new → `convertToPrintData` (reserves serials) → **archive the payload
     BEFORE the first print job** (a failed print still leaves the record
     for a reprint) → confirm dialog.
2. History page `custom-label-prints.vue`: list (file, order nos, serial
   range, label count, printer, time), reprint dialog (printer pick, stored
   payload, small paged 12/A4 + box landscape), PDF downloads, delete with
   confirm.

## Testing

- Backend: `src/routes/admin/customLabelPrints.test.ts` — create/reuse/409,
  delete releases the lock, list/get/validation, resolve precedence.
- Admin: vitest for `extractOrderNos` + `hashCustomLabelRows`.
