import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import ExcelJS from "exceljs";
import { db } from "../../db.js";
import {
  listAdHocPutAways,
  exportAdHocPutAways,
  getAdHocPutAwayDetail,
  type AdHocPutAwayListRow,
} from "../../db/adhocPutaway.js";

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

/** Excel columns mirror the admin DataTable columnDefs (ad-hoc-put-aways list). */
const EXPORT_COLUMNS: { header: string; key: keyof AdHocPutAwayListRow; width: number }[] = [
  { header: "ID", key: "id", width: 40 },
  { header: "Supplier", key: "brand", width: 16 },
  { header: "Shelf", key: "shelfCode", width: 14 },
  { header: "Org", key: "orgId", width: 8 },
  { header: "Sub Inventory", key: "subInventoryCode", width: 16 },
  { header: "Item Count", key: "itemCount", width: 12 },
  { header: "Total Qty", key: "totalQty", width: 12 },
  { header: "Actor", key: "actorName", width: 20 },
  { header: "Created Date", key: "createdDate", width: 24 },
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

// Excel export of ALL batches matching the filters (no pagination) — the
// admin list page's "Export to Excel". Columns mirror the DataTable.
// Registered before /:id so "export" is not swallowed as an id.
adHocPutAwayRoute.get("/export", async (c) => {
  const rows = await exportAdHocPutAways(db, filterParams(c));
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Ad-Hoc Put-Aways");
  ws.columns = EXPORT_COLUMNS.map(({ header, key, width }) => ({ header, key, width }));
  for (const row of rows)
    ws.addRow({ ...row, actorName: row.actorName || row.actorId });
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  const fileName = `ad-hoc-put-aways-${new Date().toISOString().slice(0, 10)}.xlsx`;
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
