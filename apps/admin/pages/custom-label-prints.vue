<script setup lang="ts">
// Custom Label Prints — history of archived custom-print-label batches
// (owner 2026-12-09): reprint the archived payload (same REEL NO / QR
// serials), download the PDF, or delete the record (which releases the
// order_no lock so those orders can be uploaded again with fresh serials).
import {
  downloadPdf,
  listPrinters,
  parsePrinterKey,
  printDynamic,
  printerKey,
  waitForPrintJob,
  type PrinterInfo,
} from "~/utils/print";
import type { CustomLabelPrintRecord, CustomLabelPrintSummary } from "~/utils/customLabelCsv";

const { t } = useI18n();
// Same templates/slot count as the print page (utils/customLabelCsv.ts).
const CUSTOM_LABEL_TEMPLATE_ID = "a4-lwxy-3-4";
const BOX_LABEL_TEMPLATE_ID = "rohs-7";
const CUSTOM_LABEL_PAGE_SLOTS = 12;
const CUSTOM_LABEL_PRINTER_KEY = "custom_label_printer";

const rows = ref<CustomLabelPrintSummary[]>([]);
const loading = ref(true);
const error = ref("");
const notice = ref("");

async function load() {
  loading.value = true;
  error.value = "";
  try {
    rows.value = await useApi().get<CustomLabelPrintSummary[]>("/admin/custom-label-prints");
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    loading.value = false;
  }
}
onMounted(load);

function fmtDate(d: string): string {
  const dt = new Date(d);
  return Number.isNaN(dt.getTime()) ? d : dt.toLocaleString();
}

function serialRange(r: CustomLabelPrintSummary): string {
  if (!r.labelCount) return "—";
  const end = r.serialStart + r.labelCount - 1;
  const pad = (n: number) => String(n).padStart(6, "0");
  return r.labelCount === 1 ? pad(r.serialStart) : `${pad(r.serialStart)}–${pad(end)}`;
}

// ---- delete -----------------------------------------------------------------
const deleting = ref("");
async function remove(r: CustomLabelPrintSummary) {
  const ok = window.confirm(
    t("admin.pages.customLabelPrints.deleteConfirm", { filename: r.filename ?? r.id })
  );
  if (!ok) return;
  deleting.value = r.id;
  error.value = "";
  notice.value = "";
  try {
    await useApi().delete(`/admin/custom-label-prints/${r.id}`);
    notice.value = t("admin.pages.customLabelPrints.deleted");
    await load();
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    deleting.value = "";
  }
}

// ---- reprint dialog -----------------------------------------------------------
const showReprint = ref(false);
const current = ref<CustomLabelPrintRecord | null>(null);
const printers = ref<PrinterInfo[]>([]);
const printerName = ref("");
const printing = ref(false);
const downloading = ref(false);
const printError = ref("");
const printDone = ref(false);
const progress = ref("");
const doneCount = ref(0);
const donePages = ref(0);
const printTarget = ref<"small" | "box">("small");
const downloadTarget = ref<"small" | "box">("small");

const selectedPrinter = computed(() => parsePrinterKey(printerName.value.trim()));

/** The record's small labels paged 12 per A4 sheet — the stored payload is
 *  the flat per-copy list, reprint always sends ALL of it (same serials). */
const smallPages = computed<Record<string, unknown>[]>(() => {
  const labels = current.value?.payload.smalllabel ?? [];
  const pages: Record<string, unknown>[] = [];
  for (let i = 0; i < labels.length; i += CUSTOM_LABEL_PAGE_SLOTS) {
    pages.push({ items: labels.slice(i, i + CUSTOM_LABEL_PAGE_SLOTS) });
  }
  return pages;
});

async function openReprint(r: CustomLabelPrintSummary) {
  error.value = "";
  notice.value = "";
  printError.value = "";
  printDone.value = false;
  current.value = null;
  showReprint.value = true;
  printerName.value = localStorage.getItem(CUSTOM_LABEL_PRINTER_KEY) ?? "";
  try {
    current.value = await useApi().get<CustomLabelPrintRecord>(`/admin/custom-label-prints/${r.id}`);
    try {
      printers.value = await listPrinters();
    } catch {
      printers.value = [];
    }
  } catch (e: any) {
    showReprint.value = false;
    error.value = e?.message ?? String(e);
  }
}

