<script setup lang="ts">
import type { RuleConditions } from "~/components/RuleConditionsEditor.vue";

// Label print rule edit page: left = edit form (PATCH), right = match preview
// that tests the CURRENT DRAFT conditions against picking orders. No
// auto-refresh — the preview only queries when the Test button is clicked.
// The form also carries the print_params mapping (對照表, spec
// docs/superpowers/specs/2026-12-02-label-print-field-mapping-design.md):
// param name → expression with [field] placeholders; rows are picked from
// the server field catalog, validated at save time, and previewable as
// rendered rows + a rendered label image against a real order.
const route = useRoute();
const api = useApi();
const { t } = useI18n();

const ruleId = route.params.id as string;

const rule = ref<any | null>(null);
const error = ref("");
const loading = ref(true);

const form = reactive({
  name: "",
  labelType: "",
  labelSource: "internal",
  conditions: { combinator: "and", conditions: [{ field: "org_id", operator: "eq", value: "" }] } as RuleConditions,
  printTemplateId: "",
  priority: "",
  active: true,
  remark: "",
  // 對照表 rows: [{ param, expr }] — null mapping on the rule = no rows.
  printParams: [] as { param: string; expr: string }[],
  // 對照資料表 lookups (owner 2026-12-08): virtual fields resolved from
  // label_mapping rows at print time — { field, table, from, valueField }.
  lookups: [] as { field: string; table: string; from: string; valueField: string }[],
  // 標籤驗證 (verify, spec 2026-12-04-label-verify-template-decode;
  // derive mode spec 2026-12-06): 手動 = fields + reverse-parse template;
  // 從對照表派生 = designated qr param, the template derives at runtime
  // (never stored). Empty = off (legacy raw-match pairing).
  verifyMode: "manual" as "manual" | "derive",
  verifyQrParam: "",
  verifyFields: [] as { key: string; role: string }[],
  verifyTemplate: "",
  verifyCodeField: "",
  verifyCodeType: "",
});

// ---- derive mode (從對照表派生, spec 2026-12-06) ----
// The derived template + fields come from POST validate-verify with the
// DRAFT print_params (mapping edits may be unsaved); the server re-derives
// at every resolve, so the editor preview is display-only. Roles are
// auto-matched by name (fieldRoles overrides were removed 2026-12-07) —
// to change a role, switch the rule to a manual template.
const deriveFields = ref<{ key: string; role: string }[]>([]);
const derivedTemplatePreview = ref<string | null>(null);
/** Load-time derivation failure (mapping edited after opting in) — verify
 *  degrades to the legacy raw match at runtime; the editor warns. */
const deriveBroken = ref("");

const qrParamOptions = computed(() =>
  form.printParams
    .map((r) => r.param.trim())
    .filter((p) => p !== "" && p !== "chunkBy" && p !== "chunkMode")
);

function draftPrintParams(): Record<string, string> | null {
  const rows = form.printParams
    .map((r) => ({ param: r.param.trim(), expr: r.expr }))
    .filter((r) => r.param !== "" && r.expr.trim() !== "");
  const lookups = buildDraftLookups();
  const params: Record<string, unknown> = rows.length ? Object.fromEntries(rows.map((r) => [r.param, r.expr])) : {};
  // Malformed lookup rows are surfaced by save()/previewMapping — a derive
  // draft just sends what parses (null = no lookups).
  if (lookups && typeof lookups === "object") params.lookups = lookups;
  return Object.keys(params).length > 0 ? (params as Record<string, string>) : null;
}

/** Build the reserved `lookups` object from the editor rows. The table's
 *  declared key_fields are the default join key — `from` is an optional
 *  single-field override and `valueField` picks an entry from object values
 *  (advanced, rarely needed). Returns an error string when a partially-
 *  filled row is malformed (the server re-validates at save anyway, D7). */
function buildDraftLookups(): Record<string, { table: string; from?: string; field?: string }> | string | null {
  const rows = form.lookups
    .map((r) => ({ field: r.field.trim(), table: r.table.trim(), from: r.from.trim(), valueField: r.valueField.trim() }))
    .filter((r) => r.field !== "" || r.table !== "" || r.from !== "" || r.valueField !== "");
  // null = no lookups (NOT an error — an empty string would read as an
  // error message and silently block every save).
  if (rows.length === 0) return null;
  const out: Record<string, { table: string; from?: string; field?: string }> = {};
  for (const r of rows) {
    if (!/^[a-zA-Z0-9_]{1,64}$/.test(r.field)) {
      return t("admin.pages.labelPrintRules.lookupFieldInvalid", { field: r.field });
    }
    if (r.table === "") {
      return t("admin.pages.labelPrintRules.lookupIncomplete", { field: r.field });
    }
    const def: { table: string; from?: string; field?: string } = { table: r.table };
    if (r.from) def.from = r.from;
    if (r.valueField) def.field = r.valueField;
    out[r.field] = def;
  }
  return out;
}

async function refreshDerivePreview(): Promise<boolean> {
  deriveBroken.value = "";
  derivedTemplatePreview.value = null;
  const params = draftPrintParams();
  if (!params || form.verifyQrParam.trim() === "") {
    deriveFields.value = [];
    return false;
  }
  try {
    const res = await api.post<{
      ok: boolean;
      errors: string[];
      derivedTemplate: string | null;
      derivedFields?: { key: string; role: string }[] | null;
    }>("/admin/label-print-rules/validate-verify", {
      verifyConfig: {
        source: "derive",
        qrParam: form.verifyQrParam.trim(),
      },
      printParams: params,
    });
    if (!res.ok) {
      deriveBroken.value = res.errors.join("; ");
      deriveFields.value = [];
      return false;
    }
    derivedTemplatePreview.value = res.derivedTemplate;
    deriveFields.value = res.derivedFields ?? [];
    return true;
  } catch (e: any) {
    deriveBroken.value = e.message;
    deriveFields.value = [];
    return false;
  }
}

