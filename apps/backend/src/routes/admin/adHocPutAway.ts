import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import ExcelJS from "exceljs";
import { db } from "../../db.js";
import {
  listAdHocPutAways,
  exportAdHocPutAways,
  getAdHocPutAwayDetail,
} from "../../db/adhocPutaway.js";

import type { AdHocPutAwayExportRow } from "../../db/adhocPutaway.js";

export const adHocPutAwayRoute = new Hono();

/** Shared filter query params for the list + export endpoints.
 *  Supplier filter accepts both `supplierCode` (what the admin page sends,
 *  BUG-049) and the canonical `brand`. */
function filterParams(c: {
  req: { query(name: string): string | undefined };
}): { supplierCode?: string; shelfCode?: string; from?: string; to?: string } {
  const supplier = c.req.query("supplierCode")?.trim() || c.req.query("brand")?.trim() || undefined;
  return {
    supplierCode: supplier,
    shelfCode: c.req.query("shelfCode")?.trim() || undefined,
    from: c.req.query("from")?.trim() || undefined,
    to: c.req.query("to")?.trim() || undefined,
  };
}

/** Excel columns follow the owner-provided inventory import template
 *  (inventory_import.xlsx, single sheet, header row 1 — owner decision
 *  2026-12-13). One row per item. Drawing No and To Sub Inventory stay
 *  blank on purpose (Drawing No dropped by owner decision; To Sub
 *  Inventory is filled by hand later). */
const EXPORT_COLUMNS: { header: string; key: keyof AdHocPutAwayExportRow | "drawingNo" | "toSubInventory"; width: number }[] = [
  { header: "Shelf", key: "shelfCode", width: 14 },
  { header: "WCL Item No", key: "wclItemNo", width: 28 },
  { header: "QTY", key: "qty", width: 10 },
  { header: "LotNo", key: "lotCode", width: 16 },
  { header: "Date Code", key: "dateCode", width: 12 },
  { header: "COO", key: "coo", width: 10 },
  { header: "COW", key: "cow", width: 10 },
  { header: "Drawing No", key: "drawingNo", width: 14 },
  { header: "Operator", key: "actorName", width: 20 },
  { header: "From Sub Inventory", key: "subInventoryCode", width: 18 },
  { header: "To Sub Inventory", key: "toSubInventory", width: 18 },
];

// List ad-hoc put-away batches with optional filters.
// Query params: page, pageSize, supplierCode, shelfCode, from, to
adHocPutAwayRoute.get("/", async (c) => {
  const page = Math.max(1, Number(c.req.query("page")) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(c.req.query("pageSize")) || 20));
  const result = await listAdHocPutAways(db, {
    page,
    pageSize,
    ...filterParams(c),
  });
  return c.json(result);
});

// Excel export of ALL matching items (no pagination) — the admin list
// page's "Export to Excel", item-granularity inventory import template
// (owner decision 2026-12-13, replaces the old batch summary).
// Registered before /:id so "export" is not swallowed as an id.
adHocPutAwayRoute.get("/export", async (c) => {
  const rows = await exportAdHocPutAways(db, filterParams(c));
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Inventory Import");
  ws.columns = EXPORT_COLUMNS.map(({ header, key, width }) => ({ header, key, width }));
  for (const row of rows)
    ws.addRow({ ...row, drawingNo: null, toSubInventory: null });
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  const fileName = `inventory-import-${new Date().toISOString().slice(0, 10)}.xlsx`;
  return new Response(new Uint8Array(buffer), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      "Content-Length": String(buffer.length),
    },
  });
});

// Get a single ad-hoc put-away batch with its items.
adHocPutAwayRoute.get("/:id", async (c) => {
  const id = c.req.param("id");
  const detail = await getAdHocPutAwayDetail(db, id);
  if (!detail) throw new HTTPException(404, { message: "not found" });
  return c.json(detail);
});
