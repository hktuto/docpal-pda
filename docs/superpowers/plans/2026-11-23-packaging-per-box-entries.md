# Packaging per-box entries — implementation plan

Spec: `docs/superpowers/specs/2026-11-23-packaging-per-box-entries-design.md`

## Step 1 — schema + flow config

1. `apps/backend/src/db/schema/packaging.ts` (or picking.ts where
   packaging schema lives): add `packaging_box_entries` (unique
   (picking_order_id, box_id), FKs to picking_orders cascade and
   shipping_boxes).
2. `db:generate` → 0081 migration.
3. `src/config.ts`: steps.packaging accepts `boxEntries` boolean
   (default false); follow the existing steps validator shape.

## Step 2 — backend endpoints

1. `src/db/packaging.ts`:
   - `listBoxSizes(db)` — box_size_list ordered by code.
   - Extend the packaging detail to include per-box entries preview:
     boxId, packageCount, suggestedNetWeight (join net_weight_formula by
     part_no, Σ weight × qty / qty), defaultCoo (distinct COO of the
     box's packages).
   - `validateConfirmPayload`: third mode `per-box` with the spec's
     validation; `packaging_box_entries_disabled` when the gate is off.
   - `confirmPackaging`: per-box mode → tx deletes old entries, inserts
     rows, writes packed_weight (Σ gross) + packed_box_count, stamps
     confirm like the other modes.
2. `src/routes/packaging.ts`: `GET /box-sizes`; confirm route passes the
   gate through.

## Step 3 — PDA

1. `services/types.ts` + `backendWarehouse.ts`: box-sizes fetch,
   detail.boxes type, per-box confirm payload.
2. `pages/packaging/[orderId].vue`: mode tab gated on flow config;
   per-box draft cards (size select + 自訂 text field, net/gross
   weight, COO), totals row, payload builder; Chrome-101-safe markup.
3. i18n `packaging.*` keys (en-US / zh-CN / zh-HK).

## Step 4 — verify

1. `pnpm --filter @warehouse/backend build` + backend tests
   (new packaging tests above).
2. `pnpm --filter @warehouse/pda test` + `nuxt prepare`.
3. Manual: dev backend on warehouse_hk clone — turn the gate on via
   `PUT /admin/flow-config` on a test order, walk the three modes,
   confirm, check entries + totals in DB.

## Step 5 — commit + docs

- Commit; update `docs/backend/api-design.md`, `schema-tables.md`,
  `docs/app-docs/flows/packaging/*`, dev-guide-zh packaging, UAT
  `functions.json` if a user-facing function is added.
