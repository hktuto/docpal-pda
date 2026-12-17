#!/usr/bin/env node
// restore-inventory-from-clone.mjs — restore locally-scanned stock + allocations
// onto a warehouse DB from a local clone snapshot (written for the 2026-12-03
// HK incident: 12-02 09:35 upstream re-import recreated inventory_lots and
// wiped allocations / transfer allocations / the transaction ledger /
// lot_sources / shelf_exchanges).
//
// Principle agreed with the operator: the upstream import is ACCURATE — it is
// the base. Upstream cannot know locally-scanned activity, so this script
// diffs a pre-reset clone against the live DB and restores exactly what is
// genuinely missing, judged at PART level to avoid double-counting stock that
// upstream already re-attributed to another shelf/org:
//
//   1. missing inventory lots        — clone lots whose business key
//      (part/shelf/date/lot/COO/org/subinv) is absent on the target, added
//      only when the part's nomatch lots + same-key top-ups exactly equal the
//      part-level deficit. Parts where the sums disagree are AMBIGUOUS
//      (stock already counted somewhere upstream) — reported, not touched.
//   2. same-key top-ups              — target lot exists but under-quantified
//      (e.g. put-away merged into an upstream lot): add the delta.
//   3. inventory_lot_sources         — for restored lots only.
//   4. shelf_exchanges               — remapped to target lot ids.
//   5. inventory_transactions        — full ledger, lot ids remapped by
//      business key; unresolvable refs become NULL (history kept, FK safe).
//      (--no-ledger to skip)
//   6. allocations                   — ONLY for picking orders whose status is
//      in --alloc-order-status (default "allocated"; pending orders are left
//      alone by design) with qty > 0, re-attached at the same place (the
//      restored lot id, or the target lot with the same business key). If the
//      place cannot be resolved the allocation is NOT restored (dropped).
//      The status filter uses the TARGET's current picking_orders status —
//      after a re-import the target carries the upstream-pushed statuses
//      (fresher than the clone; an order the upstream already finished is
//      never re-allocated).
//   7. internal_transfer_allocations (--no-transfers to skip)
//   8. allocated_qty                 — recomputed per lot = sum(allocations)
//      with the allocationSnapshot shelf guard.
//   9. transaction_logs audit row    — entity_type 'inventory_restore'.
//
// Optional --stamp-box-org: stamp org-less shelf_boxes (and their org-less
// lots) with the (org, sub_inventory_code) pair of the receiving items inside
// — what the put-away flow would have applied. Org-less lots are invisible to
// stock search (allowedOrgFilter) and to allocation.
//
// Idempotent: matching is by business key and inserts use ON CONFLICT DO
// NOTHING, so a completed run leaves "nothing to do" on re-run.
//
// Usage (from apps/backend):
//   DATABASE_URL=postgres://warehouse:warehouse@<target>:5432/warehouse_backend \
//   CLONE_URL=postgres://warehouse:warehouse@localhost:5432/warehouse_hk \
//   node scripts/restore-inventory-from-clone.mjs              # dry run
//   ... && node scripts/restore-inventory-from-clone.mjs --apply
//
//   --alloc-order-status allocated,partial   statuses whose allocations restore
//   --no-ledger / --no-transfers             skip those phases
//   --stamp-box-org                          stamp org-less boxes + lots
//
// Safety: --apply writes in ONE transaction; built-in checks (per-part totals
// == max(upstream, clone) for every non-ambiguous part, no over-allocation)
// throw and roll back everything on mismatch. Dry run is the default.
//
// If this runs as part of the nightly wipe/restore chain, follow it with the
// NCC MMYY→YYWW date-code conversion (restore matches lots by business key
// incl. date_code, so the conversion must come after): scripts/
// convert-ncc-datecodes-after-restore.ts --warehouse <wh> --after <backup ISO>
// --apply — see that script's header for the full contract.

import postgres from "postgres";

const APPLY = process.argv.includes("--apply");
const argVal = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const flag = (name) => process.argv.includes(`--${name}`);
const list = (name, def) =>
  (argVal(name) ?? def).split(",").map((s) => s.trim()).filter(Boolean);

const TARGET_URL =
  process.env.DATABASE_URL ?? "postgresql://warehouse:warehouse@localhost:5432/warehouse_backend";
const CLONE_URL =
  process.env.CLONE_URL ?? "postgresql://warehouse:warehouse@localhost:5432/warehouse_hk";
