// Client for the label-printing-center print service. Base URL comes from
// PRINT_API_BASE_URL (config.printApiBaseUrl). The HTTP surface is
// src/routes/print.ts; upstream API doc: docs/backend/print-service.md.

import { HTTPException } from "hono/http-exception";
import { printApiBaseUrl } from "./config.js";

interface PrintEnvelope {
  ok: boolean;
  data?: unknown;
  error?: { code?: string; message?: string };
}

export interface DynamicPrintBody {
  templateId: string;
  printingParams: Record<string, unknown>[];
  printerName?: string;
  // Agent-printer selection (from GET /api/v1/usb/agent-printers) — the
  // service-dynamic-print route targets the given print service + device.
  serviceId?: string;
  deviceKey?: string;
  copies?: number;
  mode?: string;
  orientation?: string;
}

/** Upstream reads (printer list, job status) are quick; prints block until the
 *  job reaches the printer, so they get a generous timeout. */
const READ_TIMEOUT_MS = 10_000;
const PRINT_TIMEOUT_MS = 120_000;

async function readEnvelope(res: Response): Promise<unknown> {
  const body = (await res.json().catch(() => null)) as PrintEnvelope | null;
  if (!res.ok || !body?.ok) {
    const msg = body?.error?.message || res.statusText || "print service error";
    throw new HTTPException(502, { message: `print service: ${msg}` });
  }
  return body.data;
}

async function callPrintService(path: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${printApiBaseUrl()}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (e instanceof HTTPException) throw e;
    throw new HTTPException(502, { message: `print service unreachable: ${(e as Error).message}` });
  }
  return readEnvelope(res);
}

/** GET /api/v1/printers — available system printers. */
export async function listPrinters(): Promise<unknown> {
  const response = await callPrintService("/api/v1/usb/agent-printers", {}, READ_TIMEOUT_MS);

  const printers = (response as any[]).reduce((acc: any[], curr:any) => {
    const all_printer_in_service = curr.printers.filter((p: any) => p.isActive).map((p: any) => ({ ...p, serviceId: curr.serviceId }));
    return acc.concat(all_printer_in_service);
  }, []);
  return printers;
}

/** POST /api/v1/templates/dynamic-print — print one template with params. */
export async function dynamicPrint(payload: DynamicPrintBody): Promise<unknown> {
  return callPrintService(
    "/api/v1/templates/service-dynamic-print",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    PRINT_TIMEOUT_MS,
  );
}

/** POST /api/v1/templates/pdf-download — render one template + params to a
 *  PDF binary for browser download (no printer, no print job). Returns the
 *  raw upstream Response — the caller streams the binary through and must
 *  NOT parse it as the usual JSON envelope. */
export async function downloadPdf(payload: {
  templateId: string;
  printingParams: Record<string, unknown>[];
}): Promise<Response> {
  try {
    return await fetch(`${printApiBaseUrl()}/api/v1/templates/pdf-download`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(PRINT_TIMEOUT_MS),
    });
  } catch (e) {
    throw new HTTPException(502, { message: `print service unreachable: ${(e as Error).message}` });
  }
}

/** POST /api/v1/print/files — forward a direct file print (multipart upload or
 *  JSON with filePath/pdfPath/imagePath) verbatim. */
export async function printFiles(req: Request): Promise<unknown> {
  const headers: Record<string, string> = {};
  const contentType = req.headers.get("content-type");
  if (contentType) headers["Content-Type"] = contentType;
  return callPrintService(
    "/api/v1/print/files",
    {
      method: "POST",
      headers,
      body: req.body,
      // @ts-expect-error Node fetch requires duplex when body is a stream
      duplex: "half",
    },
    PRINT_TIMEOUT_MS,
  );
}

/** GET /api/v1/print/jobs/{jobId} — current status of one print job. */
export async function getPrintJob(jobId: string): Promise<unknown> {
  return callPrintService(`/api/v1/print/jobs/${encodeURIComponent(jobId)}`, {}, READ_TIMEOUT_MS);
}

/** POST /api/v1/render/preview — render one template + params row to a
 *  PNG/PDF without printing (upstream exists but was unproxied until the
 *  label field-mapping admin image preview, spec
 *  docs/superpowers/specs/2026-12-02-label-print-field-mapping-design.md). */
export async function renderPreview(payload: {
  templateId: string;
  outputMode?: string;
  params?: Record<string, unknown>;
}): Promise<unknown> {
  return callPrintService(
    "/api/v1/render/preview",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ outputMode: "png", ...payload }),
    },
    READ_TIMEOUT_MS,
  );
}

export interface A4TemplateRuntime {
  /** A4 grid slots per sheet; null = not an a4-canvas template (label-canvas
   *  single-slot labels have no runtime entry — one row per page). */
  slotCount: number | null;
  /** Associated label template (upstream runtime field) when present. */
  labelTemplateId?: string | null;
}

// A4 templates are static — cache the runtime lookup (owner 2026-12-23:
// the custom-label A4 grid pagination reads slotCount per template).
const runtimeCache = new Map<string, A4TemplateRuntime>();
const cachedAt = new Map<string, number>();
const RUNTIME_CACHE_TTL_MS = 10 * 60_000;

/** GET /api/v1/a4-templates/{templateId}/runtime — A4 grid slotCount for the
 *  client-side pagination. Upstream failure / non-a4 template →
 *  {slotCount: null} (never 502 — the client falls back to its default). */
export async function a4TemplateRuntime(templateId: string): Promise<A4TemplateRuntime> {
  const cached = runtimeCache.get(templateId);
  if (cached && Date.now() - (cachedAt.get(templateId) ?? 0) < RUNTIME_CACHE_TTL_MS) return cached;
  let result: A4TemplateRuntime;
  try {
    const data = await callPrintService(
      `/api/v1/a4-templates/${encodeURIComponent(templateId)}/runtime`,
      {},
      READ_TIMEOUT_MS,
    );
    const raw = data as { slotCount?: unknown; labelTemplate?: unknown };
    const slot = Number(raw?.slotCount);
    const labelTemplateId =
      raw?.labelTemplate && typeof raw.labelTemplate === "object" && "id" in (raw.labelTemplate as object)
        ? String((raw.labelTemplate as { id?: unknown }).id ?? "") || null
        : null;
    result = { slotCount: Number.isFinite(slot) && slot > 0 ? slot : null, labelTemplateId };
  } catch {
    // Not an A4 template (or the service is down) — the client treats this
    // as label-canvas single-slot pagination; the short TTL keeps a
    // transient outage from sticking for the whole cache lifetime.
    result = { slotCount: null };
  }
  runtimeCache.set(templateId, result);
  cachedAt.set(templateId, Date.now());
  return result;
}
