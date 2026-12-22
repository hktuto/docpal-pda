import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  downloadPdf,
  dynamicPrint,
  getPrintJob,
  listPrinters,
  printFiles,
  renderPreview,
  a4TemplateRuntime,
  type DynamicPrintBody,
} from "../print.js";

export const printRoute = new Hono();

// Print proxy: thin pass-through to the label-printing-center print service
// (src/print.ts; base URL from PRINT_API_BASE_URL) so the admin console / PDA
// never call the print service directly. Upstream failures surface as 502 with
// the upstream error message. Printing only, plus POST /print/preview (upstream
// render/preview — the admin field-mapping editor's label image preview; spec
// docs/superpowers/specs/2026-12-02-label-print-field-mapping-design.md).

printRoute.get("/print/printers", async (c) => {
  return c.json(await listPrinters());
});

printRoute.post("/print/dynamic", async (c) => {
  let body: DynamicPrintBody;
  try {
    body = await c.req.json();
  } catch {
    throw new HTTPException(400, { message: "invalid JSON body" });
  }
  if (!body?.templateId) throw new HTTPException(400, { message: "template_id_required" });
  if (!Array.isArray(body.printingParams) || body.printingParams.length === 0) {
    throw new HTTPException(400, { message: "printing_params_required" });
  }
  return c.json(await dynamicPrint(body));
});

// PDF download (no printer involvement): same payload shape as /print/dynamic
// but only templateId + printingParams matter — any printer/serviceId/deviceKey
// fields on the body are ignored (and never forwarded). The upstream PDF
// binary streams back as an attachment; the filename uses the template slug +
// a UTC timestamp. Downloads do not write label_prints (not a print).
printRoute.post("/print/pdf-download", async (c) => {
  let body: DynamicPrintBody;
  try {
    body = await c.req.json();
  } catch {
    throw new HTTPException(400, { message: "invalid JSON body" });
  }
  if (!body?.templateId) throw new HTTPException(400, { message: "template_id_required" });
  if (!Array.isArray(body.printingParams) || body.printingParams.length === 0) {
    throw new HTTPException(400, { message: "printing_params_required" });
  }
  const upstream = await downloadPdf({ templateId: body.templateId, printingParams: body.printingParams });
  const contentType = upstream.headers.get("content-type") ?? "";
  if (!upstream.ok || !contentType.includes("application/pdf")) {
    const detail = (await upstream.text().catch(() => "")).slice(0, 300);
    throw new HTTPException(502, {
      message: `print service: ${detail || upstream.statusText || "pdf download failed"}`,
    });
  }
  const slug = body.templateId.replace(/[^A-Za-z0-9._-]+/g, "-");
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${slug}-${stamp}.pdf"`,
      ...(upstream.headers.get("content-length")
        ? { "Content-Length": upstream.headers.get("content-length")! }
        : {}),
    },
  });
});

printRoute.post("/print/files", async (c) => {
  return c.json(await printFiles(c.req.raw));
});

printRoute.get("/print/jobs/:jobId", async (c) => {
  return c.json(await getPrintJob(c.req.param("jobId")));
});

// GET /print/a4-template-runtime/:templateId — A4 grid slotCount for the
// custom-label pagination (owner 2026-12-23): proxied + cached in
// src/print.ts; a non-A4 (label-canvas) template answers slotCount: null.
printRoute.get("/print/a4-template-runtime/:templateId", async (c) => {
  return c.json(await a4TemplateRuntime(c.req.param("templateId")));
});

printRoute.post("/print/preview", async (c) => {
  let body: { templateId?: string; outputMode?: string; params?: Record<string, unknown> };
  try {
    body = await c.req.json();
  } catch {
    throw new HTTPException(400, { message: "invalid JSON body" });
  }
  if (!body?.templateId) throw new HTTPException(400, { message: "template_id_required" });
  return c.json(await renderPreview(body as { templateId: string; outputMode?: string; params?: Record<string, unknown> }));
});
