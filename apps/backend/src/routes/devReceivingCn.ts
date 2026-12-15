// ---------------------------------------------------------------------------
// CN receiving-order dev preview (dev-only, /dev/* allowlist, DEV_ROUTES gate;
// not mounted in production): the CN counterpart of /dev/picking-order —
// pick a CN receiving order (receiving_orders_cn, pending/scanning like the
// PDA scan-task list) and generate "the QR strings to scan" for it:
//
//   GET /dev/receiving-order-cn                     page
//   GET /dev/receiving-order-cn/orders              CN orders (pending/scanning)
//   GET /dev/receiving-order-cn/orders/:id/targets  per-part-group scan targets
//
// Item targets: ONE per part group (the CN aggregate matcher credits FIFO
// across every open line of a part, so per-line targets would lie). The raw
// is built with the same lab label builder the brand's template decodes
// (buildLabLabelRaw via /dev/lab) from the order's REAL line data — part/qty
// (capped at the group's remaining qty)/lot/coo/serial — then fed back
// through the real decoder (parseQrRaw) as the readback. The match preview
// replays the scan-aggregate matcher (part-key eligibility + FIFO credit)
// over the order's open lines to show which invoice item takes how much.
// Suppliers/brands without a template or builder get a warning, never a
// guessed raw.
//
// Box targets (掃箱): one per invoice+carton when the order carries ctn_no
// values — a printed-carton-QR raw (0;invoice;boxSeq;totalBoxes;itemCount;…
// — the numbering the PDA box picker uses) plus the KOA carton-check raw
// when every line of the box is KOA. takes mirror the box-scan semantics:
// one per still-open line at its remaining qty, server-capped.
//
// Read-only: no mutation, no scan event, no allocation recompute.
// ---------------------------------------------------------------------------

import { Hono } from "hono";
import { sql } from "drizzle-orm";
import { db } from "../db.js";
import { queryAll, queryGet } from "../db/query.js";
import { dateCodeFormat } from "../config.js";
import { toCanonicalDateCode, type DateCodeFormat } from "../db/dateCode.js";
import { listScanTemplates, type ScanTemplateRow } from "../db/scantemplates.js";
import { listDateCodePeriods } from "../db/dateCodePeriods.js";
import { normalizePartNo, parseQrRaw, type DateCodePeriod } from "../decode/codecs.js";
import { buildLabLabelRaw, LAB_BUILDERS } from "../lab/labelBuilders.js";
import { buildReceivingCnPreviewPage } from "../lab/previewPages.js";
import {
  bcidFor,
  builderForBrand,
  qrTypeBySupplier,
  templateForBrand,
} from "./devPreview.js";

interface CnOrderRow {
  id: string;
  batchNo: string;
  status: string;
  invoiceNos: string | null;
  supplier: string | null;
  brands: string | null;
  itemCount: number;
  resolvedCount: number;
  assignee: string | null;
}

/** 可 scan 嘅 CN 收貨單列表 — the statuses the scan-task chain shows
 *  (pending = admin confirm still needed; scanning = the PDA scan page).
 *  in_hand/clear orders are excluded. Read-only, no scope — dev tool. */
