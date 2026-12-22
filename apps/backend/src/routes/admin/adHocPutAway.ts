import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import ExcelJS from "exceljs";
import { db } from "../../db.js";
import {
  listAdHocPutAways,
  exportAdHocPutAways,
  getAdHocPutAwayDetail,
} from "../../db/adhocPutaway.js";
import { deleteAdHocPutAwayBatch } from "../../db/adhocDelete.js";
import {
  moveAdHocPutAwayShelf,
  deleteAdHocPutAwayItem,
  updateAdHocPutAwayItem,
  type AdHocUpdateItemFields,
} from "../../db/adhocAdminEdit.js";
import {
  importAdHocPutAwayRows,
  parseImportSheet,
} from "../../db/adhocImport.js";
import { actorFrom } from "../../auth/middleware.js";

import type { AdHocPutAwayExportRow } from "../../db/adhocPutaway.js";

export const adHocPutAwayRoute = new Hono();

/** Shared filter query params for the list + export endpoints.
 *  Supplier filter accepts both `supplierCode` (what the admin page sends,
 *  BUG-049) and the canonical `brand`. `q` is the keyword search
 *  (shelf_code or any item jsonb field — owner request 2026-12-23). */
function filterParams(c: {
  req: { query(name: string): string | undefined };
}): { supplierCode?: string; shelfCode?: string; from?: string; to?: string; q?: string } {
  const supplier = c.req.query("supplierCode")?.trim() || c.req.query("brand")?.trim() || undefined;
  return {
    supplierCode: supplier,
    shelfCode: c.req.query("shelfCode")?.trim() || undefined,
    from: c.req.query("from")?.trim() || undefined,
    to: c.req.query("to")?.trim() || undefined,
    q: c.req.query("q")?.trim() || undefined,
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
// Query params: page, pageSize, supplierCode, shelfCode, from, to, q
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
// `?template=1` emits the header-only workbook — the download for the
// import's "empty template" (owner request 2026-12-18).
adHocPutAwayRoute.get("/export", async (c) => {
  const templateOnly = c.req.query("template") === "1";
  const rows = templateOnly ? [] : await exportAdHocPutAways(db, filterParams(c));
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

// Delete one ad-hoc put-away batch AND the stock it credited (owner
// request 2026-12-18): the ledger rows keyed to the batch id drive the
// per-lot reversal; lots whose total reaches 0 are deleted. A lot with
// picking/transfer reservations blocks the whole delete (409
// lot_has_allocations:<lotId>) — nothing is removed on guard failure.
adHocPutAwayRoute.delete("/:id", async (c) => {
  const id = c.req.param("id");
  return c.json(await deleteAdHocPutAwayBatch(db, { id, actorId: actorFrom(c).id }));
});

// Move a whole batch to another shelf (owner request 2026-12-23): reverse &
// re-apply the batch's stock at the target shelf (creditLotTx merges into
// existing same-identity lots there); the batch row's shelf_code follows.
// Body: { targetShelfCode, expectedLastUpdate? } — the lastUpdateDate the
// page saw; a mismatch → 409 batch_modified. A lot with picking/transfer
// reservations blocks the move (409 lot_has_allocations:<lotId>).
adHocPutAwayRoute.post("/:id/move-shelf", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  return c.json(
    await moveAdHocPutAwayShelf(db, {
      id,
      targetShelfCode: String(body?.targetShelfCode ?? ""),
      expectedLastUpdate: body?.expectedLastUpdate,
      actorId: actorFrom(c).id,
    })
  );
});

// Delete ONE item of a batch (owner request 2026-12-23): reverse that item's
// credit, drop it from the items jsonb (totalQty/itemCount follow); the rest
// of the batch is untouched.
adHocPutAwayRoute.delete("/:id/items/:itemIndex", async (c) => {
  const id = c.req.param("id");
  const itemIndex = Number(c.req.param("itemIndex"));
  if (!Number.isInteger(itemIndex) || itemIndex < 0) {
    throw new HTTPException(400, { message: "item_index_invalid" });
  }
  const body = await c.req.json().catch(() => ({}));
  return c.json(
    await deleteAdHocPutAwayItem(db, {
      id,
      itemIndex,
      expectedLastUpdate: (body?.expectedLastUpdate ?? c.req.query("expectedLastUpdate")) || undefined,
      actorId: actorFrom(c).id,
    })
  );
});

// Edit ONE item of a batch (owner request 2026-12-23): reverse the item's
// credit, re-apply the new values (new lot identity when dateCode/lotCode/
// coo/cow change; qty re-credits). Body:
// { fields: { qty?, dateCode?, lotCode?, coo?, cow? }, expectedLastUpdate? }.
// part/wcl identity and the org/sub pair never change.
adHocPutAwayRoute.patch("/:id/items/:itemIndex", async (c) => {
  const id = c.req.param("id");
  const itemIndex = Number(c.req.param("itemIndex"));
  if (!Number.isInteger(itemIndex) || itemIndex < 0) {
    throw new HTTPException(400, { message: "item_index_invalid" });
  }
  const body = await c.req.json().catch(() => ({}));
  const raw = (body?.fields ?? {}) as Record<string, unknown>;
  const fields: AdHocUpdateItemFields = {};
  if (raw.qty !== undefined) fields.qty = Number(raw.qty);
  for (const key of ["dateCode", "lotCode", "coo", "cow"] as const) {
    if (raw[key] !== undefined) {
      fields[key] = raw[key] === null ? null : String(raw[key]);
    }
  }
  return c.json(
    await updateAdHocPutAwayItem(db, {
      id,
      itemIndex,
      fields,
      expectedLastUpdate: body?.expectedLastUpdate,
      actorId: actorFrom(c).id,
    })
  );
});

// Import the inventory-import template xlsx (owner request 2026-12-18):
// multipart field `file`. Per-row validation (part in master, shelf exists,
// qty > 0, date-code classify — MMYY → 15th-anchor YYWW, YYWW kept,
// anything else the row is REJECTED and listed). Valid rows credit stock
// via the ad-hoc batch semantics (one audit row per shelf/sub group), so
// export / delete / replay stay compatible. Response: summary + rejected
// rows — never silent.
adHocPutAwayRoute.post("/import", async (c) => {
  const body = await c.req.parseBody();
  const file = body.file;
  if (!(file instanceof File)) {
    throw new HTTPException(400, { message: "file is required (multipart field 'file')" });
  }
  if (!/\.xlsx?$/i.test(file.name)) {
    throw new HTTPException(400, { message: "only .xlsx files are accepted" });
  }
  let rows: ReturnType<typeof parseImportSheet>;
  try {
    const wb = new ExcelJS.Workbook();
    // exceljs's typings declare a legacy non-generic Buffer — cast through
    // unknown to load()'s declared parameter (same runtime value).
    const bytes = Buffer.from(await file.arrayBuffer()) as unknown as Parameters<
      typeof wb.xlsx.load
    >[0];
    await wb.xlsx.load(bytes);
    rows = parseImportSheet(wb.worksheets);
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    if (message === "missing_required_columns") {
      throw new HTTPException(400, {
        message: "missing_required_columns: Shelf / WCL Item No / QTY are required",
      });
    }
    if (message === "empty_workbook") {
      throw new HTTPException(400, { message: "empty_workbook" });
    }
    throw new HTTPException(400, { message: `unreadable_xlsx:${message}` });
  }
  if (!rows.length) {
    throw new HTTPException(400, { message: "no_data_rows" });
  }
  const result = await importAdHocPutAwayRows(db, rows, { actorId: actorFrom(c).id });
  return c.json(result, 201);
});

// Get a single ad-hoc put-away batch with its items.
adHocPutAwayRoute.get("/:id", async (c) => {
  const id = c.req.param("id");
  const detail = await getAdHocPutAwayDetail(db, id);
  if (!detail) throw new HTTPException(404, { message: "not found" });
  return c.json(detail);
});
