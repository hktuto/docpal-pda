import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { newId } from "../../db/id.js";
import { and, asc, eq, or, ilike, sql, type SQL } from "drizzle-orm";
import { db } from "../../db.js";
import {
  shelves,
  suppliers,
  supplierProfiles,
  parts,
  countryList,
  dateCodeCounterPeriods,
  customerAccounts,
  labelPrintRules,
  inventoryLabels,
  brandConfig,
  qrCodeProfiles,
} from "../../db/schema/index.js";
import { parseRequiredFields, type RequiredField } from "../../db/requiredFields.js";
import { createCrudRouter, reqStr, optStr, reqInt, reqNum, optInt, optStrArray, optJson, optBool, reqBool, reqLabelType, reqLabelSource, reqConditions, optDateCodeFormat } from "./crud.js";
import { invalidateDecodeCache } from "../../decode/cache.js";
import { parseQrRaw } from "../../decode/codecs.js";
import { listDateCodePeriods } from "../../db/dateCodePeriods.js";
import { loadBrandDateCodeFormats, dateCodeFormat } from "../../config.js";
import { actorFrom } from "../../auth/middleware.js";
import { docpalBaseUrl } from "../../config.js";
import { queryAll } from "../../db/query.js";
import { adminFlowEditsRoute } from "./flowEdits.js";
import { adminSubInventoriesRoute } from "./subInventories.js";
import { adminSubInventoryShareGroupsRoute } from "./subInventoryShareGroups.js";
import { adminIssuesRoute } from "./issues.js";
import { adminAppDownloadRoute } from "./appDownload.js";
import { adminFlowConfigRoute } from "./flowConfig.js";
import { adminReceivingShipperRoute } from "./receivingShipper.js";
import { adminPutawayRecordsRoute } from "./putawayRecords.js";
import { adminPartsLookupRoute } from "./partsLookup.js";
import { adminCustItemLookupRoute } from "./custItemLookup.js";
import { adminCustPartRefsRoute } from "./custPartRefs.js";
import { adminPickingListRoute } from "./pickingList.js";
import { shelfBatchImportRoute } from "./shelfBatchImport.js";
import { adminAllocationRoute } from "./allocation.js";
import { adminPartAvailabilityRoute } from "./partAvailability.js";
import { adminPartLedgerRoute } from "./partLedger.js";
import { adminUserProfilesRoute } from "./userProfiles.js";
import {
  adminLabelPrintRulesRoute,
  normalizePrintParams,
  normalizeVerifyConfig,
} from "./labelPrintRules.js";
import { adminLabelMappingRoute } from "./labelMapping.js";
import { adminCustomerProfilesRoute } from "./customerProfiles.js";
import { adminOutdatedWarningsRoute } from "./outdatedWarnings.js";
import { adHocPutAwayRoute } from "./adHocPutAway.js";
import { adminTestPickingOrderRoute } from "./testPickingOrder.js";
import { adminVmiPickingOrderRoute } from "./vmiPickingOrder.js";
import { adminReceivingCnRoute } from "./receivingCn.js";
import { adminTaskAssignmentsRoute } from "./taskAssignments.js";
import { adminCancelRecordsRoute } from "./cancelRecords.js";
import { adminGoodsVerifyRoute } from "./goodsVerify.js";
import { adminInternalTransferRoute } from "./internalTransferOrders.js";
import { adminBugReportsRoute } from "./bugReports.js";
import { adminSequencesRoute } from "./sequences.js";
import { adminCustomLabelPrintsRoute } from "./customLabelPrints.js";
import { uatInventoryWipeRoute } from "./uatInventoryWipe.js";
import { adminScanPartExceptionsRoute } from "./scanPartExceptions.js";
import { shelfInventoryImportRoute } from "./shelfInventoryImport.js";
import { parseScopeEntries, type UserScopeEntry } from "../../db/user-scope.js";

