import { newId } from "./id.js";
import { HTTPException } from "hono/http-exception";
import { inArray, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { queryAll, queryGet, queryRun, type DbOrTx } from "./query.js";
import { partsMasterByWcl } from "./partsMaster.js";
import { transactionLogs, inventoryTransactions, receivingScanLabels } from "./schema/index.js";
import { now } from "./now.js";
import { emitEvent } from "./events.js";
import { normalizePartNo, parseQrRaw } from "../decode/codecs.js";
import { listDateCodePeriods } from "./dateCodePeriods.js";
import { lookupPartKeyCandidates } from "./partIdentity.js";
import { resolveScanException } from "./scanPartExceptions.js";
import { missingRequiredFields, requiredFieldsConflict, requiredFieldsForBrands } from "./requiredFields.js";
import { isDrawnoTableMissing, lookupPartsByDrawingNo } from "./partDrawno.js";
import { createPutAwayTaskTx } from "./putawaytasks.js";
import { isStepEnabled, putAwayConfig, receivingSubInventoryRules, dateCodeFormat, type SubInventoryRuleGroup } from "../config.js";
import { logTransition } from "./picking.js";

// ---------------------------------------------------------------------------
// Receiving flow mutations (concepts 4-5 in docs/backend/concepts.md).
// ---------------------------------------------------------------------------

export interface ConfirmArrivalResult {
  id: string;
  batchNo: string;
  status: string;
  arrivedAt: Date | null;
  arrivedBy: string | null;
  /** Items whose line_qty is NULL — received_qty left at 0, manual confirm needed. */
  needsAttentionItems: number;
}

/**
 * First-match-wins lookup of the configured confirm-arrival sub-inventory
 * rule groups (flow config receivingSubInventoryRules; spec
 * 2026-09-02-receiving-subinventory-rules-design.md). An item enters the
 * first group whose orgIds contains its org_id; the group's patterns are
 * tried in order (glob poNoPattern — "*" matches any run of characters,
 * everything else is literal; NULL po_no is matched as ""), falling back to
 * the group's default. null = no group/pattern matched and no default → the
 * item's sub_inventory_code is left unchanged.
 */
export function matchSubInventoryRule(
  orgId: number,
  poNo: string | null,
  groups: SubInventoryRuleGroup[]
): string | null {
  const po = poNo ?? "";
  for (const group of groups) {
    if (!group.orgIds.includes(orgId)) continue;
    for (const p of group.patterns) {
      if (poNoGlobTest(p.poNoPattern, po)) return p.subInventoryCode;
    }
    return group.default;
  }
  return null;
}

/** Glob match: "*" matches any run (including empty); every other character
 *  is literal. Full-string, case-sensitive (same semantics as the old
 *  startsWith prefix rule). */
export function poNoGlobTest(pattern: string, poNo: string): boolean {
  const source = pattern.split("*").map(escapeRegExp).join(".*");
  return new RegExp(`^${source}$`).test(poNo);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Confirm a pending or provisionally-received receiving order as in-hand:
 *   - order: status → in_hand, arrived_at / arrived_by stamped
 *   - items: full receipt (received_qty = line_qty) + date-code fallback from
 *     the order (concept 4); for provisional orders this completes the
 *     remaining receipt on top of any scanned partials. An item with NULL
 *     line_qty (upstream omitted the expected qty) keeps its received_qty and
 *     is counted as needsAttentionItems in the response. Items are also
 *     re-stamped with sub_inventory_code per the configured
 *     receivingSubInventoryRules (org_id + po_no glob pattern) — upstream often
 *     omits it and allocation matches on the (org_id, sub_inventory_code) pair.
 *   - ledger: RECEIVE_TO_DOCK (qty_type 'dock') row per item for the applied
 *     delta, plus a transaction_logs state transition
 * The caller schedules the allocation recompute after commit (concept 5) —
 * allocation is best-effort and must never roll back a confirmed arrival.
 */
export async function confirmReceivingArrival(
  db: AppDb,
  orderId: string,
  actorId: string
): Promise<ConfirmArrivalResult> {
  return db.transaction(async (tx) => {
    const ro = await queryGet<{ id: string; batchNo: string; status: string; dateCode: string | null }>(
      tx,
      sql`SELECT id, batch_no AS "batchNo", status, date_code AS "dateCode" FROM receiving_orders WHERE id = ${orderId}`
    );
    if (!ro) throw new HTTPException(404, { message: "receiving_order_not_found" });
    if (ro.status !== "pending" && ro.status !== "provisional_received") {
      throw new HTTPException(409, { message: `cannot_confirm_arrival_from_${ro.status}` });
    }
    const actor = await queryGet<{ id: string }>(tx, sql`SELECT id FROM users WHERE id = ${actorId}`);
    if (!actor) throw new HTTPException(400, { message: "actor_not_found" });

    const items = await queryAll<{
      id: string;
      lineQty: number | null;
      receivedQty: number;
      partNo: string;
      ctnNo: string | null;
      dateCode: string | null;
      lotCode: string | null;
      coo: string | null;
      cow: string | null;
      orgId: number;
      poNo: string | null;
    }>(
      tx,
      sql`SELECT rii.id, rii.line_qty AS "lineQty", rii.received_qty AS "receivedQty",
                 rii.part_no AS "partNo", rii.ctn_no AS "ctnNo",
                 rii.date_code AS "dateCode", rii.lot_code AS "lotCode",
                 rii.coo, rii.cow,
                 rii.org_id AS "orgId", rii.po_no AS "poNo"
          FROM receiving_invoice_items rii
          JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          WHERE ri.receiving_order_id = ${orderId}`
    );

    const at = now();
    await queryRun(
      tx,
      sql`UPDATE receiving_orders
          SET status = 'in_hand', arrived_at = ${at}, arrived_by = ${actorId}, last_update_date = ${at}
          WHERE id = ${orderId}`
    );
    // Full receipt + date-code fallback from the order for lines without one.
    // NULL line_qty (no upstream expected qty) keeps its received_qty.
    await queryRun(
      tx,
      sql`UPDATE receiving_invoice_items rii
          SET received_qty = CASE WHEN rii.line_qty IS NULL THEN rii.received_qty ELSE rii.line_qty END,
              date_code = COALESCE(rii.date_code, ${ro.dateCode})
          FROM receiving_invoices ri
          WHERE rii.receiving_invoice_id = ri.id AND ri.receiving_order_id = ${orderId}`
    );

    // Sub-inventory defaulting (flow config receivingSubInventoryRules):
    // upstream often omits the item location pair, and allocation matches on
    // it — stamp sub_inventory_code per the configured rules before the
    // caller schedules the allocation recompute. Recomputes every item of
    // the order that a rule matches (rule output overwrites upstream values);
    // items matched by no rule keep their value. org_id is never rewritten.
    // A rule output whose (org_id, code) pair is missing from org_info would
    // violate the composite FK and 500 the whole confirm — skip it instead
    // and leave the item's sub_inventory_code unchanged (bad config must not
    // block arrivals; fix the rule or add the org_info row).
    const subInvRules = receivingSubInventoryRules();
    if (subInvRules.length > 0) {
      const stamps = new Map<string, { code: string; ids: string[] }>();
      for (const it of items) {
        const code = matchSubInventoryRule(it.orgId, it.poNo, subInvRules);
        if (code === null) continue;
        const key = `${it.orgId}|${code}`;
        const entry = stamps.get(key);
        if (entry) entry.ids.push(it.id);
        else stamps.set(key, { code, ids: [it.id] });
      }
      if (stamps.size > 0) {
        const orgIds = [...new Set(items.map((it) => it.orgId))];
        const validPairs = new Set(
          (
            await queryAll<{ orgId: number; code: string }>(
              tx,
              sql`SELECT org_id AS "orgId", secondary_inventory_name AS "code" FROM org_info
                  WHERE ${inArray(sql`org_id`, orgIds)}`
            )
          ).map((r) => `${r.orgId}|${r.code}`)
        );
        for (const [key, { code, ids }] of stamps) {
          if (!validPairs.has(key)) {
            console.error(`confirm-arrival: skipping sub-inventory stamp ${key} — no org_info row (check receivingSubInventoryRules)`);
            continue;
          }
          await queryRun(
            tx,
            sql`UPDATE receiving_invoice_items SET sub_inventory_code = ${code} WHERE ${inArray(sql`id`, ids)}`
          );
        }
      }
    }

    const needsAttentionItems = items.filter((it) => it.lineQty === null).length;
    const txnRows = items
      .filter((it) => it.lineQty !== null)
      .map((it) => ({ it, delta: it.lineQty! - it.receivedQty }))
      .filter(({ delta }) => delta !== 0)
      .map(({ it, delta }) => ({
        id: newId(),
        inventoryLotId: null,
        partNo: it.partNo,
        shelfCode: null,
        boxId: it.ctnNo,
        txnType: "RECEIVE_TO_DOCK",
        qtyType: "dock",
        qtyDelta: delta,
        dateCode: it.dateCode ?? ro.dateCode,
        lotCode: it.lotCode,
        coo: it.coo,
        cow: it.cow,
        referenceType: "receiving_order",
        referenceId: orderId,
        receivingInvoiceItemId: it.id,
        actorId,
        txnReason: "confirm arrival",
        txnAt: at,
      }));
    if (txnRows.length > 0) {
      await tx.insert(inventoryTransactions).values(txnRows);
    }
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_order",
      entityId: orderId,
      fromState: ro.status,
      toState: "in_hand",
      actorId,
      createdDate: at,
    });

    // Auto-create the put-away task in the same tx when the warehouse runs
    // task-based put-away (FLOW_CONFIG steps.put-away.autoCreateTasks).
    if (isStepEnabled("put-away") && putAwayConfig().autoCreateTasks) {
      await createPutAwayTaskTx(tx, { receivingOrderId: orderId, actorId });
    }

    return { id: ro.id, batchNo: ro.batchNo, status: "in_hand", arrivedAt: at, arrivedBy: actorId, needsAttentionItems };
  });
}

