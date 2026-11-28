# HK clean-DB API test runbook (warehouse_hk clone)

Date: 2026-11-27. Purpose: after the 192.168.3.99 prod DB clean + upstream re-connection,
verify at **API level** that the full allocation → picking → pack → packaging → put-away
chain works on the cleaned data before manual UAT on the PDA/admin.

- DB under test: local clone `warehouse_hk` (docker `docpal-pda-db-1`, port 5432).
- Backup: `backup/receiving-keep/` (restore.sql + CSV dumps + clean-db.sql).
- **Stop-on-first-finding rule**: any non-2xx that shouldn't be, or a response that
  contradicts a pass criterion → STOP the run and report (endpoint, request, response).
  Do not fix bugs or work around them during the run.
- Every run's transcript goes to `backup/receiving-keep/api-test-log-<date>.md`.

## 0. Setup

```bash
# backend on :3002 pointing at the clone (NO db:seed — it would wipe the clone)
pnpm dev:backend          # from the repo root, OR
pnpm dev                  # from apps/backend
# config comes from apps/backend/.env (DATABASE_URL=…warehouse_hk, DOCPAL_URL=uat.docpal.weltronics.com)
# NOTE: the entry is src/server.ts (tsx watch src/server.ts). Never start src/index.ts
# directly — it only builds the Hono app, never listens, and hangs silently.
# Verify: curl http://localhost:3002/health → {"ok":true,"db":"ok"}
```

- Login: `POST http://localhost:3002/auth/login` `{username, password}` → JWT.
  Use the bearer token on every subsequent call (mutation actor comes from the token).
- Test account: **provided by Sean per run** (DocPal-delegated login). Credentials are
  shared in the Cindy conversation only — never written into this file or any log.

## 1. Test data map (which order feeds which)

| # | Order | Fed by | Location | Expected source |
|---|---|---|---|---|
| T1 | picking `ME2611-0324` (12 items, 32,000 qty) | receiving `BATCH-2026-11-27-001206` (in_hand, received 240,000, not put away) | org 2 / STORE1 | all 12 lines `MMC/TH11-3S224FT` ← dock only (part has zero shelf stock) → 100% allocated from the receiving order |

> Changed 2026-11-28: the original plan fed T1 from `BATCH-2026-11-19-001112` (GZHK1),
> but that order arrived already put-away via upstream sync (`put_away_qty == received_qty`,
> no dock left, no `inventory_lot_sources` rows). See `backup/receiving-keep/api-test-log-2026-11-28.md`.
> Note: org-2 demand can only consume dock rows with `receiving_invoice_items.org_id = 2`
> (no share group covers org 2/143), so the only usable org-2 dock part is
> `MMC/TH11-3S224FT` (240,000).
| T2 | picking `HK2611-0025` + internal transfer `23669747` (143/STORE1 → org 2) | line 19 sources the transfer; other 5 lines have no receiving input | org 2 / STORE1 | 5 lines ← shelf (org-2 STORE1) + 1 line ← transfer promise (143/STORE1) |
| T3 | picking `HK2612-0106` (6 items, converted to org 140 / tn) | — | org 140, stock from org-2 STORE1 via `pickingFromSubinventoryOrgs` mapping | all 6 lines ← shelf; matches `MCI` internal label rule → picking-finish print prompt + label-mode pack |
| T7 | put-away: receiving `BATCH-2026-11-27-001208` (in_hand, 5 items / 2,077 qty) | itself | items org **143** / STORE1 (upstream data) | put-away converts received stock → shelf lots |

Sequencing cautions:
- Run allocation tests (T1/T2) **before** any put-away — put-away converts dock stock
  into shelf lots and starves the dock allocation.
- **Never** put away `BATCH-2026-11-27-001206` — it feeds the T1 dock test.
  (`BATCH-2026-11-19-001112` is already fully put away by upstream sync — not usable as dock source.)
- Org-2 picking demand can only use dock rows with `receiving_invoice_items.org_id = 2`
  (`sub_inventory_share_members` has no org 2/143 share group).

## 2. Test steps

### T1 — picking fully allocated from receiving (dock)
1. `GET /receiving-orders` — confirm `BATCH-2026-11-19-001112` is the GZHK1 dock source.
2. `POST /admin/picking-orders/:id/reallocate` (order `ME2611-0324`).
   **Pass**: `allocation` covers 100% of all 12 items; status → `allocated`;
   sources reference the receiving order.

### T2 — internal transfer promise → picking (mixed shelf + transfer)
1. `POST /admin/internal-transfer-orders/:id/reallocate` (transfer `23669747`).
   **Pass**: `allocation_status=allocated`, reservation in 143/STORE1.
2. **Manual transfer promise** (the old `PUT .../picking-order` delegated-assignment
   endpoint no longer exists — the current design links via per-item promises):
   1. `GET /admin/internal-transfer-orders/:id/items/:itemId/pickable-orders`
      (`:itemId` = the transfer item `01M5EP44ADTB3WG1ZHQQ32PCEX`) → candidates;
   2. `POST /admin/internal-transfer-orders/:id/items/:itemId/promise`
      body `{"pickingItemId":"01M4SMCM0YR7NXKAAH51PW0GA2","qty":6000}`
      (HK2611-0025 line 19).
      **Pass**: promise row persisted (manual allocations row on the picking item),
      409s listed in the route docs (order_not_open / lock_held / over_promise).