// ---- verify sample trial parse (貼樣本試 parse) ----
let suppressVerifyWatch = false;
const verifySample = ref("");
const verifyTesting = ref(false);
const verifyPreviewError = ref("");
const verifyPreviewRows = ref<{ field: string; value: string | null }[] | null>(null);
/** A passing sample trial is required before a verify template can save. */
const verifySamplePassed = ref(false);

import { builtinRoleI18nKey, verifyRoleOptionValues, VERIFY_ROLE_I18N } from "../../utils/verifyRoles";

/** Role dropdown for a manual-template field row. An empty role is NOT
 *  custom: the engine falls back to the builtin role named by the key
 *  (labelVerify.ts roleOf()). When the key hits a builtin role name, the
 *  empty option shows that builtin role labelled as auto-matched; when it
 *  does not, the empty option is not offered at all (empty = the engine
 *  treats the key as the role → save-time "unknown role") and 「Custom
 *  (display only)」 maps to the real `role: "custom"` value instead. */
function roleOptions(row: { key: string; role: string }): { value: string; label: string }[] {
  const autoKey = builtinRoleI18nKey(row.key);
  return verifyRoleOptionValues(row.key).map((value) => ({
    value,
    label:
      value === ""
        ? `${t(`pack.labelFields.${autoKey}`)} · ${t("admin.pages.labelPrintRules.verifyRoleAuto")}`
        : value === "custom"
          ? t("admin.pages.labelPrintRules.verifyRoleCustom")
          : t(`pack.labelFields.${VERIFY_ROLE_I18N[value]}`),
  }));
}

/** Display label for a derived field's auto-matched role (readonly —
 *  fieldRoles overrides were removed 2026-12-07). */
function verifyRoleLabel(role: string): string {
  const i18nKey = VERIFY_ROLE_I18N[role];
  return i18nKey ? t(`pack.labelFields.${i18nKey}`) : t("admin.pages.labelPrintRules.verifyRoleCustom");
}

function addVerifyFieldRow() {
  form.verifyFields.push({ key: "", role: "" });
}

function removeVerifyFieldRow(i: number) {
  form.verifyFields.splice(i, 1);
}

function insertVerifyField(name: string) {
  if (!name) return;
  form.verifyTemplate = form.verifyTemplate ? `${form.verifyTemplate}[${name}]` : `[${name}]`;
}

/** Draft verify_config; null = verify off (legacy raw-match). Derive mode
 *  stores only the designation — template/fields are runtime-derived. */
function draftVerifyConfig(): Record<string, unknown> | null {
  const codeField = form.verifyCodeField.trim() || null;
  const codeType = form.verifyCodeType.trim() || null;
  if (form.verifyMode === "derive") {
    const qrParam = form.verifyQrParam.trim();
    if (qrParam === "") return null;
    return {
      source: "derive",
      qrParam,
      codeField,
      codeType,
    };
  }
  const template = form.verifyTemplate.trim();
  if (template === "") return null;
  const fields = form.verifyFields
    .map((r) => ({ key: r.key.trim(), role: r.role.trim() }))
    .filter((r) => r.key !== "");
  if (fields.length === 0) return null;
  return {
    fields,
    template,
    codeField,
    codeType,
  };
}

async function trialParseVerify() {
  verifyPreviewError.value = "";
  verifyPreviewRows.value = null;
  const config = draftVerifyConfig();
  if (!config) {
    verifyPreviewError.value = t("admin.pages.labelPrintRules.verifyConfigRequired");
    return;
  }
  verifyTesting.value = true;
  try {
    const res = await api.post<{ ok: boolean; errors: string[]; parsed: Record<string, string | null> | null }>(
      "/admin/label-print-rules/validate-verify",
      { verifyConfig: config, sample: verifySample.value, printParams: draftPrintParams() }
    );
    if (!res.ok) {
      verifyPreviewError.value = res.errors.join("; ") || t("admin.pages.labelPrintRules.verifySampleFailed");
      verifySamplePassed.value = false;
      return;
    }
    verifyPreviewRows.value = Object.entries(res.parsed ?? {}).map(([field, value]) => ({ field, value }));
    verifySamplePassed.value = true;
  } catch (e: any) {
    verifyPreviewError.value = e.message;
    verifySamplePassed.value = false;
  } finally {
    verifyTesting.value = false;
  }
}

// Template edits after a passing sample invalidate the trial — the save
// gate re-arms until the operator re-runs the preview. Suppressed while a
// rule loads (the stored template counts as previously valid).
watch(
  () => [
    form.verifyMode,
    form.verifyTemplate,
    form.verifyFields,
    form.verifyCodeField,
    form.verifyCodeType,
    form.verifyQrParam,
  ],
  () => {
    if (suppressVerifyWatch) return;
    verifySamplePassed.value = false;
    verifyPreviewRows.value = null;
  }
);

// Entering derive mode (or the mapping rows changing underneath) refreshes
// the derived template/fields preview; the qrParam select re-fetches via
// its own @change.
watch(
  () => [form.verifyMode, form.printParams.length],
  ([mode]) => {
    if (suppressVerifyWatch) return;
    if (mode === "derive") refreshDerivePreview();
  }
);

const saving = ref(false);
const saved = ref(false);
let savedTimer: ReturnType<typeof setTimeout> | undefined;

const labelTypeOptions = computed(() =>
  ["carton", "item_box", "item", "custom_inner", "custom_outer"].map((value) => ({
    value,
    label: t(`admin.pages.labelPrintRules.labelTypes.${value}`),
  }))
);