// ---------------------------------------------------------------------------
// Scan-based partial receipt (plan decision 1).
// ---------------------------------------------------------------------------

export interface ScanReceivingOrderInput {
  actorId: string;
  raw?: string | null;
  partNo?: string | null;
  qty?: number | null;
  dateCode?: string | null;
  lotCode?: string | null;
  coo?: string | null;
  cow?: string | null;
  ctnNo?: string | null;
  serialNo?: string | null;
}

export interface ScanMatchCandidate {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  lineQty: number | null;
  receivedQty: number;
}

export interface ScanReceivingResult extends ScanMatchCandidate {
  ctnNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  serialNo: string | null;
}

interface ScanItemRow extends ScanReceivingResult {
  partWclItemNo: string | null;
  /** parts-master brand (brand_config key for required_fields). */
  partBrand: string | null;
}

/** 409 with a JSON body ({message, candidates} or {message, drawingNo}) —
 *  supersedes old scan-candidates. */
function matchConflict(body: { message: "no_match" | "multiple_matches" | "drawno_not_found"; candidates?: ScanMatchCandidate[]; drawingNo?: string }): HTTPException {
  return new HTTPException(409, {
    res: new Response(JSON.stringify(body), {
      status: 409,
      headers: { "Content-Type": "application/json" },
    }),
  });
}

function toCandidate(it: ScanItemRow): ScanMatchCandidate {
  return { id: it.id, partNo: it.partNo, wclItemNo: it.wclItemNo, lineQty: it.lineQty, receivedQty: it.receivedQty };
}

/**
 * Apply one scanned receipt to an order:
 *   - parse `raw` through the order's supplier QR template (when one exists);
 *     explicit body fields override parsed ones
 *   - match the effective part number against the order's invoice items by
 *     part_no / wcl_item_no (uppercase, whitespace-collapsed)
 *   - single match: received_qty += qty (guarded at the remaining qty), order
 *     pending → provisional_received + transition log, and a RECEIVE_TO_DOCK
 *     (qty_type 'dock') ledger row with the batch snapshot
 *   - label dedup: a receiving_scan_labels row (raw + serial) is inserted in
 *     the same tx; a repeat of the same full raw QR string on this order is
 *     rejected with 409 label_already_scanned (pre-check, before the qty
 *     guard so a double-scan reports the dedup error, not "qty exceeds
 *     remaining"). Manual scans without a raw fall back to the part-scoped
 *     serial. Scans carrying neither raw nor serial skip dedup (no row).
 *   - zero / multiple matches: 409 with the candidate list for the review dialog
 * The caller schedules the allocation recompute after commit — background, never roll back.
 */
