import { Hono } from "hono";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { db } from "../../db.js";
import {
  loadPickingListDocument,
  PICKING_LIST_SORT_KEYS,
  type PickingListSort,
} from "../../export/picking-list/data.js";
import { enrichCustRefs } from "../../export/picking-list/custRefs.js";
import "../../export/picking-list/render/default.js"; // registers the default renderer
import "../../export/picking-list/render/sz.js"; // registers the warehouse-scoped SZ variant
import { resolveRenderer } from "../../export/registry.js";
import { exportWarehouseCode } from "../../export/warehouse.js";
import { pickingListConfig, type PickingListDateCodeLayout } from "../../config.js";
import type { PickingListDocument } from "../../export/picking-list/model.js";

// Admin picking-list download (spec
// docs/superpowers/specs/2026-09-14-admin-picking-list-download-design.md;
// mirrors the receiving shipper, 2026-09-14-admin-receiving-shipper-download-design.md):
// a flat one-row-per-allocation xlsx telling the picker, per item, where to
// get the allocated stock (shelf / box / lot) or which receiving order it is
// coming from (dock pick). Items sharing a part number are merged into ONE
// block (summed qtys, allocation rows from all lines), and allocations from
// the same location + date code + COO merge into one row with a summed qty.
// Read-only — no in-request recompute; the detail page has an explicit
// Reallocate action.
// Data assembly and layout live in src/export/picking-list/ (spec
// 2026-09-21-admin-excel-export-renderer-separation-design.md); this route
// is HTTP plumbing only. A second endpoint returns the same document as JSON
// for client-side print rendering.

export const adminPickingListRoute = new Hono();

/** ?dateCodes= rendering option (default "per-row" = current layout; spec
 *  2026-12-03-sz-picking-per-line-and-picking-list-options-design.md). */
function dateCodeLayoutParam(c: Context): PickingListDateCodeLayout {
  const raw = c.req.query("dateCodes");
  if (raw === undefined || raw === "" || raw === "per-row") return "per-row";
  if (raw === "same-row") return "same-row";
  throw new HTTPException(400, { message: `invalid dateCodes "${raw}" — use per-row | same-row` });
}

/** ?sort=&dir= item-order override (owner request 2026-12-21): the admin
 *  detail page's current TanStack column sort rides along so the download /
 *  PNG print follow the page. Absent → the flow-config pickingList.itemOrder
 *  default. Unknown keys → 400 (the frontend only sends whitelisted ids). */
function sortParam(c: Context): PickingListSort | undefined {
  const raw = c.req.query("sort");
  if (raw === undefined || raw === "") {
    // dir without sort is meaningless — still validated so a typo surfaces
    // as 400 instead of being silently ignored.
    const orphan = c.req.query("dir");
    if (orphan !== undefined && orphan !== "" && orphan !== "asc" && orphan !== "desc") {
      throw new HTTPException(400, { message: `invalid dir "${orphan}" — use asc | desc` });
    }
    return undefined;
  }
  if (!(PICKING_LIST_SORT_KEYS as readonly string[]).includes(raw)) {
    throw new HTTPException(400, {
      message: `invalid sort "${raw}" — use ${PICKING_LIST_SORT_KEYS.join(" | ")}`,
    });
  }
  const dirRaw = c.req.query("dir");
  if (dirRaw !== undefined && dirRaw !== "" && dirRaw !== "asc" && dirRaw !== "desc") {
    throw new HTTPException(400, { message: `invalid dir "${dirRaw}" — use asc | desc` });
  }
  return { key: raw as PickingListSort["key"], dir: dirRaw === "desc" ? "desc" : "asc" };
}

adminPickingListRoute.get("/picking-orders/:id/picking-list", async (c) => {
  const doc = await loadPickingListDocument(db, c.req.param("id"), {
    itemOrder: pickingListConfig().itemOrder,
    sort: sortParam(c),
  });
  doc.dateCodeLayout = dateCodeLayoutParam(c);
  const warehouse = exportWarehouseCode();
  // SZ layout prints customer PO / part refs from the DocPal oracle API.
  if (warehouse === "sz") await enrichCustRefs(doc);
  const renderer = resolveRenderer<PickingListDocument>("picking-list", {
    customerCode: doc.head.customerCode,
    warehouse,
  });
  const { fileName, buffer } = await renderer.render(doc);
  return new Response(new Uint8Array(buffer), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      "Content-Length": String(buffer.length),
    },
  });
});

adminPickingListRoute.get("/picking-orders/:id/picking-list-document", async (c) => {
  const doc = await loadPickingListDocument(db, c.req.param("id"), {
    itemOrder: pickingListConfig().itemOrder,
    sort: sortParam(c),
  });
  doc.dateCodeLayout = dateCodeLayoutParam(c);
  const warehouse = exportWarehouseCode();
  // SZ layout prints customer PO / part refs from the DocPal oracle API.
  if (warehouse === "sz") await enrichCustRefs(doc);
  // The instance's warehouse rides along so client-side renderers (the
  // admin PNG print) can pick the same layout the xlsx renderer resolved.
  return c.json({ ...doc, warehouse });
});
