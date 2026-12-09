# Cancel line transfer (轉單去替代單) — design

Date: 2026-12-09 · Status: delivered · UAT: CR-089

## Background

When the upstream cancels an invoice / TN line, stock already picked for it
had exactly one path: put-back to a shelf, then the replacement invoice
re-allocates and re-picks the same reels. Business reality: the cancelled
line's stock almost always belongs to the replacement invoice the office
re-raises. This feature lets the admin move the picked packages straight onto
the replacement order from `/cancel-records`, skipping the shelf round-trip.

## Owner decisions (2026-12-09)

1. Only TN cancels are per-line; invoice cancels stay whole-order (the ingest
   is unchanged).
2. Transfer granularity: **one line at a time** — all of the cancelled line's
   transferable packages move to the same target order in one shot. Batch
   transfer is a later enhancement.
3. A target order with **no line for the part refuses the transfer** (409
   `target_order_missing_part`) — lines are never auto-created.
4. Driven by the admin on `/cancel-records`.

## Flow

The cancel ingest (`db/cancelInvoice.ts`) is untouched: cancelled lines still
release their allocations and create `awaiting` put-back tasks. The transfer
(`db/cancelTransfer.ts`) then re-routes the picked stock before any put-back
happens:

- `GET /admin/cancel-records/:id/transferable?targetOrderNo=` — the record's
  cancelled lines with their put-back packages grouped by disposition
  (`pending` = transferable, `put_back`, `transferred`), plus the target
  order resolution and per-line target item match (the dialog's pre-check).
- `POST /admin/cancel-records/:id/transfer { pickingItemId, targetOrderNo }` —
  the whole-line transfer, one transaction:
  1. The cancelled line (`picking_items.status = 'cancelled'`) must have
     pending put-back rows for this record (409 `no_transferable_packages`).
  2. The target resolves by `order_no` (not unique upstream): exactly one
     **open** (`pending`/`allocated`/`picking`) match — 404
     `target_order_not_found`, 409 `target_order_not_open` /
     `target_order_ambiguous` / `target_is_cancelled_order`.
  3. The target item matches by `normalizePartNo` over the line's
     `part_no`/`wcl_item_no` (scan mirror, covers the wcl-vs-MPN dual
     convention) — 409 `target_order_missing_part`.
  4. Per package: `picking_packages` re-points to the target item/order; the
     put-back row flips to `transferred`; `logTransition` per package.
  5. The target item's allocations shrink **FIFO** by the transferred qty
     (`reduceAllocation`, the scan's own helper) — the plan is consumed as if
     the reels had been scanned. Transfer-promise allocations are skipped
     (not physically consumable, same as the scan). Qty beyond the
     allocations is tolerated as picked-without-allocation — the next manual
     Re-allocate nets it out (open demand = qty − Σ packages, never
     double-books).
  6. `recomputePickingItem` on both items (the cancelled line stays
     cancelled, picked drops to 0; the target's picked_qty/status follow the
     packages). A `pending`/`allocated` target flips to `picking` like a
     first scan. A full target line is **never auto-finished**.
  7. A put-back task whose items all transferred closes as `transferred`
     (never worked); partial transfers leave it awaiting/pending.
  8. SSE: `cancel_record.processed` (`/cancel-records`),
     `picking_order.updated` (`/picking-orders`),
     `put_back_task.updated` (`/put-back-tasks`).

## Physical stock accounting

The stock left its lot / receiving source at the **original pick** — the
transfer never deducts it again. Shrinking the target's allocation returns
that planned source's availability (it will not be picked for this order
after all); the package row keeps recording the real source. No
`inventory_transactions` rows are written (nothing moved physically); the
audit trail is `transaction_logs` + the re-pointed packages.

## Schema

`put_back_task_items.picking_item_id` (nullable, migration 0101, idempotent +
backfill): the cancelled line the row came from, recorded at ingest. It
anchors the line grouping after the transfer re-points `picking_packages` at
the target item. `cancel_line_transfers` (migration 0102) records both
transfer paths for the detail links. Status vocabularies grow by
`transferred`
(`put_back_task_items.status`, `put_back_tasks.status`) — plain text columns,
no constraint change.

## Label decision

Packages with printed inner labels transfer as-is: labels are per-order, the
replacement order prints its own; the operator handles the stale physical
labels (owner decision — called out in the dialog explainer).

## PDA

Transferred items are never credited by `completePutBackTask` (it only
credits `pending` rows) and fully-transferred tasks leave the queue. The
put-back detail marks a transferred item with a 已轉單 chip so an operator
with the page open does not physically return it.

## Tests

`apps/backend/src/db/cancelTransfer.test.ts` — listing + dispositions +
target pre-check; happy path (re-point, FIFO allocation consumption,
counters, task close, audit logs, reel identity/label barcode preserved);
target without the part (409); closed/unknown target (409/404); qty beyond
allocations tolerated; multi-line task stays open until its last line
transfers; already-put-back / not-cancelled refusals.