export async function scanReceivingOrder(
  db: AppDb,
  orderId: string,
  input: ScanReceivingOrderInput
): Promise<ScanReceivingResult> {
  return db.transaction(async (tx) => {
    const ro = await queryGet<{
      id: string;
      status: string;
      dateCode: string | null;
      qrTemplate: string | null;
      qtyEncoding: string | null;
      dateCodeEncoding: string | null;
      brands: string[] | null;
    }>(
      tx,
      sql`SELECT ro.id, ro.status, ro.date_code AS "dateCode",
                 COALESCE(pp.qr_template, sp.qr_template) AS "qrTemplate",
                 COALESCE(pp.qty_encoding, sp.qty_encoding) AS "qtyEncoding",
                 COALESCE(pp.date_code_encoding, sp.date_code_encoding) AS "dateCodeEncoding",
                 sp.brands
          FROM receiving_orders ro
          LEFT JOIN suppliers s ON s.code = ro.supplier_code
          LEFT JOIN supplier_profiles sp ON sp.supplier_code = s.code
          LEFT JOIN qr_code_profiles pp ON pp.id = sp.qr_profile_id
          WHERE ro.id = ${orderId}`
    );
    if (!ro) throw new HTTPException(404, { message: "receiving_order_not_found" });
    if (ro.status !== "pending" && ro.status !== "provisional_received") {
      throw new HTTPException(409, { message: `cannot_scan_in_status_${ro.status}` });
    }
    const actor = await queryGet<{ id: string }>(tx, sql`SELECT id FROM users WHERE id = ${input.actorId}`);
    if (!actor) throw new HTTPException(400, { message: "actor_not_found" });

    // Server-side parse (QR template only); explicit body fields win.
    // Candidate templates in decode-priority order (spec 2026-12-02): the
    // supplier's own qr_template (its qr_profile_id pin COALESCEs over it),
    // then the active brand-level qr_code_profiles of the supplier's covered
    // brands — suppliers whose legacy QR columns were cleared in the 2026-12
    // cleanup rely on that fallback. The KOA month-counter decode needs the
    // counter-period rows (rolling 10→99 cycles) from the DB.
    const raw = input.raw?.trim() || null;
    let parsed: ReturnType<typeof parseQrRaw> = {};
    let parsedBrands: string[] | null = null;
    if (raw) {
      const candidates: { qrTemplate: string | null; qtyEncoding: string | null; dateCodeEncoding: string | null; brands: string[] | null }[] = [];
      if (ro.qrTemplate) {
        candidates.push({ qrTemplate: ro.qrTemplate, qtyEncoding: ro.qtyEncoding, dateCodeEncoding: ro.dateCodeEncoding, brands: ro.brands });
      }
      if (ro.brands?.length) {
        const brandCandidates = await queryAll<{
          qrTemplate: string;
          qtyEncoding: string | null;
          dateCodeEncoding: string | null;
          brands: string[] | null;
        }>(
          tx,
          sql`SELECT p.qr_template AS "qrTemplate", p.qty_encoding AS "qtyEncoding",
                     p.date_code_encoding AS "dateCodeEncoding", ARRAY[bc.brand] AS brands
              FROM qr_code_profiles p
              JOIN brand_config bc ON bc.id = p.brand_config_id
              WHERE p.active AND bc.brand IN (${sql.join(ro.brands.map((b) => sql`${b}`), sql`, `)})
              ORDER BY p.priority, p.name`
        );
        candidates.push(...brandCandidates);
      }
      const dateCodePeriods =
        candidates.some((c) => c.dateCodeEncoding === "koa_month_counter") ? await listDateCodePeriods(tx) : undefined;
      for (const candidate of candidates) {
        parsed = parseQrRaw(raw, candidate.qrTemplate, candidate.qtyEncoding, candidate.dateCodeEncoding, dateCodePeriods, dateCodeFormat(), candidate.brands);
        if (parsed.partNo) {
          // The winning template's brands gate the NCC drawno handling below
          // (mirror of the decode authority's resolver dispatch): an NCC
          // label's itemId IS the drawing code, a non-NCC template's is not.
          parsedBrands = candidate.brands;
          break;
        }
      }
    }
    const partNo = input.partNo ?? parsed.partNo ?? null;
    const qty = input.qty ?? parsed.qty ?? null;
    const serialNo = input.serialNo ?? parsed.serialNo ?? null;
    if (qty === null || !Number.isInteger(qty) || qty <= 0) {
      throw new HTTPException(400, { message: "qty_must_be_positive_integer" });
    }

    const items = await queryAll<ScanItemRow>(
      tx,
      sql`SELECT rii.id, rii.part_no AS "partNo",
                 rii.wcl_item_no AS "wclItemNo", p.wcl_item_no AS "partWclItemNo",
                 rii.line_qty AS "lineQty", rii.received_qty AS "receivedQty",
                 rii.ctn_no AS "ctnNo", rii.date_code AS "dateCode", rii.lot_code AS "lotCode",
                 rii.coo, rii.cow, p.brand AS "partBrand"
          FROM receiving_invoice_items rii
          JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          -- parts wcl_item_no is no longer unique on upstream-synced DBs:
          -- join the deduped master (partsMaster.ts) to avoid fan-out per
          -- invoice item.
          LEFT JOIN ${partsMasterByWcl} p ON p.wcl_item_no = rii.wcl_item_no
          WHERE ri.receiving_order_id = ${orderId}
          ORDER BY rii.po_no, rii.po_line, rii.id`
    );

    // The label may carry the part as the bare MPN (itemId) and/or the WCL
    // item no (wclItemNo group, e.g. KOA reel labels — or derived as
    // "<brand>/<mpn>" for single-brand profiles like ABLIC, see
    // deriveWclItemNo). WCL-item-no preference: when the scan carries a
    // wclItemNo and ≥1 item matches it, only those match — part_no is NOT
    // unique (the same MPN can sit under several WCL item numbers), so the
    // bare partNo alone cannot disambiguate same-part lines. With no wcl
    // match the fallback is the union of both keys. normalizePartNo strips
    // all whitespace. Mirrors filterScannedPartMatches on the PDA.
    const scannedWcl = parsed.wclItemNo ? normalizePartNo(parsed.wclItemNo) : null;
    const itemKeys = (it: ScanItemRow) => [it.partNo, it.wclItemNo, it.partWclItemNo];
    let matches = scannedWcl
      ? items.filter((it) => itemKeys(it).some((v) => v !== null && normalizePartNo(v) === scannedWcl))
      : [];
    if (matches.length === 0) {
      const norms = new Set(
        [partNo, parsed.wclItemNo ?? null]
          .filter((v): v is string => v !== null)
          .map((v) => normalizePartNo(v))
      );
      matches = norms.size
        ? items.filter((it) => itemKeys(it).some((v) => v !== null && norms.has(normalizePartNo(v))))
        : [];
    }
    // NCC labels carry the numeric drawing code as itemId (never the MPN or
    // WCL item no) — resolve it via wcl_part_drawno and retry the union match
    // with the resolved wcl_item_no / part_no values. When the drawing code
    // has NO row in the map, hard-fail with the actionable drawno_not_found
    // (2026-12-14 owner decision, ad-hoc put-away / picking unified parity):
    // the PDA turns it into the parts-name fallback scan instead of the
    // generic no_match review modal. Gated on the WINNING template's brands
    // (not the order's brand list) so a foreign label on a mixed-brand order
    // keeps the review-modal path. A missing wcl_part_drawno TABLE stays
    // soft (dev provisioning) — same exception as the decode resolver.
    if (matches.length === 0 && partNo && parsedBrands?.includes("NCC")) {
      const drawnoMatches = await lookupPartsByDrawingNo(tx, partNo);
      if (drawnoMatches.length === 0 && !isDrawnoTableMissing()) {
        throw matchConflict({ message: "drawno_not_found", drawingNo: partNo });
      }
      const norms = new Set(
        drawnoMatches
          .flatMap((m) => [m.wclItemNo, m.partNo])
          .filter((v): v is string => v !== null)
          .map((v) => normalizePartNo(v))
      );
      matches = norms.size
        ? items.filter((it) => itemKeys(it).some((v) => v !== null && norms.has(normalizePartNo(v))))
        : [];
    }
    // TE labels print a TRUNCATED MPN (e.g. "1571983-1" for a stored
    // "1-1571983-1" or wrapped variant) — same retry shape as NCC: resolve
    // parts-master candidates (normalized equality, then trigram substring)
    // and re-run the union match. Order context does the disambiguation;
    // genuinely ambiguous labels surface as multiple_matches as before.
    if (matches.length === 0 && partNo && ro.brands?.includes("TE")) {
      const candidates = await lookupPartKeyCandidates(tx, partNo);
      const norms = new Set(
        candidates.flatMap((c) => [normalizePartNo(c.partNo), normalizePartNo(c.wclItemNo)])
      );
      matches = norms.size
        ? items.filter((it) => itemKeys(it).some((v) => v !== null && norms.has(normalizePartNo(v))))
        : [];
    }
    // LAST NET — scan part-exception map (scan_part_exceptions, owner
    // decision 2026-12-22): after every normal resolver (master union, NCC
    // drawno, TE candidates) matched nothing, try the maintained manual map
    // (wcl key first, part_no key after; exact normalized; use_count
    // incremented in THIS tx). A hit rewrites the scanned keys onto the
    // mapping's target wcl_item_no and re-runs the same union match — the
    // exception never introduces new ambiguity (order context still decides;
    // no match on the target keeps the no_match failure). Miss → the
    // original no_match stands.
    if (matches.length === 0) {
      const hit = await resolveScanException(tx, {
        partNo: input.partNo ?? parsed.partNo ?? null,
        wclItemNo: parsed.wclItemNo ?? null,
      });
      if (hit) {
        const norms = new Set([normalizePartNo(hit.targetKey)]);
        matches = items.filter((it) => itemKeys(it).some((v) => v !== null && norms.has(normalizePartNo(v))));
      }
    }
    if (matches.length === 0) {
      throw matchConflict({ message: "no_match", candidates: items.map(toCandidate) });
    }
    if (matches.length > 1) {
      throw matchConflict({ message: "multiple_matches", candidates: matches.map(toCandidate) });
    }

    const item = matches[0];

    // Brand required_fields (spec 2026-12-17-brand-required-fields): the
    // matched item's parts-master brand gates the scan BEFORE the dedup /
    // qty guards so the operator sees the field prompt first. Effective
    // value = explicit input ?? parsed label ?? item declaration ?? order
    // date code — the same fallback chain the ledger write below uses, so a
    // declaration that already carries the value is not "missing".
    const required = await requiredFieldsForBrands(tx, [item.partBrand]);
    if (required.length > 0) {
      const missing = missingRequiredFields(required, {
        dateCode: input.dateCode ?? parsed.dateCode ?? item.dateCode ?? ro.dateCode,
        lotCode: input.lotCode ?? parsed.lotCode ?? item.lotCode,
        coo: input.coo ?? parsed.coo ?? item.coo,
        cow: input.cow ?? parsed.cow ?? item.cow,
      });
      if (missing.length > 0) {
        throw requiredFieldsConflict(missing, { parsed });
      }
    }

    // Label dedup pre-check — reject before the qty guard so the operator
    // gets the specific error (a repeat label often also exceeds the
    // remaining qty). The full QR string identifies the physical label; KOA
    // segment-6 serials repeat across lots of the same part, so serial-only
    // keys false-reject different labels. Manual scans without a raw fall
    // back to the part-scoped serial key.
    // Owner rule (2026-12-13): raw dedup applies ONLY when the scan decoded
    // a serial — serial-less labels (OKAYA: part+lot+qty, no serial) share
    // byte-identical raws across different reels, so the raw guard
    // false-rejected the second physical reel. The over-receipt guard below
    // (remaining-qty cap) is the only protection on serial-less scans.
    if (raw && serialNo) {
      const dup = await queryGet<{ id: string }>(
        tx,
        sql`SELECT id FROM receiving_scan_labels
            WHERE receiving_order_id = ${orderId} AND raw = ${raw} LIMIT 1`
      );
      if (dup) throw new HTTPException(409, { message: "label_already_scanned" });
    } else if (serialNo) {
      const dup = await queryGet<{ id: string }>(
        tx,
        sql`SELECT rsl.id FROM receiving_scan_labels rsl
            JOIN receiving_invoice_items rii ON rii.id = rsl.receiving_invoice_item_id
            WHERE rsl.receiving_order_id = ${orderId} AND rsl.raw IS NULL
              AND rii.part_no = ${item.partNo} AND rsl.serial_no = ${serialNo}
            LIMIT 1`
      );
      if (dup) throw new HTTPException(409, { message: "label_already_scanned" });
    }

    // Over-receipt guard — skipped when the expected qty is unknown upstream
    // (NULL line_qty; the mismatch flow is the safety net for over-receipt).
    if (item.lineQty !== null && qty > item.lineQty - item.receivedQty) {
      throw new HTTPException(409, { message: "scanned_qty_exceeds_remaining" });
    }

    const at = now();
    await queryRun(
      tx,
      sql`UPDATE receiving_invoice_items SET received_qty = received_qty + ${qty} WHERE id = ${item.id}`
    );
    if (ro.status === "pending") {
      await queryRun(
        tx,
        sql`UPDATE receiving_orders SET status = 'provisional_received', last_update_date = ${at} WHERE id = ${orderId}`
      );
      await tx.insert(transactionLogs).values({
        id: newId(),
        entityType: "receiving_order",
        entityId: orderId,
        fromState: "pending",
        toState: "provisional_received",
        actorId: input.actorId,
        createdDate: at,
      });
    }
    await tx.insert(inventoryTransactions).values({
      id: newId(),
      inventoryLotId: null,
      partNo: item.partNo,
      shelfCode: null,
      boxId: input.ctnNo ?? item.ctnNo,
      txnType: "RECEIVE_TO_DOCK",
      qtyType: "dock",
      qtyDelta: qty,
      dateCode: input.dateCode ?? parsed.dateCode ?? item.dateCode ?? ro.dateCode,
      lotCode: input.lotCode ?? parsed.lotCode ?? item.lotCode,
      coo: input.coo ?? parsed.coo ?? item.coo,
      cow: input.cow ?? parsed.cow ?? item.cow,
      referenceType: "receiving_order",
      referenceId: orderId,
      receivingInvoiceItemId: item.id,
      actorId: input.actorId,
      txnReason: "scan receipt",
      txnAt: at,
    });
    // Record the label for dedup (raw and/or serial — at least one is present
    // by construction of the pre-check above).
    if (raw || serialNo) {
      await tx.insert(receivingScanLabels).values({
        id: newId(),
        receivingOrderId: orderId,
        receivingInvoiceItemId: item.id,
        partNo: item.partNo,
        raw,
        serialNo,
        qty,
        scannedBy: input.actorId,
        scannedAt: at,
      });
    }

    const updated = await queryGet<Omit<ScanReceivingResult, "serialNo">>(
      tx,
      sql`SELECT rii.id, rii.part_no AS "partNo",
                 rii.wcl_item_no AS "wclItemNo", rii.line_qty AS "lineQty", rii.received_qty AS "receivedQty",
                 rii.ctn_no AS "ctnNo", rii.date_code AS "dateCode", rii.lot_code AS "lotCode",
                 rii.coo, rii.cow
          FROM receiving_invoice_items rii
          WHERE rii.id = ${item.id}`
    );
    return { ...updated!, serialNo };
  });
}

