// ---------------------------------------------------------------------------
// Custom Print Label (A4-LWXY) CSV line enrichment: (單號, 物料號) →
// CUST_ITEM_NUMBER + part description, batched for the whole upload.
//
// CUST_ITEM_NUMBER source priority (2026-12 owner directive — the Oracle
// chain alone printed nil whenever any hop missed):
//   1. PRIMARY: picking_items.cust_part_no of the order's own line (the VMI
//      upload's "Customer Item"; HK upstream-synced orders carry it too).
//      picking_items references the part by part_no (plain text, no FK) —
//      HK rows store the wcl_item_no there, VMI rows the supplier MPN — so
//      the line match accepts either, both via the same exact wcl_item_no =
//      物料號 key the parts lookup below uses.
//   2. FALLBACK (legacy behavior, kept as the safety net when the line or
//      the cust_part_no value is missing): picking_orders.order_no →
//      customer_code (by convention a customer_accounts.party_name) →
//      account_number → mtl_cross_references (description = account_number
//      AND inv_item_concat_segs = 物料號) → cross_reference.
// Description comes from parts (wcl_item_no = 物料號). mtl_cross_references
// is externally-managed upstream (like wcl_part_drawno — NOT in the Drizzle
// schema or migrations; raw sql only, missing-table tolerant).
// ---------------------------------------------------------------------------

import { sql } from "drizzle-orm";
import { queryAll, type DbOrTx } from "./query.js";
import { deliveryDateText } from "./dates.js";

export interface CustItemLookupLine {
  /** CSV 單號 (picking_orders.order_no). */
  orderNo: string;
  /** CSV 物料號 (mtl_cross_references.inv_item_concat_segs / parts.wcl_item_no). */
  wclItemNo: string;
}

export interface CustItemLookupResult extends CustItemLookupLine {
  /** picking_items.cust_part_no first, else mtl_cross_references.cross_reference;
   *  null when both the line value and every hop of the fallback chain miss. */
  custItemNumber: string | null;
  /** parts.part_no for wcl_item_no = 物料號; null when no part row. */
  partNo: string | null;
  /** parts.description for wcl_item_no = 物料號; null when no part row. */
  itemDescription: string | null;
  /** parts.moq, else MOQ= in description; null when both miss. */
  moq: number | null;
  /** picking_orders.delivery_date as YYYY-MM-DD; null when the order row misses. */
  deliveryDate: string | null;
}

/** Reverse chain for label verify (spec 2026-12-04-label-verify-template-
 *  decode): customer item no(s) → our wcl item no, orderNo → customer →
 *  account_number → mtl_cross_references (cross_reference = cus). Missing-
 *  table tolerant like the forward lookup; unresolvable cus values are
 *  absent from the result map. */
export async function lookupWclItemByCusItem(
  db: DbOrTx,
  orderNo: string,
  cusItemNos: string[]
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const wanted = [...new Set(cusItemNos.map((v) => v.trim()).filter(Boolean))];
  if (wanted.length === 0) return out;
  const order = await queryAll<{ customerCode: string | null }>(
    db,
    sql`SELECT MIN(customer_code) AS "customerCode" FROM picking_orders WHERE order_no = ${orderNo.trim()}`
  );
  const party = order[0]?.customerCode;
  if (!party) return out;
  const accounts = await queryAll<{ accountNumber: string }>(
    db,
    sql`SELECT MIN(account_number) AS "accountNumber" FROM customer_accounts WHERE party_name = ${party}`
  );
  const accountNumber = accounts[0]?.accountNumber;
  if (!accountNumber) return out;
  try {
    const rows = await queryAll<{ crossReference: string; wclItemNo: string }>(
      db,
      sql`SELECT cross_reference::text AS "crossReference",
                 inv_item_concat_segs AS "wclItemNo"
          FROM mtl_cross_references
          WHERE description = ${accountNumber}
            AND cross_reference::text IN (${sql.join(wanted.map((v) => sql`${v}`), sql`, `)})`
    );
    for (const r of rows) if (!out.has(r.crossReference)) out.set(r.crossReference, r.wclItemNo);
  } catch (err) {
    if ((err as { code?: string }).code === "42P01") return out;
    throw err;
  }
  return out;
}

/** Prefer parts.moq; if null, parse `MOQ=xxx` from description; else null. */
export function extractMoq(
  moq: string | number | null | undefined,
  description?: string | null
): number | null {
  if (moq != null && moq !== "") {
    const n = Number(moq);
    if (Number.isFinite(n)) return n;
  }
  const m = description?.match(/MOQ\s*=\s*(\d+)/i);
  return m ? Number(m[1]) : null;
}

