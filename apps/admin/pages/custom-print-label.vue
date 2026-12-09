<script setup lang="ts">
// Custom Print Label — CSV upload step: parse in the browser into JS objects
// keyed by the header names; Confirm converts them to A4-LWXY print params
// (utils/customLabelCsv.ts) paged 12 labels per A4 sheet, then a dialog shows
// the box/label counts, picks the printer, and sends the dynamic-print job.
import {
  parseCustomLabelCsv,
  parseCustomLabelAoa,
  convertToPrintData,
  extractOrderNos,
  hashCustomLabelRows,
  type CustomLabelCsvError,
  type CustomLabelPrintRecord,
  type CustomLabelPrintSummary,
} from "~/utils/customLabelCsv";
import * as XLSX from "xlsx";
import {
  downloadPdf,
  listPrinters,
  parsePrinterKey,
  printDynamic,
  printerKey,
  waitForPrintJob,
  type PrinterInfo,
} from "~/utils/print";

const { t } = useI18n();
const PREVIEW_LIMIT = 10;
// LWXY A4 sticker template on the print service: a4-canvas with a 3x4 grid —
// printingParams is one entry per A4 page, each carrying up to 12 labels in
// its items[] (small labels first, then the box labels).
const CUSTOM_LABEL_TEMPLATE_ID = "a4-lwxy-3-4";
// Box label template: one full-page label per box (items[] list, cusNo/cusNo2
// header, rohs-7) — sent as one printingParams entry per box.
const BOX_LABEL_TEMPLATE_ID = "rohs-7";
const CUSTOM_LABEL_PAGE_SLOTS = 12;
// Remembered printer for this page (separate from `label_printer` / `doc_printer`).
const CUSTOM_LABEL_PRINTER_KEY = "custom_label_printer";

const fileName = ref("");
const fileSize = ref(0);
const inputEl = ref()
const header = ref<string[]>([]);
const rows = ref<Record<string, string>[]>([]);
const errors = ref<CustomLabelCsvError[]>([]);
const parseError = ref("");
const parsed = ref(false);

function errorText(e: CustomLabelCsvError): string {
  if (e.kind === "empty") return t("admin.pages.customPrintLabel.emptyError");
  if (e.kind === "missing_columns")
    return t("admin.pages.customPrintLabel.missingColumnsError", { columns: (e.missing ?? []).join(", ") });
  return t("admin.pages.customPrintLabel.rowCountError", {
    line: e.line,
    actual: e.actual,
    expected: e.expected,
  });
}

function cancel() {
  header.value = []
  rows.value = []
  errors.value = []
  parsed.value = false
  inputEl.value.value = ''
  fileName.value = ''
  fileSize.value = null;
  conflictRecord.value = null;
  reuseRecord.value = null;
}

// ---- Print archive (owner 2026-12-09) -------------------------------------
// resolve BEFORE reserving serials: same content hash → reuse the archived
// payload (same REEL NO / QR serials); any order_no already in an older
// record → 409 banner, delete the old record first (history page).
const conflictRecord = ref<CustomLabelPrintSummary | null>(null);
const reuseRecord = ref<CustomLabelPrintSummary | null>(null);

/** First weekly serial of the batch — the last 6 digits of the first
 *  small label's REEL NO (VENDER_CODE + deliverDay + serial). 0 = no small
 *  labels (box-only batch, no serials consumed). */
function serialStartOf(smalllabel: Record<string, unknown>[]): number {
  const reelno = smalllabel.length > 0 ? String(smalllabel[0].reelno ?? "") : "";
  const serial = reelno.slice(-6);
  return /^\d{6}$/.test(serial) ? Number(serial) : 0;
}