// ---------------------------------------------------------------------------
// Mismatch lifecycle on the flat receiving_invoice_items columns.
// ---------------------------------------------------------------------------

export interface MismatchInfo {
  reason: string | null;
  mismatchQty: number | null;
  wrongPartNo: string | null;
  mismatchText: string | null;
  note: string | null;
}

/** Which receiving table the mismatch lives on: HK (`receiving_invoice_items`)
 *  or CN (`receiving_invoice_items_cn`, flagged from the CN scan flow). */
export type MismatchSource = "hk" | "cn";

const MISMATCH_TABLE: Record<MismatchSource, string> = {
  hk: "receiving_invoice_items",
  cn: "receiving_invoice_items_cn",
};

const MISMATCH_ENTITY: Record<MismatchSource, string> = {
  hk: "receiving_invoice_item",
  cn: "receiving_invoice_item_cn",
};

const MISMATCH_TOPICS: Record<MismatchSource, string[]> = {
  hk: ["/receiving-orders"],
  cn: ["/receiving-orders", "/admin/receiving-cn"],
};

export interface MismatchInput {
  actorId: string;
  source?: MismatchSource;
  reason?: string;
  mismatchQty?: number | null;
  wrongPartNo?: string | null;
  mismatchText?: string | null;
  note?: string | null;
}