export const devReceivingCnRoute = new Hono()
  .get("/dev/receiving-order-cn", (c) => c.html(buildReceivingCnPreviewPage()))

  .get("/dev/receiving-order-cn/orders", async (c) => {
    const rows = await queryAll<CnOrderRow>(
      db,
      sql`SELECT ro.id, ro.batch_no AS "batchNo", ro.status, ro.assignee,
                 (SELECT string_agg(DISTINCT ri.invoice_no, ', ')
                  FROM receiving_invoices_cn ri WHERE ri.receiving_order_id = ro.id) AS "invoiceNos",
                 (SELECT w.supplier FROM receiving_cn_workflows w
                  WHERE w.batch_no = ro.batch_no AND w.supplier IS NOT NULL
                  ORDER BY w.created_date DESC LIMIT 1) AS "supplier",
                 (SELECT string_agg(DISTINCT p.brand, ', ')
                  FROM receiving_invoices_cn ri2
                  JOIN receiving_invoice_items_cn rii ON rii.receiving_invoice_id = ri2.id
                  LEFT JOIN parts p ON p.wcl_item_no = rii.wcl_item_no OR p.part_no = rii.part_no
                  WHERE ri2.receiving_order_id = ro.id AND p.brand IS NOT NULL) AS "brands",
                 (SELECT COUNT(*)::int FROM receiving_invoices_cn ri3
                  JOIN receiving_invoice_items_cn rii3 ON rii3.receiving_invoice_id = ri3.id
                  WHERE ri3.receiving_order_id = ro.id) AS "itemCount",
                 (SELECT COUNT(*)::int FROM receiving_invoices_cn ri4
                  JOIN receiving_invoice_items_cn rii4 ON rii4.receiving_invoice_id = ri4.id
                  WHERE ri4.receiving_order_id = ro.id AND rii4.scan_status IS NOT NULL) AS "resolvedCount"
          FROM receiving_orders_cn ro
          WHERE ro.status IN ('pending', 'scanning')
          ORDER BY ro.created_date ASC, ro.id
          LIMIT 100`
    );
    return c.json({ orders: rows });
  });

// --- target generation -------------------------------------------------------

interface CnItemRow {
  id: string;
  partNo: string | null;
  wclItemNo: string | null;
  poNo: string | null;
  poLine: string | null;
  lineQty: number | null;
  invoiceNo: string | null;
  ctnNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  drawingNo: string | null;
  scanStatus: string | null;
  scanQty: number | null;
}

interface CnTargetLine {
  itemId: string;
  invoiceNo: string | null;
  poNo: string | null;
  poLine: string | null;
  ctnNo: string | null;
  lineQty: number | null;
  scanQty: number | null;
  /** What this scan would credit the line (FIFO preview; 0 = skipped). */
  credit: number;
}

interface CnItemTarget {
  kind: "item";
  groupId: string;
  partNo: string | null;
  wclItemNo: string | null;
  brand: string | null;
  drawingNo: string | null;
  qty: number;
  batch: { dateCode: string | null; lotCode: string | null; coo: string | null; cow: string | null };
  builderCode: string | null;
  templateSupplier: string | null;
  templateSource: "supplier" | "brand" | null;
  bcid: string | null;
  raw: string | null;
  decoded: Record<string, unknown> | null;
  match: { lines: CnTargetLine[]; overQty: number; stampNote: string | null } | null;
  warning: string | null;
  note: string | null;
  head: string;
  batchLine: string | null;
}

interface CnBoxTarget {
  kind: "box";
  invoiceNo: string;
  ctnNo: string;
  boxSeq: number;
  totalBoxes: number;
  takes: { itemId: string; qty: number }[];
  takeQty: number;
  unknownQtyCount: number;
  doneCount: number;
  raw: string;
  rawKoaCartonCheck: string | null;
  bcid: string;
  head: string;
  note: string | null;
}

function cnGroupKey(item: CnItemRow): string {
  const key = item.wclItemNo?.trim() || item.partNo?.trim() || "";
  return key ? normalizePartNo(key) : item.id; // unmatchable rows still get their own slot
}

function cnLineRemaining(item: CnItemRow): number | null {
  if (item.scanStatus !== null) return 0; // scanned/flagged lines take nothing
  if (item.lineQty == null) return null;
  return Math.max(0, item.lineQty - (item.scanQty ?? 0));
}

/** Carton identity (apps/pda utils/cnBoxQr ctnKey): trimmed; pure digits
 *  collapse leading zeros; letters upper-cased. */
function cnCtnKey(ctnNo: string | null | undefined): string | null {
  const s = (ctnNo ?? "").trim().toUpperCase();
  if (!s) return null;
  if (/^\d+$/.test(s)) return String(Number(s));
  return s;
}

/** ISO week Monday (same derivation as devPreview.dateFromBatch). */
function mondayOfCanonical(code: string): string | null {
  if (!/^\d{4}$/.test(code)) return null;
  const fullYear = 2000 + Number(code.slice(0, 2));
  const week = Number(code.slice(2, 4));
  if (week < 1 || week > 53) return null;
  const jan4 = new Date(Date.UTC(fullYear, 0, 4));
  const jan4Day = (jan4.getUTCDay() + 6) % 7; // Monday = 0
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - jan4Day + (week - 1) * 7);
  return `${monday.getUTCFullYear()}-${String(monday.getUTCMonth() + 1).padStart(2, "0")}-${String(monday.getUTCDate()).padStart(2, "0")}`;
}

