// Auth configuration (spec: docs/superpowers/specs/2026-07-21-real-login-design.md).

import { eq, sql } from "drizzle-orm";
import type { AppDb } from "./db.js";
import { warehouseConfig } from "./db/schema/config.js";
import type { DateCodeFormat, WeekConvention } from "./db/dateCode.js";
import { WEEK_CONVENTIONS, BRAND_DATE_CODE_FORMATS, type BrandDateCodeFormat } from "./db/dateCode.js";

// Re-exported for the admin CRUD validation + clients that read the
// vocabulary off the config module (same list as db/dateCode.ts).
export { BRAND_DATE_CODE_FORMATS };
export type { BrandDateCodeFormat };

// Secret used to sign/verify HS256 JWTs. Set AUTH_SECRET in any real
// deployment; the built-in default keeps local dev zero-config.
const DEV_AUTH_SECRET = "warehouse-dev-only-insecure-auth-secret";

export const authSecret = process.env.AUTH_SECRET ?? DEV_AUTH_SECRET;

if (!process.env.AUTH_SECRET) {
  console.warn("[auth] AUTH_SECRET is not set — using the built-in dev secret. Do not use in production.");
}

// Token TTL in seconds; default 43200 = 12 h (one warehouse shift).
export const authTokenTtlSeconds = Number(process.env.AUTH_TOKEN_TTL_SECONDS ?? 43200);

// ---------------------------------------------------------------------------
// DocPal identity provider (spec: docs/superpowers/specs/2026-08-13-docpal-auth-design.md).
// /auth/login always delegates credential verification to the DocPal API and
// auto-provisions the local users row; DOCPAL_URL is required (login fails
// with 500 when unset). Read at call time so tests can toggle it.
// ---------------------------------------------------------------------------

export function docpalBaseUrl(): string | undefined {
  // trim() guards against stray whitespace/CR from hand-edited env files.
  return process.env.DOCPAL_URL?.trim().replace(/\/+$/, "") || undefined;
}

/** Timeout for each DocPal API call during login. */
export const docpalFetchTimeoutMs = 10_000;

// ---------------------------------------------------------------------------
// Print service (label-printing-center). The backend proxies every print call
// (printer list, template dynamic print, direct file print, job status — see
// src/routes/print.ts) so clients never talk to the print service directly.
// API doc: docs/backend/print-service.md. Read at call time so tests can
// point it at a stub server.
// ---------------------------------------------------------------------------

export function printApiBaseUrl(): string {
  return process.env.PRINT_API_BASE_URL?.trim().replace(/\/+$/, "") || "http://localhost:9003";
}

/** PRINT_STUB_SUCCESS (default off, demo-only): when on, a failed upstream
 *  print in the picking-label flow is recorded as a stubbed success — the
 *  label_prints row (result {stubbed:true, error}) and the inline apply
 *  record still land and the route answers 200, so the operator's inline
 *  print loop keeps going on demo environments without a matching
 *  printer/template. Off = the 502 propagates unchanged. Read at call time
 *  so tests can toggle it. */
