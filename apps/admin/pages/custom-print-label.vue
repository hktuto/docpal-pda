<script setup lang="ts">
// Custom Print Label — upload → confirm → generate → print (owner 2026-12-23,
// Excel restored 2026-12-30). Upload a .txt/.csv (UTF-8 or GB18030
// auto-detected; tab/comma delimiter auto-sniffed) or an Excel workbook
// (.xls incl. legacy BIFF/code-page-950, or .xlsx — SheetJS reader,
// standard-order header fallback), pick the 內箱 + 外箱 label_print_rules
// (engine rules, label_type custom_inner / custom_outer), adjust each part's
// MPQ (prefilled from the parts master), then POST
// /admin/custom-label-prints/generate runs the rows through the rule engine:
// one row = one row context, MPQ chunking (non-divisible → hard error, no
// fractional tail label), serials from
// [seq(counter:custom_label_weekly_serial,pad)]. The built payload v2
// archives before the first print job; printing pages the rendered rows by
// the template's A4 slotCount (print-service runtime API, cached).
import {
  parseCustomLabelCsv,
  readLabelFileText,
  detectLabelDelimiter,
  chunkRows,
  extractOrderNos,
  hashCustomLabelRows,
  isCustomLabelPayloadV2,
  parseCustomLabelRowError,
  shouldPrefillMpq,
  type CustomLabelCsvError,
  type CustomLabelGenerateResult,
  type CustomLabelMpqLookupRow,
  type CustomLabelPayloadV2,
  type CustomLabelPrintRecord,
  type CustomLabelPrintSummary,
} from "~/utils/customLabelCsv";
import { isCustomLabelExcelFile, readCustomLabelWorkbook } from "~/utils/customLabelExcel";
import {
  a4TemplateRuntime,
  downloadPdf,
  listPrinters,
  parsePrinterKey,
  printDynamic,
  printerKey,
  waitForPrintJob,
  type PrinterInfo,
} from "~/utils/print";

const { t } = useI18n();
// Remembered printer for this page (separate from `label_printer` / `doc_printer`).
const CUSTOM_LABEL_PRINTER_KEY = "custom_label_printer";

const fileName = ref("");
const fileSize = ref(0);
const fileEncoding = ref("");
const inputEl = ref();
const header = ref<string[]>([]);
const rows = ref<Record<string, string>[]>([]);
const errors = ref<CustomLabelCsvError[]>([]);
const parseError = ref("");
const parsed = ref(false);

function errorText(e: CustomLabelCsvError): string {
  if (e.kind === "empty") return t("admin.pages.customPrintLabel.emptyError");
  if (e.kind === "missing_columns")
    return t("admin.pages.customPrintLabel.missingColumnsError", { columns: (e.missing ?? []).join(", ") });
  if (e.kind === "duplicate_canonical")
    return t("admin.pages.customPrintLabel.duplicateCanonicalError", {
      canonical: e.canonical,
      columns: (e.duplicates ?? []).join(", "),
    });
  return t("admin.pages.customPrintLabel.rowCountError", {
    line: e.line,
    actual: e.actual,
    expected: e.expected,
  });
}

/** Collision on a canon-ized header name (duplicate_canonical) is fatal:
 *  generate is blocked until the file's header is fixed. */
const duplicateCanonical = computed(() => errors.value.some((e) => e.kind === "duplicate_canonical"));

function cancel() {
  header.value = [];
  rows.value = [];
  errors.value = [];
  parsed.value = false;
  fileEncoding.value = "";
  inputEl.value.value = "";
  fileName.value = "";
  fileSize.value = null;
  conflictRecord.value = null;
  reuseRecord.value = null;
}

// ---- Print archive (resolve-before-generate, owner 2026-12-09) -------------
const conflictRecord = ref<CustomLabelPrintSummary | null>(null);
const reuseRecord = ref<CustomLabelPrintRecord | null>(null);

function fmtDate(d: string): string {
  const dt = new Date(d);
  return Number.isNaN(dt.getTime()) ? d : dt.toLocaleString();
}

function conflictFromError(err: unknown): CustomLabelPrintSummary | null {
  try {
    const body = JSON.parse(err instanceof Error ? err.message : String(err));
    if (body?.error === "order_already_printed") return body.record as CustomLabelPrintSummary;
  } catch {
    /* not the 409 body */
  }
  return null;
}