/** The calendar date fed to the label builders: the line's own date code
 *  (CN lines store the label format, same as the standard receiving
 *  enclave — canonicalize the same way) → its week Monday; undecodable →
 *  today (the builders encode "current week" fine). */
function builderDate(line: CnItemRow, fmt: DateCodeFormat): string | undefined {
  const canonical = toCanonicalDateCode(line.dateCode, fmt);
  return canonical ? (mondayOfCanonical(canonical) ?? undefined) : undefined;
}

/** NCC labels key on the numeric drawing code — the CN line's drawing_no
 *  first, else the externally managed wcl_part_drawno table. */
async function drawingNoByWcl(wclKeys: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!wclKeys.length) return out;
  try {
    const rows = await queryAll<{ wclItemNo: string; drawno: string }>(
      db,
      sql`SELECT wcl_part_no AS "wclItemNo", drawno FROM wcl_part_drawno
          WHERE wcl_part_no IN (${sql.join(wclKeys.map((k) => sql`${k}`), sql`, `)})`
    );
    for (const r of rows) out[r.wclItemNo] ??= r.drawno;
  } catch (err) {
    // table missing on fresh/dev DBs — postgres.js can wrap the code.
    const e = err as { code?: string; cause?: { code?: string }; message?: string };
    if (e.code !== "42P01" && e.cause?.code !== "42P01" && !/does not exist/.test(e.message ?? "")) throw err;
  }
  return out;
}

/** The scan-aggregate matcher replayed read-only: part-key eligibility
 *  (partNo OR wclItemNo, normalized) over the order's OPEN lines, then the
 *  FIFO credit (lineQty-known lines first, NULL-qty lines take the rest —
 *  the exact scanCnTaskAggregate branch). */
function matchPreview(
  decoded: { partNo?: string; wclItemNo?: string; qty?: number },
  items: CnItemRow[]
): { lines: CnTargetLine[]; overQty: number } {
  const labelKeys = new Set(
    [decoded.partNo, decoded.wclItemNo]
      .filter((v): v is string => typeof v === "string" && v.trim() !== "")
      .map((v) => normalizePartNo(v))
  );
  const lines: CnTargetLine[] = items.map((item) => ({
    itemId: item.id,
    invoiceNo: item.invoiceNo,
    poNo: item.poNo,
    poLine: item.poLine,
    ctnNo: item.ctnNo,
    lineQty: item.lineQty,
    scanQty: item.scanQty,
    credit: 0,
  }));
  if (labelKeys.size === 0) return { lines, overQty: 0 };
  const partMatches = (item: CnItemRow) =>
    (item.partNo !== null && labelKeys.has(normalizePartNo(item.partNo))) ||
    (item.wclItemNo !== null && labelKeys.has(normalizePartNo(item.wclItemNo)));
  const eligible = items.filter((item) => item.scanStatus === null && partMatches(item));
  const fifo = [...eligible.filter((i) => i.lineQty !== null), ...eligible.filter((i) => i.lineQty === null)];
  const byItem = new Map(lines.map((l) => [l.itemId, l]));
  let left = decoded.qty ?? 0;
  let overQty = 0;
  for (const item of fifo) {
    if (left <= 0) break;
    const capacity = item.lineQty === null ? left : Math.max(0, item.lineQty - (item.scanQty ?? 0));
    const take = Math.min(left, capacity);
    if (take > 0) {
      byItem.get(item.id)!.credit = take;
      left -= take;
    }
  }
  if (left > 0) {
    const last = fifo[fifo.length - 1];
    if (last) byItem.get(last.id)!.credit += left;
    overQty = left;
  }
  return { lines: lines.filter((l) => l.credit > 0), overQty };
}