// Optional id on create: use the client's when given, else generate one.
function optId(body: Record<string, unknown>): string {
  const v = body.id;
  return typeof v === "string" && v.trim() !== "" ? v.trim() : newId();
}

// brand_config.required_fields body field: enum-validated array (spec
// 2026-12-17-brand-required-fields). []/null → null (no enforcement); a bad
// entry or duplicate is a 400.
function parseRequiredFieldsOr400(raw: unknown): RequiredField[] | null {
  if (raw === undefined || raw === null) return null;
  const parsed = parseRequiredFields(raw);
  if (!parsed) {
    throw new HTTPException(400, {
      message: "requiredFields must be an array of date_code|coo|cow|lot_code without duplicates",
    });
  }
  return parsed.length > 0 ? parsed : null;
}

// shelves.sub_inventory_scopes body field: [{ orgId, code }] pairs, []/null →
// null (shared shelf). Shape-validated only (no org_info existence check —
// createCrudRouter callbacks are sync).
function optScopes(body: Record<string, unknown>): UserScopeEntry[] | null {
  const entries = parseScopeEntries(body.subInventoryScopes);
  return entries.length > 0 ? entries : null;
}

export const adminRoute = new Hono();

// Admin-group gate (audit 2026-11-03 #1): the global JWT middleware proves
// identity only; every /admin/* mutation and read below is admin-only EXCEPT
// the three reference reads the PDA uses as its master data
// (services/adapters/backendWarehouse.ts — GET shelves/suppliers/countries).
const PDA_REFERENCE_READS = new Set(["/admin/shelves", "/admin/suppliers", "/admin/countries"]);
adminRoute.use("*", async (c, next) => {
  if (c.req.method === "GET" && PDA_REFERENCE_READS.has(c.req.path)) return next();
  if (!actorFrom(c)?.groupCodes.includes("admin")) {
    throw new HTTPException(403, { message: "forbidden" });
  }
  return next();
});

// Mounted with .route() like every other sub-router below — calling
// `shelfBatchImportRoute.fetch(c.req, ...)` hands the sub-app the ORIGINAL
// full path (/admin/shelves/batch-import) while it only routes "/", so every
// request fell through to its 404.
adminRoute.route("/shelves/batch-import", shelfBatchImportRoute);
adminRoute.route(
  "/shelves",
  createCrudRouter({
    table: shelves,
    pk: shelves.code,
    create: (b) => ({
      id: optId(b),
      code: reqStr(b, "code"),
      displayName: optStr(b, "displayName"),
      zone: optStr(b, "zone"),
      // [] collapses to null (shared shelf), same as user_profiles scopes.
      subInventoryScopes: optScopes(b),
      warning: optStr(b, "warning"),
    }),
    update: (b) => ({
      ...(b.zone !== undefined && { zone: optStr(b, "zone") }),
      ...(b.displayName !== undefined && { displayName: optStr(b, "displayName") }),
      ...(b.subInventoryScopes !== undefined && { subInventoryScopes: optScopes(b) }),
      ...(b.warning !== undefined && { warning: optStr(b, "warning") }),
      lastUpdateDate: new Date(),
    }),
  })
);

adminRoute.route(
  "/suppliers",
  createCrudRouter({
    table: suppliers,
    pk: suppliers.id,
    create: (b) => ({
      id: optId(b),
      code: reqStr(b, "code"),
      name: reqStr(b, "name"),
      shortName: optStr(b, "shortName"),
    }),
    update: (b) => ({
      ...(b.code !== undefined && { code: reqStr(b, "code") }),
      ...(b.name !== undefined && { name: reqStr(b, "name") }),
      ...(b.shortName !== undefined && { shortName: optStr(b, "shortName") }),
    }),
  })
);

// Brand-level config + QR profiles (spec 2026-12-02-brand-config-qr-profiles-
// design.md): writes refresh the decode template cache and the brand date-code
// display overrides.
function refreshBrandDerivedCaches(): void {
  invalidateDecodeCache();
  void loadBrandDateCodeFormats(db);
}