async function onFile(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  fileName.value = file?.name ?? "";
  fileSize.value = file?.size ?? 0;
  header.value = [];
  rows.value = [];
  errors.value = [];
  parseError.value = "";
  fileEncoding.value = "";
  parsed.value = false;
  if (!file) return;
  parsed.value = true;
  try {
    let res;
    if (isCustomLabelExcelFile(file.name)) {
      // Owner 2026-12-30: Excel is back — the upstream tool exports BIFF .xls
      // (code page 950) the users receive as-is; .xlsx rides the same reader.
      // SheetJS decodes the workbook; the rows then run through the same
      // buildCustomLabelResult pipeline (name match → standard-order
      // fallback). Serial 掃描時間/相關日期 cells render as dd/MM/yyyy text.
      try {
        res = await readCustomLabelWorkbook(await file.arrayBuffer());
      } catch (err) {
        throw new Error(
          t("admin.pages.customPrintLabel.excelParseError", {
            detail: err instanceof Error ? err.message : String(err),
          })
        );
      }
    } else {
      // .txt/.csv: encoding (UTF-8 → GB18030) and the delimiter (tab = txt,
      // comma = csv, sniffed) resolve client-side.
      const { text, encoding } = await readLabelFileText(file);
      fileEncoding.value = encoding;
      res = parseCustomLabelCsv(text, detectLabelDelimiter(file.name, text));
    }
    header.value = res.header;
    rows.value = res.rows;
    errors.value = res.errors;
    // MPQ prefill fires on a parse success (header/rows present, no fatal
    // duplicate_canonical); the lookup's own catch leaves the inputs empty
    // for the operator to fill by hand.
    if (shouldPrefillMpq(res)) await prefillMpq();
  } catch (err) {
    parseError.value = String(err);
  }
}

// ---- Rule picks + per-part MPQ ----------------------------------------------
interface RuleOption {
  id: string;
  name: string;
  labelType: string;
  labelSource: string;
  active: boolean;
  printTemplateId: string;
}

const rulesLoading = ref(false);
const ruleOptions = ref<RuleOption[]>([]);
const innerRuleId = ref("");
const outerRuleId = ref("");
const innerTemplateId = computed(
  () => ruleOptions.value.find((r) => r.id === innerRuleId.value)?.printTemplateId ?? ""
);
const outerTemplateId = computed(
  () => ruleOptions.value.find((r) => r.id === outerRuleId.value)?.printTemplateId ?? ""
);

const innerRuleOptions = computed(() =>
  ruleOptions.value
    .filter((r) => r.active && r.labelSource === "internal" && r.labelType === "custom_inner")
    .map((r) => ({ value: r.id, label: r.name }))
);
const outerRuleOptions = computed(() =>
  ruleOptions.value
    .filter((r) => r.active && r.labelSource === "internal" && r.labelType === "custom_outer")
    .map((r) => ({ value: r.id, label: r.name }))
);

async function loadRules() {
  rulesLoading.value = true;
  try {
    ruleOptions.value = await useApi().get<RuleOption[]>("/admin/label-print-rules");
  } catch {
    ruleOptions.value = [];
  } finally {
    rulesLoading.value = false;
  }
}

/** Distinct parts with aggregated qty — the MPQ pick table. */
const parts = computed(() => {
  const map = new Map<string, { partKey: string; totalQty: number; rowCount: number }>();
  for (const row of rows.value) {
    const key = (row["物料號"] ?? "").trim();
    if (!key) continue;
    const qty = Number(row["數量"] ?? "0") || 0;
    const entry = map.get(key) ?? { partKey: key, totalQty: 0, rowCount: 0 };
    entry.totalQty += qty;
    entry.rowCount += 1;
    map.set(key, entry);
  }
  return [...map.values()];
});

/** Per-part MPQ (prefilled from the parts master, editable). */
const mpqMap = ref<Record<string, string>>({});
const mpqLoading = ref(false);

async function prefillMpq() {
  const keys = parts.value.map((p) => p.partKey);
  if (keys.length === 0) return;
  mpqLoading.value = true;
  try {
    const { results } = await useApi().post<{ results: CustomLabelMpqLookupRow[] }>(
      "/admin/custom-label-prints/mpq-lookup",
      { partKeys: keys }
    );
    const next = { ...mpqMap.value };
    for (const r of results) {
      if (r.mpq != null && !(r.partKey in next)) next[r.partKey] = String(r.mpq);
    }
    mpqMap.value = next;
  } catch {
    /* leave the inputs empty — the operator fills them by hand */
  } finally {
    mpqLoading.value = false;
  }
}