function closeReprint() {
  if (printing.value || downloading.value) return;
  showReprint.value = false;
}
const dlg = useOverlayDismiss(closeReprint);

function buildPrintParams(isBox: boolean) {
  const params = isBox ? current.value?.payload.boxLabels ?? [] : smallPages.value;
  const printParams: any = {
    templateId: isBox ? BOX_LABEL_TEMPLATE_ID : CUSTOM_LABEL_TEMPLATE_ID,
    printingParams: params,
  };
  if (!isBox) {
    const printer = selectedPrinter.value;
    printParams.serviceId = printer?.serviceId;
    printParams.deviceKey = printer?.deviceKey;
  } else {
    printParams.orientation = "landscape";
  }
  return { printParams, params };
}

async function reprint(target: "small" | "box") {
  const isBox = target === "box";
  const { printParams, params } = buildPrintParams(isBox);
  if (!selectedPrinter.value || printing.value || params.length === 0) return;
  printing.value = true;
  printTarget.value = target;
  printError.value = "";
  printDone.value = false;
  try {
    const res = await printDynamic(printParams);
    for (const [i, job] of res.jobs.entries()) {
      progress.value = t("admin.pages.customPrintLabel.job", { n: i + 1, total: res.jobs.length });
      await waitForPrintJob(job.jobId);
    }
    localStorage.setItem(CUSTOM_LABEL_PRINTER_KEY, printerName.value.trim());
    doneCount.value = isBox ? current.value?.payload.boxLabels.length ?? 0 : params.length * CUSTOM_LABEL_PAGE_SLOTS;
    donePages.value = params.length;
    printDone.value = true;
  } catch (e) {
    printError.value = e instanceof Error ? e.message : String(e);
  } finally {
    printing.value = false;
    progress.value = "";
  }
}

