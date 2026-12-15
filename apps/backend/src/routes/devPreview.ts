// ---------------------------------------------------------------------------
// Dev preview routes (dev-only, under the open /dev/* allowlist, DEV_ROUTES
// gate; not mounted in production): read-only HTML pages + JSON endpoints
// over REAL order data, mirroring the Dev Lab generator (/dev/lab) but
// previewing instead of generating:
//
//   GET /dev/picking-order                     page
//   GET /dev/picking-order/orders              allocated picking orders
//   GET /dev/picking-order/orders/:id/targets  per-allocation scan targets —
//     the real batch snapshot (part/qty/date_code/lot_code/coo from the lot /
//     receiving line), the raw supplier label string built from it, the REAL
//     decoder readback (parseQrRaw) and a bwip-js PNG. Copyable per target so
//     the owner can feed the PDA picking scan (guided mode + date-code
//     targeting, specs 2026-12-01 / 2026-12-03) without a physical reel.
//
//   GET /dev/label                    page
//   GET /dev/label/orders             picking_finished / shipped orders
//   GET /dev/label/orders/:id/labels  everything the order's label rules
//     would print: recorded label_prints payload rows verbatim (reprint
//     reuseLastPayload semantics) or a mapping-engine dry render
//     (buildLinkedLabelPrintParams — no print-service call), plus per-package
//     verify expected values and the verify-rule template parse of the raw.
//
// Read-only: no mutation, no print-service call, no allocation recompute.
// ---------------------------------------------------------------------------

import { Hono } from "hono";
import { sql } from "drizzle-orm";
import { db } from "../db.js";
import { queryAll, queryGet } from "../db/query.js";
import { dateCodeFormat } from "../config.js";
import { dateCodeRank, toCanonicalDateCode, toLabelDateCode } from "../db/dateCode.js";
import { getPickingOrderDetail, type PickingAllocationDetail, type PickingItemDetail, type PickingPackageDetail } from "../db/picking.js";
import { listScanTemplates, type ScanTemplateRow } from "../db/scantemplates.js";
import { listDateCodePeriods } from "../db/dateCodePeriods.js";
import { parseQrRaw } from "../decode/codecs.js";
import { buildLabLabelRaw, LAB_BUILDERS, type LabLabelInput } from "../lab/labelBuilders.js";
import { builtinSupplierProfiles } from "../db/seed-supplier-profiles.js";
import { buildPickingOrderPreviewPage, buildLabelPreviewPage } from "../lab/previewPages.js";
import { resolveLabelPrintRulesForOrder, type LabelPrintRuleMatch } from "../db/labelPrint.js";
import { labelRawOf, resolveVerifyRule } from "../db/labelApply.js";
import { buildLinkedLabelPrintParams, packageBatch } from "../db/labelPrintParams.js";
import {
  isUsableVerifyConfig,
  parseLabelWithTemplate,
  roleOf,
  tokenizeVerifyTemplate,
} from "../db/labelVerify.js";

// bwip-js bcid for a supplier qr_type (same map as the lab page's SYM).
const SYM: Record<string, string> = {
  pdf417: "pdf417",
  datamatrix: "datamatrix",
  itf: "interleaved2of5",
  qr: "qrcode",
};

// supplier_profiles/brand_config barcode_types are scanner symbology NAMES
// ("PDF417", "QR CODE", "DATA MATRIX", "ITF25") — map to bwip bcids. PDF417
// first: KOA whitelists only PDF417 but the raw also matches a generic /QR/.
const BCID_BY_SYM: [RegExp, string][] = [
  [/PDF417/i, "pdf417"],
  [/DATA\s*MATRIX|DATAMATRIX/i, "datamatrix"],
  [/ITF|2OF5/i, "interleaved2of5"],
  [/QR/i, "qrcode"],
];

// Exported for the CN receiving-order preview (src/routes/devReceivingCn.ts),
// which mirrors this file's target generation.
export function bcidFor(supplierCode: string | null, row: ScanTemplateRow | null, qrTypes: Map<string, string | null>): string {
  const sym = supplierCode ? qrTypes.get(supplierCode) ?? null : null;
  if (sym && SYM[sym]) return SYM[sym]!;
  const names = row?.barcodeTypes?.join(",") ?? "";
  for (const [re, bcid] of BCID_BY_SYM) if (re.test(names)) return bcid;
  return "qrcode";
}