/** Parts with a usable MPQ — generate requires one per part (400 otherwise). */
const mpqReady = computed(() => parts.value.every((p) => Number(mpqMap.value[p.partKey]) > 0));

// ---- Confirm dialog state ----------------------------------------------------
interface CustomLabelRowErrorView {
  code: string;
  part: string;
  mpq?: number;
  qty: number;
  row: number;
}

const preparing = ref(false);
const confirmError = ref("");
const showConfirm = ref(false);
const mpqError = ref<CustomLabelRowErrorView | null>(null);
// Current payload v2 (engine flow) or legacy v1 on reuse of an old record.
const payload = ref<CustomLabelPayloadV2 | null>(null);
const legacyPayload = ref<{ smalllabel: Record<string, unknown>[]; boxLabels: Record<string, unknown>[] } | null>(null);
const innerLabelCount = ref(0);
const outerLabelCount = ref(0);
const rangeFrom = ref(1);
const rangeTo = ref(1);

const printers = ref<PrinterInfo[]>([]);
const printerName = ref("");
const printing = ref(false);
const progress = ref("");
const printError = ref("");
const printDone = ref(false);
const printTarget = ref<"inner" | "outer">("inner");
const doneCount = ref(0);
const donePages = ref(0);

const selectedPrinter = computed(() => parsePrinterKey(printerName.value.trim()));

const smallRange = computed(() => {
  const total = innerLabelCount.value;
  let from = Math.trunc(Number(rangeFrom.value));
  let to = Math.trunc(Number(rangeTo.value));
  if (!Number.isFinite(from) || from < 1) from = 1;
  if (!Number.isFinite(to) || to < 1) to = total;
  if (from > total) from = total;
  if (to > total) to = total;
  if (to < from) to = from;
  return { from, to };
});

/** Pages for the A4-grid target: runtime slotCount of the template (cached
 *  backend-side); a label-canvas template (slotCount null) prints one flat
 *  row per page. Legacy payloads keep the hardcoded 12-per-page grid. */
async function buildPages(
  target: "inner" | "outer"
): Promise<Record<string, unknown>[]> {
  if (legacyPayload.value) {
    const flat = target === "inner" ? legacyPayload.value.smalllabel : legacyPayload.value.boxLabels;
    const sliced = target === "inner" ? flat.slice(smallRange.value.from - 1, smallRange.value.to) : flat;
    // Legacy inner labels: the hardcoded a4-lwxy-3-4 12-per-page A4 grid;
    // legacy box labels: one rohs-7 label per page (flat row each).
    return target === "inner"
      ? chunkRows(sliced, 12).map((items) => ({ items }))
      : sliced.map((row) => ({ ...row }));
  }
  const p = payload.value;
  if (!p) return [];
  const side = target === "inner" ? p.inner : p.outer;
  if (!side) return [];
  const sliced = target === "inner" ? side.rendered.slice(smallRange.value.from - 1, smallRange.value.to) : side.rendered;
  if (sliced.length === 0) return [];
  const templateId = side.templateId;
  if (!templateId) return sliced.map((row) => ({ ...row }));
  const runtime = await a4TemplateRuntime(templateId).catch(() => ({ slotCount: null }));
  if (runtime.slotCount != null) {
    return chunkRows(sliced, runtime.slotCount).map((items) => ({ items }));
  }
  // label-canvas single slot: one row per page, flat.
  return sliced.map((row) => ({ ...row }));
}

function applyPayload(record: CustomLabelPrintRecord) {
  if (isCustomLabelPayloadV2(record.payload)) {
    payload.value = record.payload;
    legacyPayload.value = null;
    innerLabelCount.value = record.payload.inner?.rendered.length ?? 0;
    outerLabelCount.value = record.payload.outer?.rendered.length ?? 0;
  } else {
    payload.value = null;
    legacyPayload.value = record.payload;
    innerLabelCount.value = record.payload.smalllabel.length;
    outerLabelCount.value = record.payload.boxLabels.length;
  }
  rangeFrom.value = 1;
  rangeTo.value = innerLabelCount.value;
  showConfirm.value = true;
  printDone.value = false;
  printError.value = "";
  mpqError.value = null;
  printerName.value = localStorage.getItem(CUSTOM_LABEL_PRINTER_KEY) ?? "";
  try {
    listPrinters().then((ps) => (printers.value = ps));
  } catch {
    printers.value = [];
  }
}