interface MismatchItemRow {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  poNo: string | null;
  poLine: string | null;
  reportedMismatch: boolean;
  mismatchReason: string | null;
  mismatchQty: number | null;
  wrongPartNo: string | null;
  mismatchText: string | null;
  mismatchNote: string | null;
}

async function loadMismatchItem(tx: DbOrTx, itemId: string, source: MismatchSource = "hk"): Promise<MismatchItemRow> {
  const item = await queryGet<MismatchItemRow>(
    tx,
    sql`SELECT id, part_no AS "partNo", wcl_item_no AS "wclItemNo", po_no AS "poNo", po_line AS "poLine",
               reported_mismatch AS "reportedMismatch", mismatch_reason AS "mismatchReason",
               mismatch_qty AS "mismatchQty", wrong_part_no AS "wrongPartNo", mismatch_text AS "mismatchText", mismatch_note AS "mismatchNote"
        FROM ${sql.raw(MISMATCH_TABLE[source])} WHERE id = ${itemId}`
  );
  if (!item) throw new HTTPException(404, { message: "receiving_invoice_item_not_found" });
  return item;
}

async function assertActor(tx: DbOrTx, actorId: string): Promise<void> {
  const actor = await queryGet<{ id: string }>(tx, sql`SELECT id FROM users WHERE id = ${actorId}`);
  if (!actor) throw new HTTPException(400, { message: "actor_not_found" });
}

function toMismatchInfo(item: MismatchItemRow): MismatchInfo {
  return {
    reason: item.mismatchReason,
    mismatchQty: item.mismatchQty,
    wrongPartNo: item.wrongPartNo,
    mismatchText: item.mismatchText,
    note: item.mismatchNote,
  };
}

/** Item identifiers that make an item-typed log row self-describing. */
function itemMeta(item: MismatchItemRow): Record<string, unknown> {
  const m: Record<string, unknown> = { partNo: item.partNo };
  if (item.wclItemNo) m.wclItemNo = item.wclItemNo;
  if (item.poNo) m.poNo = item.poNo;
  if (item.poLine) m.poLine = item.poLine;
  return m;
}

async function logMismatch(
  tx: DbOrTx,
  item: MismatchItemRow,
  toState: string,
  actorId: string,
  metadata: Record<string, unknown>,
  source: MismatchSource = "hk"
): Promise<void> {
  await tx.insert(transactionLogs).values({
    id: newId(),
    entityType: MISMATCH_ENTITY[source],
    entityId: item.id,
    fromState: toState === "mismatch_reported" ? null : "mismatch_reported",
    toState,
    actorId,
    metadata: { ...itemMeta(item), ...metadata },
    createdDate: now(),
  });
}

/** The active mismatch for an item, or null when none is reported. */
export async function getReceivingItemMismatch(
  db: AppDb,
  itemId: string,
  source: MismatchSource = "hk"
): Promise<MismatchInfo | null> {
  const item = await loadMismatchItem(db, itemId, source);
  return item.reportedMismatch ? toMismatchInfo(item) : null;
}