interface PreviewTarget {
  allocationId: string;
  itemId: string;
  partNo: string;
  wclItemNo: string | null;
  brand: string | null;
  drawingNo: string | null;
  lineNumber: number;
  qty: number;
  source: "shelf" | "dock" | "transfer";
  location: string | null;
  pickable: boolean;
  note: string | null;
  batch: { dateCode: string | null; lotCode: string | null; coo: string | null; cow: string | null };
  supplierCode: string | null;
  serial: string | null;
  bcid: string | null;
  raw: string | null;
  decoded: Record<string, unknown> | null;
  warning: string | null;
  // head/batch lines for the HTML page (JSON consumers build their own).
  head: string;
  batchLine: string | null;
}

/** The label builders take a calendar date and encode it themselves — derive
 *  a representative date from the real batch snapshot: the lot's recovered
 *  exact date first, else the Monday of the canonical YYWW week. Returns null
 *  when no usable code is present. */
function dateFromBatch(dateCode: string | null, exact: string | null): string | null {
  if (exact) return exact;
  if (!dateCode) return null;
  const rank = dateCodeRank(dateCode);
  if (rank === null) return null;
  const fullYear = Math.floor(rank / 100);
  const week = rank % 100;
  const jan4 = new Date(Date.UTC(fullYear, 0, 4));
  const jan4Day = (jan4.getUTCDay() + 6) % 7; // Monday = 0
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - jan4Day + (week - 1) * 7);
  return `${monday.getUTCFullYear()}-${String(monday.getUTCMonth() + 1).padStart(2, "0")}-${String(monday.getUTCDate()).padStart(2, "0")}`;
}

/** The lab builder for a brand — from the builtin supplier profiles (the
 *  builder table is keyed by supplier code, but the seeded/test worlds carry
 *  text codes ("KOA") with NO supplier QR columns since the 2026-12
 *  brand-profile cutover, so the brand → builderCode mapping is separate
 *  from the template lookup. */
export function builderForBrand(brand: string | null): string | null {
  if (!brand) return null;
  return (
    builtinSupplierProfiles.find(
      (p) => LAB_BUILDERS[p.supplierCode] && p.brands?.includes(brand)
    )?.supplierCode ?? null
  );
}

/** The decode template row for a brand: supplier rows and brand-level
 *  qr_code_profiles rows both qualify — whichever carries a template and
 *  covers the brand (same set the decode path walks). */
export function templateForBrand(rows: ScanTemplateRow[], brand: string | null): ScanTemplateRow | null {
  if (!brand) return null;
  return rows.find((t) => t.qrTemplate && t.brands?.includes(brand)) ?? null;
}

/** qr_type per supplier profile (same COALESCE precedence as /dev/lab/data:
 *  pinned profile → supplier columns → the brand's highest-priority profile). */
export async function qrTypeBySupplier(): Promise<Map<string, string | null>> {
  const rows = await queryAll<{ supplierCode: string; qrType: string | null }>(
    db,
    sql`SELECT sp.supplier_code AS "supplierCode",
               COALESCE(pinp.qr_type, sp.qr_type,
                 (SELECT p.qr_type FROM qr_code_profiles p JOIN brand_config bc ON bc.id = p.brand_config_id
                  WHERE p.active AND bc.brand = ANY(sp.brands) ORDER BY p.priority LIMIT 1)) AS "qrType"
        FROM supplier_profiles sp
        LEFT JOIN qr_code_profiles pinp ON pinp.id = sp.qr_profile_id`
  );
  return new Map(rows.map((r) => [r.supplierCode, r.qrType]));
}

interface RiiBatchRow {
  id: string;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
}

/** Batch snapshot for dock-source allocations: the receiving line's own
 *  date/lot/coo (label-format date code — canonicalized like the scan path).
 *  Order-level pool allocations take the order's earliest (FIFO) line for
 *  the part — the same line consumeAllocationSource picks. */