adminRoute.route(
  "/brand-configs",
  createCrudRouter({
    table: brandConfig,
    pk: brandConfig.id,
    onWrite: refreshBrandDerivedCaches,
    create: (b) => ({
      id: optId(b),
      brand: reqStr(b, "brand"),
      barcodeTypes: optStrArray(b, "barcodeTypes"),
      outdatedLimitMonths: optInt(b, "outdatedLimitMonths"),
      dateCodeFormat: optDateCodeFormat(b, "dateCodeFormat"),
      requiredFields: parseRequiredFieldsOr400(b.requiredFields),
      remark: optStr(b, "remark"),
    }),
    update: (b) => ({
      ...(b.brand !== undefined && { brand: reqStr(b, "brand") }),
      ...(b.barcodeTypes !== undefined && { barcodeTypes: optStrArray(b, "barcodeTypes") }),
      ...(b.outdatedLimitMonths !== undefined && { outdatedLimitMonths: optInt(b, "outdatedLimitMonths") }),
      ...(b.dateCodeFormat !== undefined && { dateCodeFormat: optDateCodeFormat(b, "dateCodeFormat") }),
      ...(b.requiredFields !== undefined && { requiredFields: parseRequiredFieldsOr400(b.requiredFields) }),
      ...(b.remark !== undefined && { remark: optStr(b, "remark") }),
      lastUpdateDate: new Date(),
    }),
  })
);

adminRoute.route(
  "/qr-code-profiles",
  createCrudRouter({
    table: qrCodeProfiles,
    pk: qrCodeProfiles.id,
    onWrite: refreshBrandDerivedCaches,
    create: (b) => ({
      id: optId(b),
      brandConfigId: reqStr(b, "brandConfigId"),
      name: reqStr(b, "name"),
      qrTemplate: reqStr(b, "qrTemplate"),
      qrTemplateConfig: optJson(b, "qrTemplateConfig"),
      qrType: optStr(b, "qrType"),
      qtyEncoding: optStr(b, "qtyEncoding"),
      dateCodeEncoding: optStr(b, "dateCodeEncoding"),
      priority: b.priority === undefined ? 1 : reqInt(b, "priority"),
      active: b.active === undefined ? true : reqBool(b, "active"),
    }),
    update: (b) => ({
      ...(b.brandConfigId !== undefined && { brandConfigId: reqStr(b, "brandConfigId") }),
      ...(b.name !== undefined && { name: reqStr(b, "name") }),
      ...(b.qrTemplate !== undefined && { qrTemplate: reqStr(b, "qrTemplate") }),
      ...(b.qrTemplateConfig !== undefined && { qrTemplateConfig: optJson(b, "qrTemplateConfig") }),
      ...(b.qrType !== undefined && { qrType: optStr(b, "qrType") }),
      ...(b.qtyEncoding !== undefined && { qtyEncoding: optStr(b, "qtyEncoding") }),
      ...(b.dateCodeEncoding !== undefined && { dateCodeEncoding: optStr(b, "dateCodeEncoding") }),
      ...(b.priority !== undefined && { priority: reqInt(b, "priority") }),
      ...(b.active !== undefined && { active: reqBool(b, "active") }),
      lastUpdateDate: new Date(),
    }),
  })
);