/** Report a mismatch: sets reported_mismatch + fields. 409 when already flagged. */
export async function reportReceivingItemMismatch(
  db: AppDb,
  itemId: string,
  input: MismatchInput & { reason: string }
): Promise<MismatchInfo> {
  const source = input.source ?? "hk";
  return db.transaction(async (tx) => {
    const item = await loadMismatchItem(tx, itemId, source);
    await assertActor(tx, input.actorId);
    if (item.reportedMismatch) throw new HTTPException(409, { message: "mismatch_already_reported" });

    const wrongPartNo = input.wrongPartNo?.trim() || null;
    const mismatchText = input.mismatchText?.trim() || null;
    const note = input.note?.trim() || null;
    const mismatchQty = input.mismatchQty ?? null;
    await queryRun(
      tx,
      sql`UPDATE ${sql.raw(MISMATCH_TABLE[source])} SET
            reported_mismatch = true,
            mismatch_reason = ${input.reason},
            mismatch_qty = ${mismatchQty},
            wrong_part_no = ${wrongPartNo},
            mismatch_text = ${mismatchText},
            mismatch_note = ${note}
          WHERE id = ${item.id}`
    );
    await logMismatch(tx, item, "mismatch_reported", input.actorId, {
      reason: input.reason,
      mismatchQty,
      wrongPartNo,
      mismatchText,
      note,
    }, source);
    await emitEvent(tx, {
      type: "receiving.mismatch_reported",
      topics: MISMATCH_TOPICS[source],
      data: { itemId: item.id, reason: input.reason, actorId: input.actorId },
    });
    return toMismatchInfo(await loadMismatchItem(tx, item.id, source));
  });
}

/** Edit the reported mismatch (absent fields stay unchanged). 404 when not flagged. */
export async function editReceivingItemMismatch(
  db: AppDb,
  itemId: string,
  input: MismatchInput
): Promise<MismatchInfo> {
  const source = input.source ?? "hk";
  return db.transaction(async (tx) => {
    const item = await loadMismatchItem(tx, itemId, source);
    await assertActor(tx, input.actorId);
    if (!item.reportedMismatch) throw new HTTPException(404, { message: "mismatch_not_found" });

    const reason = input.reason !== undefined ? input.reason : item.mismatchReason;
    const mismatchQty = input.mismatchQty !== undefined ? input.mismatchQty : item.mismatchQty;
    const wrongPartNo = input.wrongPartNo !== undefined ? input.wrongPartNo?.trim() || null : item.wrongPartNo;
    const mismatchText = input.mismatchText !== undefined ? input.mismatchText?.trim() || null : item.mismatchText;
    const note = input.note !== undefined ? input.note?.trim() || null : item.mismatchNote;
    await queryRun(
      tx,
      sql`UPDATE ${sql.raw(MISMATCH_TABLE[source])} SET
            mismatch_reason = ${reason},
            mismatch_qty = ${mismatchQty},
            wrong_part_no = ${wrongPartNo},
            mismatch_text = ${mismatchText},
            mismatch_note = ${note}
          WHERE id = ${item.id}`
    );
    await logMismatch(tx, item, "mismatch_updated", input.actorId, { reason, mismatchQty, wrongPartNo, mismatchText, note }, source);
    await emitEvent(tx, {
      type: "receiving.mismatch_updated",
      topics: MISMATCH_TOPICS[source],
      data: { itemId: item.id, actorId: input.actorId },
    });
    return toMismatchInfo(await loadMismatchItem(tx, item.id, source));
  });
}

/**
 * Acknowledge a reported mismatch: the flag stays set (the old confirm only
 * flipped mismatch status — no qty effect to mirror); writes a
 * 'mismatch_confirmed' transition log. 404 when not flagged.
 */
export async function confirmReceivingItemMismatch(
  db: AppDb,
  itemId: string,
  actorId: string,
  source: MismatchSource = "hk"
): Promise<MismatchInfo> {
  return db.transaction(async (tx) => {
    const item = await loadMismatchItem(tx, itemId, source);
    await assertActor(tx, actorId);
    if (!item.reportedMismatch) throw new HTTPException(404, { message: "mismatch_not_found" });

    await logMismatch(tx, item, "mismatch_confirmed", actorId, {
      reason: item.mismatchReason,
      mismatchQty: item.mismatchQty,
      wrongPartNo: item.wrongPartNo,
      mismatchText: item.mismatchText,
      note: item.mismatchNote,
    }, source);
    await emitEvent(tx, {
      type: "receiving.mismatch_confirmed",
      topics: MISMATCH_TOPICS[source],
      data: { itemId: item.id, actorId },
    });
    return toMismatchInfo(item);
  });
}

/** Cancel a reported mismatch: clears the flag + nulls the fields (+ log). */
export async function cancelReceivingItemMismatch(
  db: AppDb,
  itemId: string,
  actorId: string,
  source: MismatchSource = "hk"
): Promise<null> {
  return db.transaction(async (tx) => {
    const item = await loadMismatchItem(tx, itemId, source);
    await assertActor(tx, actorId);
    if (!item.reportedMismatch) throw new HTTPException(404, { message: "mismatch_not_found" });

    await queryRun(
      tx,
      sql`UPDATE ${sql.raw(MISMATCH_TABLE[source])} SET
            reported_mismatch = false,
            mismatch_reason = NULL,
            mismatch_qty = NULL,
            wrong_part_no = NULL,
            mismatch_text = NULL,
            mismatch_note = NULL
          WHERE id = ${item.id}`
    );
    await logMismatch(tx, item, "mismatch_cancelled", actorId, {}, source);
    await emitEvent(tx, {
      type: "receiving.mismatch_cancelled",
      topics: MISMATCH_TOPICS[source],
      data: { itemId: item.id, actorId },
    });
    return null;
  });
}

export interface ReceivingMismatchRow {
  itemId: string;
  receivingOrderId: string;
  batchNo: string;
  invoiceId: string;
  invoiceNo: string;
  partNo: string;
  wclItemNo: string | null;
  supplierCode: string | null;
  reason: string | null;
  mismatchQty: number | null;
  wrongPartNo: string | null;
  mismatchText: string | null;
  note: string | null;
  source: MismatchSource;
}

/** Cross-order list of open mismatches (admin issues page): items with
 *  reported_mismatch = true joined to their order + invoice, newest first
 *  (items carry no timestamp, so order by the order/invoice creation).
 *  Unions the HK trio with the CN trio (source = 'hk' | 'cn'); CN rows have
 *  no supplier column, so supplierCode is always null for them. */