export function printStubSuccess(): boolean {
  const v = (process.env.PRINT_STUB_SUCCESS ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

// ---------------------------------------------------------------------------
// DocPal workflow client (spec
// docs/superpowers/specs/2026-10-16-customer-receiving-upload-design.md).
// One static service token authorizes the workflow/file APIs (DocPal confirmed
// the workflow API does not verify it, nor start_user_id — the real logged-in
// admin is sent as creator variables instead). Read at call time so tests can
// point the client at a stub server.
// ---------------------------------------------------------------------------

/** Bearer token for the DocPal workflow/file APIs; unset → 500 docpal_workflow_token_not_configured. */
export function docpalWorkflowToken(): string | undefined {
  return process.env.DOCPAL_WORKFLOW_TOKEN?.trim() || undefined;
}

/** X-Tenant-ID header required by the DocPal workflow API; "demo" on UAT. */
export function docpalTenantId(): string {
  return process.env.DOCPAL_TENANT_ID?.trim() || "demo";
}

/** DocPal workflow definition id for the CN receiving Excel upload (per environment). */
export function docpalCnExcelWorkflowId(): string | undefined {
  return process.env.DOCPAL_CN_EXCEL_WORKFLOW_ID?.trim() || undefined;
}

// ---------------------------------------------------------------------------
// Ad-hoc put-away default sub-inventory (env: ADHOC_PUTAWAY_DEFAULT_SUB).
// Pre-selects the PDA location dropdown for this warehouse instance — one
// instance per warehouse, so one env per docker compose deployment.
// Accepted forms: "orgId:subInventoryCode" (e.g. "2:VMI", unambiguous) or a
// bare sub-inventory code (matched across the allowed orgs; ambiguous →
// ignored with a warning). Validated against org_info in
// listAdHocPutAwayLocations; unset/invalid → no pre-select. Read at call
// time so tests can toggle it.
// ---------------------------------------------------------------------------
export function adhocPutawayDefaultSub(): { orgId?: number; code: string } | undefined {
  const raw = process.env.ADHOC_PUTAWAY_DEFAULT_SUB?.trim();
  if (!raw) return undefined;
  const colon = raw.indexOf(":");
  if (colon === -1) return { code: raw };
  const orgId = Number(raw.slice(0, colon));
  const code = raw.slice(colon + 1);
  if (!Number.isInteger(orgId) || orgId <= 0 || !code) return undefined;
  return { orgId, code };
}

/** DocPal workflow definition id for the CN receiving PDF upload (phase 2).
 *  Falls back to the excel id — both phases kick the same workflow definition. */
export function docpalCnPdfWorkflowId(): string | undefined {
  return process.env.DOCPAL_CN_PDF_WORKFLOW_ID?.trim() || docpalCnExcelWorkflowId();
}

/** DocPal workflow definition id for the CN GIT confirm (收貨完成 → DocPal
 *  人手核對; owner decision 2026-12-23). Unset = the feature is silently off
 *  — finalize/confirm never kick, never record a workflow error, and only log
 *  one debug line. */
export function docpalCnGitConfigWorkflowId(): string | undefined {
  return process.env.DOCPAL_CN_GIT_CONFIG_WORKFLOW_ID?.trim() || undefined;
}

/** Env kill-switch for the CN receiving workflow-status cron (RECEIVING_CN_SYNC=off). */
export function receivingCnSyncDisabled(): boolean {
  return process.env.RECEIVING_CN_SYNC === "off";
}

/** Cron poll interval for the CN receiving workflow status (seconds, default 120). */
export function receivingCnSyncIntervalSec(): number {
  const n = Number(process.env.RECEIVING_CN_SYNC_INTERVAL_SEC ?? 120);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 120;
}

// ---------------------------------------------------------------------------
// CN receiving direct remote pull (opt-in, replaces the upstream-sync wait):
// when a DocPal CN receiving workflow completes, the cron pulls the CN trio
// (receiving_orders_cn / receiving_invoices_cn / receiving_invoice_items_cn)
// straight from the upstream database and inserts it locally instead of
// waiting for the external sync service. REMOTE_CN_DB_URL is a full
// postgres connection string (like DATABASE_URL). Remote layout: same
// column schema as local, but tables carry a "wms_" prefix and live in
// schema "demo" (demo.wms_receiving_orders_cn, …) — REMOTE_CN_DB_SCHEMA
// overrides the schema (default demo). Unset = feature off (upstream-sync
// behavior).
// ---------------------------------------------------------------------------

/** Postgres URL of the upstream DB to pull the CN receiving trio from; unset = off. */
export function receivingCnRemoteDbUrl(): string | undefined {
  return process.env.REMOTE_CN_DB_URL?.trim() || undefined;
}

/** Remote schema holding the wms_-prefixed CN trio (default "demo"). */
export function receivingCnRemoteSchema(): string {
  return process.env.REMOTE_CN_DB_SCHEMA?.trim() || "demo";
}

/** Max seconds a completed CN workflow may wait for its CN order (remote pull
 *  + upstream sync) before the cron marks it failed (default 3600 = 1 h). */
export function receivingCnFinalizeMaxAgeSec(): number {
  const n = Number(process.env.RECEIVING_CN_FINALIZE_MAX_AGE_SEC ?? 3600);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 3600;
}

// ---------------------------------------------------------------------------
// Cancel-invoice ingest cron (spec
// docs/superpowers/specs/2026-11-07-cancel-invoice-putback-design.md).
// Watches the externally-managed cancel_invoice / cancel_invoice_tn tables.
// ---------------------------------------------------------------------------

/** Env kill-switch for the cancel-invoice ingest cron (CANCEL_INVOICE_SYNC=off). */
export function cancelInvoiceSyncDisabled(): boolean {
  return process.env.CANCEL_INVOICE_SYNC === "off";
}

/** Cron poll interval for the cancel-invoice ingest (seconds, default 120). */
export function cancelInvoiceSyncIntervalSec(): number {
  const n = Number(process.env.CANCEL_INVOICE_SYNC_INTERVAL_SEC ?? 120);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 120;
}

// ---------------------------------------------------------------------------
// sync_events housekeeping prune (docs/backend/event-catalog.md):
// sync_events is append-only and unbounded — every backend-committed change
// to a business table adds a row the external sync service reads by id cursor.
// Prune rows older than a retention window (the cursor is far past them by
// then; the id column stays monotonic for the resume cursor). Default 7 days.
// ---------------------------------------------------------------------------

/** Env kill-switch for the sync_events prune cron (SYNC_EVENTS_PRUNE=off). */
export function syncEventsPruneDisabled(): boolean {
  return process.env.SYNC_EVENTS_PRUNE === "off";
}

/** Retention window for sync_events rows in days (default 7). */
export function syncEventsPruneRetentionDays(): number {
  const n = Number(process.env.SYNC_EVENTS_PRUNE_DAYS ?? 7);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 7;
}

/** Cron interval for the sync_events prune (seconds, default 6 h). */
export function syncEventsPruneIntervalSec(): number {
  const n = Number(process.env.SYNC_EVENTS_PRUNE_INTERVAL_SEC ?? 21600);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 21600;
}

// DocPal groupId → local group codes. DocPal has 1 group = 1 role and the
// role carries the permissions (UAT credentials sheet): the API only returns
// groups, so permissions are enforced through this mapping. Two env vars
// hold the DocPal groupIds per access level (comma-separated, whitespace
// tolerated; empty/unset = the defaults below):
//   DOCPAL_ADMIN_GROUPS → local codes admin + PDA Group (full control)
//   DOCPAL_PDA_GROUPS   → local code PDA Group (PDA access only)
// Defaults:
//   Administrators Group → full control                    → admin + PDA Group
//   WMS Admin Group (HK) → WMS Admin: Full Access + PDA    → admin + PDA Group
//   WMS PDA Group (HK)   → PDA: Full Access                → PDA Group
// Dashboard / email-notification groups (WMS Dashboard, MCI MCE, HK TH) map
// to nothing; a user with no mapped group is rejected at login (403).
// Read at call time so tests can toggle the env.
function parseDocpalGroupList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const DEFAULT_ADMIN_GROUPS = "administrators,WMS_Admin_Group_(HK)";
const DEFAULT_PDA_GROUPS = "WMS_PDA_Group_(HK)";

export function docpalAdminGroups(): string[] {
  return parseDocpalGroupList(process.env.DOCPAL_ADMIN_GROUPS?.trim() || DEFAULT_ADMIN_GROUPS);
}

export function docpalPdaGroups(): string[] {
  return parseDocpalGroupList(process.env.DOCPAL_PDA_GROUPS?.trim() || DEFAULT_PDA_GROUPS);
}

/** Built from the env lists above: DocPal groupId → local group codes. */
export function docpalGroupMapping(): Record<string, string[]> {
  const mapping: Record<string, string[]> = {};
  for (const id of docpalAdminGroups()) mapping[id] = ["admin", "PDA Group"];
  for (const id of docpalPdaGroups()) mapping[id] = mapping[id] ?? ["PDA Group"];
  return mapping;
}

// ---------------------------------------------------------------------------
// Flow config (spec: docs/superpowers/specs/2026-08-10-flow-config-design.md).
// Per-warehouse flow settings, merged over the defaults below:
//
//   { "steps": { "picking": { "allocation": { "allowDockStock": false } } },
//     "allowedOrgIds": [2, 3],
//     "outdatedStockYears": 2,
//     "receivingSubInventoryRules": [
//       { "orgIds": [140, 143],
//         "patterns": [ { "poNoPattern": "319*", "subInventoryCode": "SZHK2" } ],
//         "default": "STORE1" } ],
//     "pickingFromSubinventoryOrgs": [
//       { "orgId": 143, "fromSubinventories": ["SZHK2", "GZHK2"] } ]
//     "dateCodeDisplayTemplate": "[date_code][coo]",
//     "receivingOrderNameTemplate": "[batch_no]",
//     "pickingShelfScan": "off",
//     "dateCodeFormat": "wwyy",
//     "pdaListTemplates": { "receiving": { "title": "[name]", "meta": "[supplier_name] · [delivery_date]" } } }
//
// dateCodeDisplayTemplate (spec 2026-09-17-date-code-display-template-design.md):
// free-form display template for lot date code / lot code / COO / COW in admin
// receiving/picking detail screens; placeholders [date_code] [lot_code] [coo]
// [cow], a placeholder with an empty field renders as "". Default "[date_code][coo]".
//
// receivingOrderNameTemplate (spec 2026-09-21-receiving-order-name-template-design.md):
// free-form display template for the receiving order NAME shown on the PDA and
// in the admin receiving list/detail; placeholders [batch_no] [invoice_no]
// [supplier_code] [supplier_name] [delivery_date] [date_code], an empty field
// renders as "", an all-empty render falls back to batch_no. The backend
// computes `displayName` on the receiving list/detail responses from this.
// Default "[batch_no]" (= batch_no only, the pre-template behavior).
//
// pdaListTemplates (spec 2026-09-21-pda-list-row-templates-design.md):
// per-PDA-list {title, meta} free-form templates for the six PDA list pages
// (receiving, picking, put-away, goods-verify, verify); missing
// lists/fields keep the built-in defaults (= today's hardcoded rows). Served
// to the PDA via GET /config `listTemplates` and applied client-side.
// DEPRECATED by pdaViewConfig (still accepted; see below).
//
// dateCodeFormat (spec 2026-10-22-datecode-format-config-design.md): the
// date-code format the receiving enclave uses — upstream receiving data and
// physical supplier labels ("wwyy" = e.g. KOA's WWYY, "yyww" = e.g. SZ).
// Canonical storage downstream of receiving is ALWAYS YYWW; conversion happens
// at the boundaries (src/db/dateCode.ts toCanonicalDateCode / toLabelDateCode).
// Default "wwyy".
//
// dateCodeWeekConvention (spec 2026-12-02-datecode-week-convention-design.md):
// the week-numbering convention used when RENDERING date codes for people /
// printing customer labels — "iso" (default) = ISO-8601 Monday-start (the
// storage convention); "sunday" = Sunday-start with Jan 1 always in week 1.
// Render-only: storage, comparisons and supplier decode stay ISO; the
// conversion runs inside the render helpers with the lot's exact date (when
// the brand codec carries day precision, e.g. KOA) winning over the
// Monday-anchor fallback. Served on GET /config.
//
// dateCodeBrandFormats (spec 2026-11-24-brand-datecode-display-design.md):
// per-brand DISPLAY date-code formats — parts.brand → "wwyy" | "yyww" |
// "yymm" | "yymmdd" | "mmyy" (e.g. {"NCC":"yymm"} so NCC reels render 2611,
// matching
// the YYMM printed on the physical label). Display-only: canonical storage,
// compares and scan validation stay YYWW; clients resolve the override via
// GET /config and fall back to dateCodeFormat for brands not listed.
// Default {}.
//
// pdaViewConfig (spec 2026-10-04-pda-app-rewrite-design.md): the PDA view
// layout config — per-list {title, meta (1–2 lines), chip} templates (the six
// lists above plus stock-search) and per-detail-page {itemFields,
// expandedFields} allow-lists (receivingDetail also carries defaultGrouping).
// Unknown list keys, chip fields, and detail fields are rejected at
// validation. Served fully-resolved to the PDA via GET /config `viewConfig`.
// Migration: a list with NO pdaViewConfig override still honors a customized
// pdaListTemplates entry (old configs keep rendering their customization).
//
// allowedOrgIds (spec 2026-09-01-flow-config-allowed-org-ids-design.md):
// org_id partitions this warehouse accepts; [] = all orgs (no filtering).
// When set, PDA-facing list/detail queries hide rows with another (or NULL)
// org_id via src/db/org-filter.ts.
//
// receivingSubInventoryRules (spec 2026-09-02-receiving-subinventory-rules-design.md):
// rule groups applied at receiving confirm-arrival — an item whose org_id is
// in a group's orgIds gets sub_inventory_code from the first matching
// poNoPattern glob ("*" = catch-all), or the group's default when no pattern
// matches (null = unchanged). Orgs in no group stay unchanged. [] = off.
//
// pickingFromSubinventoryOrgs (spec 2026-09-03-picking-from-subinventory-orgs-design.md):
// transfer-order conversion for allocation — a picking item whose
// additional_data.from_subinventory is in a group's fromSubinventories is
// matched against stock in the group's orgId; its sub_inventory_code comes
// from the SAME receivingSubInventoryRules above, evaluated with the item's
// additional_data.order_no (fallback: additional_data.po_no, else the group
// default) under the converted org (no receiving-rule match → the
// from_subinventory code itself). Items with no matching group keep the
// order's location pair. [] = off.
//
// Resolution order (loadFlowConfig, called once at boot from db.ts):
//   1. FLOW_CONFIG env var (JSON) — always wins when set (tests, Vercel)
//   2. warehouse_config row key "flow" (seeded per warehouse; a missing row
//      is created with {} = defaults)
// Unset everywhere = defaults (every step enabled except the opt-in
// `receiving-cn` CN-receiving step, dock stock allocatable = current
// cross-dock behavior). Changes need a backend restart (the PDA fetches
// GET /config once after login). `goods-verify` gates the day-end job,
// picking.allocation.allowDockStock=false makes put-away a hard gate for
// allocation; the rest only hide PDA home tiles.
//
// Legacy fallback: when FLOW_CONFIG is unset, FLOW_STEPS_DISABLED
// (comma-separated step keys, e.g. "goods-verify,verify") still disables those
// steps on top of the DB row (deprecated — a startup warning says to move the
// flags into the row). Both FLOW_CONFIG and FLOW_STEPS_DISABLED set →
// FLOW_CONFIG wins with a warning.
// ---------------------------------------------------------------------------

export const FLOW_STEPS = [
  "receiving",
  "receiving-cn",
  "put-away",
  "picking",
  "label-printing",
  "labeling",
  "label-check",
  "goods-verify",
  "verify",
  "packaging",
  "shipping",
  "put-back",
  "stock-search",
  "ad-hoc-put-away",
  "shelf-exchange",
  "internal-transfer",
] as const;
export type FlowStep = (typeof FLOW_STEPS)[number];

/** Retired step keys (pack-at-verify phase 2, 2026-11-21): stored flow
 *  configs may still carry them — the validator skips them silently instead
 *  of failing boot / the admin PUT round-trip. Truly unknown keys still
 *  throw. */
const RETIRED_FLOW_STEPS: readonly string[] = ["measuring"];

export interface PickingAllocationConfig {
  /** false = received stock must be put away (inventory_lots) before it can allocate. */
  allowDockStock: boolean;
}

export type PutAwaySuggestShelf = "existing-stock" | "off";

export interface PutAwayConfig {
  /** true = confirming a receiving arrival auto-creates a put_away_tasks row. */
  autoCreateTasks: boolean;
  /** Per-item shelf suggestion strategy in task responses ("off" = no hint). */
  suggestShelf: PutAwaySuggestShelf;
  /** true = the PDA put-away detail shows per-part checkboxes so the operator
   *  can shelve whole parts without scanning labels (spec
   *  2026-11-04-put-away-skip-scan-design.md). Batch fields come from the
   *  receiving declaration, not the physical label. */
  skipScan: boolean;
}

/** One po_no glob pattern → sub_inventory_code mapping inside a rule group. */
export interface SubInventoryPatternRule {
  /** po_no glob pattern: "*" matches any run of characters, everything else
   *  is literal — "319*" prefix, "*W" suffix, "11*W" both, "*" catch-all
   *  (matches a NULL po_no too). */
  poNoPattern: string;
  /** sub_inventory_code stamped on matching items. */
  subInventoryCode: string;
}

/** Confirm-arrival sub-inventory defaulting rule group (spec
 *  2026-09-02-receiving-subinventory-rules-design.md). An item enters the
 *  group when its org_id ∈ orgIds; its patterns are then tried in order
 *  (first match wins), falling back to `default`. Sets only
 *  sub_inventory_code — org_id is never rewritten. */
export interface SubInventoryRuleGroup {
  /** Item org_ids the group applies to. */
  orgIds: number[];
  /** Ordered glob patterns, first match wins. */
  patterns: SubInventoryPatternRule[];
  /** Stamped when the org matches but no pattern does; null = leave unchanged. */
  default: string | null;
}

/** Transfer-order location conversion group (spec
 *  2026-09-03-picking-from-subinventory-orgs-design.md). A picking item whose
 *  additional_data.from_subinventory is in fromSubinventories allocates
 *  against orgId; its sub-inventory comes from the receiving
 *  sub-inventory rules evaluated with the item's additional_data.order_no
 *  (fallback: additional_data.po_no, else the group default; no match →
 *  the from_subinventory code itself). */
export interface FromSubinventoryOrgGroup {
  /** Converted org_id used for allocation matching. */
  orgId: number;
  /** Exact additional_data.from_subinventory codes (case-sensitive). */
  fromSubinventories: string[];
}

/** PDA list pages whose rows get configurable title/meta templates (spec
 *  2026-09-21-pda-list-row-templates-design.md). */
export const PDA_LIST_KEYS = [
  "receiving",
  "picking",
  "put-away",
  "goods-verify",
  "verify",
] as const;
export type PdaListKey = (typeof PDA_LIST_KEYS)[number];

/** Retired PDA list keys (pack-at-verify phase 2): stored pdaListTemplates /
 *  pdaViewConfig.lists entries are skipped, not rejected. */
const RETIRED_PDA_LIST_KEYS: readonly string[] = ["measuring"];

export interface PdaListTemplate {
  title: string;
  meta: string;
}

export type PdaListTemplates = Record<PdaListKey, PdaListTemplate>;

/** Picking shelf-scan mode (spec
 *  2026-10-02-picking-shelf-scan-config-design.md):
 *  off           — today's behavior; deduction follows the allocation's lot.
 *  require-match — a shelf/box scan is required first and must equal the
 *                  allocation lot's location.
 *  require-any   — shelf scan required, other shelves allowed; stock is
 *                  deducted from the actually-scanned shelf's lot. */
export type PickingShelfScanMode = "off" | "require-match" | "require-any";

export const PICKING_SHELF_SCAN_MODES: readonly PickingShelfScanMode[] = ["off", "require-match", "require-any"];

export const DATE_CODE_FORMATS: readonly DateCodeFormat[] = ["wwyy", "yyww"];

/** Goods-verify (每日盤點) mode (spec
 *  docs/superpowers/specs/2026-11-18-goods-verify-count-mode-design.md):
 *  confirm — PDA one-press pure confirmation of the shelf movement summary
 *            (the HK way, default);
 *  count   — PDA blind-counts per-line quantities, an admin compares them
 *            against live shelf totals and confirms or rejects (other
 *            warehouses). */
export type GoodsVerifyMode = "confirm" | "count";

export const GOODS_VERIFY_MODES: readonly GoodsVerifyMode[] = ["confirm", "count"];

export interface GoodsVerifyConfig {
  mode: GoodsVerifyMode;
}

/** CN receiving extras (owner decision 2026-12-14): the truck-manifest-style
 *  direct put-away can extend to the ordinary per-invoice excel uploads. */
export interface ReceivingCnConfig {
  /** true = a locally decoded ordinary excel upload (single-invoice files,
   *  mode-less) skips the admin confirm → PDA scan chain like a manifest:
   *  the order is created in_hand (received_qty = line_qty) with the CN
   *  put-away task in the same tx. Default false — the scan chain runs. */
  directPutAway: boolean;
}

export interface FlowConfig {
  steps: Record<FlowStep, { enabled: boolean }>;
  pickingAllocation: PickingAllocationConfig;
  putAway: PutAwayConfig;
  /** Label apply+verify mode (spec 2026-11-28-labeling-apply-verify): "labeling"
   *  default — apply+verify pairing at the labeling stage; "inline" — at the
   *  label-PRINTING stage: scan a reel → print ONE label → verify → next. */
  labelingApplyMode: "labeling" | "inline";
  goodsVerify: GoodsVerifyConfig;
  /** Per-box packaging entries (spec 2026-11-23-packaging-per-box-entries):
   *  packaging confirm gains a per-box mode (size / net / gross / COO per
   *  box). Off by default — only warehouses that weigh boxes flip it on. */
  packagingBoxEntries: boolean;
  /** Org partitions this warehouse accepts; [] = all orgs (no filtering). */
  allowedOrgIds: number[];
  /** Stock age threshold (years): a lot whose WWYY date code is older counts
   *  as outdated in the admin stock-search summary. Default 2. */
  outdatedStockYears: number;
  /** Receiving sub-inventory defaulting rule groups; [] = feature off. */
  receivingSubInventoryRules: SubInventoryRuleGroup[];
  /** Transfer-order from_subinventory → org conversion groups; [] = off. */
  pickingFromSubinventoryOrgs: FromSubinventoryOrgGroup[];
  /** Display template for lot date code + COO etc. in admin screens; placeholders
   *  [date_code] [lot_code] [coo] [cow], empty field renders empty. */
  dateCodeDisplayTemplate: string;
  /** Per-brand display date-code formats (spec 2026-11-24): brand →
   *  "wwyy" | "yyww" | "yymm" | "yymmdd" | "mmyy". Display-only — canonical
   *  storage stays YYWW; {} = every brand uses dateCodeFormat. */
  dateCodeBrandFormats: Record<string, BrandDateCodeFormat>;
  /** Display template for the receiving order name on PDA + admin screens;
   *  placeholders [batch_no] [invoice_no] [supplier_code] [supplier_name]
   *  [delivery_date] [date_code]. Backend-computed `displayName`. */
  receivingOrderNameTemplate: string;
  /** Per-PDA-list {title, meta} display templates (fully resolved). */
  pdaListTemplates: PdaListTemplates;
  /** PDA view-config overrides (validated partial, as stored). Absent list
   *  entries fall back to pdaListTemplates customizations, then defaults —
   *  see the pdaViewConfig() accessor. */
  pdaViewConfig: PdaViewConfigOverrides;
  /** Picking shelf-scan mode; default "off". */
  pickingShelfScan: PickingShelfScanMode;
  /** Picking scan-record mode (2026-11-19 aggregate scan-record spec):
   *  "item" (default) = per-line item-bound scans; "aggregate" = the PDA
   *  posts order-level reel scans (POST /picking-orders/:id/scan-reel),
   *  one package row per scan with per-part room checks. */
  pickingScanRecord: "item" | "aggregate";
  /** Admin picking-list download options (spec
   *  2026-12-03-sz-picking-per-line-and-picking-list-options-design.md). */
  pickingList: PickingListConfig;
  /** Label/upstream (receiving enclave) date-code format; canonical storage
   *  downstream of receiving is always YYWW. Default "wwyy" (spec
   *  2026-10-22-datecode-format-config-design.md). */
  dateCodeFormat: DateCodeFormat;
  /** Week-numbering convention for RENDERING date codes (customer labels /
   *  screens): "iso" (default) = ISO Monday-start; "sunday" = Sunday-start,
   *  Jan 1 always week 1. Render-only — storage stays ISO (spec
   *  2026-12-02-datecode-week-convention-design.md). */
  dateCodeWeekConvention: WeekConvention;
  /** CN receiving extras; default { directPutAway: false }. */
  receivingCn: ReceivingCnConfig;
}

/** Built-in defaults — reproduce the PDA's hardcoded list rows. */
export function defaultPdaListTemplates(): PdaListTemplates {
  return {
    receiving: { title: "[name]", meta: "[supplier_name] · [delivery_date]" },
    picking: { title: "[order_no]", meta: "[customer_code] · [po_no]" },
    "put-away": { title: "[batch_no]", meta: "[supplier_name]" },
    "goods-verify": { title: "[wcl_item_no]", meta: "[shelf_code] · [box_id]" },
    verify: { title: "[order_no]", meta: "[rescanned_qty]/[total_qty] · [remaining_count]" },
  };
}

/** Pre-pack-at-verify default for the `verify` list (retired box queue). A
 *  stored row equal to this was never customized — it must not override the
 *  new pack-queue default through the legacy-merge customization check. */
const LEGACY_VERIFY_TEMPLATE = { title: "[shipping_box_id]", meta: "[order_nos] · [destination_country]" };

/** PDA list pages addressable by pdaViewConfig.lists — the pdaListTemplates
 *  lists plus stock-search (spec 2026-10-04-pda-app-rewrite-design.md) and the
 *  labeling queue (spec 2026-10-28-picking-labeling-step-design.md; labeling
 *  never had a legacy pdaListTemplates entry), the label-printing queue
 *  (spec 2026-11-02-label-printing-step-design.md) and the packaging queue
 *  (spec 2026-11-10-packaging-shipping-steps-design.md). */
export const PDA_VIEW_LIST_KEYS = [...PDA_LIST_KEYS, "stock-search", "label-printing", "labeling", "packaging"] as const;
export type PdaViewListKey = (typeof PDA_VIEW_LIST_KEYS)[number];

/** Fully-resolved view config for one PDA list row. meta holds 1–2 templates. */
export interface PdaListViewConfig {
  title: string;
  meta: string[];
  chip: string;
}

export const PDA_DETAIL_GROUPINGS = ["invoice", "carton", "part-no"] as const;
export type PdaDetailGrouping = (typeof PDA_DETAIL_GROUPINGS)[number];

export interface PdaReceivingDetailViewConfig {
  defaultGrouping: PdaDetailGrouping;
  itemFields: string[];
  expandedFields: string[];
}

/** Collapsed-row format for detail pages that support it (picking detail
 *  today): "allocations" = required qty + per-allocation source chips;
 *  "fields" = the itemFields-driven meta line. */
export type PdaDetailCollapsedStyle = "allocations" | "fields";

export interface PdaDetailViewConfig {
  collapsedStyle?: PdaDetailCollapsedStyle;
  itemFields: string[];
  expandedFields: string[];
  /** pickingDetail only: the PDA picking detail/scan pages' merge-by-part
   *  row grouping default (spec 2026-12-03-sz-picking-per-line-and-picking-
   *  list-options-design.md). true (default) = one row per part no; false =
   *  one row per order line (不合拼). The user can still toggle per session. */
  mergeByPart?: boolean;
}

/** Admin picking-list download options (flow-config key "pickingList").
 *  itemOrder "line" keeps the current created-date row order; "partNo"
 *  orders rows like the admin detail flat view (part_no, created_date, id).
 *  dateCodeLayoutOption shows the 同行/分行 date-code picker next to the
 *  admin download button; the chosen layout rides ?dateCodes= per download. */
export interface PickingListConfig {
  itemOrder: "line" | "partNo";
  dateCodeLayoutOption: boolean;
}

export const PICKING_LIST_ITEM_ORDERS = ["line", "partNo"] as const;
export type PickingListItemOrder = (typeof PICKING_LIST_ITEM_ORDERS)[number];

/** Rendering option carried on the picking-list document (route-stamped
 *  from ?dateCodes=; default "per-row"). "same-row" collapses a line's
 *  allocations into its single product row (SZ layout only). */
export type PickingListDateCodeLayout = "per-row" | "same-row";
export const PICKING_LIST_DATE_CODE_LAYOUTS: readonly PickingListDateCodeLayout[] = ["per-row", "same-row"];

/** Fully resolved PDA view config (resolved onto GET /config as viewConfig). */
export interface PdaViewConfig {
  lists: Record<PdaViewListKey, PdaListViewConfig>;
  receivingDetail: PdaReceivingDetailViewConfig;
  pickingDetail: PdaDetailViewConfig;
  putAwayDetail: PdaDetailViewConfig;
}

/** Validated partial as stored under the flow-config pdaViewConfig key. */
export interface PdaViewConfigOverrides {
  lists?: Partial<Record<PdaViewListKey, Partial<PdaListViewConfig>>>;
  receivingDetail?: Partial<PdaReceivingDetailViewConfig>;
  pickingDetail?: Partial<PdaDetailViewConfig>;
  putAwayDetail?: Partial<PdaDetailViewConfig>;
}

/** Chip field catalog per list ("none" = no chip rendered). */
export const PDA_LIST_CHIP_FIELDS: Record<PdaViewListKey, readonly string[]> = {
  receiving: ["status", "remaining_items", "pending_picking_orders", "none"],
  picking: ["status", "allocation_status", "working_by_name", "none"],
  "put-away": ["status", "unboxed_items", "received_items", "none"],
  "goods-verify": ["status", "verified_by", "none"],
  // Pack queue (spec 2026-11-20-pack-at-verify): the `verify` list key stays,
  // its meaning changes — pack progress chips.
  verify: ["remaining_count", "rescanned_qty", "working_by_name", "none"],
  "stock-search": ["none"],
  "label-printing": ["status", "allocation_status", "working_by_name", "labelCount", "none"],
  labeling: ["status", "allocation_status", "working_by_name", "labelCount", "none"],
  packaging: ["none", "boxCount", "packageCount"],
};

/** Item/expanded field allow-lists per detail page. */
export const PDA_DETAIL_FIELDS: Record<
  "receivingDetail" | "pickingDetail" | "putAwayDetail",
  readonly string[]
> = {
  receivingDetail: [
    "wcl_item_no", "part_no", "expected_qty", "received_qty", "po_no", "po_line",
    "box_id", "date_code", "lot_code", "coo", "cow",
    "reserved_qty", "picked_qty", "put_away_qty", "available_qty",
  ],
  pickingDetail: [
    "wcl_item_no", "part_no", "qty", "picked_qty", "allocated_qty", "status",
    "shelf_code", "box_id", "date_code", "lot_code", "coo", "cow", "source",
  ],
  putAwayDetail: [
    "wcl_item_no", "part_no", "expected_qty", "received_qty", "remaining_qty",
    "po_no", "box_id", "date_code", "lot_code", "coo", "cow", "suggested_shelf",
  ],
};

/** Built-in defaults — reproduce the PDA's current rendering. */
export function defaultPdaViewConfig(): PdaViewConfig {
  const listDefaults = defaultPdaListTemplates();
  const lists = Object.fromEntries(
    PDA_LIST_KEYS.map((key) => [
      key,
      { title: listDefaults[key].title, meta: [listDefaults[key].meta], chip: "status" },
    ]),
  ) as Record<PdaViewListKey, PdaListViewConfig>;
  // Pack queue (spec 2026-11-20-pack-at-verify): the `verify` key styles the
  // pack queue now — order no + pack progress.
  lists["verify"] = { title: "[order_no]", meta: ["[rescanned_qty]/[total_qty] · [remaining_count]"], chip: "remaining_count" };
  lists["stock-search"] = { title: "[wcl_item_no]", meta: ["[part_no]"], chip: "none" };
  lists["label-printing"] = { title: "[order_no]", meta: ["[customer_code] · [ship_to]"], chip: "labelCount" };
  lists["labeling"] = { title: "[order_no]", meta: ["[customer_code] · [ship_to]"], chip: "labelCount" };
  lists["packaging"] = { title: "[order_no]", meta: ["[customer_code] · [ship_to]"], chip: "boxCount" };
  return {
    lists,
    receivingDetail: {
      defaultGrouping: "invoice",
      itemFields: ["wcl_item_no", "expected_qty", "po_no", "po_line"],
      expandedFields: [
        "expected_qty", "box_id", "po_line", "reserved_qty", "picked_qty",
        "put_away_qty", "available_qty", "date_code", "lot_code", "coo", "cow",
      ],
    },
    pickingDetail: {
      collapsedStyle: "allocations",
      itemFields: ["wcl_item_no", "qty", "picked_qty"],
      expandedFields: ["allocated_qty", "shelf_code", "box_id", "date_code", "lot_code", "coo", "cow", "source"],
      mergeByPart: true,
    },
    putAwayDetail: {
      itemFields: ["wcl_item_no", "expected_qty", "remaining_qty", "suggested_shelf"],
      expandedFields: ["received_qty", "po_no", "box_id", "date_code", "lot_code", "coo", "cow"],
    },
  };
}

function defaultFlowConfig(): FlowConfig {
  const steps = Object.fromEntries(FLOW_STEPS.map((s) => [s, { enabled: true }])) as FlowConfig["steps"];
  // CN receiving (spec 2026-10-16-customer-receiving-upload-design.md) is the
  // alternative receiving flow: off unless a warehouse enables the step
  // (disabling standard `receiving`). The packaging stage (打包, spec
  // 2026-11-10-packaging-shipping-steps-design.md) is likewise opt-in — off by
  // default, each warehouse flips it on via /admin/flow-config. `shipping`
  // (寄出) gates the admin /shipping nav link only and stays default-on
  // (today's ship feed unchanged). Every other step defaults to enabled.
  steps["receiving-cn"] = { enabled: false };
  steps["packaging"] = { enabled: false };
  // Standalone label-check stage (檢查, spec
  // 2026-12-01-label-check-step-design.md): opt-in — with it on, 貼標 is
  // confirm-only and the item-label pairing verify runs in its own queue
  // before pack. Each warehouse enables it via /admin/flow-config.
  steps["label-check"] = { enabled: false };
  return {
    steps,
    pickingAllocation: { allowDockStock: true },
    putAway: { autoCreateTasks: false, suggestShelf: "existing-stock", skipScan: false },
    labelingApplyMode: "labeling" as const,
    goodsVerify: { mode: "confirm" },
    packagingBoxEntries: false,
    allowedOrgIds: [],
    outdatedStockYears: 2,
    receivingSubInventoryRules: [],
    pickingFromSubinventoryOrgs: [],
    dateCodeDisplayTemplate: "[date_code][coo]",
    dateCodeBrandFormats: {},
    receivingOrderNameTemplate: "[batch_no]",
    pdaListTemplates: defaultPdaListTemplates(),
    pdaViewConfig: {},
    pickingShelfScan: "require-match",
    // Default "require-match" (2026-12-01): shelf scan required — the item must
    // have stock on the scanned shelf (checked at scan time).
    // Default "aggregate" (2026-11-19): one scan = one package row, per-part
    // room checks — the scan record is the truth of what ships. Warehouses
    // on the legacy per-line flow opt out with pickingScanRecord: "item".
    pickingScanRecord: "aggregate",
    pickingList: { itemOrder: "line", dateCodeLayoutOption: false },
    dateCodeFormat: "wwyy",
    dateCodeWeekConvention: "iso",
    receivingCn: { directPutAway: false },
  };
}

function parseFlowStepsDisabled(raw: string | undefined): FlowStep[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is FlowStep => (FLOW_STEPS as readonly string[]).includes(s));
}

/** Parse + validate FLOW_CONFIG JSON over the defaults (exported for tests). */
export function parseFlowConfig(raw: string | undefined): FlowConfig {
  if (!raw) {
    const cfg = defaultFlowConfig();
    for (const step of parseFlowStepsDisabled(process.env.FLOW_STEPS_DISABLED)) {
      cfg.steps[step].enabled = false;
    }
    return cfg;
  }
  if (process.env.FLOW_STEPS_DISABLED) {
    console.warn("[config] both FLOW_CONFIG and FLOW_STEPS_DISABLED are set — FLOW_CONFIG wins, FLOW_STEPS_DISABLED is ignored.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("[config] FLOW_CONFIG is not valid JSON");
  }
  return mergeFlowConfigJson(parsed);
}

/** Validate one receivingSubInventoryRules entry. Legacy flat shapes are
 *  normalized to a group: {orgIds, poNoPattern, subInventoryCode} →
 *  {orgIds, patterns: […], default: null}, and the oldest {…, poNoPrefix}
 *  form maps the prefix to the glob `prefix + "*"` (`""` → `"*"`) — stored
 *  rows keep loading after each shape change. */
function validateSubInventoryRule(rule: unknown, index: number): SubInventoryRuleGroup {
  const at = `flow config.receivingSubInventoryRules[${index}]`;
  if (typeof rule !== "object" || rule === null || Array.isArray(rule)) {
    throw new Error(`[config] ${at} must be an object`);
  }
  const raw = rule as Record<string, unknown>;
  if ("patterns" in raw) return validateSubInventoryRuleGroup(raw, at);
  // legacy flat rule → single-pattern group
  const { orgIds, poNoPattern, poNoPrefix, subInventoryCode, ...rest } = raw;
  const unknown = Object.keys(rest);
  if (unknown.length > 0) throw new Error(`[config] ${at}: unknown key "${unknown[0]}"`);
  const group: SubInventoryRuleGroup = {
    orgIds: validateRuleOrgIds(orgIds, at),
    patterns: [{ poNoPattern: legacyPoNoPattern(poNoPattern, poNoPrefix, at), subInventoryCode: validateRuleCode(subInventoryCode, at) }],
    default: null,
  };
  return group;
}

function validateSubInventoryRuleGroup(raw: Record<string, unknown>, at: string): SubInventoryRuleGroup {
  const { orgIds, patterns, default: def, ...rest } = raw;
  const unknown = Object.keys(rest);
  if (unknown.length > 0) throw new Error(`[config] ${at}: unknown key "${unknown[0]}"`);
  if (!Array.isArray(patterns)) {
    throw new Error(`[config] ${at}.patterns must be an array`);
  }
  return {
    orgIds: validateRuleOrgIds(orgIds, at),
    patterns: patterns.map((p, i) => {
      const pat = `${at}.patterns[${i}]`;
      if (typeof p !== "object" || p === null || Array.isArray(p)) {
        throw new Error(`[config] ${pat} must be an object`);
      }
      const { poNoPattern, subInventoryCode, ...pRest } = p as Record<string, unknown>;
      const pUnknown = Object.keys(pRest);
      if (pUnknown.length > 0) throw new Error(`[config] ${pat}: unknown key "${pUnknown[0]}"`);
      if (typeof poNoPattern !== "string" || poNoPattern === "") {
        throw new Error(`[config] ${pat}.poNoPattern must be a non-empty glob string ("*" = catch-all)`);
      }
      return { poNoPattern, subInventoryCode: validateRuleCode(subInventoryCode, pat) };
    }),
    default: validateRuleDefault(def, at),
  };
}

function validateRuleOrgIds(orgIds: unknown, at: string): number[] {
  if (!Array.isArray(orgIds) || orgIds.length === 0 || orgIds.some((v) => !Number.isInteger(v))) {
    throw new Error(`[config] ${at}.orgIds must be a non-empty array of integers`);
  }
  return orgIds as number[];
}

function validateRuleCode(code: unknown, at: string): string {
  if (typeof code !== "string" || code === "") {
    throw new Error(`[config] ${at}.subInventoryCode must be a non-empty string`);
  }
  return code;
}

function validateRuleDefault(def: unknown, at: string): string | null {
  if (def === undefined || def === null) return null;
  if (typeof def !== "string" || def === "") {
    throw new Error(`[config] ${at}.default must be a non-empty string or null`);
  }
  return def;
}

function legacyPoNoPattern(poNoPattern: unknown, poNoPrefix: unknown, at: string): string {
  if (poNoPattern !== undefined) {
    if (typeof poNoPattern !== "string" || poNoPattern === "") {
      throw new Error(`[config] ${at}.poNoPattern must be a non-empty glob string ("*" = catch-all)`);
    }
    return poNoPattern;
  }
  if (poNoPrefix !== undefined) {
    if (typeof poNoPrefix !== "string") {
      throw new Error(`[config] ${at}.poNoPrefix must be a string`);
    }
    return poNoPrefix === "" ? "*" : `${poNoPrefix}*`;
  }
  throw new Error(`[config] ${at}: needs patterns[] (or legacy poNoPattern/poNoPrefix)`);
}

/** Validate one pickingFromSubinventoryOrgs entry. */
function validateFromSubinventoryOrgGroup(rule: unknown, index: number): FromSubinventoryOrgGroup {
  const at = `flow config.pickingFromSubinventoryOrgs[${index}]`;
  if (typeof rule !== "object" || rule === null || Array.isArray(rule)) {
    throw new Error(`[config] ${at} must be an object`);
  }
  const { orgId, fromSubinventories, ...rest } = rule as Record<string, unknown>;
  const unknown = Object.keys(rest);
  if (unknown.length > 0) throw new Error(`[config] ${at}: unknown key "${unknown[0]}"`);
  if (!Number.isInteger(orgId)) {
    throw new Error(`[config] ${at}.orgId must be an integer`);
  }
  if (
    !Array.isArray(fromSubinventories) ||
    fromSubinventories.length === 0 ||
    fromSubinventories.some((v) => typeof v !== "string" || v === "")
  ) {
    throw new Error(`[config] ${at}.fromSubinventories must be a non-empty array of non-empty strings`);
  }
  return { orgId: orgId as number, fromSubinventories: fromSubinventories as string[] };
}

/** Validate one flow-config pdaViewConfig value → PdaViewConfigOverrides. */
function validatePdaViewConfig(value: unknown): PdaViewConfigOverrides {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("[config] flow config.pdaViewConfig must be an object");
  }
  const out: PdaViewConfigOverrides = {};
  for (const [section, sectionValue] of Object.entries(value as Record<string, unknown>)) {
    if (section === "lists") {
      if (typeof sectionValue !== "object" || sectionValue === null || Array.isArray(sectionValue)) {
        throw new Error("[config] flow config.pdaViewConfig.lists must be an object keyed by PDA list key");
      }
      const lists: NonNullable<PdaViewConfigOverrides["lists"]> = {};
      for (const [listKey, listValue] of Object.entries(sectionValue as Record<string, unknown>)) {
        const at = `flow config.pdaViewConfig.lists.${listKey}`;
        if (RETIRED_PDA_LIST_KEYS.includes(listKey)) continue;
        if (!(PDA_VIEW_LIST_KEYS as readonly string[]).includes(listKey)) {
          throw new Error(`[config] flow config.pdaViewConfig.lists: unknown list key "${listKey}"`);
        }
        if (typeof listValue !== "object" || listValue === null || Array.isArray(listValue)) {
          throw new Error(`[config] ${at} must be an object with optional title/meta/chip`);
        }
        const list: Partial<PdaListViewConfig> = {};
        for (const [slot, slotValue] of Object.entries(listValue as Record<string, unknown>)) {
          if (slot === "title") {
            if (typeof slotValue !== "string" || slotValue.trim() === "") {
              throw new Error(`[config] ${at}.title must be a non-empty string`);
            }
            list.title = slotValue;
          } else if (slot === "meta") {
            if (!Array.isArray(slotValue) || slotValue.length < 1 || slotValue.length > 2 ||
                slotValue.some((v) => typeof v !== "string" || v.trim() === "")) {
              throw new Error(`[config] ${at}.meta must be an array of 1-2 non-empty strings`);
            }
            list.meta = slotValue as string[];
          } else if (slot === "chip") {
            const chips = PDA_LIST_CHIP_FIELDS[listKey as PdaViewListKey];
            if (typeof slotValue !== "string" || !chips.includes(slotValue)) {
              throw new Error(`[config] ${at}.chip must be one of: ${chips.join(", ")}`);
            }
            list.chip = slotValue;
          } else {
            throw new Error(`[config] ${at}: unknown key "${slot}"`);
          }
        }
        lists[listKey as PdaViewListKey] = list;
      }
      out.lists = lists;
      continue;
    }
    if (section === "receivingDetail" || section === "pickingDetail" || section === "putAwayDetail") {
      if (typeof sectionValue !== "object" || sectionValue === null || Array.isArray(sectionValue)) {
        throw new Error(`[config] flow config.pdaViewConfig.${section} must be an object`);
      }
      const at = `flow config.pdaViewConfig.${section}`;
      const catalog = PDA_DETAIL_FIELDS[section];
      const detail: {
        defaultGrouping?: PdaDetailGrouping;
        collapsedStyle?: PdaDetailCollapsedStyle;
        itemFields?: string[];
        expandedFields?: string[];
        mergeByPart?: boolean;
      } = {};
      for (const [slot, slotValue] of Object.entries(sectionValue as Record<string, unknown>)) {
        if (slot === "defaultGrouping") {
          if (section !== "receivingDetail") {
            throw new Error(`[config] ${at}: unknown key "defaultGrouping"`);
          }
          if (typeof slotValue !== "string" || !(PDA_DETAIL_GROUPINGS as readonly string[]).includes(slotValue)) {
            throw new Error(`[config] ${at}.defaultGrouping must be one of: ${PDA_DETAIL_GROUPINGS.join(", ")}`);
          }
          detail.defaultGrouping = slotValue as PdaDetailGrouping;
        } else if (slot === "collapsedStyle") {
          if (section !== "pickingDetail") {
            throw new Error(`[config] ${at}: unknown key "collapsedStyle"`);
          }
          if (slotValue !== "allocations" && slotValue !== "fields") {
            throw new Error(`[config] ${at}.collapsedStyle must be one of: allocations, fields`);
          }
          detail.collapsedStyle = slotValue;
        } else if (slot === "itemFields" || slot === "expandedFields") {
          if (!Array.isArray(slotValue) || slotValue.length === 0 ||
              slotValue.some((v) => typeof v !== "string" || v.trim() === "")) {
            throw new Error(`[config] ${at}.${slot} must be a non-empty array of non-empty strings`);
          }
          for (const field of slotValue as string[]) {
            if (!catalog.includes(field)) {
              throw new Error(`[config] ${at}.${slot}: unknown field "${field}"`);
            }
          }
          detail[slot] = slotValue as string[];
        } else if (slot === "mergeByPart") {
          if (section !== "pickingDetail") {
            throw new Error(`[config] ${at}: unknown key "mergeByPart"`);
          }
          if (typeof slotValue !== "boolean") {
            throw new Error(`[config] ${at}.mergeByPart must be a boolean`);
          }
          detail.mergeByPart = slotValue;
        } else {
          throw new Error(`[config] ${at}: unknown key "${slot}"`);
        }
      }
      out[section] = detail;
      continue;
    }
    throw new Error(`[config] flow config.pdaViewConfig: unknown key "${section}"`);
  }
  return out;
}

/** Validate a partial flow-config JSON object and merge it over the defaults.
 *  Shared by the FLOW_CONFIG env path and the warehouse_config DB row. */
export function mergeFlowConfigJson(parsed: unknown): FlowConfig {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("[config] flow config must be a JSON object");
  }

  const cfg = defaultFlowConfig();
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (key === "allowedOrgIds") {
      if (!Array.isArray(value) || value.some((v) => !Number.isInteger(v))) {
        throw new Error("[config] flow config.allowedOrgIds must be an array of integers");
      }
      cfg.allowedOrgIds = value as number[];
      continue;
    }
    if (key === "outdatedStockYears") {
      if (!Number.isInteger(value) || (value as number) < 1) {
        throw new Error("[config] flow config.outdatedStockYears must be a positive integer");
      }
      cfg.outdatedStockYears = value as number;
      continue;
    }
    if (key === "receivingSubInventoryRules") {
      if (!Array.isArray(value)) {
        throw new Error("[config] flow config.receivingSubInventoryRules must be an array");
      }
      cfg.receivingSubInventoryRules = value.map((rule, i) => validateSubInventoryRule(rule, i));
      continue;
    }
    if (key === "pickingFromSubinventoryOrgs") {
      if (!Array.isArray(value)) {
        throw new Error("[config] flow config.pickingFromSubinventoryOrgs must be an array");
      }
      const groups = value.map((rule, i) => validateFromSubinventoryOrgGroup(rule, i));
      const seen = new Set<string>();
      for (const g of groups) {
        for (const code of g.fromSubinventories) {
          if (seen.has(code)) {
            throw new Error(`[config] flow config.pickingFromSubinventoryOrgs: duplicate from_subinventory "${code}"`);
          }
          seen.add(code);
        }
      }
      cfg.pickingFromSubinventoryOrgs = groups;
      continue;
    }
    if (key === "dateCodeDisplayTemplate") {
      if (typeof value !== "string" || value.trim() === "") {
        throw new Error("[config] flow config.dateCodeDisplayTemplate must be a non-empty string");
      }
      cfg.dateCodeDisplayTemplate = value;
      continue;
    }
    if (key === "dateCodeBrandFormats") {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("[config] flow config.dateCodeBrandFormats must be an object keyed by parts.brand");
      }
      const formats: Record<string, BrandDateCodeFormat> = {};
      for (const [brand, fmt] of Object.entries(value as Record<string, unknown>)) {
        const at = `flow config.dateCodeBrandFormats.${brand}`;
        if (typeof brand !== "string" || brand.trim() === "") {
          throw new Error(`[config] ${at}: brand key must be a non-empty string`);
        }
        if (typeof fmt !== "string" || !(BRAND_DATE_CODE_FORMATS as readonly string[]).includes(fmt)) {
          throw new Error(`[config] ${at}: must be one of ${BRAND_DATE_CODE_FORMATS.join(" | ")}`);
        }
        formats[brand.trim()] = fmt as BrandDateCodeFormat;
      }
      cfg.dateCodeBrandFormats = formats;
      continue;
    }
    if (key === "receivingOrderNameTemplate") {
      if (typeof value !== "string" || value.trim() === "") {
        throw new Error("[config] flow config.receivingOrderNameTemplate must be a non-empty string");
      }
      cfg.receivingOrderNameTemplate = value;
      continue;
    }
    if (key === "pdaListTemplates") {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("[config] flow config.pdaListTemplates must be an object keyed by PDA list key");
      }
      for (const [listKey, listValue] of Object.entries(value as Record<string, unknown>)) {
        const at = `flow config.pdaListTemplates.${listKey}`;
        if (RETIRED_PDA_LIST_KEYS.includes(listKey)) continue;
        if (!(PDA_LIST_KEYS as readonly string[]).includes(listKey)) {
          throw new Error(`[config] flow config.pdaListTemplates: unknown list key "${listKey}"`);
        }
        if (typeof listValue !== "object" || listValue === null || Array.isArray(listValue)) {
          throw new Error(`[config] ${at} must be an object with optional title/meta strings`);
        }
        for (const [slot, slotValue] of Object.entries(listValue as Record<string, unknown>)) {
          if (slot !== "title" && slot !== "meta") {
            throw new Error(`[config] ${at}: unknown key "${slot}"`);
          }
          if (typeof slotValue !== "string" || slotValue.trim() === "") {
            throw new Error(`[config] ${at}.${slot} must be a non-empty string`);
          }
          cfg.pdaListTemplates[listKey as PdaListKey][slot] = slotValue;
        }
      }
      continue;
    }
    if (key === "pickingShelfScan") {
      if (typeof value !== "string" || !(PICKING_SHELF_SCAN_MODES as readonly string[]).includes(value)) {
        throw new Error('[config] flow config.pickingShelfScan must be "off", "require-match", or "require-any"');
      }
      cfg.pickingShelfScan = value as PickingShelfScanMode;
      continue;
    }
    if (key === "pickingScanRecord") {
      if (typeof value !== "string" || !(["item", "aggregate"] as readonly string[]).includes(value)) {
        throw new Error('[config] flow config.pickingScanRecord must be "item" or "aggregate"');
      }
      cfg.pickingScanRecord = value as "item" | "aggregate";
      continue;
    }
    if (key === "dateCodeFormat") {
      if (typeof value !== "string" || !(DATE_CODE_FORMATS as readonly string[]).includes(value)) {
        throw new Error('[config] flow config.dateCodeFormat must be "wwyy" or "yyww"');
      }
      cfg.dateCodeFormat = value as DateCodeFormat;
      continue;
    }
    if (key === "dateCodeWeekConvention") {
      if (typeof value !== "string" || !(WEEK_CONVENTIONS as readonly string[]).includes(value)) {
        throw new Error(`[config] flow config.dateCodeWeekConvention must be one of ${WEEK_CONVENTIONS.join(" | ")}`);
      }
      cfg.dateCodeWeekConvention = value as WeekConvention;
      continue;
    }
    if (key === "pickingList") {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("[config] flow config.pickingList must be an object");
      }
      for (const [slot, slotValue] of Object.entries(value as Record<string, unknown>)) {
        if (slot === "itemOrder") {
          if (typeof slotValue !== "string" || !(PICKING_LIST_ITEM_ORDERS as readonly string[]).includes(slotValue)) {
            throw new Error('[config] flow config.pickingList.itemOrder must be "line" or "partNo"');
          }
          cfg.pickingList.itemOrder = slotValue as PickingListItemOrder;
        } else if (slot === "dateCodeLayoutOption") {
          if (typeof slotValue !== "boolean") {
            throw new Error("[config] flow config.pickingList.dateCodeLayoutOption must be a boolean");
          }
          cfg.pickingList.dateCodeLayoutOption = slotValue;
        } else {
          throw new Error(`[config] flow config.pickingList: unknown key "${slot}"`);
        }
      }
      continue;
    }
    if (key === "pdaViewConfig") {
      cfg.pdaViewConfig = validatePdaViewConfig(value);
      continue;
    }
    if (key === "receivingCn") {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("[config] flow config.receivingCn must be an object");
      }
      for (const [slot, slotValue] of Object.entries(value as Record<string, unknown>)) {
        if (slot !== "directPutAway") {
          throw new Error(`[config] flow config.receivingCn: unknown key "${slot}"`);
        }
        if (typeof slotValue !== "boolean") {
          throw new Error("[config] flow config.receivingCn.directPutAway must be a boolean");
        }
        cfg.receivingCn.directPutAway = slotValue;
      }
      continue;
    }
    if (key !== "steps") throw new Error(`[config] flow config: unknown key "${key}"`);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("[config] flow config.steps must be an object");
    }
    for (const [step, stepCfg] of Object.entries(value as Record<string, unknown>)) {
      if (RETIRED_FLOW_STEPS.includes(step)) continue;
      if (!(FLOW_STEPS as readonly string[]).includes(step)) {
        throw new Error(`[config] flow config.steps: unknown step "${step}"`);
      }
      if (typeof stepCfg !== "object" || stepCfg === null || Array.isArray(stepCfg)) {
        throw new Error(`[config] flow config.steps["${step}"] must be an object`);
      }
      for (const [stepKey, stepValue] of Object.entries(stepCfg as Record<string, unknown>)) {
        if (stepKey === "enabled") {
          if (typeof stepValue !== "boolean") {
            throw new Error(`[config] flow config.steps["${step}"].enabled must be a boolean`);
          }
          cfg.steps[step as FlowStep].enabled = stepValue;
        } else if (stepKey === "allocation" && step === "picking") {
          if (typeof stepValue !== "object" || stepValue === null || Array.isArray(stepValue)) {
            throw new Error('[config] flow config.steps.picking.allocation must be an object');
          }
          for (const [allocKey, allocValue] of Object.entries(stepValue as Record<string, unknown>)) {
            if (allocKey !== "allowDockStock") {
              throw new Error(`[config] flow config.steps.picking.allocation: unknown key "${allocKey}"`);
            }
            if (typeof allocValue !== "boolean") {
              throw new Error("[config] flow config.steps.picking.allocation.allowDockStock must be a boolean");
            }
            cfg.pickingAllocation.allowDockStock = allocValue;
          }
        } else if (stepKey === "autoCreateTasks" && step === "put-away") {
          if (typeof stepValue !== "boolean") {
            throw new Error('[config] flow config.steps["put-away"].autoCreateTasks must be a boolean');
          }
          cfg.putAway.autoCreateTasks = stepValue;
        } else if (stepKey === "suggestShelf" && step === "put-away") {
          if (stepValue !== "existing-stock" && stepValue !== "off") {
            throw new Error('[config] flow config.steps["put-away"].suggestShelf must be "existing-stock" or "off"');
          }
          cfg.putAway.suggestShelf = stepValue;
        } else if (stepKey === "skipScan" && step === "put-away") {
          if (typeof stepValue !== "boolean") {
            throw new Error('[config] flow config.steps["put-away"].skipScan must be a boolean');
          }
          cfg.putAway.skipScan = stepValue;
        } else if (stepKey === "applyMode" && step === "labeling") {
          if (stepValue !== "labeling" && stepValue !== "inline") {
            throw new Error('[config] flow config.steps["labeling"].applyMode must be "labeling" or "inline"');
          }
          cfg.labelingApplyMode = stepValue;
        } else if (stepKey === "boxEntries" && step === "packaging") {
          if (typeof stepValue !== "boolean") {
            throw new Error('[config] flow config.steps["packaging"].boxEntries must be a boolean');
          }
          cfg.packagingBoxEntries = stepValue;
        } else if (stepKey === "mode" && step === "goods-verify") {
          if (typeof stepValue !== "string" || !(GOODS_VERIFY_MODES as readonly string[]).includes(stepValue)) {
            throw new Error('[config] flow config.steps["goods-verify"].mode must be "confirm" or "count"');
          }
          cfg.goodsVerify.mode = stepValue as GoodsVerifyMode;
        } else {
          throw new Error(`[config] flow config.steps["${step}"]: unknown key "${stepKey}"`);
        }
      }
    }
  }

  if (!cfg.steps["put-away"].enabled && !cfg.pickingAllocation.allowDockStock) {
    throw new Error(
      "[config] flow config conflict: put-away disabled + picking.allocation.allowDockStock=false — stock could never become allocatable",
    );
  }
  if (!cfg.steps.picking.enabled && !cfg.pickingAllocation.allowDockStock) {
    console.warn("[config] flow config: picking is disabled — picking.allocation has no effect.");
  }
  if (!cfg.steps["put-away"].enabled && cfg.putAway.autoCreateTasks) {
    console.warn('[config] flow config: put-away is disabled — put-away.autoCreateTasks has no effect.');
  }
  return cfg;
}