const labelSourceOptions = computed(() =>
  ["internal", "external"].map((value) => ({
    value,
    label: t(`admin.pages.labelPrintRules.labelSources.${value}`),
  }))
);

async function load() {
  loading.value = true;
  error.value = "";
  try {
    rule.value = await api.get(`/admin/label-print-rules/${ruleId}`);
    form.name = rule.value.name ?? "";
    form.labelType = rule.value.labelType ?? "";
    form.labelSource = rule.value.labelSource ?? "internal";
    form.conditions = JSON.parse(JSON.stringify(rule.value.conditions));
    form.printTemplateId = rule.value.printTemplateId ?? "";
    form.priority = rule.value.priority != null ? String(rule.value.priority) : "";
    form.active = !!rule.value.active;
    form.remark = rule.value.remark ?? "";
    const params = rule.value.printParams && typeof rule.value.printParams === "object" ? rule.value.printParams : {};
    form.printParams = Object.entries(params)
      .filter(([param]) => param !== "lookups")
      .map(([param, expr]) => ({ param, expr: String(expr) }));
    // Reserved lookups block → editor rows (label_mapping tables).
    const rawLookups = (params as Record<string, any>).lookups;
    form.lookups =
      rawLookups && typeof rawLookups === "object" && !Array.isArray(rawLookups)
        ? Object.entries(rawLookups).map(([field, def]: [string, any]) => ({
            field,
            table: typeof def?.table === "string" ? def.table : "",
            from: typeof def?.from === "string" ? def.from : "",
            valueField: typeof def?.field === "string" ? def.field : "",
          }))
        : [];
    suppressVerifyWatch = true;
    const verify = rule.value.verifyConfig && typeof rule.value.verifyConfig === "object" ? rule.value.verifyConfig : null;
    const storedTemplate = verify && typeof verify.template === "string" ? verify.template : "";
    form.verifyMode = !storedTemplate && verify?.source === "derive" ? "derive" : "manual";
    form.verifyQrParam = verify?.qrParam ? String(verify.qrParam) : "";
    form.verifyFields = Array.isArray(verify?.fields)
      ? verify.fields.map((f: any) => ({ key: String(f?.key ?? ""), role: f?.role && f.role !== f.key ? String(f.role) : "" }))
      : [];
    form.verifyTemplate = storedTemplate;
    form.verifyCodeField = verify?.codeField ? String(verify.codeField) : "";
    form.verifyCodeType = verify?.codeType ? String(verify.codeType) : "";
    // A loaded template counts as previously valid — the operator edits
    // re-arm the sample gate only when something changes (watch above).
    if (form.verifyTemplate !== "") verifySamplePassed.value = true;
    await nextTick();
    suppressVerifyWatch = false;
    // Derive mode: fetch the derived template/fields from the STORED rule
    // (silent, no sample). Failure = the mapping drifted after opting in —
    // verify degrades to the legacy raw match at runtime; warn here.
    if (form.verifyMode === "derive") {
      await refreshDerivePreview();
      if (!deriveBroken.value) verifySamplePassed.value = true;
    }
    // Reserved chunkBy key: the draft's default chunk mode for the mapping
    // preview ("mpq" = 最小包裝 chunking since 2026-12-04).
    draftChunkBy.value = params.chunkBy === "mpq" ? "mpq" : "moq";
    mappingChunk.value = params.chunkBy === "moq" || params.chunkBy === "mpq";
  } catch (e: any) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}

onMounted(load);

/** Mirrors CrudForm submit(): ≥1 row, non-empty trimmed values, numeric org_id. */
function draftConditions(): RuleConditions | null {
  const c = form.conditions;
  const rows = (c?.conditions ?? []).map((r) => ({
    field: r.field,
    operator: r.operator,
    value: String(r.value ?? "").trim(),
  }));
  const valid =
    (c?.combinator === "and" || c?.combinator === "or") &&
    rows.length > 0 &&
    rows.every((r) => r.value !== "" && (r.field !== "org_id" || /^\d+$/.test(r.value)));
  return valid ? { combinator: c.combinator, conditions: rows } : null;
}

async function save() {
  console.log('save')
  saved.value = false;
  error.value = "";
  const conditions = draftConditions();
  if (!conditions) {
    error.value = t("admin.pages.labelPrintRules.conditionsInvalid");
    return;
  }
  if (!form.name.trim() || !form.labelType || !form.printTemplateId.trim()) {
    error.value = t("admin.pages.labelPrintRules.requiredFields");
    return;
  }
  // 對照表: at least one row → all rows need a param name; send null when
  // empty (code-converter fallback). The server re-validates the grammar +
  // field names (400 print_params_invalid shows inline).
  const paramRows = form.printParams
    .map((r) => ({ param: r.param.trim(), expr: r.expr }))
    .filter((r) => r.param !== "" || r.expr.trim() !== "");
  if (paramRows.some((r) => r.param === "")) {
    error.value = t("admin.pages.labelPrintRules.mappingParamRequired");
    return;
  }
  // 對照資料表 lookups: partially-filled or malformed rows block the save
  // with a field-level message (server re-validates the shape anyway).
  const lookupsDraft = buildDraftLookups();
  if (typeof lookupsDraft === "string") {
    error.value = lookupsDraft;
    return;
  }
  const printParams = paramRows.length || lookupsDraft
    ? {
        ...Object.fromEntries(paramRows.map((r) => [r.param, r.expr])),
        ...(lookupsDraft ? { lookups: lookupsDraft } : {}),
      }
    : null;
  // 標籤驗證: template on → a passed sample trial is required (server
  // re-validates the grammar + field names at save). Derive mode: a
  // designated param is mandatory (empty = derive mode without a param
  // would silently disable verify) and the same sample gate applies (the
  // server re-derives + re-validates at save against print_params).
  if (form.verifyMode === "derive" && form.verifyQrParam.trim() === "") {
    error.value = t("admin.pages.labelPrintRules.verifyDeriveQrParamRequired");
    return;
  }
  const verifyConfig = draftVerifyConfig();
  if (verifyConfig && !verifySamplePassed.value) {
    error.value = t("admin.pages.labelPrintRules.verifySampleRequired");
    return;
  }
  if (verifyConfig && form.verifyMode === "manual" && form.verifyFields.some((r) => r.key.trim() === "")) {
    error.value = t("admin.pages.labelPrintRules.verifyFieldKeyRequired");
    return;
  }
  const priorityRaw = form.priority.trim();
  const priority = priorityRaw === "" ? undefined : Number(priorityRaw);
  if (priority !== undefined && !Number.isFinite(priority)) {
    error.value = t("admin.common.mustBeNumber", { label: t("admin.fields.priority") });
    return;
  }
  saving.value = true;
  try {
    await api.patch(`/admin/label-print-rules/${ruleId}`, {
      name: form.name.trim(),
      labelType: form.labelType,
      labelSource: form.labelSource,
      conditions,
      printTemplateId: form.printTemplateId.trim(),
      printParams,
      verifyConfig,
      // NOT NULL column — a blank field keeps the server value instead of sending null.
      ...(priority !== undefined && { priority }),
      active: form.active,
      remark: form.remark.trim() === "" ? null : form.remark.trim(),
    });
    await load();
    saved.value = true;
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => {
      saved.value = false;
    }, 5000);
  } catch (e: any) {
    error.value = e.message;
  } finally {
    saving.value = false;
  }
}