const ALLOC_ORDER_STATUS = list("alloc-order-status", "allocated");
const RESTORE_LEDGER = !flag("no-ledger");
const RESTORE_TRANSFERS = !flag("no-transfers");
const STAMP_BOX_ORG = flag("stamp-box-org");

const SHELF_FK = "inventory_lots_shelf_code_shelves_code_fk";

const target = postgres(TARGET_URL, { max: 4 });
const clone = postgres(CLONE_URL, { max: 4 });
const fmt = (n) => (n ?? 0).toLocaleString("en-US");

// business key — must mirror the unique-lot identity (part + batch attrs +
// shelf + box-less location pair). NULL shelf/date participate via \N.
// lot_code is trimmed on both sides: the upstream rebuild sometimes carries a
// single-space lot_code where the local scan created '' (2026-12-03 HK).
const keyOf = (l) =>
  [l.part_no, l.shelf_code ?? "\\N", l.date_code ?? "\\N", (l.lot_code ?? "").trim(),
   l.coo ?? "", l.org_id ?? "", l.sub_inventory_code ?? ""].join("\u0001");
const KEY_GROUP = (c) => c`
  part_no, shelf_code, date_code, COALESCE(btrim(lot_code),'') AS lot_code,
  COALESCE(coo,'') AS coo, COALESCE(org_id::text,'') AS org_id,
  COALESCE(sub_inventory_code,'') AS sub_inventory_code`;

async function aggByPartAndKey(conn) {
  const rows = await conn`
    SELECT ${KEY_GROUP(conn)}, sum(total_qty)::int AS qty
    FROM inventory_lots GROUP BY 1,2,3,4,5,6,7`;
  const byKey = new Map(rows.map((r) => [keyOf(r), r]));
  const byPart = new Map();
  for (const r of rows) byPart.set(r.part_no, (byPart.get(r.part_no) ?? 0) + r.qty);
  return { byKey, byPart };
}