adminRoute.route(
  "/supplier-profiles",
  createCrudRouter({
    table: supplierProfiles,
    pk: supplierProfiles.id,
    onWrite: invalidateDecodeCache, // decodeScan reads qr_template/encodings/brands
    create: (b) => ({
      id: optId(b),
      supplierCode: reqStr(b, "supplierCode"),
      name: optStr(b, "name"),
      qrTemplate: optStr(b, "qrTemplate"),
      qrTemplateConfig: optJson(b, "qrTemplateConfig"),
      qrType: optStr(b, "qrType"),
      qtyEncoding: optStr(b, "qtyEncoding"),
      dateCodeEncoding: optStr(b, "dateCodeEncoding"),
      // Hard override pinning this supplier to one brand qr_code_profiles row
      // (2026-12-02 spec); null = brand-wide profiles apply.
      qrProfileId: optStr(b, "qrProfileId"),
      barcodeTypes: optStrArray(b, "barcodeTypes"),
      // Outdated date-code limit in months (2026-10-07 spec): default 12 on
      // create when absent; explicit null clears (no check).
      outdatedLimitMonths: b.outdatedLimitMonths === undefined ? 12 : optInt(b, "outdatedLimitMonths"),
      remark: optStr(b, "remark"),
    }),
    update: (b) => ({
      ...(b.supplierCode !== undefined && { supplierCode: reqStr(b, "supplierCode") }),
      ...(b.name !== undefined && { name: optStr(b, "name") }),
      ...(b.qrTemplate !== undefined && { qrTemplate: optStr(b, "qrTemplate") }),
      ...(b.qrTemplateConfig !== undefined && { qrTemplateConfig: optJson(b, "qrTemplateConfig") }),
      ...(b.qrType !== undefined && { qrType: optStr(b, "qrType") }),
      ...(b.qtyEncoding !== undefined && { qtyEncoding: optStr(b, "qtyEncoding") }),
      ...(b.dateCodeEncoding !== undefined && { dateCodeEncoding: optStr(b, "dateCodeEncoding") }),
      ...(b.qrProfileId !== undefined && { qrProfileId: optStr(b, "qrProfileId") }),
      ...(b.barcodeTypes !== undefined && { barcodeTypes: optStrArray(b, "barcodeTypes") }),
      ...(b.outdatedLimitMonths !== undefined && { outdatedLimitMonths: optInt(b, "outdatedLimitMonths") }),
      ...(b.remark !== undefined && { remark: optStr(b, "remark") }),
      lastUpdateDate: new Date(),
    }),
  })
);

// QR-template editor preview decode (2026-12 cutover, spec 2026-12-02-brand-
// config-qr-profiles-design.md): decodes a DRAFT template + encodings with the
// server-side codec (parseQrRaw) so the admin preview and the production
// decode never drift. Admin-only (the /admin gate above), read-only.
adminRoute.post("/qr-template-preview", async (c) => {
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const raw = typeof b?.raw === "string" ? b.raw.trim() : "";
  const qrTemplate = typeof b?.qrTemplate === "string" ? b.qrTemplate : "";
  if (!raw || !qrTemplate) {
    throw new HTTPException(400, { message: "raw and qrTemplate are required" });
  }
  const qtyEncoding = typeof b?.qtyEncoding === "string" && b.qtyEncoding ? b.qtyEncoding : null;
  const dateCodeEncoding = typeof b?.dateCodeEncoding === "string" && b.dateCodeEncoding ? b.dateCodeEncoding : null;
  // The KOA month-counter decode needs the counter-period rows (the same
  // read the live decode does — the built-in defaults are the fallback).
  const dateCodePeriods = dateCodeEncoding === "koa_month_counter" ? await listDateCodePeriods(db) : undefined;
  const fields = parseQrRaw(raw, qrTemplate, qtyEncoding, dateCodeEncoding, dateCodePeriods, dateCodeFormat(), null);
  return c.json({ matched: Boolean(fields.partNo), parsed: fields });
});

