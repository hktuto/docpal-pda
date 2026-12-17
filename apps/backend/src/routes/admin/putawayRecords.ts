import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import ExcelJS from "exceljs";
import { db } from "../../db.js";
import { cnReceiving } from "../../config.js";
import {
  getCnOrderPutAwayRecords,
  getReceivingOrderPutAwayRecords,
} from "../../db/putawayRecords.js";
import { brandDateCodeDisplay } from "../../db/brandDateCodeDisplay.js";

// Put-away records (上貨記錄) xlsx download (owner 2026-12-11): one flat
// Sheet1 — header + one row per (put-away lot × source invoice) — served for
// both the standard receiving order detail (by order id) and the CN receiving
// order detail (by batch_no). Data assembly lives in src/db/putawayRecords.ts;
// this route is HTTP plumbing only (same split as the shipper export).
// The CN endpoint carries its own cnReceiving() gate — it is NOT registered
// inside adminReceivingCnRoute, so it must not depend on that router's
// use("/receiving-cn/*") guard ordering.

export const adminPutawayRecordsRoute = new Hono();

const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function attachment(buffer: Buffer | Uint8Array, fileName: string) {
  return new Response(new Uint8Array(buffer), {
    headers: {
      "Content-Type": XLSX_CONTENT_TYPE,
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      "Content-Length": String(buffer.length),
    },
  });
}

/** Flat one-row-per-(lot × invoice) sheet — column semantics from the owner's
 *  example put-away-record.xlsx (plain text, no merges, no formatting).
 *  The Shelf-date code cell renders the lot's canonical date code through the
 *  per-brand display chain (2026-12-19 — same as the admin/pda screens; the
 *  sheet is printed for the warehouse staff) as a SINGLE value — brand
 *  override when set, else the warehouse default, never the parenthetical
 *  hint (2026-12-18 owner rule 2). */
async function renderPutawayRecords(
  batchNo: string,
  rows: { wclItemNo: string | null; shelfCode: string | null; dateCode: string | null; brand: string | null; qty: number; invoiceNo: string }[]
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Sheet1");
  ws.addRow(["WCL Item No", "Shelf-date code", "qty", "invoice No", "Batch No"]);
  for (const r of rows) {
    ws.addRow([
      r.wclItemNo ?? "",
      [r.shelfCode ?? "", brandDateCodeDisplay(r.dateCode, r.brand, { canonicalHint: false }) ?? ""].join("-"),
      r.qty,
      r.invoiceNo,
      batchNo,
    ]);
  }
  const buffer = await wb.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

const sanitize = (s: string) => s.replace(/[/\\:*?"<>|\s]+/g, "-");

adminPutawayRecordsRoute.get("/receiving-orders/:id/putaway-records", async (c) => {
  const { batchNo, rows } = await getReceivingOrderPutAwayRecords(db, c.req.param("id"));
  return attachment(await renderPutawayRecords(batchNo, rows), `putaway-records-${sanitize(batchNo)}.xlsx`);
});

adminPutawayRecordsRoute.get("/receiving-cn/orders/:batchNo/putaway-records", async (c) => {
  if (!cnReceiving()) throw new HTTPException(404, { message: "not_found" });
  const { batchNo, rows } = await getCnOrderPutAwayRecords(db, c.req.param("batchNo"));
  return attachment(await renderPutawayRecords(batchNo, rows), `putaway-records-${sanitize(batchNo)}.xlsx`);
});