async function confirm() {
  if (preparing.value || rows.value.length === 0 || duplicateCanonical.value) return;
  preparing.value = true;
  confirmError.value = "";
  mpqError.value = null;
  conflictRecord.value = null;
  reuseRecord.value = null;
  const api = useApi();
  try {
    const orderNos = extractOrderNos(rows.value);
    const contentHash = hashCustomLabelRows(header.value, rows.value);
    const resolved = await api.post<{ mode: "reuse" | "conflict" | "new"; record: CustomLabelPrintSummary | null }>(
      "/admin/custom-label-prints/resolve",
      { orderNos, contentHash }
    );
    if (resolved.mode === "conflict") {
      conflictRecord.value = resolved.record;
      return;
    }
    if (resolved.mode === "reuse") {
      // Same content re-uploaded: print/download the archived payload —
      // no new serial reservation. Legacy records keep the hardcoded path.
      const record = await api.get<CustomLabelPrintRecord>(`/admin/custom-label-prints/${resolved.record!.id}`);
      reuseRecord.value = record;
      applyPayload(record);
      return;
    }
    if (!innerRuleId.value) {
      confirmError.value = t("admin.pages.customPrintLabel.innerRuleRequired");
      return;
    }
    const generated = await api.post<CustomLabelGenerateResult>(
      "/admin/custom-label-prints/generate",
      {
        header: header.value,
        rows: rows.value,
        innerRuleId: innerRuleId.value,
        outerRuleId: outerRuleId.value || null,
        overrides: parts.value.map((p) => ({ partKey: p.partKey, mpq: Number(mpqMap.value[p.partKey]) })),
        filename: fileName.value,
      }
    );
    // Archive the built payload BEFORE the first print job — a failed print
    // still leaves the record for a reprint (same as the legacy flow).
    try {
      await api.post("/admin/custom-label-prints", {
        orderNos: generated.orderNos,
        contentHash,
        filename: fileName.value,
        payload: generated.payload,
        serialStart: generated.serialStart,
        labelCount: generated.labelCount,
      });
    } catch (e) {
      const conflict = conflictFromError(e);
      if (conflict) {
        showConfirm.value = false;
        conflictRecord.value = conflict;
        return;
      }
      throw e;
    }
    applyPayload({
      id: "",
      orderNos: generated.orderNos,
      contentHash: "",
      filename: generated.filename,
      innerRuleId: generated.payload.inner?.ruleId ?? null,
      outerRuleId: generated.payload.outer?.ruleId ?? null,
      innerTemplateId: generated.payload.inner?.templateId ?? null,
      outerTemplateId: generated.payload.outer?.templateId ?? null,
      serialStart: generated.serialStart,
      labelCount: generated.labelCount,
      createdBy: "",
      createdDate: "",
      lastUpdateDate: "",
      payload: generated.payload,
    });
  } catch (e) {
    const mpq = parseCustomLabelRowError(e);
    if (mpq) {
      mpqError.value = { code: mpq.error, part: mpq.detail.part, mpq: mpq.detail.mpq, qty: mpq.detail.qty, row: mpq.detail.row };
    } else {
      confirmError.value = e instanceof Error ? e.message : String(e);
    }
  } finally {
    preparing.value = false;
  }
}

function closeConfirm() {
  if (printing.value || downloading.value) return;
  showConfirm.value = false;
}
const dlg = useOverlayDismiss(closeConfirm);