adminRoute.route(
  "/parts",
  createCrudRouter({
    table: parts,
    pk: parts.id,
    orderBy: parts.partNo,
    // ~100k rows from the Oracle parts master — the admin list uses
    // server-side paging/search (?page=&pageSize=&q=).
    search: (q) => {
      const like = `%${q}%`;
      return or(
        ilike(parts.partNo, like),
        ilike(parts.wclItemNo, like),
        ilike(parts.description, like),
        ilike(parts.brand, like)
      )!;
    },
    filters: { brand: (v) => ilike(parts.brand, `%${v}%`) },
    sorts: {
      partNo: parts.partNo,
      brand: parts.brand,
      wclItemNo: parts.wclItemNo,
      description: parts.description,
    },
    create: (b) => ({
      id: optId(b),
      brand: reqStr(b, "brand"),
      partNo: reqStr(b, "partNo"),
      wclItemNo: reqStr(b, "wclItemNo"),
      description: optStr(b, "description"),
    }),
    update: (b) => ({
      ...(b.brand !== undefined && { brand: reqStr(b, "brand") }),
      ...(b.partNo !== undefined && { partNo: reqStr(b, "partNo") }),
      ...(b.wclItemNo !== undefined && { wclItemNo: reqStr(b, "wclItemNo") }),
      ...(b.description !== undefined && { description: optStr(b, "description") }),
    }),
  })
);

adminRoute.route(
  "/countries",
  createCrudRouter({
    table: countryList,
    pk: countryList.code,
    create: (b) => ({ id: optId(b), code: reqStr(b, "code"), name: reqStr(b, "name"), shortCode: optStr(b, "shortCode") }),
    update: (b) => ({
      ...(b.name !== undefined && { name: reqStr(b, "name") }),
      ...(b.shortCode !== undefined && { shortCode: optStr(b, "shortCode") }),
    }),
  })
);

// Label date-code month-counter periods (KOA rolling 10→99 counter; one row
// per 90-month cycle — a counter rotation is a new row, not a code change).
// periodStart is the YYYY-MM-DD the counterFrom value represents.
const DIRECTIONS = new Set(["forward", "backward"]);
adminRoute.route(
  "/date-code-periods",
  createCrudRouter({
    table: dateCodeCounterPeriods,
    pk: dateCodeCounterPeriods.id,
    onWrite: invalidateDecodeCache, // decodeScan reads the month-counter rows
    create: (b) => {
      const direction = reqStr(b, "direction");
      if (!DIRECTIONS.has(direction)) throw new HTTPException(400, { message: "direction must be one of forward|backward" });
      const periodStart = reqStr(b, "periodStart");
      if (!/^\d{4}-\d{2}-01$/.test(periodStart)) {
        throw new HTTPException(400, { message: "periodStart must be a YYYY-MM-01 date" });
      }
      return {
        id: optId(b),
        encoding: reqStr(b, "encoding"),
        direction,
        counterFrom: reqInt(b, "counterFrom"),
        counterTo: reqInt(b, "counterTo"),
        periodStart,
      };
    },
    update: (b) => {
      const out: Record<string, unknown> = {};
      if (b.encoding !== undefined) out.encoding = reqStr(b, "encoding");
      if (b.direction !== undefined) {
        const direction = reqStr(b, "direction");
        if (!DIRECTIONS.has(direction)) throw new HTTPException(400, { message: "direction must be one of forward|backward" });
        out.direction = direction;
      }
      if (b.counterFrom !== undefined) out.counterFrom = reqInt(b, "counterFrom");
      if (b.counterTo !== undefined) out.counterTo = reqInt(b, "counterTo");
      if (b.periodStart !== undefined) {
        const periodStart = reqStr(b, "periodStart");
        if (!/^\d{4}-\d{2}-01$/.test(periodStart)) {
          throw new HTTPException(400, { message: "periodStart must be a YYYY-MM-01 date" });
        }
        out.periodStart = periodStart;
      }
      return out;
    },
  })
);

// Customer profiles: custom router — membership via the jsonb `customers`
// array with app-level party-name uniqueness (spec
// 2026-09-14-customer-profile-multi-customer-design.md).
adminRoute.route("/customer-profiles", adminCustomerProfilesRoute);

