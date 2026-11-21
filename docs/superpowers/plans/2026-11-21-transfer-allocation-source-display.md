# Internal-transfer allocation source — display + scan gating (plan)

Date: 2026-11-21
Spec: `docs/superpowers/specs/2026-11-21-transfer-allocation-source-display-design.md`

## Backend (`apps/backend`)

1. `src/db/picking.ts` — `getPickingOrderDetail`: select
   `a.internal_transfer_item_id`, join `internal_transfer_items` →
   `internal_transfer_orders`, map `transfer: { orderId, orderNo, status } | null`.
2. `src/db/picking.ts` — scan paths: extend `AllocationRow` with
   `internalTransferItemId`; new `throwTransferSourcePending` helper
   (structured 409 naming the transfer order); `consumeAllocationSource`
   transfer branch; `scanPickingOrderReel` FIFO skips transfer promises and
   throws the named 409 only when real sources can't cover the scan.
3. `src/db/internalTransferPicking.ts` — `finishInternalTransferOrder`: delete
   manual picking pins on the transfer's items (+ RESERVE-release ledger rows)
   before the post-finish re-allocation.
4. Tests: detail payload exposes `transfer`; reel scan skips a promise and
   consumes the lot; promise-only part → 409 `transfer_source_pending`
   (reel + item-bound); finish clears manual pins with ledger reversal and the
   re-allocation rebuilds from the materialized lot.

## Admin (`apps/admin` + `layers/i18n`)

5. `utils/flowApi.ts`: allocation row type gains `transfer`.
6. `components/allocations/Dot.vue`: `transfer` source (purple).
   `components/allocations/TransferAllocationRow.vue` (new, mirrors
   `ReceivingAllocationRow`). `AllocationDetail.vue`: transfer block (order no
   link + status). `OrderDetailView.vue`: `allocationSource()` /
   `allocationGroupKey()` transfer branches, flat + grouped cell conditions.
7. i18n: `admin.pages.pickingOrders.allocTransfer`,
   `admin.pages.allocationTip.transferOrder` / `transferStatus` (en/zh-CN/zh-HK).

## PDA (`apps/pda`)

8. `services/types.ts` `PickingAllocation.transfer`.
9. `PickingUnifiedItems.vue` / `PickingItemsSection.vue`: merge transfer rows
   per transfer order; render "Internal transfer <order_no>".
   `utils/pickingUnifiedItems.ts` chip → `IT <orderNo>`.
10. `composables/errorMessage.ts`: translate structured `ApiError` snake_case
    codes via `errors.*`; add `errors.transfer_source_pending` to the locales.

## Docs / UAT

11. Spec + plan (this file), BUG-060, `ai-scope.md` updates for picking +
    internal-transfer flows; regenerate `UAT-Test-Tracking.xlsx`.

## Verification

- Backend test suite (595 pass) + `tsc` build clean.
- PDA vitest (464 pass) + `nuxt prepare` both apps.
- Manual: confirm a transfer → Re-allocate a picking order so it promises the
  transfer item → admin tooltip + PDA planned show "Internal transfer
  <order_no>"; reel-scan the part → localized "finish the transfer first";
  finish the transfer → promise swapped to a dock lot → pick succeeds.