let flowConfig = parseFlowConfig(process.env.FLOW_CONFIG);

/** warehouse_config key holding the flow-config JSON. */
export const FLOW_CONFIG_KEY = "flow";

/**
 * Resolve the active flow config (called once at boot from db.ts):
 * FLOW_CONFIG env wins when set; otherwise the warehouse_config "flow" row
 * (seeded per warehouse — a missing row is created with {} = defaults).
 * An invalid DB value throws here, i.e. fails boot, never mid-transaction.
 */
export async function loadFlowConfig(db: AppDb): Promise<FlowConfig> {
  if (process.env.FLOW_CONFIG) {
    flowConfig = parseFlowConfig(process.env.FLOW_CONFIG);
    return flowConfig;
  }
  const rows = await db
    .select()
    .from(warehouseConfig)
    .where(eq(warehouseConfig.key, FLOW_CONFIG_KEY));
  const value = rows[0]?.value;
  if (value === undefined) {
    await db.insert(warehouseConfig).values({ key: FLOW_CONFIG_KEY, value: {} }).onConflictDoNothing();
  }
  const cfg = mergeFlowConfigJson(value ?? {});
  // Legacy FLOW_STEPS_DISABLED still disables steps on top of the DB row when
  // FLOW_CONFIG is unset — deprecated, move the flags into the row.
  const legacy = parseFlowStepsDisabled(process.env.FLOW_STEPS_DISABLED);
  if (legacy.length > 0) {
    console.warn("[config] FLOW_STEPS_DISABLED is deprecated — set steps.<step>.enabled=false in the warehouse_config 'flow' row instead.");
    for (const step of legacy) cfg.steps[step].enabled = false;
  }
  flowConfig = cfg;
  return flowConfig;
}