export async function listReceivingMismatches(db: AppDb): Promise<ReceivingMismatchRow[]> {
  return queryAll<ReceivingMismatchRow>(
    db,
    sql`SELECT * FROM (
          SELECT rii.id AS "itemId",
                 ro.id AS "receivingOrderId",
                 ro.batch_no AS "batchNo",
                 ri.id AS "invoiceId",
                 ri.invoice_no AS "invoiceNo",
                 rii.part_no AS "partNo",
                 rii.wcl_item_no AS "wclItemNo",
                 COALESCE(ri.supplier_code, ro.supplier_code) AS "supplierCode",
                 rii.mismatch_reason AS "reason",
                 rii.mismatch_qty AS "mismatchQty",
                 rii.wrong_part_no AS "wrongPartNo",
                 rii.mismatch_text AS "mismatchText",
                 rii.mismatch_note AS "note",
                 'hk' AS "source"
          FROM receiving_invoice_items rii
          JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
          WHERE rii.reported_mismatch = true
          UNION ALL
          SELECT rii.id AS "itemId",
                 ro.id AS "receivingOrderId",
                 ro.batch_no AS "batchNo",
                 ri.id AS "invoiceId",
                 ri.invoice_no AS "invoiceNo",
                 rii.part_no AS "partNo",
                 rii.wcl_item_no AS "wclItemNo",
                 NULL AS "supplierCode",
                 rii.mismatch_reason AS "reason",
                 rii.mismatch_qty AS "mismatchQty",
                 rii.wrong_part_no AS "wrongPartNo",
                 rii.mismatch_text AS "mismatchText",
                 rii.mismatch_note AS "note",
                 'cn' AS "source"
          FROM receiving_invoice_items_cn rii
          JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
          JOIN receiving_orders_cn ro ON ro.id = ri.receiving_order_id
          WHERE rii.reported_mismatch = true
        ) u
        ORDER BY u."itemId" DESC`
  );
}

// --- admin audit logs + item removal (2026-07-27 design) ---------------------

export interface TransactionLogRow {
  id: string;
  entityType: string;
  entityId: string;
  fromState: string | null;
  toState: string;
  actorId: string | null;
  actorName: string | null;
  metadata: Record<string, unknown>;
  createdDate: Date;
}

/** Server-paging params for the order audit-log lists (same convention as
 *  the CRUD routes: page 1-based, pageSize default 50 max 200). */
export interface OrderLogsParams {
  page?: number;
  pageSize?: number;
  q?: string;
  sort?: string;
  dir?: "asc" | "desc";
}

export interface OrderLogsPage {
  rows: TransactionLogRow[];
  total: number;
  /** Put-away ledger entries for the order's items (spec 2026-10-06 admin
   *  audit-trail enrichment): item → shelf/box → actor. Present only on the
   *  paged response shape. */
  putAway?: ReceivingPutAwayRow[];
}

/** Current put-away state of an order's items: net ledger quantity per
 *  part × shelf × box (PUT_AWAY on_hand rows summed, so put-away reversals
 *  net out — this is where the stock sits now, not the movement history). */
export interface ReceivingPutAwayRow {
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  shelfCode: string | null;
  boxId: string | null;
}

const LOG_SORTS: Record<string, SQL> = {
  createdDate: sql`tl.created_date`,
  actorName: sql`u.display_name`,
  toState: sql`tl.to_state`,
};

/** Shared SELECT/ORDER BY helpers for the order-log queries. `where` already
 *  scopes the rows to one order; `q` adds the ILIKE search predicate. */