// ---- match preview ----
const keyword = ref("");
const testing = ref(false);
const previewError = ref("");
const previewRows = ref<any[] | null>(null); // null = not searched yet
const previewTotal = ref(0);
const PREVIEW_LIMIT = 50;

const canTest = computed(() => !testing.value && draftConditions() !== null);

async function testMatch() {
  previewError.value = "";
  const conditions = draftConditions();
  if (!conditions) {
    previewError.value = t("admin.pages.labelPrintRules.conditionsInvalid");
    return;
  }
  testing.value = true;
  try {
    const res = await api.post<{ rows: any[]; total: number }>("/admin/label-print-rules/test-match", {
      conditions,
      keyword: keyword.value.trim() || undefined,
      limit: PREVIEW_LIMIT,
    });
    previewRows.value = res.rows;
    previewTotal.value = res.total;
  } catch (e: any) {
    previewRows.value = null;
    previewError.value = e.message;
  } finally {
    testing.value = false;
  }
}

// ---- print_params mapping editor (對照表) ----

interface CatalogField {
  name: string;
  group: string;
  description: string;
}
const catalog = ref<CatalogField[]>([]);

onMounted(async () => {
  try {
    const res = await api.get<{ fields: CatalogField[] }>("/admin/label-print-rules/field-catalog");
    catalog.value = res.fields;
  } catch {
    catalog.value = [];
  }
  loadMappingTables();
});

const catalogGroups = computed(() => {
  const groups = new Map<string, CatalogField[]>();
  for (const f of catalog.value) {
    const list = groups.get(f.group) ?? (groups.set(f.group, []), groups.get(f.group)!);
    list.push(f);
  }
  return [...groups.entries()];
});

function addParamRow() {
  form.printParams.push({ param: "", expr: "" });
}

function removeParamRow(i: number) {
  form.printParams.splice(i, 1);
}

function addLookupRow() {
  form.lookups.push({ field: "", table: "", from: "wcl_item_no", valueField: "" });
}

function removeLookupRow(i: number) {
  form.lookups.splice(i, 1);
}

// label_mapping table definitions for the lookups editor's table picker —
// keyFields prefill the from pick, valueFields feed the value-field datalist.
// (Backend rows carry keyFields/valueFields — the pre-2026-12-18 shape read
// keyField/fields, which never matched and silently disabled both.)
const mappingTables = ref<{ name: string; keyFields: string[] | null; valueFields: string[] | null }>([]);

/** The selected table's declared value fields (datalist suggestions). */
function valueFieldsOf(tableName: string): string[] {
  return mappingTables.value.find((m) => m.name === tableName)?.valueFields ?? [];
}

async function loadMappingTables() {
  try {
    const res = await api.get<{
      mappings: { name: string; keyFields: string[] | null; valueFields: string[] | null }[];
    }>("/admin/label-mapping");
    mappingTables.value = res.mappings;
  } catch {
    mappingTables.value = [];
  }
}

/** Table picked → default a single-field key to the mapping's declared
 *  key field; composite keys stay empty (the engine joins on the table's
 *  declared key_fields automatically). */
function onLookupTableChange(row: { table: string; from: string }) {
  const m = mappingTables.value.find((x) => x.name === row.table);
  if (m?.keyFields?.length === 1 && row.from === "") row.from = m.keyFields[0];
}

/** Field picker: append `[name]` to the row's expression. */
function insertField(i: number, name: string) {
  if (!name) return;
  const row = form.printParams[i];
  row.expr = row.expr ? `${row.expr}[${name}]` : `[${name}]`;
}

// ---- mapping preview (data rows + rendered label image) ----
const mappingOrderId = ref("");
const mappingChunk = ref(false);
const draftChunkBy = ref<"moq" | "mpq">("moq");
const mappingTesting = ref(false);
const mappingError = ref("");
const mappingRows = ref<Record<string, unknown>[] | null>(null); // null = not run
const mappingParams = ref<string[]>([]);
const mappingImage = ref("");
const imagePath = ref("");

function useFirstMatchedOrder() {
  const first = previewRows.value?.[0]?.id;
  if (first) mappingOrderId.value = first;
}