export function isStepEnabled(step: FlowStep): boolean {
  return flowConfig.steps[step].enabled;
}

/** Picking allocation policy (spec §schema). */
export function allowDockStock(): boolean {
  return flowConfig.pickingAllocation.allowDockStock;
}

/** Put-away config (spec 2026-08-10-put-away-tasks-design.md). */
export function putAwayConfig(): PutAwayConfig {
  return flowConfig.putAway;
}

/** Label apply+verify mode (spec 2026-11-28-labeling-apply-verify). */
export function labelingApplyMode(): "labeling" | "inline" {
  return flowConfig.labelingApplyMode;
}

/** Goods-verify mode (spec 2026-11-18-goods-verify-count-mode-design.md). */
export function goodsVerify(): GoodsVerifyConfig {
  return flowConfig.goodsVerify;
}

/** Per-box packaging entries gate (spec 2026-11-23-packaging-per-box-entries). */
export function packagingBoxEntries(): boolean {
  return flowConfig.packagingBoxEntries;
}

/** Org partitions this warehouse accepts; [] = all orgs (no filtering). */
export function allowedOrgIds(): number[] {
  return flowConfig.allowedOrgIds;
}

/** Stock age threshold (years) for the outdated count in stock-search summary. */
export function outdatedStockYears(): number {
  return flowConfig.outdatedStockYears;
}

