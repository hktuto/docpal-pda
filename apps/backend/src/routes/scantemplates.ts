import { Hono } from "hono";
import { db } from "../db.js";
import { listScanTemplates } from "../db/scantemplates.js";
import { listDateCodePeriods } from "../db/dateCodePeriods.js";
import { listActiveScanPartExceptions } from "../db/scanPartExceptions.js";

export const scanTemplatesRoute = new Hono();

// Public read: [{supplierCode, qrTemplate, qtyEncoding}] for every supplier
// profile (null templates included — clients filter). Used for client-side
// label validation on picking / put-away / measuring scans.
scanTemplatesRoute.get("/scan-templates", async (c) => {
  return c.json(await listScanTemplates(db), 200);
});

// Public read: label date-code month-counter periods (date_code_counter_periods).
// Clients (PDA) need these to decode rolling month counters (KOA reel labels)
// identically to the server; the admin CRUD lives at /admin/date-code-periods.
scanTemplatesRoute.get("/date-code-periods", async (c) => {
  return c.json(await listDateCodePeriods(db), 200);
});

// Public read: ACTIVE scan part-exception mappings (scan_part_exceptions,
// owner decision 2026-12-22). The PDA picking scan translates scanned part
// keys against this cache client-side (the table is tiny — the decode-cache
// pattern); the backend scan flows resolve the same rows in-tx. Admin CRUD
// lives at /admin/scan-part-exceptions.
scanTemplatesRoute.get("/scan-part-exceptions", async (c) => {
  return c.json(await listActiveScanPartExceptions(db), 200);
});