// Customer account master (upstream-synced, read-only — data arrives via
// upstream sync; no POST/PATCH/DELETE). The admin customer-profile pages list
// accounts here and soft-link profiles by customer_profiles.customers
// containing the party name.
// ?q= searches party_name / account_number (ilike); ?partyName= filters by an
// exact party name (the detail page loads one account that way).
adminRoute.get("/customer-accounts", async (c) => {
  const conditions: SQL[] = [];
  const partyName = c.req.query("partyName")?.trim();
  if (partyName) conditions.push(eq(customerAccounts.partyName, partyName));
  const q = c.req.query("q")?.trim();
  if (q) {
    const like = `%${q}%`;
    conditions.push(
      or(ilike(customerAccounts.partyName, like), ilike(customerAccounts.accountNumber, like))!
    );
  }
  const rows = await db
    .select()
    .from(customerAccounts)
    .where(conditions.length === 0 ? undefined : and(...conditions))
    .orderBy(asc(customerAccounts.partyName));
  return c.json(rows);
});

// Sub-inventories: custom router (3-level model — list aggregates tags,
// group create makes its default tag).
adminRoute.route("/sub-inventories", adminSubInventoriesRoute);

// Sub-inventory share groups (which stores may serve each other's demands).
adminRoute.route("/sub-inventory-share-groups", adminSubInventoryShareGroupsRoute);

// Label print rules (spec 2026-09-16-label-print-rules-design) — which print
// template a label type uses under which conditions; first matching active
// rule wins (priority asc).
//
// The extras router (test-match / field-catalog / preview-params /
// validate-verify) mounts FIRST: its GET /field-catalog would otherwise be
// swallowed by the generic CRUD router's GET /:id ("field-catalog" parsed
// as an id → 404, empty field picker).
adminRoute.route("/label-print-rules", adminLabelPrintRulesRoute);
adminRoute.route(
  "/label-print-rules",
  createCrudRouter({
    table: labelPrintRules,
    pk: labelPrintRules.id,
    orderBy: sql`${labelPrintRules.priority} ASC, ${labelPrintRules.createdDate} ASC`,
    create: (b) => ({
      id: optId(b),
      name: reqStr(b, "name"),
      labelType: reqLabelType(b, "labelType"),
      labelSource: b.labelSource !== undefined ? reqLabelSource(b, "labelSource") : "internal",
      conditions: reqConditions(b, "conditions"),
      printTemplateId: reqStr(b, "printTemplateId"),
      printParams: normalizePrintParams(b),
      verifyConfig: normalizeVerifyConfig(b),
      priority: optInt(b, "priority") ?? 100,
      active: optBool(b, "active") ?? true,
      remark: optStr(b, "remark"),
    }),
    update: (b) => ({
      ...(b.name !== undefined && { name: reqStr(b, "name") }),
      ...(b.labelType !== undefined && { labelType: reqLabelType(b, "labelType") }),
      ...(b.labelSource !== undefined && { labelSource: reqLabelSource(b, "labelSource") }),
      ...(b.conditions !== undefined && { conditions: reqConditions(b, "conditions") }),
      ...(b.printTemplateId !== undefined && { printTemplateId: reqStr(b, "printTemplateId") }),
      ...(b.printParams !== undefined && { printParams: normalizePrintParams(b) }),
      ...(b.verifyConfig !== undefined && { verifyConfig: normalizeVerifyConfig(b) }),
      ...(b.priority !== undefined && { priority: reqInt(b, "priority") }),
      ...(b.active !== undefined && { active: reqBool(b, "active") }),
      ...(b.remark !== undefined && { remark: optStr(b, "remark") }),
      lastUpdateDate: new Date(),
    }),
  })
);

// Match preview for draft rule conditions (POST /test-match) plus the
// mapping/verify extras — mounted above, before the generic CRUD router.

// User-maintained lookup tables for label rules (label_mapping).
adminRoute.route("/label-mapping", adminLabelMappingRoute);