/** Display template for lot date code + COO in admin screens (spec
 *  docs/superpowers/specs/2026-09-17-date-code-display-template-design.md). */
export function dateCodeDisplayTemplate(): string {
  return flowConfig.dateCodeDisplayTemplate;
}

/** Display template for the receiving order name on PDA + admin screens (spec
 *  docs/superpowers/specs/2026-09-21-receiving-order-name-template-design.md). */
export function receivingOrderNameTemplate(): string {
  return flowConfig.receivingOrderNameTemplate;
}

/** Per-PDA-list {title, meta} display templates (spec
 *  docs/superpowers/specs/2026-09-21-pda-list-row-templates-design.md). */
export function pdaListTemplates(): PdaListTemplates {
  return flowConfig.pdaListTemplates;
}

/** Fully-resolved PDA view config (spec
 *  docs/superpowers/specs/2026-10-04-pda-app-rewrite-design.md). Resolution per
 *  list: pdaViewConfig.lists override → legacy pdaListTemplates customization
 *  (only when the whole list entry is absent) → built-in default. */
export function pdaViewConfig(): PdaViewConfig {
  const resolved = defaultPdaViewConfig();
  const overrides = flowConfig.pdaViewConfig;
  const listDefaults = defaultPdaListTemplates();
  for (const key of PDA_VIEW_LIST_KEYS) {
    const listOverride = overrides.lists?.[key];
    if (listOverride) {
      resolved.lists[key] = { ...resolved.lists[key], ...listOverride };
      continue;
    }
    if ((PDA_LIST_KEYS as readonly string[]).includes(key)) {
      const legacy = flowConfig.pdaListTemplates[key as PdaListKey];
      const def = listDefaults[key as PdaListKey];
      const isRetiredDefault = key === "verify" && legacy.title === LEGACY_VERIFY_TEMPLATE.title && legacy.meta === LEGACY_VERIFY_TEMPLATE.meta;
      if (!isRetiredDefault && (legacy.title !== def.title || legacy.meta !== def.meta)) {
        resolved.lists[key] = { ...resolved.lists[key], title: legacy.title, meta: [legacy.meta] };
      }
    }
  }
  resolved.receivingDetail = { ...resolved.receivingDetail, ...overrides.receivingDetail };
  resolved.pickingDetail = { ...resolved.pickingDetail, ...overrides.pickingDetail };
  resolved.putAwayDetail = { ...resolved.putAwayDetail, ...overrides.putAwayDetail };
  return resolved;
}

