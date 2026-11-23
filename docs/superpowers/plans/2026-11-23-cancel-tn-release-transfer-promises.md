# Cancel TN — release transfer-promise allocations

Implements `docs/superpowers/specs/2026-11-23-cancel-tn-release-transfer-promises-design.md`.

1. Migration: `cancel_records.transfer_order_id` nullable text column.
2. `src/db/cancelInvoice.ts`:
   - `applyCancel`: for `cancel_invoice_tn`, add the `internal_transfer_orders`
     branch (match by `order_no = tn_number`, item by `line_id = tn_line_id`).
   - Transfer branch: release `allocations.internal_transfer_item_id` rows
     (with RESERVE ledger rows, reason `cancel TN line`), mark item
     `cancelled`, order `cancelled` when the last line cancels, restore
     un-diverted picked packages to their source lots, create `awaiting`
     put-back tasks for diverted (direct-pick) packages.
   - Record `transfer_order_id` on the cancel record.
   - Fan-out `allocateForPickingOrder` per distinct promised picking order
     after the tx (like `finishInternalTransferOrder`).
3. Schema vocabulary: `internal_transfer_items.status += 'cancelled'`,
   `internal_transfer_orders.status += 'cancelled'` (comments only; both are
   text columns).
4. Queue/detail/list queries: exclude cancelled items and the `cancelled`
   status where the existing filters enumerate statuses.
5. Admin: `cancelled` status in `/internal-transfer-orders` filter/badge +
   i18n; `/cancel-records` TN cell links the transfer order.
6. Tests in `cancelInvoice.test.ts` (release + re-allocate, order close,
   stock restore, put-back task, finished→ignored).
7. Verify: `pnpm --filter @warehouse/backend test` + `build`; update
   `docs/app-docs/ai/feature-registry.md` cancel-invoice row and the UAT
   tracker entry.