function applyPayload(payload: { smalllabel: Record<string, unknown>[]; boxLabels: Record<string, unknown>[] }) {
  smallLabelCount.value = payload.smalllabel.length;
  boxLabelCount.value = payload.boxLabels.length;
  smallLabels.value = payload.smalllabel;
  rangeFrom.value = 1;
  rangeTo.value = payload.smalllabel.length;
  boxParams.value = payload.boxLabels;
  showConfirm.value = true;
  printDone.value = false;
  printError.value = "";
  printerName.value = localStorage.getItem(CUSTOM_LABEL_PRINTER_KEY) ?? "";
  try {
    listPrinters().then((ps) => (printers.value = ps));
  } catch {
    printers.value = [];
  }
}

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
  parsed.value = false;
  if (!file) return;
  parsed.value = true;
  try {
    // Excel uploads decode through SheetJS into an array-of-arrays, then run
    // the same header-normalization pipeline as the CSV path.
    const isExcel = /\.(xlsx|xls)$/i.test(file.name);
    if (isExcel) {
      const wb = XLSX.read(await file.arrayBuffer());
      const ws = wb.Sheets[wb.SheetNames[0]];
      const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
      const res = parseCustomLabelAoa(aoa as unknown[][]);
      header.value = res.header;
      rows.value = res.rows;
      errors.value = res.errors;
    } else {
      const txt = await file.text()
      const res = await parseCustomLabelCsv(txt);
      header.value = res.header;
      rows.value = res.rows;
      errors.value = res.errors;
    }
  } catch (err) {
    parseError.value = String(err);
  }
}

// Confirm dialog state: the converted labels are kept until the user picks a
// printer and prints (or cancels), so convertToPrintData runs only once.
const preparing = ref(false);
const confirmError = ref("");
const showConfirm = ref(false);
const smallLabelCount = ref(0);
const boxLabelCount = ref(0);
// Flat small-label list; pages are built at print time from the user's
// range pick (print label #from through #to, 1-based).
const smallLabels = ref<Record<string, unknown>[]>([]);
const boxParams = ref<Record<string, unknown>[]>([]);
// Range pick (1-based inclusive). Clamped to 1..total in smallRange.
const rangeFrom = ref(1);
const rangeTo = ref(1);

const printers = ref<PrinterInfo[]>([]);
const printerName = ref("");
const printing = ref(false);
const progress = ref("");
const printError = ref("");
const printDone = ref(false);
// Which label set the Print button sends: small (a4-lwxy-3-4) or box (rohs-7).
const printTarget = ref<"small" | "box">("small");
const doneCount = ref(0);
const donePages = ref(0);

const selectedPrinter = computed(() => parsePrinterKey(printerName.value.trim()));

/** Effective range after clamping: always 1 ≤ from ≤ to ≤ total (an empty or
 *  out-of-bounds input degrades to the full range rather than blocking). */
const smallRange = computed(() => {
  const total = smallLabelCount.value;
  let from = Math.trunc(Number(rangeFrom.value));
  let to = Math.trunc(Number(rangeTo.value));
  if (!Number.isFinite(from) || from < 1) from = 1;
  if (!Number.isFinite(to) || to < 1) to = total;
  if (from > total) from = total;
  if (to > total) to = total;
  if (to < from) to = from;
  return { from, to };
});

/** Small labels inside the picked range, paged 12 per A4 sheet
 *  (a4-lwxy-3-4). Box labels are unaffected — one rohs-7 page per box. */
const smallPages = computed(() => {
  const { from, to } = smallRange.value;
  const labels = smallLabels.value.slice(from - 1, to);
  const pages: Record<string, unknown>[] = [];
  for (let i = 0; i < labels.length; i += CUSTOM_LABEL_PAGE_SLOTS) {
    pages.push({ items: labels.slice(i, i + CUSTOM_LABEL_PAGE_SLOTS) });
  }
  return pages;
});