/** Picking shelf-scan mode (spec
 *  docs/superpowers/specs/2026-10-02-picking-shelf-scan-config-design.md). */
export function pickingShelfScan(): PickingShelfScanMode {
  return flowConfig.pickingShelfScan;
}

/** Picking scan-record mode (2026-11-19 aggregate scan-record spec). */
/** Admin picking-list download options (spec
 *  2026-12-03-sz-picking-per-line-and-picking-list-options-design.md). */
export function pickingListConfig(): PickingListConfig {
  return flowConfig.pickingList;
}

export function pickingScanRecord(): "item" | "aggregate" {
  return flowConfig.pickingScanRecord;
}

/** Label/upstream (receiving enclave) date-code format; canonical storage is
 *  always YYWW (spec docs/superpowers/specs/2026-10-22-datecode-format-config-design.md). */
export function dateCodeFormat(): DateCodeFormat {
  return flowConfig.dateCodeFormat;
}

/** Week-numbering convention for date-code RENDERING (spec
 *  docs/superpowers/specs/2026-12-02-datecode-week-convention-design.md):
 *  render-only, storage stays ISO. Default "iso". */
export function dateCodeWeekConvention(): WeekConvention {
  return flowConfig.dateCodeWeekConvention;
}

// Per-brand display date-code overrides read from brand_config
// (spec 2026-12-02-brand-config-qr-profiles-design.md) — the flow config
// dateCodeBrandFormats map stays as a deprecated override channel, brand_config
// values win. Loaded at boot (db.ts after loadFlowConfig) and refreshed by the
// brand-configs admin CRUD onWrite; GET /config serves the merged map.
let brandDateCodeOverrides: Record<string, BrandDateCodeFormat> = {};