async function download(target: "small" | "box") {
  if (!current.value || downloading.value || printing.value) return;
  const isBox = target === "box";
  const params = isBox ? current.value.payload.boxLabels : smallPages.value;
  if (params.length === 0) return;
  downloading.value = true;
  downloadTarget.value = target;
  printError.value = "";
  try {
    const { printParams } = buildPrintParams(isBox);
    const { blob, filename } = await downloadPdf({
      templateId: printParams.templateId,
      printingParams: printParams.printingParams,
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename || `${printParams.templateId}-${rStamp()}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    printError.value = t("admin.pages.customPrintLabel.downloadError", { detail });
  } finally {
    downloading.value = false;
  }
}

function rStamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}
</script>

<template>
  <div>
    <div class="page-head">
      <h1>{{ t("admin.pages.customLabelPrints.title") }}</h1>
    </div>

    <div class="card">
      <p>{{ t("admin.pages.customLabelPrints.description") }}</p>
    </div>

    <div v-if="error" class="error-banner">{{ error }}</div>
    <div v-if="notice" class="success-banner">{{ notice }}</div>

    <div class="table-wrap">
      <table class="data">
        <thead>
          <tr>
            <th>{{ t("admin.pages.customLabelPrints.colFilename") }}</th>
            <th>{{ t("admin.pages.customLabelPrints.colOrderNos") }}</th>
            <th>{{ t("admin.pages.customLabelPrints.colSerial") }}</th>
            <th>{{ t("admin.pages.customLabelPrints.colLabelCount") }}</th>
            <th>{{ t("admin.pages.customLabelPrints.colCreatedBy") }}</th>
            <th>{{ t("admin.pages.customLabelPrints.colCreatedDate") }}</th>
            <th class="actions-col">{{ t("admin.common.actions") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="loading"><td colspan="7">{{ t("admin.common.loading") }}</td></tr>
          <tr v-else-if="rows.length === 0"><td colspan="7">{{ t("admin.pages.customLabelPrints.empty") }}</td></tr>
          <tr v-for="r in rows" :key="r.id">
            <td>{{ r.filename || r.id }}</td>
            <td>
              <span v-for="o in r.orderNos" :key="o" class="order-chip">{{ o }}</span>
            </td>
            <td>{{ serialRange(r) }}</td>
            <td>{{ r.labelCount }}</td>
            <td>{{ r.createdBy }}</td>
            <td>{{ fmtDate(r.createdDate) }}</td>
            <td class="actions-col">
              <button type="button" class="btn btn-small" @click="openReprint(r)">
                {{ t("admin.pages.customLabelPrints.reprint") }}
              </button>
              <button
                type="button"
                class="btn btn-small btn-danger"
                :disabled="deleting === r.id"
                @click="remove(r)"
              >
                {{ deleting === r.id ? t("admin.pages.customLabelPrints.deleting") : t("admin.common.delete") }}
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="showReprint" class="overlay" @mousedown="dlg.onMousedown" @click="dlg.onClick">
      <div class="dialog">
        <button type="button" class="dialog-close" :disabled="printing" @click="closeReprint" aria-label="Close">&times;</button>
        <h2>{{ t("admin.pages.customLabelPrints.reprintTitle") }}</h2>
        <p v-if="current">
          {{ t("admin.pages.customLabelPrints.reprintSummary", {
            labels: current.payload.smalllabel.length,
            boxes: current.payload.boxLabels.length,
            pages: smallPages.length,
          }) }}
        </p>
        <p class="hint">{{ t("admin.pages.customLabelPrints.reprintHint") }}</p>

        <div class="form-row">
          <label for="clh-printer">{{ t("admin.print.printer") }}</label>
          <SearchableSelect
            id="clh-printer"
            v-model="printerName"
            :options="printers.map((p) => ({ value: printerKey(p), label: p.alias || p.name }))"
            :all-label="t('admin.print.printerPlaceholder')"
            :aria-label="t('admin.print.printer')"
            :multiple="false"
            :show-all="false"
          />
        </div>

        <div v-if="printError" class="error-banner">{{ printError }}</div>
        <div v-if="printDone" class="success-banner">
          {{ t("admin.pages.customPrintLabel.printSuccess", { count: doneCount, pages: donePages }) }}
        </div>

        <div class="dialog-actions">
          <button class="btn" :disabled="printing || downloading" @click="closeReprint">
            {{ t("admin.common.close") }}
          </button>
          <button
            class="btn"
            :disabled="!current || downloading || printing || smallPages.length === 0"
            @click="download('small')"
          >
            {{ downloading && downloadTarget === 'small' ? t("admin.pages.customPrintLabel.downloading") : t("admin.pages.customPrintLabel.downloadSmall") }}
          </button>
          <button
            class="btn"
            :disabled="!current || downloading || printing || (current?.payload.boxLabels.length ?? 0) === 0"
            @click="download('box')"
          >
            {{ downloading && downloadTarget === 'box' ? t("admin.pages.customPrintLabel.downloading") : t("admin.pages.customPrintLabel.downloadBoxes") }}
          </button>
          <button
            class="btn btn-primary"
            :disabled="!selectedPrinter || !current || printing || downloading || (current?.payload.boxLabels.length ?? 0) === 0"
            @click="reprint('box')"
          >
            {{ printing && printTarget === 'box' ? t("admin.pages.customPrintLabel.printing", { progress }) : t("admin.pages.customPrintLabel.printBoxes", { n: current?.payload.boxLabels.length ?? 0 }) }}
          </button>
          <button
            class="btn btn-primary"
            :disabled="!selectedPrinter || !current || printing || downloading || smallPages.length === 0"
            @click="reprint('small')"
          >
            {{ printing && printTarget === 'small' ? t("admin.pages.customPrintLabel.printing", { progress }) : t("admin.print.print") }}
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
.order-chip {
  display: inline-block;
  margin: 0 0.25rem 0.15rem 0;
  padding: 0 0.4rem;
  border-radius: 4px;
  background: var(--bg-soft, rgba(127, 127, 127, 0.15));
}
.actions-col {
  white-space: nowrap;
}
.actions-col .btn + .btn {
  margin-left: 0.4rem;
}
.banner-link {
  margin-left: 0.5rem;
  text-decoration: underline;
}
</style>
