# Shelf Exchange batch moves — implementation plan

Spec: `docs/superpowers/specs/2026-12-03-shelf-exchange-batch-design.md`.

1. **Backend domain** (`apps/backend/src/db/shelfExchange.ts`)
   - Extract the per-lot move out of `commitShelfExchange` into a private
     transaction-scoped helper (lock lot → validate → decrement →
     find-or-create target → audit + 2 ledger rows → totals).
   - Add `commitShelfExchangeBatch`: aggregate duplicate lotIds, validate
     target shelf + every lot before writing, lock `ORDER BY id FOR UPDATE`,
     run the helper per lot, return `{items, totalQty}`.
2. **Backend route** (`src/routes/shelfExchange.ts`): `POST
   /shelf-exchange/batch` — body validation mirroring the single route.
3. **Backend tests** (`src/db/shelfExchange.test.ts`): batch group per spec
   (multi-lot, duplicate aggregation + 409, same-batch-key merge, atomic
   rollback, 400/404/409 edges).
4. **PDA service layer**: `ShelfExchangeBatchItem` / `ShelfExchangeBatchResult`
   in `services/types.ts`; `commitShelfExchangeBatch` in `warehouse.ts` +
   `adapters/backendWarehouse.ts`.
5. **PDA page** (`pages/shelf-exchange/index.vue`): `items` list state,
   append/merge in `previewItem`, per-row ✕, shelf-scan routing by list
   emptiness, batch commit on confirm; success clears list + target.
6. **Confirm modal** (`components/ShelfExchangeConfirmModal.vue`): list-based
   rendering + total qty footer.
7. **i18n**: new `shelfExchange.*` keys in en-US / zh-CN / zh-HK.
8. **Docs**: `docs/backend/api-design.md` batch endpoint; app-docs
   `flows/shelf-exchange/*`; UAT `CR-081.json`.
9. **Verify**: `pnpm --filter @warehouse/backend test`,
   `pnpm --filter @warehouse/pda test`, backend `tsc` build, PDA `nuxt
   prepare`; commit.