/** Refresh the brand_config date-code overrides (called at boot + onWrite). */
export async function loadBrandDateCodeFormats(db: AppDb): Promise<void> {
  const rows = await db.execute<{ brand: string; fmt: string | null }>(
    sql`SELECT brand, date_code_format AS fmt FROM brand_config WHERE date_code_format IS NOT NULL`
  );
  const formats: Record<string, BrandDateCodeFormat> = {};
  for (const row of Array.from(rows as Iterable<{ brand: string; fmt: string | null }>)) {
    if (row.fmt && (BRAND_DATE_CODE_FORMATS as readonly string[]).includes(row.fmt)) {
      formats[row.brand] = row.fmt as BrandDateCodeFormat;
    }
  }
  brandDateCodeOverrides = formats;
}

/** Per-brand display date-code formats — flow config map merged with (and
 *  overridden by) brand_config.date_code_format; {} = no overrides. */
export function dateCodeBrandFormats(): Record<string, BrandDateCodeFormat> {
  return { ...flowConfig.dateCodeBrandFormats, ...brandDateCodeOverrides };
}

/** CN receiving flow flag (spec 2026-10-16-customer-receiving-upload-design.md):
 *  backed by the `receiving-cn` flow step — a warehouse disables the standard
 *  `receiving` step and enables `receiving-cn`. Exposed on GET /config. */