function logsQueryParts(params: OrderLogsParams | undefined, scope: SQL) {
  const q = params?.q?.trim();
  const like = `%${(q ?? "").replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const where = q
    ? sql`(${scope}) AND (u.display_name ILIKE ${like} OR tl.from_state ILIKE ${like} OR tl.to_state ILIKE ${like} OR tl.entity_type ILIKE ${like} OR tl.metadata::text ILIKE ${like})`
    : scope;
  const col = LOG_SORTS[params?.sort ?? ""] ?? LOG_SORTS.createdDate;
  const dir = params?.dir === "asc" ? sql`ASC` : sql`DESC`;
  return { where, orderBy: sql`ORDER BY ${col} ${dir} NULLS LAST, tl.id ${dir}` };
}

/** Audit trail for one receiving order: order-level rows plus the rows logged
 *  against its invoice items (mismatch report/edit/confirm/cancel), newest
 *  first by default. With `params.page` set returns `{ rows, total }`
 *  (LIMIT/OFFSET + COUNT over the same WHERE); otherwise the full array.
 *  404 when the order does not exist. */
export async function listReceivingOrderLogs(
  db: AppDb,
  orderId: string,
  params?: OrderLogsParams
): Promise<TransactionLogRow[] | OrderLogsPage> {
  const order = await queryGet<{ id: string }>(db, sql`SELECT id FROM receiving_orders WHERE id = ${orderId}`);
  if (!order) throw new HTTPException(404, { message: "receiving_order_not_found" });
  const { where, orderBy } = logsQueryParts(
    params,
    sql`(tl.entity_type = 'receiving_order' AND tl.entity_id = ${orderId})
        OR (tl.entity_type = 'receiving_invoice_item' AND tl.entity_id IN (
              SELECT rii.id FROM receiving_invoice_items rii
              JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
              WHERE ri.receiving_order_id = ${orderId}))`
  );
  const from = sql`FROM transaction_logs tl LEFT JOIN users u ON u.id = tl.actor_id WHERE ${where}`;
  if (params?.page !== undefined) {
    const page = Math.max(1, params.page);
    const pageSize = Math.min(200, Math.max(1, params.pageSize ?? 50));
    const putAwayQuery = queryAll<ReceivingPutAwayRow>(
      db,
      sql`SELECT rii.part_no AS "partNo", rii.wcl_item_no AS "wclItemNo",
                   SUM(it.qty_delta)::int AS "qty", it.shelf_code AS "shelfCode",
                   it.box_id AS "boxId"
            FROM inventory_transactions it
            JOIN receiving_invoice_items rii ON rii.id = it.receiving_invoice_item_id
            JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
            WHERE ri.receiving_order_id = ${orderId}
              AND it.txn_type = 'PUT_AWAY' AND it.qty_type = 'on_hand'
            GROUP BY rii.part_no, rii.wcl_item_no, it.shelf_code, it.box_id
            HAVING SUM(it.qty_delta) <> 0
            ORDER BY rii.wcl_item_no ASC, rii.part_no ASC, it.shelf_code ASC, it.box_id ASC`
    );
    const [rows, count, putAway] = await Promise.all([
      queryAll<TransactionLogRow>(
        db,
        sql`SELECT tl.id, tl.entity_type AS "entityType", tl.entity_id AS "entityId",
                   tl.from_state AS "fromState", tl.to_state AS "toState",
                   tl.actor_id AS "actorId", u.display_name AS "actorName",
                   tl.metadata, tl.created_date AS "createdDate"
            ${from} ${orderBy} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`
      ),
      queryGet<{ total: number }>(db, sql`SELECT COUNT(*)::int AS total ${from}`),
      putAwayQuery,
    ]);
    return { rows, total: count?.total ?? 0, putAway };
  }
  return queryAll<TransactionLogRow>(
    db,
    sql`SELECT tl.id, tl.entity_type AS "entityType", tl.entity_id AS "entityId",
               tl.from_state AS "fromState", tl.to_state AS "toState",
               tl.actor_id AS "actorId", u.display_name AS "actorName",
               tl.metadata, tl.created_date AS "createdDate"
        ${from} ${orderBy}`
  );
}

/**
 * Admin removal of a wrong/unwanted receiving invoice item (e.g. not_found /
 * over_shipment). Blocked with 409 item_work_started once work has started on
 * the line (qty counters, allocations, shelf-box links — same guard set as the
 * ingest line removal). The item row is deleted and the audit trail survives
 * on the ORDER as an 'item_removed' transaction_logs row. If upstream re-sends
 * the order the item is re-created (same as ingest line removal).
 */
export async function deleteReceivingInvoiceItem(
  db: AppDb,
  input: { itemId: string; actorId: string }
): Promise<{ id: string; receivingOrderId: string }> {
  return db.transaction(async (tx) => {
    const item = await queryGet<{
      id: string;
      receivingOrderId: string;
      invoiceId: string;
      partNo: string;
      poNo: string | null;
      poLine: string | null;
      receivedQty: number;
      pickedQty: number;
      putAwayQty: number;
      reportedMismatch: boolean;
      allocLinks: number;
      shelfBoxLinks: number;
    }>(
      tx,
      sql`SELECT rii.id, ri.receiving_order_id AS "receivingOrderId",
                 rii.receiving_invoice_id AS "invoiceId", rii.part_no AS "partNo",
                 rii.po_no AS "poNo", rii.po_line AS "poLine",
                 rii.received_qty AS "receivedQty", rii.picked_qty AS "pickedQty",
                 rii.put_away_qty AS "putAwayQty", rii.reported_mismatch AS "reportedMismatch",
                 (SELECT COUNT(*)::int FROM allocations a WHERE a.receiving_invoice_item_id = rii.id) AS "allocLinks",
                 (SELECT COUNT(*)::int FROM shelf_box_items sbi WHERE sbi.receiving_invoice_item_id = rii.id) AS "shelfBoxLinks"
          FROM receiving_invoice_items rii
          JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
          WHERE rii.id = ${input.itemId}`
    );
    if (!item) throw new HTTPException(404, { message: "receiving_invoice_item_not_found" });
    if (
      item.receivedQty > 0 ||
      item.pickedQty > 0 ||
      item.putAwayQty > 0 ||
      item.allocLinks > 0 ||
      item.shelfBoxLinks > 0
    ) {
      throw new HTTPException(409, { message: "item_work_started" });
    }

    await queryRun(tx, sql`DELETE FROM receiving_invoice_items WHERE id = ${item.id}`);
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_order",
      entityId: item.receivingOrderId,
      fromState: null,
      toState: "item_removed",
      actorId: input.actorId,
      metadata: {
        itemId: item.id,
        invoiceId: item.invoiceId,
        partNo: item.partNo,
        poNo: item.poNo,
        poLine: item.poLine,
        hadMismatch: item.reportedMismatch,
      },
      createdDate: now(),
    });
    await emitEvent(tx, {
      type: "receiving_order.item_removed",
      topics: ["/receiving-orders"],
      data: { orderId: item.receivingOrderId, itemId: item.id, actorId: input.actorId },
    });
    return { id: item.id, receivingOrderId: item.receivingOrderId };
  });
}

export const RECEIVING_ORDER_STATUSES = ["pending", "provisional_received", "in_hand", "clear"] as const;
const ARRIVED_RECEIVING_STATUSES = new Set(["in_hand", "clear"]);

/** Admin status override. Sets the status to any of the 4 values with no
 *  transition guards; a status stamp only — items, received_qty, ledger rows,
 *  allocations and put-away tasks are untouched. Entering `in_hand` stamps
 *  arrived_at/arrived_by; moving back to pending/provisional_received clears
 *  them; other transitions (in_hand → clear, pending ↔ provisional_received)
 *  leave the stamps alone. No-op (changed: false, no audit/event) when the
 *  status is already the target. The caller schedules the allocation
 *  recompute after commit whenever `changed`. */
export async function overrideReceivingOrderStatus(
  db: AppDb,
  input: { orderId: string; status: string; reason?: string | null; actorId: string }
): Promise<{ id: string; batchNo: string; status: string; previousStatus: string; changed: boolean }> {
  const status = input.status;
  if (!(RECEIVING_ORDER_STATUSES as readonly string[]).includes(status)) {
    throw new HTTPException(400, { message: "invalid_status" });
  }
  return db.transaction(async (tx) => {
    const order = await queryGet<{ id: string; batchNo: string; status: string }>(
      tx,
      sql`SELECT id, batch_no AS "batchNo", status FROM receiving_orders WHERE id = ${input.orderId}`
    );
    if (!order) throw new HTTPException(404, { message: "receiving_order_not_found" });
    if (order.status === status) {
      return { id: order.id, batchNo: order.batchNo, status, previousStatus: order.status, changed: false };
    }
    await assertActor(tx, input.actorId);

    const previousStatus = order.status;
    const enteringInHand = status === "in_hand";
    const leavingArrived = ARRIVED_RECEIVING_STATUSES.has(previousStatus) && !ARRIVED_RECEIVING_STATUSES.has(status);
    const at = now();

    // JS-side CASE operands (avoids boolean params in the SQL template).
    const arrivedAtVal = enteringInHand ? sql`${at}` : leavingArrived ? sql`NULL` : sql`arrived_at`;
    const arrivedByVal = enteringInHand ? sql`${input.actorId}` : leavingArrived ? sql`NULL` : sql`arrived_by`;
    await queryRun(
      tx,
      sql`UPDATE receiving_orders
          SET status = ${status},
              arrived_at = ${arrivedAtVal},
              arrived_by = ${arrivedByVal},
              last_update_date = ${at}
          WHERE id = ${order.id}`
    );
    const reason = input.reason?.trim() || null;
    await logTransition(tx, {
      entityType: "receiving_order",
      entityId: order.id,
      fromState: previousStatus,
      toState: status,
      actorId: input.actorId,
      metadata: { override: true, ...(reason ? { reason } : {}) },
    });
    await emitEvent(tx, {
      type: "receiving_order.upserted",
      topics: ["/receiving-orders"],
      data: { id: order.id, batchNo: order.batchNo, actorId: input.actorId },
    });
    return { id: order.id, batchNo: order.batchNo, status, previousStatus, changed: true };
  });
}