async function print() {
  const printer = selectedPrinter.value;
  const isOuter = printTarget.value === "outer";
  if (!printer || printing.value) return;
  printing.value = true;
  printError.value = "";
  printDone.value = false;
  try {
    const templateId = isOuter
      ? payload.value?.outer?.templateId || "rohs-7"
      : payload.value?.inner?.templateId || "a4-lwxy-3-4";
    const pages = await buildPages(printTarget.value);
    if (pages.length === 0) {
      printError.value = t("admin.pages.customPrintLabel.nothingToPrint");
      return;
    }
    const printParams: Record<string, unknown> = {
      templateId,
      printingParams: pages,
    };
    printParams.serviceId = printer.serviceId;
    printParams.deviceKey = printer.deviceKey;
    const res = await printDynamic(printParams as unknown as Parameters<typeof printDynamic>[0]);
    for (const [i, job] of res.jobs.entries()) {
      progress.value = t("admin.pages.customPrintLabel.job", { n: i + 1, total: res.jobs.length });
      await waitForPrintJob(job.jobId);
    }
    localStorage.setItem(CUSTOM_LABEL_PRINTER_KEY, printerName.value.trim());
    doneCount.value = isOuter
      ? outerLabelCount.value
      : smallRange.value.to - smallRange.value.from + 1;
    donePages.value = pages.length;
    printDone.value = true;
  } catch (e) {
    printError.value = e instanceof Error ? e.message : String(e);
  } finally {
    printing.value = false;
    progress.value = "";
  }
}

const sizeLabel = computed(() =>
  fileSize.value < 1024 ? `${fileSize.value} B` : `${(fileSize.value / 1024).toFixed(1)} KB`
);

// PDF download (no printer, no print job): same pages as the print path.
const downloading = ref(false);
const downloadTarget = ref<"inner" | "outer">("inner");
const downloadError = ref("");

function utcStamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