export function cnReceiving(): boolean {
  return flowConfig.steps["receiving-cn"].enabled;
}

/** CN excel direct put-away switch (owner decision 2026-12-14): ordinary
 *  per-invoice excel uploads create the order in_hand + the CN put-away task
 *  in the same tx (truck-manifest semantics) instead of the admin confirm →
 *  PDA scan chain. Default false. Exposed on GET /config. */
export function receivingCnDirectPutAway(): boolean {
  return flowConfig.receivingCn.directPutAway;
}

/** Confirm-arrival sub-inventory defaulting rule groups; [] = feature off. */
export function receivingSubInventoryRules(): SubInventoryRuleGroup[] {
  return flowConfig.receivingSubInventoryRules;
}

/** Transfer-order from_subinventory → org conversion groups; [] = off. */
export function pickingFromSubinventoryOrgs(): FromSubinventoryOrgGroup[] {
  return flowConfig.pickingFromSubinventoryOrgs;
}

/** Current effective flow config (post-boot resolution). */
export function getFlowConfig(): FlowConfig {
  return flowConfig;
}

/**
 * Apply a validated config at runtime (admin console PUT /admin/flow-config).
 * Callers skip this when the FLOW_CONFIG env override is active.
 */
export function applyFlowConfig(cfg: FlowConfig): void {
  flowConfig = cfg;
}

/** Test-only override (env is read once at import time). Pass [] to reset.
 *  Preserves the pickingShelfScan knob — these tests predate the
 *  require-match default (2026-12-01) and pin their own mode where needed. */
export function _setFlowStepsDisabledForTests(disabled: FlowStep[]): void {
  const shelfScanMode = flowConfig.pickingShelfScan;
  flowConfig = defaultFlowConfig();
  flowConfig.pickingShelfScan = shelfScanMode;
  for (const step of disabled) flowConfig.steps[step].enabled = false;
}

/** Test-only enable override — `_setFlowStepsDisabledForTests` only disables,
 *  and opt-in steps (label-check etc.) default disabled. */
export function _setFlowStepsEnabledForTests(enabled: FlowStep[]): void {
  for (const step of enabled) flowConfig.steps[step].enabled = true;
}

/** Test-only override for the picking allocation policy. */
export function _setPickingAllocationForTests(allocation: Partial<PickingAllocationConfig>): void {
  flowConfig.pickingAllocation = { ...flowConfig.pickingAllocation, ...allocation };
}

/** Test-only override for the put-away config. */
export function _setPutAwayConfigForTests(putAway: Partial<PutAwayConfig>): void {
  flowConfig.putAway = { ...flowConfig.putAway, ...putAway };
}

/** Test-only override for the CN receiving extras (directPutAway switch). */
export function _setReceivingCnForTests(partial: Partial<ReceivingCnConfig>): void {
  flowConfig.receivingCn = { ...flowConfig.receivingCn, ...partial };
}

/** Test-only override for the goods-verify mode. */
export function _setGoodsVerifyConfigForTests(goodsVerifyCfg: Partial<GoodsVerifyConfig>): void {
  flowConfig.goodsVerify = { ...flowConfig.goodsVerify, ...goodsVerifyCfg };
}

/** Test-only override for the accepted org partitions. */
export function _setAllowedOrgIdsForTests(orgs: number[]): void {
  flowConfig.allowedOrgIds = orgs;
}

/** Test-only override for the outdated-stock age threshold. */
export function _setOutdatedStockYearsForTests(years: number): void {
  flowConfig.outdatedStockYears = years;
}

/** Test-only override for the picking-list download options. */
export function _setPickingListForTests(partial: Partial<PickingListConfig>): void {
  flowConfig.pickingList = { ...flowConfig.pickingList, ...partial };
}

/** Test-only override for the picking shelf-scan mode. */
export function _setPickingShelfScanForTests(mode: PickingShelfScanMode): void {
  flowConfig.pickingShelfScan = mode;
}

/** Test-only override for the label/upstream date-code format. */
export function _setDateCodeFormatForTests(format: DateCodeFormat): void {
  flowConfig.dateCodeFormat = format;
}

/** Test-only override for the date-code render week convention. */
export function _setDateCodeWeekConventionForTests(convention: WeekConvention): void {
  flowConfig.dateCodeWeekConvention = convention;
}

/** Test-only override for the CN receiving flow flag. */
export function _setCnReceivingForTests(value: boolean): void {
  flowConfig.steps["receiving-cn"].enabled = value;
}

/** Test-only override for the per-box packaging entries gate. */
export function _setPackagingBoxEntriesForTests(value: boolean): void {
  flowConfig.packagingBoxEntries = value;
}

/** Test-only override for the label apply+verify mode (inline gate tests). */
export function _setLabelingApplyModeForTests(mode: "labeling" | "inline"): void {
  flowConfig.labelingApplyMode = mode;
}

/** Test-only override for one opt-in step (packaging etc. — default-off steps
 *  need an enable path; `_setFlowStepsDisabledForTests` only disables). */
export function _setStepEnabledForTests(step: FlowStep, value: boolean): void {
  flowConfig.steps[step].enabled = value;
}

/** Test-only override for the receiving sub-inventory defaulting rules. */
export function _setReceivingSubInventoryRulesForTests(rules: SubInventoryRuleGroup[]): void {
  flowConfig.receivingSubInventoryRules = rules;
}

/** Test-only override for the transfer-order from_subinventory → org groups. */
export function _setPickingFromSubinventoryOrgsForTests(groups: FromSubinventoryOrgGroup[]): void {
  flowConfig.pickingFromSubinventoryOrgs = groups;
}

/** Test-only override for the receiving order name display template. */
export function _setReceivingOrderNameTemplateForTests(template: string): void {
  flowConfig.receivingOrderNameTemplate = template;
}

/** Test-only full reset to the built-in defaults (e.g. after loadFlowConfig tests).
 *  Preserves the pickingShelfScan knob — these tests predate the require-match
 *  default (2026-12-01) and pin their own mode where needed. */
export function _resetFlowConfigForTests(): void {
  const shelfScanMode = flowConfig.pickingShelfScan;
  flowConfig = defaultFlowConfig();
  flowConfig.pickingShelfScan = shelfScanMode;
}