async function confirm() {
  if (preparing.value || rows.value.length === 0) return;
  preparing.value = true;
  confirmError.value = "";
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
      // no new serial reservation.
      const record = await api.get<CustomLabelPrintRecord>(
        `/admin/custom-label-prints/${resolved.record!.id}`
      );
      reuseRecord.value = record;
      applyPayload(record.payload);
      return;
    }
    // New batch: build (reserves the weekly serial block), then archive the
    // payload BEFORE the first print job — a failed print still leaves the
    // record for a reprint.
    const { smalllabel, boxLabels } = await convertToPrintData(rows.value);
    applyPayload({ smalllabel, boxLabels });
    try {
      const saved = await api.post<{ mode: "created" | "reuse"; record: CustomLabelPrintRecord | CustomLabelPrintSummary }>(
        "/admin/custom-label-prints",
        {
          orderNos,
          contentHash,
          filename: fileName.value,
          payload: { smalllabel, boxLabels },
          serialStart: serialStartOf(smalllabel),
          labelCount: smalllabel.length,
        }
      );
      if (saved.mode === "reuse") reuseRecord.value = saved.record;
    } catch (e) {
      const conflict = conflictFromError(e);
      if (conflict) {
        showConfirm.value = false;
        conflictRecord.value = conflict;
      } else {
        throw e;
      }
    }
  } catch (e) {
    confirmError.value = e instanceof Error ? e.message : String(e);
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
  const isBox = printTarget.value === "box";
  const params = isBox ? boxParams.value : smallPages.value;
  if (!printer || printing.value || params.length === 0) return;
  printing.value = true;
  printError.value = "";
  printDone.value = false;
  try {
    const printParams:any = {
      templateId: isBox ? BOX_LABEL_TEMPLATE_ID : CUSTOM_LABEL_TEMPLATE_ID,
      printingParams: params,
    }
    if (!isBox) {
      printParams.serviceId = printer.serviceId
      printParams.deviceKey =  printer.deviceKey
    } else {
      printParams.orientation = 'landscape'
    }
    console.log("printParams", printParams)
    return
    const res = await printDynamic(printParams);
    for (const [i, job] of res.jobs.entries()) {
      progress.value = t("admin.pages.customPrintLabel.job", { n: i + 1, total: res.jobs.length });
      await waitForPrintJob(job.jobId);
    }
    localStorage.setItem(CUSTOM_LABEL_PRINTER_KEY, printerName.value.trim());
    doneCount.value = isBox ? boxLabelCount.value : smallRange.value.to - smallRange.value.from + 1;
    donePages.value = params.length;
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

// PDF download (no printer, no print job): same printParams as the print
// path, but the buttons work without a printer pick — the PDF is fetched
// from the backend proxy and handed to the browser as an attachment.
const downloading = ref(false);
const downloadTarget = ref<"small" | "box">("small");
const downloadError = ref("");

function utcStamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

async function download(target: "small" | "box") {
  const isBox = target === "box";
  const params = isBox ? boxParams.value : smallPages.value;
  if (downloading.value || printing.value || params.length === 0) return;
  downloading.value = true;
  downloadTarget.value = target;
  downloadError.value = "";
  try {
    const templateId = isBox ? BOX_LABEL_TEMPLATE_ID : CUSTOM_LABEL_TEMPLATE_ID;
    const { blob, filename } = await downloadPdf({ templateId, printingParams: params });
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
        <input id="custom-label-csv" ref="inputEl" type="file" accept=".csv,.xlsx,.xls,text/csv" @change="onFile" />
        <p v-if="fileName" class="hint">
          {{ t("admin.pages.customPrintLabel.selected", { name: fileName, size: sizeLabel }) }}
        </p>
      </div>
    </div>

    <template v-if="parsed">
      <div v-if="rows.length > 0" class="success-banner">
        {{ t("admin.pages.customPrintLabel.parsed", { count: rows.length }) }}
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
              <tr v-for="(row, i) in rows" :key="i">
                <td>{{ i + 1 }}</td>
                <td v-for="h in header" :key="h">{{ row[h] }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
      <div v-if="conflictRecord" class="error-banner">
        {{ t("admin.pages.customPrintLabel.conflictError", { filename: conflictRecord.filename ?? "", date: fmtDate(conflictRecord.createdDate) }) }}
        <NuxtLink to="/custom-label-prints" class="banner-link">{{ t("admin.pages.customPrintLabel.goHistory") }}</NuxtLink>
      </div>
      <div v-if="reuseRecord && !showConfirm" class="success-banner">
        {{ t("admin.pages.customPrintLabel.reuseNotice", { date: fmtDate(reuseRecord.createdDate) }) }}
      </div>
      <div v-if="confirmError" class="error-banner">{{ confirmError }}</div>
      <div class="form-bottom">
        <button type="button" class="btn btn-small bug-btn" @click="cancel">{{ t("admin.common.cancel") }}</button>
        <button type="button" class="btn btn-small bug-btn" :disabled="preparing" @click="confirm">
          {{ preparing ? t("admin.pages.customPrintLabel.preparing") : t("admin.pages.customPrintLabel.confirm") }}
        </button>
      </div>
    </template>

    <div v-if="showConfirm" class="overlay" @mousedown="dlg.onMousedown" @click="dlg.onClick">
      <div class="dialog">
        <button type="button" class="dialog-close" :disabled="printing" @click="closeConfirm" aria-label="Close">&times;</button>
        <h2>{{ t("admin.pages.customPrintLabel.confirmTitle") }}</h2>
        <p>{{ t("admin.pages.customPrintLabel.confirmSummary", { labels: smallLabelCount, boxes: boxLabelCount, pages: smallPages.length }) }}</p>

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
            <input id="cl-range-from" v-model.number="rangeFrom" type="number" inputmode="numeric" min="1" :max="smallLabelCount" class="range-input" />
            <span>–</span>
            <input v-model.number="rangeTo" type="number" inputmode="numeric" min="1" :max="smallLabelCount" class="range-input" :aria-label="t('admin.pages.customPrintLabel.rangeTo')" />
          </div>
          <p class="hint">{{ t("admin.pages.customPrintLabel.rangeHint", { total: smallLabelCount, from: smallRange.from, to: smallRange.to, pages: smallPages.length }) }}</p>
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
            :disabled="downloading || printing || boxParams.length === 0"
            @click="download('box')"
          >
            {{ downloading && downloadTarget === 'box' ? t("admin.pages.customPrintLabel.downloading") : t("admin.pages.customPrintLabel.downloadBoxes") }}
          </button>
          <button
            class="btn"
            :disabled="downloading || printing || smallPages.length === 0"
            @click="download('small')"
          >
            {{ downloading && downloadTarget === 'small' ? t("admin.pages.customPrintLabel.downloading") : t("admin.pages.customPrintLabel.downloadSmall") }}
          </button>
          <button
            class="btn btn-primary"
            :disabled="!selectedPrinter || printing || downloading || boxParams.length === 0"
            @click="printTarget = 'box'; print()"
          >
            {{ printing && printTarget === 'box' ? t("admin.pages.customPrintLabel.printing", { progress }) : t("admin.pages.customPrintLabel.printBoxes", { n: boxLabelCount }) }}
          </button>
          <button
            class="btn btn-primary"
            :disabled="!selectedPrinter || printing || downloading || smallPages.length === 0"
            @click="printTarget = 'small'; print()"
          >
            {{ printing && printTarget === 'small' ? t("admin.pages.customPrintLabel.printing", { progress }) : t("admin.print.print") }}
          </button>
        </div>
      </div>
    </div>

  </div>
</template>

<style lang="scss" scoped>
.table-wrap{
  max-height: 600px;
  overflow: auto;
}
.form-bottom{
  width:100%;
  display: flex;
  flex-flow: row nowarp;
  justify-content: flex-start;
  align-items: center;
  gap: 0.5rem;
  margin-top:2rem;
}
.range-row {
  display: flex;
  align-items: center;
  gap: 0.4rem;
}
.range-input {
  width: 5.5rem;
}
</style>