const canPreviewMapping = computed(
  () => !mappingTesting.value && mappingOrderId.value.trim() !== "" && form.printParams.length > 0
);

async function previewMapping() {
  mappingError.value = "";
  mappingImage.value = "";
  imagePath.value = "";
  const params = form.printParams
    .map((r) => ({ param: r.param.trim(), expr: r.expr }))
    .filter((r) => r.param !== "");
  if (params.length === 0) {
    mappingError.value = t("admin.pages.labelPrintRules.mappingParamRequired");
    return;
  }
  mappingTesting.value = true;
  try {
    const lookupsDraft = buildDraftLookups();
    if (typeof lookupsDraft === "string") {
      mappingError.value = lookupsDraft;
      mappingTesting.value = false;
      return;
    }
    const res = await api.post<{ rows: { shippingBoxId: string | null; packageId: string | null; params: Record<string, unknown> }[] }>(
      "/admin/label-print-rules/preview-params",
      {
        orderId: mappingOrderId.value.trim(),
        labelType: form.labelType || "item",
        // Draft's reserved chunkBy key decides the preview mode ("moq" legacy / "mpq" 最小包裝).
        chunkBy: mappingChunk.value
          ? (draftChunkBy.value === "mpq" ? "mpq" : "moq")
          : undefined,
        printParams: {
          ...Object.fromEntries(params.map((r) => [r.param, r.expr])),
          ...(lookupsDraft ? { lookups: lookupsDraft } : {}),
        },
      }
    );
    mappingRows.value = res.rows.map((r) => r.params);
    mappingParams.value = [...new Set(res.rows.flatMap((r) => Object.keys(r.params)))];
    // Image preview: render the first row against the upstream template.
    if (res.rows[0]) {
      try {
        const img = await api.post<{ previewImageUrl?: string; imagePath?: string }>("/print/preview", {
          templateId: form.printTemplateId.trim(),
          outputMode: "png",
          params: res.rows[0].params,
        });
        mappingImage.value = img.previewImageUrl ?? "";
        imagePath.value = img.imagePath ?? "";
      } catch {
        // Image preview is best-effort (needs the print service up).
      }
    }
  } catch (e: any) {
    mappingRows.value = null;
    mappingParams.value = [];
    mappingError.value = e.message;
  } finally {
    mappingTesting.value = false;
  }
}
</script>