3. `POST /admin/picking-orders/:id/reallocate` (`HK2611-0025`).
   **Pass**: 5 items from shelf + line 19 (6,000 `KOA+RK73H2ARTTD 2000F`) via the
   transfer promise, NOT from shelf.
4. Sanity: `GET /admin/part-availability?partNo=KOA+RK73H2ARTTD 2000F` — reservation
   not double-counted.

### T3 — label printing / small label
1. Confirm `HK2612-0106` matches the MCI rule (org_id=140 AND type=tn).
2. `GET /picking-orders/:id` — label-mode / print-prompt payload present.
3. `GET /pack-orders/:id` — `labelMode: true`, `cartonRule` resolved.
4. Actual print needs `PRINT_API_BASE_URL` + template `aaa` on the print service;
   if the service lacks the template (Run 4: HTTP 502 `print service: template not
   found`) → SKIP the print steps, note the observation, continue T6/T7.

### T4 — PDA pick scans (API)
1. `POST /picking-orders/:id/work-lock` per order.
2. `POST /picking-orders/:id/scan` per item: `HK2612-0106` (shelf FIFO),
   `ME2611-0324` (dock-guided), `HK2611-0025` (5 shelf + guided transfer-promise line).
   **Pass**: `picked_qty` reaches allocation qty per item.
3. `POST /picking-orders/:id/finish` → `picking_finished`;
   `HK2612-0106` shows the picking-finish print prompt.

### T5 — pack into boxes
1. `POST /pack-orders/:id/scan` per order (create box + credit packages).
2. `HK2612-0106` label-mode: scan printed inner labels; one negative test with a
   wrong/duplicate label → **Pass**: `label_verified=true`, hard-compare rejects bad label.
   (Untestable until an item-type label rule exists — the only rule, MCI, is
   `label_type=carton`; wrong/duplicate negatives still apply.)
3. **Pass**: `rescanned_qty >= qty AND shipping_box_id IS NOT NULL` per package;
   carton-label print from the pack page (skippable when the print service lacks
   the template — record the 502 as an observation).

### T6 — packaging
1. `GET /packaging-orders` queue shows the packed orders; complete packaging per order
   via `POST /packaging-orders/:id/confirm` (`{"mode":"box","weight":…,"boxCount":…}`).
   **Pass**: queue empties, `packaged_at` set (verified Run 5).

### T7 — put-away
1. Task queue: `GET /put-away-tasks`. Since the 2026-11-28 fix (`reconcilePutAwayTasks`,
   apps/backend/src/db/putawaytasks.ts — upstream-synced arrivals bypass
   confirmReceivingArrival, so their tasks are back-filled idempotently on every list
   read), in_hand orders automatically appear here. A second read must be a no-op.
2. Put away an in_hand order (e.g. `BATCH-2026-11-27-001208`; items org **143**/STORE1
   — upstream data, not org 2) via shelf-direct scans to a real shelf.
   **Pass**: task completes, order → `clear`, `inventory_lots` + PUT_AWAY ledger rows
   created, stock visible via `GET /stock-search`, task gone from `?status=pending`.
   Notes: the unfiltered list also shows completed tasks (no default filter — known
   behaviour); scan responses echo `shelfCode: null` for shelf-direct commits (cosmetic).

## 3. Reset / re-run (redo everything from scratch)

**Option A — local baseline dump (preferred, no remote needed).**
`backup/receiving-keep/hk-clone-baseline.dump` is a full pg_dump of `warehouse_hk`
taken 2026-11-28 in the clean post-clone state (test edits as of that morning).
**Always re-run §4 after restoring** — the edit SQL is idempotent and cheap; it also
repairs ME2611-0324 to the current T1 config (org 2 / STORE1 / `MMC/TH11-3S224FT`)
regardless of what the dump carries.

```bash
docker exec -e PGPASSWORD=warehouse docpal-pda-db-1 psql -h localhost -U warehouse -d postgres -c \
  "select pg_terminate_backend(pid) from pg_stat_activity where datname='warehouse_hk';" -o /dev/null
docker exec -e PGPASSWORD=warehouse docpal-pda-db-1 psql -h localhost -U warehouse -d postgres -c "DROP DATABASE warehouse_hk;"
docker exec -e PGPASSWORD=warehouse docpal-pda-db-1 psql -h localhost -U warehouse -d postgres -c "CREATE DATABASE warehouse_hk OWNER warehouse;"
docker exec -i -e PGPASSWORD=warehouse docpal-pda-db-1 pg_restore -h localhost -U warehouse -d warehouse_hk \
  --no-owner --no-privileges --disable-triggers < backup/receiving-keep/hk-clone-baseline.dump
# expect exactly 2 ignored errors (the pre-existing dirty FKs, recreated as NOT VALID inside the dump)
# verify: 14 receiving orders / 40 invoices / 180 items; ME2611-0324 all 12 lines on dock parts
```

