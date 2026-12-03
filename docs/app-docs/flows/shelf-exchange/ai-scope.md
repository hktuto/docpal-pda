# Shelf Exchange — AI Scope

## Files

| File | Purpose |
|------|---------|
| `apps/pda/pages/shelf-exchange/index.vue` | Main page — step state machine (source shelf → item labels accumulating into a list → target shelf), hardware scan + camera capture + manual entry, batch confirm modal |
| `apps/pda/components/ShelfExchangeConfirmModal.vue` | Confirm dialog — the queued lot list + per-lot qty + total + source → target route |
| `apps/pda/services/types.ts` | `ShelfExchangePreview`, `ShelfExchangeResult`, `ShelfExchangeBatchItem`, `ShelfExchangeBatchResult` DTOs; `FlowStep` += `"shelf-exchange"` |
| `apps/pda/services/warehouse.ts` | `previewShelfExchange()`, `commitShelfExchange()`, `commitShelfExchangeBatch()` interface methods |
| `apps/pda/services/adapters/backendWarehouse.ts` | HTTP implementation of the above |
| `apps/pda/composables/useFlowSteps.ts` | Default flow-step record includes `shelf-exchange: true` |
| `apps/backend/src/db/shelfExchange.ts` | Domain logic — `previewShelfExchange()`, `commitShelfExchange()`, `commitShelfExchangeBatch()` (shared `moveLotInTx` helper) |
| `apps/backend/src/routes/shelfExchange.ts` | Route handlers — `POST /shelf-exchange/preview`, `POST /shelf-exchange`, `POST /shelf-exchange/batch` |
| `apps/backend/src/db/schema/shelfExchange.ts` | `shelf_exchanges` audit table schema |
| `apps/backend/src/db/shelfExchange.test.ts` | Backend tests |
| `apps/admin/pages/flow-config.vue` | `shelf-exchange` in the flow-steps checkbox list |

## Data model

- **`shelf_exchanges`** — one row per confirmed move (audit only).
- **`inventory_lots`** — the qty moves between the source lot (decremented, deleted at zero) and the target lot (find-or-create on the unique-lot index key `part_no + date_code + coo + cow + shelf_code + box_id NULL + org_id + sub_inventory_code`; merged lot keeps the target's `lot_code`).
- **`inventory_transactions`** — two `txnType: "MOVE"` rows per move (`reference_type: "shelf_exchange"`): −qty on the source lot, +qty on the target.

## Batch commit (spec 2026-12-03-shelf-exchange-batch-design.md)

- The page queues every previewed lot into `items` (same `lotId` scanned again merges qty, capped at the lot's available); a shelf scan routes to the target step only when the list is non-empty.
- `commitShelfExchangeBatch` runs the whole list in ONE transaction — all lots locked `ORDER BY id FOR UPDATE` and validated before any write (all-or-nothing; duplicate lotIds summed server-side; same-batch-key source lots merge into one target lot inside the tx). On failure the PDA keeps the list so the offending row can be removed and the batch retried.

## Flow config

`shelf-exchange` is a flow step (`FLOW_STEPS` on the backend, admin flow-config page); disabling it hides the home tile.

## Composables used

- `useWarehouse()` — service layer
- `useToast()` — success/error messages
- `useHardwareScanner()` — hardware scanner input (handler returns `false` on rejection; the composable beeps; disabled while the confirm modal is open)
- `useLabelScan()` + `utils/labelDecode.ts` + `utils/parseOcrScan.ts` — camera capture; item-label parse via `POST /scan/decode` (OCR heuristics local on `matched:false`)
- `useBrandSymbologyScope()` — no brand context on this page, so no symbology whitelist is applied (shelf QRs stay decodable)
- `useVisibleReload()` — reload shelves on mount + visibility regain

## i18n keys

- `meta.shelfExchange` — page title
- `home.menu.shelfExchange.title` — home tile title
- `shelfExchange.*` — page strings (steps, banners, fields, confirm, errors)
- `admin.pages.flowConfig.steps."shelf-exchange"` — admin flow-config checkbox label

## Error codes (snake_case backend errors → i18n keys under `shelfExchange.errors`)

- `shelf_not_found` (404) — source or target shelf code not in `shelves`
- `no_stock_at_location` (409) — no lot on the source shelf matches the label
- `insufficient_available_qty` (409) — matched lot's unallocated qty < label qty
- `same_shelf` (400) — target equals source