async function download(target: "inner" | "outer") {
  const isOuter = target === "outer";
  if (downloading.value || printing.value) return;
  downloading.value = true;
  downloadTarget.value = target;
  downloadError.value = "";
  try {
    const templateId = isOuter
      ? payload.value?.outer?.templateId || "rohs-7"
      : payload.value?.inner?.templateId || "a4-lwxy-3-4";
    const pages = await buildPages(target);
    const { blob, filename } = await downloadPdf({ templateId, printingParams: pages });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename || `${templateId}-${utcStamp()}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    downloadError.value = t("admin.pages.customPrintLabel.downloadError", { detail });
  } finally {
    downloading.value = false;
  }
}

onMounted(loadRules);
</script>

<template>
  <div>
    <div class="page-head">
      <h1>{{ t("admin.pages.customPrintLabel.title") }}</h1>
    </div>

    <div v-if="!parsed" class="card">
      <p>{{ t("admin.pages.customPrintLabel.description") }}</p>
      <div class="form-row">
        <label for="custom-label-csv">{{ t("admin.pages.customPrintLabel.chooseFile") }}</label>
        <input id="custom-label-csv" ref="inputEl" type="file" accept=".csv,.txt,.xls,.xlsx,text/csv,text/plain,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" @change="onFile" />
        <p v-if="fileName" class="hint">
          {{ t("admin.pages.customPrintLabel.selected", { name: fileName, size: sizeLabel }) }}
        </p>
      </div>
    </div>

    <template v-if="parsed">
      <div v-if="rows.length > 0" class="success-banner">
        {{ t("admin.pages.customPrintLabel.parsed", { count: rows.length }) }}
        <span v-if="fileEncoding" class="hint"> — {{ t("admin.pages.customPrintLabel.encoding", { encoding: fileEncoding }) }}</span>
      </div>

      <div v-if="parseError || errors.length > 0" class="error-banner">
        <div>
          <div v-if="parseError">{{ parseError }}</div>
          <div v-for="e in errors" :key="e.line + String(e.actual)" :data-kind="e.kind">
            {{ errorText(e) }}
          </div>
        </div>
      </div>

      <template v-if="header.length > 0 && rows.length > 0">
        <div class="table-wrap">
          <table class="data">
            <thead>
              <tr>
                <th>#</th>
                <th v-for="h in header" :key="h">{{ h }}</th>
              </tr>
            </thead>
            <tbody class="overflowBody">
              <tr v-for="(row, i) in rows.slice(0, 10)" :key="i">
                <td>{{ i + 1 }}</td>
                <td v-for="h in header" :key="h">{{ row[h] }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="hint">{{ t("admin.pages.customPrintLabel.preview", { limit: 10 }) }}</p>
      </template>

      <div v-if="conflictRecord" class="error-banner">
        {{ t("admin.pages.customPrintLabel.conflictError", { filename: conflictRecord.filename ?? "", date: fmtDate(conflictRecord.createdDate) }) }}
        <NuxtLink to="/custom-label-prints" class="banner-link">{{ t("admin.pages.customPrintLabel.goHistory") }}</NuxtLink>
      </div>
      <div v-if="reuseRecord && !showConfirm" class="success-banner">
        {{ t("admin.pages.customPrintLabel.reuseNotice", { date: fmtDate(reuseRecord.createdDate) }) }}
      </div>
      <div v-if="confirmError" class="error-banner">{{ confirmError }}</div>
      <div v-if="mpqError" class="error-banner">
        <template v-if="mpqError.code === 'mpq_not_divisible'">
          {{
            t("admin.pages.customPrintLabel.mpqNotDivisibleError", {
              part: mpqError.part,
              mpq: mpqError.mpq ?? "",
              qty: mpqError.qty,
            })
          }}
        </template>
        <template v-else-if="mpqError.code === 'mpq_missing'">
          {{ t("admin.pages.customPrintLabel.mpqMissingError", { part: mpqError.part, qty: mpqError.qty }) }}
        </template>
        <template v-else-if="mpqError.code === 'item_sequence_missing'">
          {{ t("admin.pages.customPrintLabel.itemSequenceMissingError") }}
        </template>
        <template v-else-if="mpqError.code === 'box_sequence_missing'">
          {{ t("admin.pages.customPrintLabel.boxSequenceMissingError") }}
        </template>
        <template v-else-if="mpqError.code === 'box_sequence_invalid'">
          {{ t("admin.pages.customPrintLabel.boxSequenceInvalidError", { row: mpqError.row, part: mpqError.part }) }}
        </template>
        <template v-else>
          {{ t("admin.pages.customPrintLabel.qtyInvalidError", { part: mpqError.part, qty: mpqError.qty }) }}
        </template>
      </div>

      <div class="card" v-if="!reuseRecord">
        <h3>{{ t("admin.pages.customPrintLabel.rulesTitle") }}</h3>
        <div class="form-row">
          <label for="cl-inner-rule">{{ t("admin.pages.customPrintLabel.innerRule") }}</label>
          <SearchableSelect
            id="cl-inner-rule"
            v-model="innerRuleId"
            :options="innerRuleOptions"
            :all-label="t('admin.pages.customPrintLabel.innerRulePlaceholder')"
            :aria-label="t('admin.pages.customPrintLabel.innerRule')"
            :multiple="false"
            :show-all="false"
          />
        </div>
        <div class="form-row">
          <label for="cl-outer-rule">{{ t("admin.pages.customPrintLabel.outerRule") }}</label>
          <SearchableSelect
            id="cl-outer-rule"
            v-model="outerRuleId"
            :options="outerRuleOptions"
            :all-label="t('admin.pages.customPrintLabel.outerRulePlaceholder')"
            :aria-label="t('admin.pages.customPrintLabel.outerRule')"
            :multiple="false"
            :show-all="false"
          />
        </div>
      </div>

      <div class="card" v-if="!reuseRecord && parts.length > 0">
        <h3>{{ t("admin.pages.customPrintLabel.mpqTitle") }}</h3>
        <p class="hint">{{ t("admin.pages.customPrintLabel.mpqHint") }}</p>
        <div class="table-wrap">
          <table class="data">
            <thead>
              <tr>
                <th>{{ t("admin.pages.customPrintLabel.mpqPart") }}</th>
                <th>{{ t("admin.pages.customPrintLabel.mpqTotalQty") }}</th>
                <th>{{ t("admin.pages.customPrintLabel.mpqLabel") }}</th>
                <th>{{ t("admin.pages.customPrintLabel.mpqChunk") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="p in parts" :key="p.partKey">
                <td>{{ p.partKey }}</td>
                <td>{{ p.totalQty }}</td>
                <td>
                  <input
                    v-model="mpqMap[p.partKey]"
                    type="number"
                    inputmode="numeric"
                    min="1"
                    class="mpq-input"
                    :aria-label="t('admin.pages.customPrintLabel.mpqLabel')"
                  />
                </td>
                <td>{{ Number(mpqMap[p.partKey]) > 0 ? Math.floor(p.totalQty / Number(mpqMap[p.partKey])) : "—" }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div class="form-bottom">
        <button type="button" class="btn btn-small bug-btn" @click="cancel">{{ t("admin.common.cancel") }}</button>
        <button
          type="button"
          class="btn btn-small btn-primary"
          :disabled="preparing || duplicateCanonical || rows.length === 0 || (reuseRecord ? false : !mpqReady)"
          @click="confirm"
        >
          {{ preparing ? t("admin.pages.customPrintLabel.preparing") : t("admin.pages.customPrintLabel.confirm") }}
        </button>
      </div>
    </template>

    <div v-if="showConfirm" class="overlay" @mousedown="dlg.onMousedown" @click="dlg.onClick">
      <div class="dialog">
        <button type="button" class="dialog-close" :disabled="printing" @click="closeConfirm" aria-label="Close">&times;</button>
        <h2>{{ t("admin.pages.customPrintLabel.confirmTitle") }}</h2>
        <p>
          {{
            t("admin.pages.customPrintLabel.confirmSummary", {
              labels: innerLabelCount,
              boxes: outerLabelCount,
            })
          }}
        </p>

        <div class="form-row">
          <label for="cl-printer">{{ t("admin.print.printer") }}</label>
          <SearchableSelect
            id="cl-printer"
            v-model="printerName"
            :options="printers.map((p) => ({ value: printerKey(p), label: p.alias || p.name }))"
            :all-label="t('admin.print.printerPlaceholder')"
            :aria-label="t('admin.print.printer')"
            :multiple="false"
            :show-all="false"
          />
        </div>

        <div class="form-row">
          <label for="cl-range-from">{{ t("admin.pages.customPrintLabel.rangeLabel") }}</label>
          <div class="range-row">
            <input id="cl-range-from" v-model.number="rangeFrom" type="number" inputmode="numeric" min="1" :max="innerLabelCount" class="range-input" />
            <span>–</span>
            <input v-model.number="rangeTo" type="number" inputmode="numeric" min="1" :max="innerLabelCount" class="range-input" :aria-label="t('admin.pages.customPrintLabel.rangeTo')" />
          </div>
          <p class="hint">{{ t("admin.pages.customPrintLabel.rangeHint", { total: innerLabelCount, from: smallRange.from, to: smallRange.to }) }}</p>
        </div>

        <div v-if="downloadError" class="error-banner">{{ downloadError }}</div>
        <div v-if="printError" class="error-banner">{{ printError }}</div>
        <div v-if="printDone" class="success-banner">
          {{ t("admin.pages.customPrintLabel.printSuccess", { count: doneCount, pages: donePages }) }}
        </div>

        <div class="dialog-actions">
          <button class="btn" :disabled="printing || downloading" @click="closeConfirm">
            {{ t("admin.common.close") }}
          </button>
          <button
            class="btn"
            :disabled="downloading || printing"
            @click="download('outer')"
          >
            {{ downloading && downloadTarget === 'outer' ? t("admin.pages.customPrintLabel.downloading") : t("admin.pages.customPrintLabel.downloadOuter") }}
          </button>
          <button
            class="btn"
            :disabled="downloading || printing || innerLabelCount === 0"
            @click="download('inner')"
          >
            {{ downloading && downloadTarget === 'inner' ? t("admin.pages.customPrintLabel.downloading") : t("admin.pages.customPrintLabel.downloadInner") }}
          </button>
          <button
            class="btn btn-primary"
            :disabled="!selectedPrinter || printing || downloading || outerLabelCount === 0"
            @click="printTarget = 'outer'; print()"
          >
            {{ printing && printTarget === 'outer' ? t("admin.pages.customPrintLabel.printing", { progress }) : t("admin.pages.customPrintLabel.printOuter", { n: outerLabelCount }) }}
          </button>
          <button
            class="btn btn-primary"
            :disabled="!selectedPrinter || printing || downloading || innerLabelCount === 0"
            @click="printTarget = 'inner'; print()"
          >
            {{ printing && printTarget === 'inner' ? t("admin.pages.customPrintLabel.printing", { progress }) : t("admin.print.print") }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style lang="scss" scoped>
.table-wrap {
  max-height: 600px;
  overflow: auto;
}
.form-bottom {
  width: 100%;
  display: flex;
  flex-flow: row nowrap;
  justify-content: flex-start;
  align-items: center;
  gap: 0.5rem;
  margin-top: 2rem;
}
.range-row {
  display: flex;
  align-items: center;
  gap: 0.4rem;
}
.range-input {
  width: 5.5rem;
}
.mpq-input {
  width: 6.5rem;
}
</style>