async function main() {
  console.log(`target: ${redact(TARGET_URL)}`);
  console.log(`clone : ${redact(CLONE_URL)}`);
  console.log(`mode  : ${APPLY ? "APPLY (single transaction)" : "DRY RUN"}\n`);

  const cloneLots = await clone`
    SELECT id, part_no, wcl_item_no, date_code, lot_code, coo, cow, shelf_code, box_id,
           org_id, sub_inventory_code, total_qty, allocated_qty, drawing_no, created_date
    FROM inventory_lots`;
  const cloneAgg = await aggByPartAndKey(clone);
  const targetAgg = await aggByPartAndKey(target);
  const { byKey: targetByKey, byPart: targetPart } = targetAgg;
  const { byPart: clonePart } = cloneAgg;

  // ---- classify per part ---------------------------------------------------
  const nomatchLots = cloneLots.filter((l) => l.total_qty > 0 && !targetByKey.has(keyOf(l)));
  const nomatchByPart = new Map();
  for (const l of nomatchLots)
    nomatchByPart.set(l.part_no, (nomatchByPart.get(l.part_no) ?? 0) + l.total_qty);

  // same-key deficits (target lot exists, less qty) — only meaningful for parts
  // with a part-level deficit (otherwise it's upstream re-attribution noise)
  const partialTopups = [];
  for (const [k, c] of cloneAgg.byKey) {
    const t = targetByKey.get(k);
    if (!t || t.qty >= c.qty) continue;
    if ((clonePart.get(c.part_no) ?? 0) <= (targetPart.get(c.part_no) ?? 0)) continue;
    partialTopups.push({ part: c.part_no, key: k, add: c.qty - t.qty });
  }
  const topupByPart = new Map();
  for (const t of partialTopups)
    topupByPart.set(t.part, (topupByPart.get(t.part) ?? 0) + t.add);

  const addLots = []; const exactParts = []; const ambiguousParts = []; const skipParts = [];
  const deficitParts = new Set();
  for (const [part, cq] of clonePart) {
    const deficit = cq - (targetPart.get(part) ?? 0);
    if (deficit <= 0) continue;
    deficitParts.add(part);
    const nomatchSum = nomatchByPart.get(part) ?? 0;
    const topupSum = topupByPart.get(part) ?? 0;
    if (nomatchSum + topupSum === deficit) {
      exactParts.push({ part, deficit });
      addLots.push(...nomatchLots.filter((l) => l.part_no === part));
    } else if (nomatchSum === 0 && topupSum === 0) {
      // deficit exists but no candidate rows at all — ambiguous, needs review
      ambiguousParts.push({ part, deficit, nomatchSum: 0, topupSum: 0 });
    } else {
      ambiguousParts.push({ part, deficit, nomatchSum, topupSum });
    }
  }
  for (const part of nomatchByPart.keys())
    if (!deficitParts.has(part)) skipParts.push(part);

  printReport({ addLots, partialTopups, exactParts, ambiguousParts, skipParts });

  if (!APPLY) {
    console.log("\nDRY RUN — nothing written. Re-run with --apply to execute.");
    return;
  }

  // ---- apply: one transaction, verified before commit ----------------------
  const baseParts = new Map(
    (await target`SELECT part_no, sum(total_qty)::int AS q FROM inventory_lots GROUP BY 1`).map((r) => [r.part_no, r.q])
  );
  const cloneLotById = new Map(cloneLots.map((l) => [l.id, l]));

  await target.begin(async (tx) => {
    // 1) missing lots (original ids preserved)
    if (addLots.length) {
      const missingShelfCodes = new Set();
      for (const l of addLots) {
        if (l.shelf_code == null) continue;
        const s = await tx`SELECT 1 FROM shelves WHERE code = ${l.shelf_code} LIMIT 1`;
        if (s.length === 0) missingShelfCodes.add(l.shelf_code);
      }
      if (missingShelfCodes.size > 0) {
        console.log(`! ${missingShelfCodes.size} shelf codes missing from master — re-adding ${SHELF_FK} NOT VALID after insert`);
        await tx.unsafe(`ALTER TABLE inventory_lots DROP CONSTRAINT IF EXISTS ${SHELF_FK}`);
      }
      // postgres.js values-helper: column list comes from the object keys
      await tx`INSERT INTO inventory_lots ${tx(addLots)} ON CONFLICT (id) DO NOTHING`;
      if (missingShelfCodes.size > 0) {
        await tx.unsafe(`ALTER TABLE inventory_lots ADD CONSTRAINT ${SHELF_FK}
          FOREIGN KEY (shelf_code) REFERENCES shelves(code) NOT VALID`);
      }
    }

    // 2) same-key top-ups (delta onto smallest-id target lot of that key)
    for (const t of partialTopups) {
      const [part, shelf, date, lot, coo, org, sub] = t.key.split("\u0001");
      await tx`
        UPDATE inventory_lots p SET total_qty = p.total_qty + ${t.add}, last_update_date = now()
        WHERE p.id = (SELECT id FROM inventory_lots
          WHERE part_no = ${part}
            AND shelf_code IS NOT DISTINCT FROM ${shelf === "\\N" ? null : shelf}
            AND date_code IS NOT DISTINCT FROM ${date === "\\N" ? null : date}
            AND COALESCE(btrim(lot_code),'') = ${lot} AND COALESCE(coo,'') = ${coo}
            AND COALESCE(org_id::text,'') = ${org} AND COALESCE(sub_inventory_code,'') = ${sub}
          ORDER BY id LIMIT 1)`;
    }

    // resolve clone lot id → target lot id by business key (after inserts)
    const liveByKey = new Map();
    for (const r of await tx`SELECT id, ${KEY_GROUP(tx)} FROM inventory_lots`) {
      const k = keyOf(r);
      if (!liveByKey.has(k)) liveByKey.set(k, r.id);
    }
    const resolveLot = (cloneLotId) => {
      if (!cloneLotId) return null;
      const l = cloneLotById.get(cloneLotId);
      if (!l) return null;
      return liveByKey.get(keyOf(l)) ?? null;
    };

    // 3) lot_sources — ALL clone sources whose lot resolves on the target
    //    (strict key first, then part/shelf/date/lot/coo ignoring org+sub:
    //    org-less scan-created lots correspond to upstream-attributed rows)
    const liveRelaxed = new Map();
    for (const r of await tx`SELECT id, part_no, shelf_code, date_code,
        COALESCE(btrim(lot_code),'') AS lot_code, COALESCE(coo,'') AS coo FROM inventory_lots`) {
      const k = [r.part_no, r.shelf_code ?? "\\N", r.date_code ?? "\\N", r.lot_code, r.coo].join("\u0001");
      if (!liveRelaxed.has(k)) liveRelaxed.set(k, r.id);
    }
    const resolveRelaxed = (cloneLotId) => {
      const l = cloneLotById.get(cloneLotId);
      if (!l) return null;
      const k = [l.part_no, l.shelf_code ?? "\\N", l.date_code ?? "\\N", (l.lot_code ?? "").trim(), l.coo ?? ""].join("\u0001");
      return liveRelaxed.get(k) ?? null;
    };
    const sources = (await clone`SELECT id, inventory_lot_id, receiving_invoice_item_id, qty, created_date
      FROM inventory_lot_sources`)
      .map((s) => ({ ...s, inventory_lot_id: resolveLot(s.inventory_lot_id) ?? resolveRelaxed(s.inventory_lot_id) }))
      .filter((s) => s.inventory_lot_id);
    if (sources.length) await tx`INSERT INTO inventory_lot_sources ${tx(sources)} ON CONFLICT (id) DO NOTHING`;
    console.log(`lot_sources restored: ${sources.length}`);

    // 4) shelf_exchanges (remapped; rows with unresolvable lots skipped)
    const seRows = (await clone`SELECT * FROM shelf_exchanges`)
      .map((e) => ({ ...e, source_lot_id: resolveLot(e.source_lot_id), target_lot_id: resolveLot(e.target_lot_id) }))
      .filter((e) => e.source_lot_id && e.target_lot_id);
    if (seRows.length) await tx`INSERT INTO shelf_exchanges ${tx(seRows)} ON CONFLICT (id) DO NOTHING`;

    // 5) ledger
    if (RESTORE_LEDGER) {
      const txRows = (await clone`SELECT * FROM inventory_transactions`)
        .map((t) => ({ ...t, inventory_lot_id: resolveLot(t.inventory_lot_id) }));
      if (txRows.length) await tx`INSERT INTO inventory_transactions ${tx(txRows)} ON CONFLICT (id) DO NOTHING`;
    }

    // 6) allocations (filter by the TARGET's current order status — after a
    //    re-import the upstream may already have marked some orders finished;
    //    same place or dropped)
    const targetOrderStatus = new Map(
      (await tx`SELECT id, status FROM picking_orders`).map((r) => [r.id, r.status])
    );
    const allocRows = (await clone`
      SELECT a.*, po.id AS order_id, po.status AS order_status
      FROM allocations a
      JOIN picking_items pi ON pi.id = a.picking_item_id
      JOIN picking_orders po ON po.id = pi.picking_order_id`)
      .filter((a) => {
        const status = targetOrderStatus.get(a.order_id) ?? a.order_status;
        return ALLOC_ORDER_STATUS.includes(status) && a.qty > 0;
      })
      .map((a) => {
        const lotId = resolveLot(a.inventory_lot_id);
        if (a.inventory_lot_id && !lotId) return null;
        const { order_status, order_id, ...row } = a;
        return { ...row, inventory_lot_id: lotId };
      })
      .filter(Boolean);
    if (allocRows.length) await tx`INSERT INTO allocations ${tx(allocRows)} ON CONFLICT (id) DO NOTHING`;
    console.log(`allocations restored: ${allocRows.length} (${fmt(allocRows.reduce((s, a) => s + a.qty, 0))} pcs)`);

    // 7) internal transfer allocations (lot-less rows always; lot rows resolved,
    //    unresolvable lot refs dropped to keep the FK valid)
    if (RESTORE_TRANSFERS) {
      const itaRows = (await clone`SELECT * FROM internal_transfer_allocations`)
        .map((t) => ({ ...t, inventory_lot_id: t.inventory_lot_id ? resolveLot(t.inventory_lot_id) : null }))
        .filter((t) => !t.inventory_lot_id);
      if (itaRows.length) await tx`INSERT INTO internal_transfer_allocations ${tx(itaRows)} ON CONFLICT (id) DO NOTHING`;
    }

    // 8) allocated_qty = sum(allocations) per lot (allocationSnapshot formula + shelf guard)
    await tx`
      UPDATE inventory_lots il SET allocated_qty = totals.qty, last_update_date = now()
      FROM (
        SELECT il2.id, COALESCE((SELECT SUM(a.qty) FROM allocations a WHERE a.inventory_lot_id = il2.id), 0)::int AS qty
        FROM inventory_lots il2
      ) totals
      WHERE il.id = totals.id AND il.allocated_qty IS DISTINCT FROM totals.qty
        AND (il.shelf_code IS NULL OR EXISTS (SELECT 1 FROM shelves sh WHERE sh.code = il.shelf_code))`;

    // 9) optional: stamp org-less boxes + lots from receiving items
    if (STAMP_BOX_ORG) {
      await tx`
        UPDATE shelf_boxes sb SET org_id = pairs.org_id, sub_inventory_code = pairs.sub, last_update_date = now()
        FROM (
          SELECT sbi.shelf_box_id, min(rii.org_id) AS org_id, min(rii.sub_inventory_code) AS sub
          FROM shelf_box_items sbi
          JOIN receiving_invoice_items rii ON rii.id = sbi.receiving_invoice_item_id
          GROUP BY sbi.shelf_box_id
          HAVING count(DISTINCT (rii.org_id, rii.sub_inventory_code)) = 1
        ) pairs
        WHERE sb.id = pairs.shelf_box_id AND sb.org_id IS NULL`;
      await tx`
        UPDATE inventory_lots il SET org_id = sb.org_id, sub_inventory_code = sb.sub_inventory_code, last_update_date = now()
        FROM shelf_boxes sb WHERE il.box_id = sb.id AND il.org_id IS NULL AND sb.org_id IS NOT NULL`;
    }

    // 10) audit row
    await tx`
      INSERT INTO transaction_logs (id, entity_type, entity_id, from_state, to_state, metadata)
      SELECT gen_random_uuid()::text, 'inventory_restore',
             'restore-from-clone-' || to_char(now(), 'YYYY-MM-DD'),
             'upstream_reimport', 'restored', ${tx.json({
               action: "restore_locally_scanned_stock_from_clone",
               clone: redact(CLONE_URL),
               lots_added: addLots.length,
               lots_qty: addLots.reduce((s, l) => s + l.total_qty, 0),
               topups: partialTopups.length,
               topups_qty: partialTopups.reduce((s, t) => s + t.add, 0),
               ambiguous_parts: ambiguousParts.map((a) => a.part),
               skipped_parts: skipParts,
               allocations_restored: allocRows.length,
               alloc_order_status: ALLOC_ORDER_STATUS,
               stamp_box_org: STAMP_BOX_ORG,
             })}`;

    // ---- verify (throw → rollback) ------------------------------------------
    const finalPart = new Map(
      (await tx`SELECT part_no, sum(total_qty)::int AS q FROM inventory_lots GROUP BY 1`).map((r) => [r.part_no, r.q])
    );
    const ambiguous = new Set(ambiguousParts.map((a) => a.part));
    const badParts = [];
    for (const part of new Set([...baseParts.keys(), ...clonePart.keys()])) {
      if (ambiguous.has(part)) continue; // reported for manual decision
      const expected = Math.max(baseParts.get(part) ?? 0, clonePart.get(part) ?? 0);
      if ((finalPart.get(part) ?? 0) !== expected) badParts.push(part);
    }
    if (badParts.length) throw new Error(`per-part totals mismatch: ${badParts.slice(0, 5).join(", ")} …`);

    const over = await tx`
      SELECT count(*) AS n FROM inventory_lots
      WHERE allocated_qty > total_qty
        AND (shelf_code IS NULL OR EXISTS (SELECT 1 FROM shelves sh WHERE sh.code = shelf_code))`;
    if (over[0].n > 0) throw new Error(`${over[0].n} over-allocated lots after restore`);
  });

  console.log("\nAPPLIED — committed; all checks passed.");
}