If the test edits were NOT in the dump (e.g. after a newer re-clone), run §4 after restoring.

**Option B — re-clone from prod** (use when prod data changed and the baseline is stale).
Prod keeps the 14 kept orders and their received stock; tests never touch prod. Steps:

```bash
# 1. drop + recreate the clone db
docker exec -e PGPASSWORD=warehouse docpal-pda-db-1 psql -h localhost -U warehouse -d postgres -c \
  "select pg_terminate_backend(pid) from pg_stat_activity where datname='warehouse_hk';" -o /dev/null
docker exec -e PGPASSWORD=warehouse docpal-pda-db-1 psql -h localhost -U warehouse -d postgres -c "DROP DATABASE warehouse_hk;"
docker exec -e PGPASSWORD=warehouse docpal-pda-db-1 psql -h localhost -U warehouse -d postgres -c "CREATE DATABASE warehouse_hk OWNER warehouse;"

# 2. dump prod (192.168.3.99, warehouse/warehouse) and restore
docker exec -e PGPASSWORD=warehouse docpal-pda-db-1 pg_dump -h 192.168.3.99 -U warehouse -d warehouse_backend \
  --no-owner --no-privileges -Fc -f /tmp/hk_clone.dump
docker exec -e PGPASSWORD=warehouse docpal-pda-db-1 pg_restore -h localhost -U warehouse -d warehouse_hk \
  --no-owner --no-privileges --disable-triggers /tmp/hk_clone.dump
# expect exactly 2 ignored errors (pre-existing dirty FKs on prod):
#   inventory_lots.shelf_code→shelves, receiving_invoices.supplier_code→suppliers
# recreate them as NOT VALID:
docker exec -e PGPASSWORD=warehouse docpal-pda-db-1 psql -h localhost -U warehouse -d warehouse_hk -c "
  ALTER TABLE public.inventory_lots ADD CONSTRAINT inventory_lots_shelf_code_shelves_code_fk
    FOREIGN KEY (shelf_code) REFERENCES public.shelves(code) NOT VALID;
  ALTER TABLE public.receiving_invoices ADD CONSTRAINT receiving_invoices_supplier_code_suppliers_code_fk
    FOREIGN KEY (supplier_code) REFERENCES public.suppliers(code) NOT VALID;"
# expect: 14 receiving orders / 40 invoices / 180 items / ~4-8k picking orders (post-sync state)

# 3. re-apply the test edits (see §4)

# 4. restart the backend (step 0) and re-run §2 from the top
```

Fallback (prod unreachable): restore into prod copy or apply `backup/receiving-keep/restore.sql`
onto a clean DB with `session_replication_role=replica` — but the re-clone path is preferred.

## 4. Test-order edits (re-apply after every re-clone)

```sql
-- T1: ME2611-0324 — org 2/STORE1, all lines on the pure-dock part (no shelf stock anywhere)
UPDATE picking_orders SET org_id=2, sub_inventory_code='STORE1', last_update_date=now()
WHERE order_no='ME2611-0324';
UPDATE picking_items pi SET part_no='MMC/TH11-3S224FT', last_update_date=now()
FROM picking_orders p WHERE pi.picking_order_id=p.id AND p.order_no='ME2611-0324';

-- T2: HK2611-0025 line 19 → transfer part (exists ONLY in 143/STORE1 → forces promise)
UPDATE picking_items pi SET part_no='KOA+RK73H2ARTTD 2000F', qty=6000, last_update_date=now()
FROM picking_orders p
WHERE pi.picking_order_id=p.id AND p.order_no='HK2611-0025' AND pi.line_number='19';

-- T2: matching transfer 23669747 item part
UPDATE internal_transfer_items SET part_no='KOA+RK73H2ARTTD 2000F', last_update_date=now()
WHERE transfer_order_id='01M5EP44A9ACFNKB3DSDPHN241';

-- T3: HK2612-0106 → org 140 + tn (matches the MCI internal label rule)
UPDATE picking_orders SET org_id=140, picking_order_type='tn', last_update_date=now()
WHERE order_no='HK2612-0106';
-- T3: stamp items as transfer-from STORE1 — resolveDemandLocation reads the
-- item-level additional_data.from_subinventory, NOT the order's pair; without it
-- the demand stays at 140/STORE1 where no stock exists (found in Run 3)
UPDATE picking_items pi SET additional_data = jsonb_set(coalesce(pi.additional_data,'{}'::jsonb), '{from_subinventory}', '"STORE1"'), last_update_date=now()
FROM picking_orders p WHERE pi.picking_order_id=p.id AND p.order_no='HK2612-0106';
```

Verify after edits:
```sql
select p.org_id, p.sub_inventory_code, count(*) filter (where pi.part_no='MMC/TH11-3S224FT') dock_lines
from picking_orders p join picking_items pi on pi.picking_order_id=p.id
where p.order_no='ME2611-0324' group by 1,2;  -- expect 2 | STORE1 | 12
select org_id, picking_order_type from picking_orders where order_no='HK2612-0106';                -- 140 | tn
```