interface CrossRefRow {
  accountNumber: string;
  wclItemNo: string;
  custItemNumber: string;
}

let warnedMissingTable = false;

/** Tolerate dev databases without the externally-managed table (42P01
 *  undefined_table): warn once and resolve to no matches. */
async function queryCrossRefs(
  db: DbOrTx,
  pairs: { accountNumber: string; wclItemNo: string }[]
): Promise<CrossRefRow[]> {
  const pairList = sql.join(pairs.map((p) => sql`(${p.accountNumber}, ${p.wclItemNo})`), sql`, `);
  try {
    return await queryAll<CrossRefRow>(
      db,
      sql`SELECT description AS "accountNumber", inv_item_concat_segs AS "wclItemNo",
                 cross_reference::text AS "custItemNumber"
          FROM mtl_cross_references
          WHERE (description, inv_item_concat_segs) IN (${pairList})`
    );
  } catch (err) {
    if ((err as { code?: string }).code === "42P01") {
      if (!warnedMissingTable) {
        warnedMissingTable = true;
        console.warn("mtl_cross_references table is missing — CUST_ITEM_NUMBER lookup disabled");
      }
      return [];
    }
    throw err;
  }
}

const PAIR_SEP = String.fromCharCode(0);

/** Resolve every line in one pass (5 batched queries total); echoes the
 *  input lines back in order, trimmed. */