async function riiBatchByAllocation(
  allocations: PickingAllocationDetail[],
  partKeys: (a: PickingAllocationDetail) => { partNo: string; wclItemNo: string | null } | null
): Promise<Map<string, RiiBatchRow>> {
  const out = new Map<string, RiiBatchRow>();
  const riiIds = allocations.map((a) => a.receivingInvoiceItemId).filter((v): v is string => !!v);
  if (riiIds.length) {
    const rows = await queryAll<RiiBatchRow>(
      db,
      sql`SELECT id, date_code AS "dateCode", lot_code AS "lotCode", coo
          FROM receiving_invoice_items WHERE id IN (${sql.join(riiIds.map((id) => sql`${id}`), sql`, `)})`
    );
    for (const a of allocations) {
      const row = rows.find((r) => r.id === a.receivingInvoiceItemId);
      if (row) out.set(a.id, row);
    }
  }
  // Order-level pool: FIFO by date_code (nulls last), the consume order.
  const pools = allocations.filter((a) => !a.receivingInvoiceItemId && a.receivingOrderId);
  for (const a of pools) {
    const keys = partKeys(a);
    if (!keys) continue;
    const row = await queryGet<RiiBatchRow>(
      db,
      sql`SELECT rii.id, rii.date_code AS "dateCode", rii.lot_code AS "lotCode", rii.coo
          FROM receiving_invoice_items rii
          WHERE rii.receiving_order_id = ${a.receivingOrderId}
            AND (rii.part_no = ${keys.partNo} OR rii.wcl_item_no = ${keys.wclItemNo ?? keys.partNo})
          ORDER BY rii.date_code ASC NULLS LAST, rii.created_date, rii.id
          LIMIT 1`
    );
    if (row) out.set(a.id, row);
  }
  return out;
}