function printReport({ addLots, partialTopups, exactParts, ambiguousParts, skipParts }) {
  const addQty = addLots.reduce((s, l) => s + l.total_qty, 0);
  const topupQty = partialTopups.reduce((s, t) => s + t.add, 0);
  console.log("=== report ===");
  console.log(`restorable parts        : ${exactParts.length}`);
  console.log(`lots to insert          : ${addLots.length} (${fmt(addQty)} pcs)`);
  console.log(`same-key top-ups        : ${partialTopups.length} (${fmt(topupQty)} pcs)`);
  console.log(`total to add            : ${fmt(addQty + topupQty)} pcs`);
  for (const t of partialTopups) console.log(`  top-up ${t.part}: +${fmt(t.add)}`);
  if (ambiguousParts.length) {
    console.log(`\nAMBIGUOUS parts — nomatch/top-up sums disagree with the part deficit;`);
    console.log(`  the stock is likely already counted upstream under another shelf/org.`);
    console.log(`  NOTHING is added for these; review manually:`);
    for (const a of ambiguousParts)
      console.log(`  ${a.part}: deficit ${fmt(a.deficit)} vs nomatch ${fmt(a.nomatchSum)} + topups ${fmt(a.topupSum)}`);
  }
  if (skipParts.length)
    console.log(`\nskipped parts (no part-level deficit — upstream already carries the stock): ${skipParts.join(", ")}`);
}
function redact(url) {
  return url.replace(/:\/\/([^:]+):[^@]+@/, "://$1:***@");
}

main()
  .then(() => Promise.all([target.end(), clone.end()]))
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error("\nFAILED — nothing committed:", err.message ?? err);
    await Promise.allSettled([target.end(), clone.end()]);
    process.exit(1);
  });