// Inventory labels: per-warehouse sub-inventory display labels (spec
// 2026-10-10-inventory-labels-design). Admin maps a label to each
// (org_id, sub_inventory_code) pair, with sort order and an active flag.
// The form sends a single `subInventory` field ("orgId:code") that is
// parsed into orgId + subInventoryCode here.
function parseSubInventory(body: Record<string, unknown>): { orgId: number; subInventoryCode: string } {
  const raw = body.subInventory;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new HTTPException(400, { message: "subInventory is required" });
  }
  const idx = raw.indexOf(":");
  const orgId = Number(raw.slice(0, idx));
  const code = raw.slice(idx + 1);
  if (idx <= 0 || !Number.isInteger(orgId) || !code) {
    throw new HTTPException(400, { message: "subInventory must be orgId:code" });
  }
  return { orgId, subInventoryCode: code };
}

adminRoute.route(
  "/inventory-labels",
  createCrudRouter({
    table: inventoryLabels,
    pk: inventoryLabels.id,
    orderBy: sql`${inventoryLabels.sortOrder} ASC, ${inventoryLabels.orgId} ASC, ${inventoryLabels.subInventoryCode} ASC`,
    create: (b) => {
      const { orgId, subInventoryCode } = parseSubInventory(b);
      return {
        id: optId(b),
        orgId,
        subInventoryCode,
        label: reqStr(b, "label"),
        sortOrder: optInt(b, "sortOrder") ?? 0,
        isActive: optBool(b, "isActive") ?? true,
        remark: optStr(b, "remark"),
      };
    },
    update: (b) => {
      const set: Record<string, unknown> = {};
      if (b.subInventory !== undefined) {
        const { orgId, subInventoryCode } = parseSubInventory(b);
        set.orgId = orgId;
        set.subInventoryCode = subInventoryCode;
      }
      if (b.label !== undefined) set.label = reqStr(b, "label");
      if (b.sortOrder !== undefined) set.sortOrder = optInt(b, "sortOrder") ?? 0;
      if (b.isActive !== undefined) set.isActive = reqBool(b, "isActive");
      if (b.remark !== undefined) set.remark = optStr(b, "remark");
      set.lastUpdateDate = new Date();
      return set;
    },
  })
);

// Flow config editing (warehouse_config row "flow", applied at runtime).
adminRoute.route("/flow-config", adminFlowConfigRoute);

// Flow-data edits for the admin console (delivery date / item date code).
adminRoute.route("/", adminFlowEditsRoute);

// Issues console (cross-order receiving mismatch list).
adminRoute.route("/", adminIssuesRoute);

// APK download (signed release APK published by `pnpm build:apk`).
adminRoute.route("/", adminAppDownloadRoute);

// Shipper xlsx download for a receiving order (live + finished modes).
adminRoute.route("/", adminReceivingShipperRoute);

// Put-away records (上貨記錄) xlsx download — standard receiving order + CN order.
adminRoute.route("/", adminPutawayRecordsRoute);

// Picking-list xlsx download for a picking order (read-only, flat allocation rows).
adminRoute.route("/", adminPickingListRoute);

// Manual allocation triggers (allocate-all / per-order re-allocate /
// per-item remove-allocation).
adminRoute.route("/", adminAllocationRoute);

// Part availability lookup (stock + receiving rows for a part).
adminRoute.route("/", adminPartAvailabilityRoute);

// Item ledger (per-part current stock + in/out movement history).
adminRoute.route("/", adminPartLedgerRoute);

// Outdated date-code scan warnings: admin list + whole-order resolution
// (spec 2026-10-07-supplier-outdated-datecode-warning-design.md).
adminRoute.route("/", adminOutdatedWarningsRoute);

// Per-user sub-inventory scope profiles (spec
// 2026-09-11-user-subinventory-scope-design.md).
adminRoute.route("/user-profiles", adminUserProfilesRoute);

// Ad-hoc put-away batches (read-only admin view).
adminRoute.route("/ad-hoc-put-aways", adHocPutAwayRoute);

// Test picking order creator (create / export / delete test orders).
adminRoute.route("/", adminTestPickingOrderRoute);

// VMI picking order creator — "New VMI" Excel upload batch-create
// (spec 2026-11-09-vmi-picking-excel-upload-design.md).
adminRoute.route("/", adminVmiPickingOrderRoute);