export const devPreviewRoute = new Hono()
  // -----------------------------------------------------------------------
  // /dev/picking-order — real scan targets of an allocated picking order
  // -----------------------------------------------------------------------
  .get("/dev/picking-order", (c) => c.html(buildPickingOrderPreviewPage()))

  .get("/dev/picking-order/orders", async (c) => {
    // "已分配" semantics: allocation_status = 'allocated' (fully allocated) or
    // 'partial' (partially allocated remainder still on the queue); the order
    // status must still hold allocation rows (pending/picking/allocated —
    // ALLOCATION_HOLDING_STATUSES in db/picking.ts). Read-only, no scope —
    // the dev tool shows the whole fleet.
    const rows = await queryAll<{
      id: string;
      orderNo: string;
      status: string;
      allocationStatus: string;
      customerCode: string | null;
    }>(
      db,
      sql`SELECT po.id, po.order_no AS "orderNo", po.status,
                 po.allocation_status AS "allocationStatus", po.customer_code AS "customerCode"
          FROM picking_orders po
          WHERE po.status IN ('pending', 'picking', 'allocated')
            AND po.allocation_status IN ('allocated', 'partial')
          ORDER BY po.priority_seq ASC
          LIMIT 100`
    );
    return c.json({ orders: rows });
  })

  .get("/dev/picking-order/orders/:id/targets", async (c) => {
    const orderId = c.req.param("id");
    const order = await queryGet<{ id: string; orderNo: string; status: string; allocationStatus: string }>(
      db,
      sql`SELECT id, order_no AS "orderNo", status, allocation_status AS "allocationStatus"
          FROM picking_orders WHERE id = ${orderId}`
    );
    if (!order) return c.json({ error: "picking_order_not_found" }, 404);
    // null scope = unfiltered (dev preview of the whole order).
    const detail = await getPickingOrderDetail(db, orderId, null);
    const [templates, periods] = await Promise.all([listScanTemplates(db), listDateCodePeriods(db)]);
    const fmt = dateCodeFormat();
    const qrTypes = await qrTypeBySupplier();

    // Drawing numbers (NCC labels key on the 6/10-digit drawing code) via the
    // externally managed wcl_part_drawno table.
    const wclKeys = [...new Set(detail.items.map((i) => i.wclItemNo).filter((v): v is string => !!v))];
    const drawnoByWcl: Record<string, string> = {};
    if (wclKeys.length) {
      try {
        const rows = await queryAll<{ wclItemNo: string; drawno: string }>(
          db,
          sql`SELECT wcl_part_no AS "wclItemNo", drawno FROM wcl_part_drawno WHERE wcl_part_no IN (${sql.join(wclKeys.map((k) => sql`${k}`), sql`, `)})`
        );
        for (const r of rows) drawnoByWcl[r.wclItemNo] ??= r.drawno;
      } catch (err) {
        // table missing = no drawnos (the externally managed table may not
        // exist on fresh DBs); postgres.js can wrap the code on err.cause.
        const e = err as { code?: string; cause?: { code?: string }; message?: string };
        if (e.code !== "42P01" && e.cause?.code !== "42P01" && !/does not exist/.test(e.message ?? "")) throw err;
      }
    }

    // Dock-source batch snapshots (receiving line date/lot/coo).
    const riiByAllocation = await riiBatchByAllocation(
      detail.items.flatMap((i) => i.allocations),
      (a) => {
        const item = detail.items.find((i) => i.allocations.includes(a));
        return item ? { partNo: item.partNo, wclItemNo: item.wclItemNo } : null;
      }
    );

    const targets: PreviewTarget[] = [];
    for (const item of detail.items) {
      const tpl = templateForBrand(templates, item.brand);
      const builderCode = builderForBrand(item.brand);
      for (const alloc of item.allocations) {
        const base: PreviewTarget = {
          allocationId: alloc.id,
          itemId: item.id,
          partNo: item.partNo,
          wclItemNo: item.wclItemNo,
          brand: item.brand,
          drawingNo: item.wclItemNo ? (drawnoByWcl[item.wclItemNo] ?? null) : null,
          lineNumber: item.lineNumber,
          qty: alloc.qty,
          source: "shelf",
          location: null,
          pickable: false,
          note: null,
          batch: { dateCode: null, lotCode: null, coo: null, cow: null },
          supplierCode: builderCode,
          serial: null,
          bcid: null,
          raw: null,
          decoded: null,
          warning: null,
          head: "",
          batchLine: null,
        };

        // Source-specific location + batch snapshot.
        if (alloc.transfer) {
          base.source = "transfer";
          base.note = `transfer promise ${alloc.transfer.orderNo} (${alloc.transfer.status}) — not pickable until the transfer finishes`;
        } else if (alloc.lot) {
          base.source = "shelf";
          base.pickable = true;
          base.location = alloc.lot.shelfCode;
          base.batch = {
            dateCode: alloc.lot.dateCode,
            lotCode: alloc.lot.lotCode,
            coo: alloc.lot.coo,
            cow: alloc.lot.cow,
          };
        } else if (alloc.receivingInvoiceItemId || alloc.receivingOrderId) {
          base.source = "dock";
          base.pickable = true;
          const recv = alloc.receiving;
          base.location = recv ? (alloc.boxId ? `carton ${alloc.boxId}` : `dock ${recv.batchNo}`) : "dock";
          const rii = riiByAllocation.get(alloc.id);
          // The receiving enclave stores the label format — canonicalize the
          // same way the scan path does.
          const canonical = toCanonicalDateCode(rii?.dateCode ?? recv?.dateCode ?? null, fmt);
          base.batch = {
            dateCode: canonical,
            lotCode: rii?.lotCode ?? null,
            coo: rii?.coo ?? null,
            cow: null,
          };
        } else {
          base.note = "unknown allocation source";
        }

        // Build the raw supplier label from the real batch data (same builder
        // + decode readback as /dev/lab/label, but nothing is editable).
        if (base.pickable) {
          if (!builderCode) {
            base.note = `no label builder for brand ${item.brand ?? "(none)"} — use /dev/lab raw-text mode`;
          } else if (!tpl) {
            base.note = `no QR template row covers brand ${item.brand} — cannot verify the built label decodes back`;
          } else {
            const date = dateFromBatch(base.batch.dateCode, alloc.lot?.dateCodeExact ?? null);
            if (!date) {
              base.note = `no usable date code (${base.batch.dateCode ?? "(null)"}) — cannot encode the label date`;
            } else {
              const serial = `S${String(targets.length + 1).padStart(4, "0")}`;
              const input: LabLabelInput = {
                // NCC labels key on the numeric drawing code (decode resolves
                // it back via wcl_part_drawno).
                partNo: tpl.supplierCode === "23" ? (base.drawingNo ?? item.partNo) : item.partNo,
                wclItemNo: item.wclItemNo ?? undefined,
                qty: alloc.qty,
                date,
                lotCode: base.batch.lotCode ?? undefined,
                coo: base.batch.coo ?? undefined,
                // Deterministic per allocation — stable across re-fetches.
                serialNo: serial,
              };
              try {
                const raw = buildLabLabelRaw(builderCode, input, { dateCodePeriods: periods });
                base.raw = raw;
                base.serial = serial;
                base.bcid = bcidFor(builderCode, tpl, qrTypes);
                const decoded = parseQrRaw(
                  raw,
                  tpl.qrTemplate,
                  tpl.qtyEncoding,
                  tpl.dateCodeEncoding,
                  periods,
                  fmt,
                  tpl.brands
                );
                base.decoded = decoded as Record<string, unknown>;
                if (!decoded.partNo) {
                  base.warning = "built label does not decode back — this is a dev-lab bug, please report it";
                } else if (
                  base.batch.dateCode &&
                  decoded.dateCode !== toLabelDateCode(base.batch.dateCode, fmt)
                ) {
                  // The date must survive the build→decode round-trip: the
                  // KOA counter silently falls back to the lot code when no
                  // period covers the date (buildKoaLabelRaw) — such a raw
                  // would scan with a garbage date, so don't offer it.
                  base.raw = null;
                  base.decoded = null;
                  base.note = `label build failed: date code ${base.batch.dateCode} could not be encoded (no month-counter period covers it)`;
                }
              } catch (err) {
                base.note = `label build failed: ${(err as Error).message}`;
              }
            }
          }
        }

        base.head = `line ${item.lineNumber} · ${item.partNo}${item.wclItemNo ? ` (${item.wclItemNo})` : ""} · qty ${alloc.qty} · ${
          base.source === "shelf" ? `shelf ${base.location ?? "?"}` : base.source === "dock" ? base.location ?? "dock" : "transfer"
        }${item.brand ? ` · ${item.brand}` : ""}`;
        base.batchLine =
          `date_code ${base.batch.dateCode ?? "—"} · lot ${base.batch.lotCode ?? "—"} · coo ${base.batch.coo ?? "—"}` +
          (base.supplierCode ? ` · builder ${base.supplierCode}${base.serial ? ` · serial ${base.serial}` : ""}` : "");
        targets.push(base);
      }
    }
    return c.json({ order, targets });
  })

  // -----------------------------------------------------------------------
  // /dev/label — everything a picking-finished order would print
  // -----------------------------------------------------------------------
  .get("/dev/label", (c) => c.html(buildLabelPreviewPage()))

  .get("/dev/label/orders", async (c) => {
    const rows = await queryAll<{ id: string; orderNo: string; status: string; customerCode: string | null; printCount: number }>(
      db,
      sql`SELECT po.id, po.order_no AS "orderNo", po.status, po.customer_code AS "customerCode",
                 (SELECT COUNT(*) FROM label_prints lp WHERE lp.picking_order_id = po.id)::int AS "printCount"
          FROM picking_orders po
          WHERE po.status IN ('picking_finished', 'shipped')
          ORDER BY po.last_update_date DESC
          LIMIT 100`
    );
    return c.json({ orders: rows });
  })

  .get("/dev/label/orders/:id/labels", async (c) => {
    const orderId = c.req.param("id");
    const order = await queryGet<{ id: string; orderNo: string; status: string }>(
      db,
      sql`SELECT id, order_no AS "orderNo", status FROM picking_orders WHERE id = ${orderId}`
    );
    if (!order) return c.json({ error: "picking_order_not_found" }, 404);
    const detail = await getPickingOrderDetail(db, orderId, null);
    const { matches } = await resolveLabelPrintRulesForOrder(db, orderId);
    const verify = await resolveVerifyRule(db, orderId);

    // Verify rule info (the rule whose template the PDA verify actually uses).
    const verifyInfo = verify
      ? {
          ruleId: verify.match.ruleId,
          mode: verify.mode,
          source: verify.source,
          qrParam: verify.qrParam,
          codeType: verify.config.codeType ?? null,
          codeField: verify.config.codeField ?? null,
          template: isUsableVerifyConfig(verify.config) ? verify.config.template : null,
          fields: verify.config.fields.map((f) => ({ key: f.key, role: roleOf(f) })),
        }
      : null;

    // Expected values per package (scanned pick-time values win over the
    // source snapshot — same anchor rule as verify re-scan matching).
    const pkgByPackageId = new Map<string, { item: PickingItemDetail; pkg: PickingPackageDetail }>();
    for (const item of detail.items)
      for (const pkg of item.packages) pkgByPackageId.set(pkg.id, { item, pkg });
    const expectedFor = (packageId: string) => {
      const hit = pkgByPackageId.get(packageId);
      if (!hit) return null;
      const batch = packageBatch(hit.pkg);
      return {
        part_no: hit.item.partNo,
        wcl_item_no: hit.item.wclItemNo,
        qty: hit.pkg.qty,
        date_code: batch.dateCode,
        lot_code: batch.lotCode,
        coo: batch.coo,
      };
    };

    // Template parse of the raw (what verifyLabelApplyTemplate does before
    // comparing) — display-only here.
    const parseFor = (raw: string): { parsed: Record<string, unknown> | null; error: string | null } => {
      if (!verify || !isUsableVerifyConfig(verify.config)) return { parsed: null, error: null };
      try {
        const result = parseLabelWithTemplate(tokenizeVerifyTemplate(verify.config.template), raw);
        if (result.ok) return { parsed: result.parsed.values as Record<string, unknown>, error: null };
        return { parsed: null, error: result.error.message };
      } catch (err) {
        return { parsed: null, error: (err as Error).message };
      }
    };

    const rules: {
      ruleId: string;
      name: string;
      labelType: string;
      labelSource: string;
      printTemplateId: string;
      verify: typeof verifyInfo;
    }[] = [];
    const labels: {
      ruleId: string;
      source: "recorded" | "dry-render";
      packageId: string | null;
      shippingBoxId: string | null;
      raw: string;
      params: Record<string, unknown>;
      pkg: Record<string, unknown> | null;
      expected: Record<string, unknown> | null;
      parsed: Record<string, unknown> | null;
      parseError: string | null;
    }[] = [];

    for (const match of matches) {
      const rule = {
        ruleId: match.ruleId,
        name: match.name,
        labelType: match.labelType,
        labelSource: match.labelSource,
        printTemplateId: match.printTemplateId,
        verify: verifyInfo?.ruleId === match.ruleId ? verifyInfo : null,
      };
      rules.push(rule);

      // External (customer-printed) / auto-machine rules print nothing.
      if (match.labelSource === "external" || match.labelSource === "auto_machine") continue;

      // Recorded payload wins (reprint reuseLastPayload semantics: the LAST
      // label_prints row for this order + rule, verbatim, no re-conversion).
      const last = await queryGet<{
        payload: { packageId: string | null; shippingBoxId: string | null; params: Record<string, unknown> }[];
      }>(
        db,
        sql`SELECT payload FROM label_prints
            WHERE picking_order_id = ${orderId} AND rule_id = ${match.ruleId}
            ORDER BY created_date DESC, id DESC
            LIMIT 1`
      );
      let rows: { packageId: string | null; shippingBoxId: string | null; params: Record<string, unknown> }[];
      let source: "recorded" | "dry-render";
      if (last?.payload?.length) {
        rows = last.payload;
        source = "recorded";
      } else {
        // Dry render through the same conversion the print flow uses — no
        // print service call.
        try {
          const built = await buildLinkedLabelPrintParams({ db, order: detail, match: match as LabelPrintRuleMatch });
          rows = built.map((r) => ({ packageId: r.packageId, shippingBoxId: r.shippingBoxId, params: r.params }));
        } catch (err) {
          rows = [];
          rule.printTemplateId = `${match.printTemplateId} (dry render failed: ${(err as Error).message})`;
        }
        source = "dry-render";
      }

      for (const row of rows) {
        const raw = labelRawOf(row, verify?.qrParam ?? null);
        const { parsed, error } = parseFor(raw);
        const pkg = row.packageId ? (pkgByPackageId.get(row.packageId)?.pkg ?? null) : null;
        labels.push({
          ruleId: match.ruleId,
          source,
          packageId: row.packageId,
          shippingBoxId: row.shippingBoxId,
          raw,
          params: row.params,
          pkg: pkg
            ? {
                id: pkg.id,
                qty: pkg.qty,
                dateCode: pkg.dateCode,
                lotCode: pkg.lotCode,
                coo: pkg.coo,
                shippingBoxId: pkg.shippingBoxId,
                verified: pkg.verified,
              }
            : null,
          expected: row.packageId ? expectedFor(row.packageId) : null,
          parsed,
          parseError: error,
        });
      }
    }

    return c.json({ order, rules, labels, verify: verifyInfo });
  });