<template>
  <div>
    <div class="page-head">
      <h1>{{ $t("admin.pages.labelPrintRules.editTitle", { name: rule?.name ?? "" }) }}</h1>
      <NuxtLink to="/label-print-rules" class="btn">{{ $t("admin.common.back") }}</NuxtLink>
    </div>
    <div v-if="error" class="error-banner">{{ error }}</div>
    <div v-if="loading" class="loading">{{ $t("admin.common.loading") }}</div>
    <div v-else-if="rule" class="edit-preview-grid">
      <section class="panel">
        <form @submit.prevent="save">
          <div class="form-row">
            <label for="lpr-name">{{ $t("admin.fields.name") }}<span class="req"> *</span></label>
            <input id="lpr-name" v-model="form.name" type="text" />
          </div>
          <div class="form-row">
            <label>{{ $t("admin.fields.labelType") }}<span class="req"> *</span></label>
            <SearchableSelect
              v-model="form.labelType"
              :options="labelTypeOptions"
              :all-label="$t('admin.fields.labelType')"
              :aria-label="$t('admin.fields.labelType')"
              :multiple="false"
              :show-all="false"
            />
          </div>
          <div class="form-row">
            <label>{{ $t("admin.fields.labelSource") }}</label>
            <SearchableSelect
              v-model="form.labelSource"
              :options="labelSourceOptions"
              :all-label="$t('admin.fields.labelSource')"
              :aria-label="$t('admin.fields.labelSource')"
              :multiple="false"
              :show-all="false"
            />
          </div>
          <div class="form-row">
            <label>{{ $t("admin.fields.conditions") }}<span class="req"> *</span></label>
            <RuleConditionsEditor v-model="form.conditions" />
          </div>
          <div class="form-row">
            <label for="lpr-template">{{ $t("admin.fields.printTemplateId") }}<span class="req"> *</span></label>
            <input id="lpr-template" v-model="form.printTemplateId" type="text" />
            <p class="hint">{{ $t("admin.fields.printTemplateIdHint") }}</p>
          </div>
          <div class="form-row">
            <label>{{ $t("admin.pages.labelPrintRules.mappingTitle") }}</label>
            <p class="hint">{{ $t("admin.pages.labelPrintRules.mappingHint") }}</p>
            <div v-for="(row, i) in form.printParams" :key="i" class="mapping-row">
              <input
                v-model="row.param"
                type="text"
                class="mapping-row__param"
                :placeholder="$t('admin.pages.labelPrintRules.mappingParamPlaceholder')"
              />
              <input
                v-model="row.expr"
                type="text"
                class="mapping-row__expr"
                :placeholder="$t('admin.pages.labelPrintRules.mappingExprPlaceholder')"
              />
              <select
                class="mapping-row__picker"
                :aria-label="$t('admin.pages.labelPrintRules.mappingFieldPicker')"
                @change="insertField(i, ($event.target as HTMLSelectElement).value); ($event.target as HTMLSelectElement).value = ''"
              >
                <option value="">{{ $t("admin.pages.labelPrintRules.mappingFieldPicker") }}</option>
                <optgroup
                  v-for="[group, fields] in catalogGroups"
                  :key="group"
                  :label="group"
                >
                  <option v-for="f in fields" :key="f.name" :value="f.name">{{ f.name }}</option>
                </optgroup>
              </select>
              <button type="button" class="btn btn-sm" @click="removeParamRow(i)">×</button>
            </div>
            <div>
              <button type="button" class="btn" @click="addParamRow">
                {{ $t("admin.pages.labelPrintRules.mappingAddRow") }}
              </button>
            </div>
          </div>
          <div class="form-row">
            <label>{{ $t("admin.pages.labelPrintRules.lookupsTitle") }}</label>
            <p class="hint">{{ $t("admin.pages.labelPrintRules.lookupsHint") }}</p>
            <div v-for="(row, i) in form.lookups" :key="i" class="mapping-row">
              <input
                v-model="row.field"
                type="text"
                class="mapping-row__param"
                :placeholder="$t('admin.pages.labelPrintRules.lookupFieldPlaceholder')"
              />
              <select v-model="row.table" class="mapping-row__picker" :aria-label="$t('admin.pages.labelPrintRules.lookupTable')">
                <option value="">{{ $t("admin.pages.labelPrintRules.lookupTable") }}</option>
                <option v-for="m in mappingTables" :key="m.name" :value="m.name">{{ m.name }}</option>
              </select>
              <template v-if="showLookupAdvanced">
                <select v-model="row.from" class="mapping-row__picker" :aria-label="$t('admin.pages.labelPrintRules.lookupFrom')">
                  <option value="">{{ $t("admin.pages.labelPrintRules.lookupFrom") }}</option>
                  <option v-for="f in catalog" :key="f.name" :value="f.name">{{ f.name }}</option>
                </select>
                <input
                  v-model="row.valueField"
                  type="text"
                  class="mapping-row__param"
                  :list="row.table && valueFieldsOf(row.table).length ? `lookup-value-fields-${i}` : undefined"
                  :placeholder="$t('admin.pages.labelPrintRules.lookupValueFieldPlaceholder')"
                />
                <datalist v-if="row.table && valueFieldsOf(row.table).length" :id="`lookup-value-fields-${i}`">
                  <option v-for="f in valueFieldsOf(row.table)" :key="f" :value="f" />
                </datalist>
              </template>
              <button type="button" class="btn btn-sm" @click="removeLookupRow(i)">×</button>
            </div>
            <div>
              <button type="button" class="btn" @click="addLookupRow">
                {{ $t("admin.pages.labelPrintRules.lookupAddRow") }}</button>
              <NuxtLink to="/label-mapping" class="btn">
                {{ $t("admin.pages.labelPrintRules.lookupManageTables") }}</NuxtLink>
              <button type="button" class="btn" @click="showLookupAdvanced = !showLookupAdvanced">
                {{ showLookupAdvanced ? $t("admin.pages.labelPrintRules.lookupHideAdvanced") : $t("admin.pages.labelPrintRules.lookupShowAdvanced") }}</button>
            </div>
          </div>
          <!-- 標籤驗證 (verify, spec 2026-12-04-label-verify-template-decode;
               derive mode spec 2026-12-06): field list + reverse-parse
               template + code field/type + the mandatory sample trial parse;
               rules with a print_params mapping may derive the template from
               a designated QR param instead (runtime, never stored). -->
          <div class="form-row">
            <label>{{ $t("admin.pages.labelPrintRules.verifyTitle") }}</label>
            <p class="hint">{{ $t("admin.pages.labelPrintRules.verifyHint") }}</p>
            <div v-if="qrParamOptions.length > 0" class="preview-controls">
              <label style="margin-right: 1rem">
                <input v-model="form.verifyMode" type="radio" value="manual" />
                {{ $t("admin.pages.labelPrintRules.verifyModeManual") }}
              </label>
              <label>
                <input v-model="form.verifyMode" type="radio" value="derive" />
                {{ $t("admin.pages.labelPrintRules.verifyModeDerive") }}
              </label>
            </div>
          </div>
          <template v-if="form.verifyMode === 'derive'">
            <div class="form-row">
              <label for="lpr-verify-qr-param">{{ $t("admin.pages.labelPrintRules.verifyQrParam") }}</label>
              <select
                id="lpr-verify-qr-param"
                v-model="form.verifyQrParam"
                @change="refreshDerivePreview()"
              >
                <option value="">—</option>
                <option v-for="p in qrParamOptions" :key="p" :value="p">{{ p }}</option>
              </select>
              <p class="hint">{{ $t("admin.pages.labelPrintRules.verifyDeriveHint") }}</p>
            </div>
            <div class="form-row">
              <label>{{ $t("admin.pages.labelPrintRules.verifyDerivedTemplate") }}</label>
              <code v-if="derivedTemplatePreview" class="mapping-row__expr">{{ derivedTemplatePreview }}</code>
              <p v-else class="hint">—</p>
            </div>
            <div class="form-row">
              <label>{{ $t("admin.pages.labelPrintRules.verifyDerivedFields") }}</label>
              <table v-if="deriveFields.length" class="data">
                <thead>
                  <tr>
                    <th>{{ $t("admin.pages.labelPrintRules.verifyColField") }}</th>
                    <th>{{ $t("admin.pages.labelPrintRules.verifyFieldRole") }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="f in deriveFields" :key="f.key">
                    <td>{{ f.key }}</td>
                    <td>{{ verifyRoleLabel(f.role) }}</td>
                  </tr>
                </tbody>
              </table>
              <p v-else class="hint">—</p>
            </div>
            <div v-if="deriveBroken" class="error-banner">
              {{ $t("admin.pages.labelPrintRules.verifyDeriveBroken") }}
              <br />
              {{ deriveBroken }}
            </div>
          </template>
          <template v-else>
            <div class="form-row">
              <div v-for="(row, i) in form.verifyFields" :key="i" class="mapping-row">
                <input
                  v-model="row.key"
                  type="text"
                  class="mapping-row__param"
                  :placeholder="$t('admin.pages.labelPrintRules.verifyFieldKeyPlaceholder')"
                />
                <select v-model="row.role" class="mapping-row__expr" :aria-label="$t('admin.pages.labelPrintRules.verifyFieldRole')">
                  <option v-for="r in roleOptions(row)" :key="r.value" :value="r.value">{{ r.label }}</option>
                </select>
                <button type="button" class="btn btn-sm" @click="removeVerifyFieldRow(i)">×</button>
              </div>
              <div>
                <button type="button" class="btn" @click="addVerifyFieldRow">
                  {{ $t("admin.pages.labelPrintRules.verifyAddField") }}
                </button>
              </div>
            </div>
            <div class="form-row">
              <label for="lpr-verify-template">{{ $t("admin.pages.labelPrintRules.verifyTemplate") }}</label>
              <input id="lpr-verify-template" v-model="form.verifyTemplate" type="text" />
              <p class="hint">{{ $t("admin.pages.labelPrintRules.verifyTemplateLookupHint") }}</p>
              <div style="margin-top: 0.25rem">
                <select
                  class="mapping-row__picker"
                  :aria-label="$t('admin.pages.labelPrintRules.verifyInsertField')"
                  @change="insertVerifyField(($event.target as HTMLSelectElement).value); ($event.target as HTMLSelectElement).value = ''"
                >
                  <option value="">{{ $t("admin.pages.labelPrintRules.verifyInsertField") }}</option>
                  <option v-for="f in form.verifyFields.filter((r) => r.key.trim() !== '')" :key="f.key" :value="f.key">{{ f.key }}</option>
                </select>
              </div>
            </div>
          </template>
          <div class="form-row">
            <label for="lpr-verify-code-field">{{ $t("admin.pages.labelPrintRules.verifyCodeField") }}</label>
            <input id="lpr-verify-code-field" v-model="form.verifyCodeField" type="text" :list="'verify-field-keys'" />
            <datalist id="verify-field-keys">
              <option v-for="f in form.verifyFields" :key="f.key" :value="f.key" />
            </datalist>
          </div>
          <div class="form-row">
            <label for="lpr-verify-code-type">{{ $t("admin.pages.labelPrintRules.verifyCodeType") }}</label>
            <!-- Free-form text (2026-12: was the qr/code128 dropdown) — the
                 value is metadata only; the PDA prompt falls back to the
                 generic scan prompt for anything but "qr". -->
            <input
              id="lpr-verify-code-type"
              v-model="form.verifyCodeType"
              type="text"
              :placeholder="$t('admin.pages.labelPrintRules.verifyCodeTypePlaceholder')"
            />
          </div>
          <div class="form-row">
            <label>{{ $t("admin.pages.labelPrintRules.verifySampleTitle") }}</label>
            <p class="hint">{{ $t("admin.pages.labelPrintRules.verifySampleHint") }}</p>
            <div class="preview-controls">
              <input v-model="verifySample" type="text" :placeholder="$t('admin.pages.labelPrintRules.verifySamplePlaceholder')" />
              <button class="btn btn-primary" :disabled="verifyTesting" @click="trialParseVerify">
                {{ verifyTesting ? $t("admin.pages.labelPrintRules.testing") : $t("admin.pages.labelPrintRules.verifySampleBtn") }}
              </button>
            </div>
            <div v-if="verifyPreviewError" class="error-banner">{{ verifyPreviewError }}</div>
            <template v-else-if="verifyPreviewRows">
              <p class="muted preview-summary">{{ $t("admin.pages.labelPrintRules.verifySamplePassed") }}</p>
              <div class="table-wrap">
                <table class="data">
                  <thead>
                    <tr>
                      <th>{{ $t("admin.pages.labelPrintRules.verifyColField") }}</th>
                      <th>{{ $t("admin.pages.labelPrintRules.verifyColValue") }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="row in verifyPreviewRows" :key="row.field">
                      <td>{{ row.field }}</td>
                      <td>{{ row.value ?? "—" }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </template>
          </div>
          <div class="form-row">
            <label for="lpr-priority">{{ $t("admin.fields.priority") }}</label>
            <input id="lpr-priority" v-model="form.priority" type="number" step="any" />
          </div>
          <div class="form-row">
            <label for="lpr-active">{{ $t("admin.fields.active") }}</label>
            <input id="lpr-active" v-model="form.active" type="checkbox" class="bool-input" />
          </div>
          <div class="form-row">
            <label for="lpr-remark">{{ $t("admin.fields.remark") }}</label>
            <input id="lpr-remark" v-model="form.remark" type="text" />
          </div>
          <div class="panel-actions">
            <span v-if="saved" class="muted">{{ $t("admin.common.saved") }}</span>
            <button type="submit" class="btn btn-primary" :disabled="saving">
              {{ saving ? $t("admin.common.saving") : $t("admin.common.save") }}
            </button>
          </div>
        </form>
      </section>

      <section class="panel">
        <h2 class="panel-title">{{ $t("admin.pages.labelPrintRules.previewTitle") }}</h2>
        <p class="hint">{{ $t("admin.pages.labelPrintRules.previewNote") }}</p>
        <div class="preview-controls">
          <input
            v-model="keyword"
            type="text"
            :placeholder="$t('admin.pages.labelPrintRules.keywordPlaceholder')"
            @keyup.enter="canTest && testMatch()"
          />
          <button class="btn btn-primary" :disabled="!canTest" @click="testMatch">
            {{ testing ? $t("admin.pages.labelPrintRules.testing") : $t("admin.pages.labelPrintRules.testMatch") }}
          </button>
        </div>
        <div v-if="previewError" class="error-banner">{{ previewError }}</div>
        <template v-else-if="previewRows">
          <p class="muted preview-summary">
            {{ $t("admin.pages.labelPrintRules.matchedCount", { total: previewTotal }) }}
            <template v-if="previewRows.length < previewTotal">
              — {{ $t("admin.pages.labelPrintRules.cappedNotice", { shown: previewRows.length, total: previewTotal }) }}
            </template>
          </p>
          <p v-if="previewRows.length === 0" class="muted">{{ $t("admin.pages.labelPrintRules.emptyPreview") }}</p>
          <div v-else class="table-wrap">
            <table class="data">
              <thead>
                <tr>
                  <th>{{ $t("admin.pages.labelPrintRules.colOrderNo") }}</th>
                  <th>{{ $t("admin.pages.labelPrintRules.colPoNo") }}</th>
                  <th>{{ $t("admin.pages.labelPrintRules.colCustomer") }}</th>
                  <th>{{ $t("admin.pages.labelPrintRules.colLocation") }}</th>
                  <th>{{ $t("admin.pages.labelPrintRules.colType") }}</th>
                  <th>{{ $t("admin.pages.labelPrintRules.colStatus") }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in previewRows" :key="row.id">
                  <td>{{ row.orderNo }}</td>
                  <td>{{ row.poNo ?? "—" }}</td>
                  <td>{{ row.customerCode ?? "—" }}</td>
                  <td>{{ row.orgId }} / {{ row.subInventoryCode ?? "—" }}</td>
                  <td>{{ row.pickingOrderType ?? "—" }}</td>
                  <td>{{ row.status }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>

        <!-- Mapping preview: rendered rows + label image against one order
             (spec 2026-12-02-label-print-field-mapping, D7 — no silent
             blanks). Uses the DRAFT print params + labelType + chunkBy. -->
        <h2 class="panel-title" style="margin-top: 1rem">{{ $t("admin.pages.labelPrintRules.mappingPreviewTitle") }}</h2>
        <div class="preview-controls">
          <input
            v-model="mappingOrderId"
            type="text"
            :placeholder="$t('admin.pages.labelPrintRules.mappingOrderPlaceholder')"
            @keyup.enter="canPreviewMapping && previewMapping()"
          />
          <button class="btn" :disabled="previewRows?.length === 0" @click="useFirstMatchedOrder">
            {{ $t("admin.pages.labelPrintRules.mappingUseFirst") }}
          </button>
        </div>
        <div class="preview-controls">
          <label class="mapping-chunk-toggle">
            <input type="checkbox" v-model="mappingChunk" />
            {{ $t("admin.pages.labelPrintRules.mappingChunkToggle") }}
          </label>
          <button class="btn btn-primary" :disabled="!canPreviewMapping" @click="previewMapping">
            {{ mappingTesting ? $t("admin.pages.labelPrintRules.testing") : $t("admin.pages.labelPrintRules.mappingPreviewBtn") }}
          </button>
        </div>
        <div v-if="mappingError" class="error-banner">{{ mappingError }}</div>
        <template v-else-if="mappingRows">
          <p v-if="mappingRows.length === 0" class="muted">{{ $t("admin.pages.labelPrintRules.mappingEmptyPreview") }}</p>
          <template v-else>
            <p class="muted preview-summary">{{ $t("admin.pages.labelPrintRules.mappingRowCount", { count: mappingRows.length }) }}</p>
            <div class="table-wrap">
              <table class="data">
                <thead>
                  <tr>
                    <th>#</th>
                    <th v-for="p in mappingParams" :key="p">{{ p }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(row, i) in mappingRows.slice(0, 20)" :key="i">
                    <td>{{ i + 1 }}</td>
                    <td v-for="p in mappingParams" :key="p">{{ String(row[p] ?? "") }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-if="mappingRows.length > 20" class="muted preview-summary">
              {{ $t("admin.pages.labelPrintRules.mappingCapped", { shown: 20, total: mappingRows.length }) }}
            </p>
            <div v-if="mappingImage || imagePath" class="mapping-image">
              <p class="hint">{{ $t("admin.pages.labelPrintRules.mappingImageNote") }}</p>
              <img v-if="mappingImage" :src="mappingImage" alt="label preview" class="mapping-img" />
              <p v-else class="muted">{{ imagePath }}</p>
            </div>
          </template>
        </template>
      </section>
    </div>
  </div>
</template>

<style scoped>
.edit-preview-grid {
  display: grid;
  grid-template-columns: minmax(37.5rem, 2fr) minmax(0, 1fr);
  gap: 1rem;
  align-items: start;
}
.panel {
  background: #fff;
  border: 1px solid #dde3e9;
  border-radius: 0.375rem;
  padding: 0.875rem 1.125rem;
}
.panel-title {
  font-size: 0.9375rem;
  margin: 0 0 0.375rem;
}
.panel-actions {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  justify-content: flex-end;
  margin-top: 0.75rem;
}
.preview-controls {
  display: flex;
  gap: 0.5rem;
  margin: 0.625rem 0;
}
.preview-controls input {
  flex: 1;
}
.preview-summary {
  font-size: 0.8125rem;
}
.bool-input {
  width: auto;
}
.mapping-row {
  display: flex;
  gap: 0.375rem;
  margin-bottom: 0.375rem;
}
.mapping-row__param {
  width: 9rem;
  flex: none;
}
.mapping-row__expr {
  flex: 1;
  min-width: 0;
}
.mapping-row__picker {
  width: 8rem;
  flex: none;
}
.mapping-row__param,
.mapping-row__expr,
.mapping-row__picker {
  padding: 0.375rem 0.5rem;
  border: 1px solid #dde3e9;
  border-radius: 0.375rem;
}
.mapping-chunk-toggle {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  font-size: 0.8125rem;
}
.mapping-chunk-toggle input {
  width: auto;
}
.mapping-image {
  margin-top: 0.625rem;
}
.mapping-img {
  max-width: 100%;
  border: 1px solid #dde3e9;
  border-radius: 0.375rem;
}
</style>
