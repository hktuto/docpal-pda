# Cancel TN — release the TN line's transfer-promise allocations

Date: 2026-11-23
Status: draft

## Problem

Internal transfer (TN) orders act as **picking supply** via promises:
`allocations.internal_transfer_item_id` rows reserve the TN item's incoming
qty for downstream picking orders (spec
`2026-11-17-internal-transfer-allocation-supply-design.md`).

The cancel-records cron (`src/jobs/cancelInvoiceSync.ts` →
`src/db/cancelInvoice.ts`) handles upstream `cancel_invoice_tn` rows, but
`applyCancel` only looks up `picking_orders WHERE order_no = tn_number`. An
internal transfer TN is **not** a `picking_orders` row → the cancel lands as
`no_match` (hidden from the admin ingest log) and:

- the TN's line promises stay alive — downstream picking orders keep
  allocations against a TN that will never deliver;
- the TN itself stays open in the PDA transfer queue;
- stock the TN already picked sits in limbo.

## Goal

When a TN line is cancelled upstream (`cancel_invoice_tn`: `tn_number` +
`tn_line_id`):

1. **Release the line's promises** — delete the
   `allocations.internal_transfer_item_id` rows pointing at that line's
   items, then re-allocate each affected picking order so its demand re-flows
   from other supply (mirrors the finish fan-out).
2. **Cancel the TN line / order** — line item → `cancelled`; order →
   `cancelled` when the last line cancels. Cancelled TNs drop out of supply
   matching and the PDA queue naturally.
3. **Picked stock goes through the put-back flow** — an `awaiting` put-back
   task per the existing confirm gate (admin confirms on `/cancel-records`
   before operators see it), consistent with the invoice-cancel behavior.

## Design

### 1. Matching (`applyCancel`)

For `source = "cancel_invoice_tn"`, in addition to the existing
`picking_orders` branch, load transfer orders:

```sql
SELECT id, order_no, status FROM internal_transfer_orders WHERE order_no = ${tnNumber}
```

`order_no` is not unique — every matching transfer order is handled, same
loop shape as the picking-orders branch. For each open transfer order
(`status <> 'cancelled'`; `finished` → `ignored`, its promises materialized
at finish), resolve the cancelled line:

```sql
SELECT id FROM internal_transfer_items
WHERE transfer_order_id = ${order.id} AND line_id = ${row.tnLineId} AND status <> 'cancelled'
```

`tn_line_id IS NULL` → no transfer-line cancel (same guard as the picking
branch).

### 2. Promise release + fan-out re-allocate

For the cancelled line's item ids:

```sql
DELETE FROM allocations WHERE internal_transfer_item_id IN (...)
```

(Any manual pins among them are released too — the TN they pinned on no
longer exists; ledger: one `RESERVE` row per deleted allocation, reason
`cancel TN line`, mirroring `releaseAllocationsForItemsTx`.)

Then, per **distinct promised picking order** (mirroring
`finishInternalTransferOrder`):

- run `allocateForPickingOrder(db, pickingOrderId)` inside the same cron
  pass, *outside* the cancel tx (each scoped run is its own tx, exactly like
  the finish fan-out). A failed run (404 / 409 `lock_held` / `order_not_open`)
  leaves that order's demand stale → admins press Re-allocate; the failure is
  logged, not fatal.
- the scoped runs emit `allocation.computed` so admin/PDA UIs converge.

### 3. TN line / order state

- `internal_transfer_items.status`: vocabulary extends `pending | picked` →
  `+ cancelled`. Counters (`picked_qty`, `allocated_qty`) are left as-is for
  audit; the cancelled line is excluded from queue/detail aggregates by
  status.
- `internal_transfer_orders.status` gains `cancelled`. Set when **every** item
  is cancelled (same whole-order rule as picking). `cancelled` is excluded
  from:
  - `loadTransferSupplySources` (already status-filtered — no code change),
  - the PDA transfer queue (`listInternalTransferQueue`) and admin list
    default filter.
- `logTransition` `internal_transfer_order` / `internal_transfer_item` rows
  with metadata `{ cancel_source, source_id, tn_line_id }`.
- Emit `internal_transfer_order.updated` (topics `/internal-transfer-orders`).

### 4. Picked stock → put-back

Only for a TN that has `picked_qty > 0` on the cancelled line and is not
`finished`. Two stock shapes exist (`internal_transfer_packages`):

- **Un-diverted packages** (`picking_package_id IS NULL`) — transfer-picker
  picks, stock already left the source lot (`PICK` txn). Restore directly, reusing
  the `removeInternalTransferPackage` semantics: source lot `total_qty += qty`,
  `ADJUST` ledger row reason `internal transfer: cancel (put back)`. This
  stock never physically moved anywhere else, so an operator task would be a
  no-op walk.
- **Diverted packages** (`picking_package_id` set — promise direct-pick, spec
  `2026-11-23-transfer-promise-direct-pick-design.md`) — the physical stock
  sits in the downstream picking order's `picking_packages`. Create an
  `awaiting` put-back task for those picking packages via the existing
  `put_back_tasks` / `put_back_task_items` path (dedupe
  `(cancel_source, cancel_source_id, picking_order_id, picking_item_id)` /
  `ON CONFLICT (picking_package_id) DO NOTHING`), released by the existing
  admin confirm gate.

### 5. cancel_records

The transfer branch records into the same `cancel_records` log:

- `picking_order_id` stays NULL for pure-transfer matches; the admin list
  gains a **TN / transfer-order link** (new nullable column
  `transfer_order_id` on `cancel_records`, migration) rendered in the
  invoice/TN cell next to the existing order link.
- Outcomes unchanged: `cancelled` / `cancelled_with_putback` / `ignored` /
  `no_match`. A TN row that matched both a picking order and a transfer order
  applies to both (one record, both effects).

### 6. Admin UI

- `/internal-transfer-orders` status filter + badge add `cancelled`
  (zh-HK 取消 / zh-CN 取消 / en-US Cancelled).
- `/cancel-records`: TN cell links to the transfer order detail when
  `transfer_order_id` is set.

## Out of scope

- No admin "cancel TN" button — the trigger stays the upstream
  `cancel_invoice_tn` feed.
- No re-allocate of *other* orders beyond the affected ones (manual-only
  allocation model untouched).

## Tests (`cancelInvoice.test.ts`)

1. TN line cancel releases the line's promises; the promised picking order
   re-allocates from other supply (or its demand goes short when none).
2. Last line cancelled → order `cancelled`; cancelled TN is not matched again
   (idempotent via `cancel_records`) and drops out of supply matching
   (allocateAll-style run ignores it).
3. Un-diverted picked packages: source lot qty restored + ADJUST ledger row.
4. Diverted (direct-pick) packages: `awaiting` put-back task created for the
   picking packages; admin confirm releases it.
5. Finished TN → `ignored`. `no_match` still hides from the admin list.