devReceivingCnRoute.get("/dev/receiving-order-cn/orders/:id/targets", async (c) => {
  const orderId = c.req.param("id");
  const order = await queryGet<{ id: string; batchNo: string; status: string; dateCode: string | null }>(
    db,
    sql`SELECT id, batch_no AS "batchNo", status, date_code AS "dateCode"
        FROM receiving_orders_cn WHERE id = ${orderId}`
  );
  if (!order) return c.json({ error: "receiving_order_cn_not_found" }, 404);

  const items = await queryAll<CnItemRow>(
    db,
    sql`SELECT rii.id, rii.part_no AS "partNo", rii.wcl_item_no AS "wclItemNo",
               rii.po_no AS "poNo", rii.po_line AS "poLine", rii.line_qty AS "lineQty",
               ri.invoice_no AS "invoiceNo", rii.ctn_no AS "ctnNo",
               rii.date_code AS "dateCode", rii.lot_code AS "lotCode",
               rii.coo, rii.cow, rii.drawing_no AS "drawingNo",
               rii.scan_status AS "scanStatus", rii.scan_qty AS "scanQty"
        FROM receiving_invoice_items_cn rii
        JOIN receiving_invoices_cn ri ON ri.id = rii.receiving_invoice_id
        WHERE ri.receiving_order_id = ${orderId}
        ORDER BY rii.po_no, rii.po_line, rii.id`
  );

  // Brand per item from the parts master (wcl key first — the business key).
  const wclKeys = [...new Set(items.map((i) => i.wclItemNo).filter((v): v is string => !!v))];
  const brandByWcl = new Map<string, string>();
  if (wclKeys.length) {
    const rows = await queryAll<{ wclItemNo: string; brand: string }>(
      db,
      sql`SELECT wcl_item_no AS "wclItemNo", MIN(brand) AS brand
          FROM parts WHERE wcl_item_no IN (${sql.join(wclKeys.map((k) => sql`${k}`), sql`, `)})
          GROUP BY wcl_item_no`
    );
    for (const r of rows) brandByWcl.set(r.wclItemNo, r.brand);
  }
  const partKeys = [...new Set(items.map((i) => i.partNo).filter((v): v is string => !!v))];
  const brandByPart = new Map<string, string>();
  if (partKeys.length) {
    const rows = await queryAll<{ partNo: string; brand: string }>(
      db,
      sql`SELECT part_no AS "partNo", MIN(brand) AS brand
          FROM parts WHERE part_no IN (${sql.join(partKeys.map((k) => sql`${k}`), sql`, `)})
          GROUP BY part_no`
    );
    for (const r of rows) brandByPart.set(r.partNo, r.brand);
  }
  const brandOf = (item: CnItemRow): string | null =>
    (item.wclItemNo && brandByWcl.get(item.wclItemNo)) ||
    (item.partNo && brandByPart.get(item.partNo)) ||
    null;

  const [templates, periods] = await Promise.all([listScanTemplates(db), listDateCodePeriods(db)]);
  const fmt = dateCodeFormat();
  const qrTypes = await qrTypeBySupplier();
  const drawnos = await drawingNoByWcl(wclKeys);

  const openItems = items.filter((i) => i.scanStatus === null);
  const note =
    order.status === "scanning"
      ? null
      : order.status === "pending"
        ? "order is still pending — POST /receiving-cn/scan-tasks/:id/scan-aggregate would 404 until the admin confirm moves it to scanning"
        : `order is ${order.status} — the scan step only accepts scanning orders`;

  // One target per part group (matching is part-key FIFO, never per line).
  const groups = new Map<string, CnItemRow[]>();
  for (const item of openItems) {
    const key = cnGroupKey(item);
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }

  const targets: (CnItemTarget | CnBoxTarget)[] = [];
  let seq = 0;
  for (const [groupId, lines] of groups) {
    seq += 1;
    const anchor = lines[0]!; // first open line of the group (po/po_line/id order)
    const brand = brandOf(anchor);
    const unknownQtyLines = lines.filter((i) => cnLineRemaining(i) === null).length;
    const remaining = lines.reduce((sum, i) => sum + (cnLineRemaining(i) ?? 0), 0);
    const target: CnItemTarget = {
      kind: "item",
      groupId,
      partNo: anchor.partNo,
      wclItemNo: anchor.wclItemNo,
      brand,
      drawingNo: anchor.drawingNo ?? (anchor.wclItemNo ? drawnos[anchor.wclItemNo] ?? null : null),
      qty: remaining,
      batch: { dateCode: anchor.dateCode, lotCode: anchor.lotCode, coo: anchor.coo, cow: anchor.cow },
      builderCode: builderForBrand(brand),
      templateSupplier: null,
      templateSource: null,
      bcid: null,
      raw: null,
      decoded: null,
      match: null,
      warning: null,
      note: null,
      head: "",
      batchLine: null,
    };

    const tpl = templateForBrand(templates, brand);
    if (tpl) {
      target.templateSupplier = tpl.supplierCode || null;
      target.templateSource = tpl.source === "brand" ? "brand" : "supplier";
    }
    if (!tpl) {
      target.note = `no QR template covers brand ${brand ?? "(unknown)"} — refusing to guess a raw`;
    } else if (!target.builderCode) {
      target.note = `no label builder for brand ${brand ?? "(unknown)"} — use /dev/lab raw-text mode`;
    } else if (!LAB_BUILDERS[target.builderCode]) {
      target.note = `no label builder for supplier ${target.builderCode}`;
    } else if (remaining <= 0) {
      target.note = "group has no remaining qty";
    } else {
      // NCC labels key on the numeric drawing code; everything else on the
      // (normalized) supplier part no.
      const isNcc = target.builderCode === "23";
      const labelPartNo = isNcc
        ? target.drawingNo
        : normalizePartNo(anchor.partNo ?? anchor.wclItemNo ?? "");
      if (!labelPartNo) {
        target.note = isNcc
          ? "no drawing code for this part (line drawing_no empty and wcl_part_drawno has no row) — NCC labels key on the drawing code"
          : "no part identity to put on a label";
      } else {
        const serial = `S${String(seq).padStart(3, "0")}`;
        try {
          const raw = buildLabLabelRaw(
            target.builderCode,
            {
              partNo: labelPartNo,
              wclItemNo: anchor.wclItemNo ?? undefined,
              qty: remaining,
              date: builderDate(anchor, fmt),
              lotCode: anchor.lotCode ?? undefined,
              coo: anchor.coo ?? undefined,
              serialNo: serial,
            },
            { dateCodePeriods: periods }
          );
          target.raw = raw;
          target.bcid = bcidFor(target.builderCode, tpl, qrTypes);
          const decoded = parseQrRaw(
            raw,
            tpl.qrTemplate,
            tpl.qtyEncoding,
            tpl.dateCodeEncoding,
            periods,
            fmt,
            tpl.brands
          );
          target.decoded = decoded as Record<string, unknown>;
          const match = matchPreview(decoded as { partNo?: string; wclItemNo?: string; qty?: number }, items);
          target.match = {
            ...match,
            stampNote:
              decoded.dateCode && anchor.dateCode && decoded.dateCode !== anchor.dateCode
                ? `scan stamps date_code ${decoded.dateCode} over the line's ${anchor.dateCode}`
                : null,
          };
          if (!decoded.partNo) {
            target.warning = "built label does not decode back — this is a dev-lab bug, please report it";
          } else if (decoded.qty == null) {
            target.warning = `label decodes without a qty — the scan-aggregate call would 400 (invalid_payload: qty)`;
          } else if (match.lines.length === 0) {
            target.warning = `decoded part key ${decoded.partNo}${decoded.wclItemNo ? ` / ${decoded.wclItemNo}` : ""} matches no open line of this order — the scan would be rejected`;
          } else if (isNcc) {
            target.note = `NCC label carries the drawing code — the PDA /scan/decode resolves it via wcl_part_drawno to the WCL item no before the scan commits`;
          }
        } catch (err) {
          target.raw = null;
          target.decoded = null;
          target.note = `label build failed: ${(err as Error).message}`;
        }
      }
    }

    target.head = `${anchor.poNo ?? "(no PO)"}${anchor.poLine ? ` line ${anchor.poLine}` : ""} · ${
      anchor.partNo ?? anchor.wclItemNo ?? groupId
    }${anchor.wclItemNo && anchor.wclItemNo !== anchor.partNo ? ` (${anchor.wclItemNo})` : ""} · qty ${remaining}${
      unknownQtyLines ? ` (+${unknownQtyLines} unknown-qty)` : ""
    }${brand ? ` · ${brand}` : ""} · ${lines.length} open line${lines.length === 1 ? "" : "s"}`;
    if (unknownQtyLines > 0 && !target.note) {
      target.note = `${unknownQtyLines} line(s) with unknown (NULL) line qty — their 余量 can't be derived, so the label qty only covers the known remainder`;
    }
    target.batchLine =
      `date_code ${anchor.dateCode ?? "—"} · lot ${anchor.lotCode ?? "—"} · coo ${anchor.coo ?? "—"} · drawing ${target.drawingNo ?? "—"}` +
      (target.builderCode ? ` · builder ${target.builderCode}` : "");
    targets.push(target);
  }

  // --- box-scan targets (掃箱): printed carton QR numbering mirrors the PDA
  // box picker — items grouped by invoice (first appearance), each invoice's
  // distinct carton keys sorted numerically (digits first, then alpha). One
  // take per still-open line at its remaining qty (NULL-qty lines can't
  // derive a remaining amount → not box-creditable).
  const invoiceOrder: string[] = [];
  const byInvoice = new Map<string, CnItemRow[]>();
  for (const item of items) {
    const invoiceNo = (item.invoiceNo ?? "").trim();
    if (!invoiceNo) continue;
    let list = byInvoice.get(invoiceNo);
    if (!list) {
      list = [];
      byInvoice.set(invoiceNo, list);
      invoiceOrder.push(invoiceNo);
    }
    list.push(item);
  }
  for (const invoiceNo of invoiceOrder) {
    const invoiceItems = byInvoice.get(invoiceNo)!;
    const keys = new Set<string>();
    for (const it of invoiceItems) {
      const k = cnCtnKey(it.ctnNo);
      if (k !== null) keys.add(k);
    }
    const nums: number[] = [];
    const alphas: string[] = [];
    for (const k of keys) {
      if (/^\d+$/.test(k)) nums.push(Number(k));
      else alphas.push(k);
    }
    nums.sort((a, b) => a - b);
    alphas.sort();
    const sorted: string[] = [...nums.map(String), ...alphas];
    for (const [idx, ctnNo] of sorted.entries()) {
      const boxLines = invoiceItems.filter((it) => cnCtnKey(it.ctnNo) === ctnNo);
      const takes: { itemId: string; qty: number }[] = [];
      let takeQty = 0;
      let unknownQtyCount = 0;
      let doneCount = 0;
      for (const line of boxLines) {
        const remaining = cnLineRemaining(line);
        if (remaining === null) {
          unknownQtyCount += 1;
          continue;
        }
        if (remaining <= 0) {
          doneCount += 1;
          continue;
        }
        takes.push({ itemId: line.id, qty: remaining });
        takeQty += remaining;
      }
      const koaOnly = boxLines.length > 0 && boxLines.every((l) => brandOf(l) === "KOA");
      const seqNo = idx + 1;
      const total = sorted.length;
      const itemCount = boxLines.length;
      const raw = `0;${invoiceNo};${seqNo};${total};${itemCount};Made In China;`;
      const box: CnBoxTarget = {
        kind: "box",
        invoiceNo,
        ctnNo,
        boxSeq: seqNo,
        totalBoxes: total,
        takes,
        takeQty,
        unknownQtyCount,
        doneCount,
        raw,
        rawKoaCartonCheck: koaOnly && takeQty > 0 ? `:KOACartonCheck:I${invoiceNo}:C${ctnNo}:Q${takeQty}` : null,
        bcid: "qrcode",
        head: `掃箱 ${invoiceNo} · ctn ${ctnNo} · box ${seqNo}/${total} · credits ${takeQty}${
          unknownQtyCount ? ` (+${unknownQtyCount} unknown-qty lines)` : ""
        }`,
        note:
          takes.length === 0
            ? "no open creditable line — the box is fully scanned/flagged"
            : "one aggregate takes event: every still-open line of the box at its remaining qty (server-capped); resolved lines skipped",
      };
      targets.push(box);
    }
  }

  return c.json({ order, note, targets });
});