export async function lookupCustItems(db: DbOrTx, rawLines: CustItemLookupLine[]): Promise<CustItemLookupResult[]> {
  const lines = rawLines.map((l) => ({ orderNo: l.orderNo.trim(), wclItemNo: l.wclItemNo.trim() }));

  // 1. 單號 → customer_code + delivery_date. order_no is not unique (upstream
  //    sync dedups on id); MIN keeps the pick deterministic across duplicate
  //    rows. delivery_date is cast to text for a clean YYYY-MM-DD.
  const customerByOrder = new Map<string, string>();
  const deliveryByOrder = new Map<string, string | null>();
  const orderNos = [...new Set(lines.map((l) => l.orderNo).filter(Boolean))];
  if (orderNos.length > 0) {
    const rows = await queryAll<{ orderNo: string; customerCode: string | null; deliveryDate: string | null }>(
      db,
      sql`SELECT order_no AS "orderNo", MIN(customer_code) AS "customerCode",
                 ${deliveryDateText(sql`MIN(delivery_date)`)} AS "deliveryDate"
          FROM picking_orders
          WHERE order_no IN (${sql.join(orderNos.map((v) => sql`${v}`), sql`, `)})
          GROUP BY order_no`
    );
    for (const r of rows) {
      deliveryByOrder.set(r.orderNo, r.deliveryDate);
      if (r.customerCode) customerByOrder.set(r.orderNo, r.customerCode);
    }
  }

  // 2. customer_code (= party_name by convention) → account_number. A party
  //    can hold several accounts; MIN is deterministic.
  const accountByParty = new Map<string, string>();
  const partyNames = [...new Set(customerByOrder.values())];
  if (partyNames.length > 0) {
    const rows = await queryAll<{ partyName: string; accountNumber: string }>(
      db,
      sql`SELECT party_name AS "partyName", MIN(account_number) AS "accountNumber"
          FROM customer_accounts
          WHERE party_name IN (${sql.join(partyNames.map((v) => sql`${v}`), sql`, `)})
          GROUP BY party_name`
    );
    for (const r of rows) accountByParty.set(r.partyName, r.accountNumber);
  }

  const accountOf = (l: CustItemLookupLine) => accountByParty.get(customerByOrder.get(l.orderNo) ?? "");

  // 3. (account_number, 物料號) → cross_reference_id in mtl_cross_references.
  const custItemByPair = new Map<string, string>();
  const pairs = new Map<string, { accountNumber: string; wclItemNo: string }>();
  for (const l of lines) {
    const accountNumber = accountOf(l);
    if (accountNumber && l.wclItemNo) {
      pairs.set(`${accountNumber}${PAIR_SEP}${l.wclItemNo}`, { accountNumber, wclItemNo: l.wclItemNo });
    }
  }
  if (pairs.size > 0) {
    for (const r of await queryCrossRefs(db, [...pairs.values()])) {
      const key = `${r.accountNumber}${PAIR_SEP}${r.wclItemNo}`;
      if (!custItemByPair.has(key)) custItemByPair.set(key, r.custItemNumber);
    }
  }

  // 4. (單號, 物料號) → picking_items.cust_part_no — the PRIMARY
  //    CUST_ITEM_NUMBER source. picking_items has no part FK (part_no is
  //    plain text), and production shows two storage conventions: HK
  //    upstream-synced orders store the wcl_item_no itself in part_no
  //    ("KOA+RK73H1ETTP 1000F"), while VMI uploads store the supplier MPN
  //    (parts.part_no). Both are matched with the same exact keys the parts
  //    lookup below uses — direct pi.part_no = 物料號 OR the parts join on
  //    part_no + wcl_item_no — no separate fuzzy match. The parts join
  //    carries the wcl_item_no filter so a join hit always lands on a
  //    wanted 物料號; CASE prefers it, else the direct pi.part_no match.
  //    Duplicate order/item rows collapse via MIN (deterministic).
  //    NULL/empty cust_part_no rows are excluded here; those lines fall
  //    through to the mtl_cross_references chain.
  const custPartByLine = new Map<string, string>();
  const wclItemNosForCustPart = [...new Set(lines.map((l) => l.wclItemNo).filter(Boolean))];
  if (orderNos.length > 0 && wclItemNosForCustPart.length > 0) {
    const wclIn = sql.join(wclItemNosForCustPart.map((v) => sql`${v}`), sql`, `);
    const rows = await queryAll<{ orderNo: string; wclItemNo: string; custPartNo: string }>(
      db,
      sql`SELECT po.order_no AS "orderNo",
                 CASE WHEN p.wcl_item_no IS NOT NULL THEN p.wcl_item_no ELSE pi.part_no END AS "wclItemNo",
                 MIN(pi.cust_part_no) AS "custPartNo"
          FROM picking_items pi
          JOIN picking_orders po ON po.id = pi.picking_order_id
          LEFT JOIN parts p ON p.part_no = pi.part_no AND p.wcl_item_no IN (${wclIn})
          WHERE po.order_no IN (${sql.join(orderNos.map((v) => sql`${v}`), sql`, `)})
            AND (pi.part_no IN (${wclIn}) OR p.wcl_item_no IS NOT NULL)
            AND pi.cust_part_no IS NOT NULL AND pi.cust_part_no <> ''
          GROUP BY po.order_no, 2`
    );
    for (const r of rows) {
      const key = `${r.orderNo}${PAIR_SEP}${r.wclItemNo}`;
      if (!custPartByLine.has(key)) custPartByLine.set(key, r.custPartNo);
    }
  }

  // 5. 物料號 = parts.wcl_item_no → part_no + description + moq. wcl_item_no is
  //    NOT unique in production — DISTINCT ON + id keeps one stable row.
  const partByWcl = new Map<string, { partNo: string; itemDescription: string | null; moq: string | number | null }>();
  const wclItemNos = [...new Set(lines.map((l) => l.wclItemNo).filter(Boolean))];
  if (wclItemNos.length > 0) {
    const rows = await queryAll<{
      wclItemNo: string;
      partNo: string;
      itemDescription: string | null;
      moq: string | number | null;
    }>(
      db,
      sql`SELECT DISTINCT ON (wcl_item_no)
                 wcl_item_no AS "wclItemNo", part_no AS "partNo",
                 description AS "itemDescription", moq AS "moq"
          FROM parts
          WHERE wcl_item_no IN (${sql.join(wclItemNos.map((v) => sql`${v}`), sql`, `)})
          ORDER BY wcl_item_no, id`
    );
    for (const r of rows) {
      if (!partByWcl.has(r.wclItemNo)) partByWcl.set(r.wclItemNo, r);
    }
  }

  return lines.map((l) => {
    const accountNumber = accountOf(l);
    const part = partByWcl.get(l.wclItemNo);
    // cust_part_no on the order's own picking line wins; only when the line
    // or the value is missing do we fall back to the Oracle cross-ref chain.
    const custPartNo = custPartByLine.get(`${l.orderNo}${PAIR_SEP}${l.wclItemNo}`) ?? null;
    const chainCustItem =
      accountNumber && l.wclItemNo ? custItemByPair.get(`${accountNumber}${PAIR_SEP}${l.wclItemNo}`) ?? null : null;
    return {
      orderNo: l.orderNo,
      wclItemNo: l.wclItemNo,
      custItemNumber: custPartNo ?? chainCustItem,
      partNo: part?.partNo ?? null,
      itemDescription: part?.itemDescription ?? null,
      moq: extractMoq(part?.moq, part?.itemDescription),
      deliveryDate: deliveryByOrder.get(l.orderNo) ?? null,
    };
  });
}