// Customer receiving (CN) upload tracking + uploads: PDF → DocPal OCR
// workflow, Excel → decoded locally in the admin browser (spec
// 2026-10-16-customer-receiving-upload-design.md +
// 2026-11-08-receiving-cn-excel-local-upload-design.md).
adminRoute.route("/", adminReceivingCnRoute);

// Batch parts-master check for the CN excel upload (src/db/partsLookup.ts).
adminRoute.route("/", adminPartsLookupRoute);

// Batch CUST_ITEM_NUMBER + part-description lookup for the Custom Print Label
// CSV upload (src/db/custItemLookup.ts).
adminRoute.route("/", adminCustItemLookupRoute);

// DocPal customer part-number lookup for the Custom Print Label box labels
// (routes/admin/custPartRefs.ts).
adminRoute.route("/", adminCustPartRefsRoute);

// Task assignee management for the PDA queues (spec
// 2026-11-01-task-assignee-design.md).
adminRoute.route("/", adminTaskAssignmentsRoute);
adminRoute.route("/", adminCancelRecordsRoute);
// Internal transfer orders — read-only view of the upstream-synced tables.
adminRoute.route("/", adminInternalTransferRoute);
// Goods-verify count-mode actions — admin confirm/reject (spec
// 2026-11-18-goods-verify-count-mode-design.md).
adminRoute.route("/", adminGoodsVerifyRoute);

// Bug report triage queue (spec 2026-11-05-in-app-bug-report-design.md) —
// sub-router uses relative paths, mounted at the resource path.
adminRoute.route("/bug-reports", adminBugReportsRoute);

// Keyed sequence counters (plan 2026-11-12-seq-counters.md).
adminRoute.route("/sequences", adminSequencesRoute);

// Custom Print Label print archive (owner 2026-12-09) — per-batch 存底:
// order_no lock + same-hash payload reuse + history page source.
adminRoute.route("/custom-label-prints", adminCustomLabelPrintsRoute);

// Per-shelf inventory Excel import (spec 2026-11-13-uat-inventory-tools-
// design.md) — POST the decoded rows, GET the shelf's allowed org pairs.
adminRoute.route("/shelves/import-inventory", shelfInventoryImportRoute);

// UAT inventory wipe — ALWAYS registered (admin-group middleware only); the
// stock-search UI's type-"DELETE" confirm dialog is the safeguard. Must be
// removed or re-gated before a production release.
adminRoute.route("/uat/inventory-wipe", uatInventoryWipeRoute);

// Scan part exceptions (scan_part_exceptions, owner decision 2026-12-22) —
// manual "source key → target wcl_item_no" map for scans that match no
// parts-master row; consumed by the scan flows as the last resolver net.
adminRoute.route("/scan-part-exceptions", adminScanPartExceptionsRoute);

// DocPal console link for the admin user popover — null when DOCPAL_URL is
// not configured (login itself requires it, so real deployments always have it).
adminRoute.get("/docpal-url", (c) => c.json({ url: docpalBaseUrl() ?? null }));

export async function groupCodesOf(userId: string): Promise<string[]> {
  const rows = await queryAll<{ groupCode: string }>(
    db,
    sql`SELECT group_code AS "groupCode" FROM user_group_members WHERE user_id = ${userId} ORDER BY group_code`
  );
  return rows.map((r) => r.groupCode);
}

// User list for the badge-printing page. Passwords are never returned.
adminRoute.get("/users", async (c) => {
  const rows = await queryAll<{ id: string; username: string; displayName: string }>(
    db,
    sql`SELECT id, username, display_name AS "displayName" FROM users ORDER BY username`
  );
  const users = await Promise.all(
    rows.map(async (u) => ({
      id: u.id,
      username: u.username,
      displayName: u.displayName,
      groupCodes: await groupCodesOf(u.id),
    }))
  );
  return c.json(users);
});
