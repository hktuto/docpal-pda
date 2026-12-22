<script setup lang="ts">
// Custom Label Prints — history of archived custom-print-label batches
// (owner 2026-12-09): reprint the archived payload (same REEL NO / QR
// serials), download the PDF, edit the rows (v2 engine batches, owner
// 2026-12-23), or delete the record (which releases the order_no lock so
// those orders can be uploaded again with fresh serials).
//
// Payload shapes: v2 engine batches (payload.version === 2) reprint from the
// stored rendered rows with the picked rule templates, paginated by the
// template's A4 slotCount (print-service runtime, cached). Legacy records
// ({smalllabel, boxLabels}) keep the hardcoded a4-lwxy-3-4 / rohs-7 path —
// never migrated.
import {
  chunkRows,
  isCustomLabelPayloadV2,
  type CustomLabelPrintRecord,
  type CustomLabelPrintSummary,
} from "~/utils/customLabelCsv";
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
// Legacy hardcoded templates (v1 payloads only — owner 2026-12-23 keeps
// them unmigrated).
const CUSTOM_LABEL_TEMPLATE_ID = "a4-lwxy-3-4";
const BOX_LABEL_TEMPLATE_ID = "rohs-7";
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
const currentIsV2 = computed(() => isCustomLabelPayloadV2(current.value?.payload));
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

interface SideView {
  templateId: string;
  rows: Record<string, unknown>[];
}

/** Inner (small) / outer (box) label sets for the loaded record, in either
 *  payload shape. */
const sides = computed<{ small: SideView | null; box: SideView | null }>(() => {
  const record = current.value;
  if (!record) return { small: null, box: null };
  if (isCustomLabelPayloadV2(record.payload)) {
    return {
      small: record.payload.inner
        ? { templateId: record.payload.inner.templateId, rows: record.payload.inner.rendered }
        : null,
      box: record.payload.outer
        ? { templateId: record.payload.outer.templateId, rows: record.payload.outer.rendered }
        : null,
    };
  }
  return {
    small: { templateId: CUSTOM_LABEL_TEMPLATE_ID, rows: record.payload.smalllabel },
    box: { templateId: BOX_LABEL_TEMPLATE_ID, rows: record.payload.boxLabels },
  };
});

/** Pages for one side: v2 A4 templates paginate by the runtime slotCount
 *  (cached); label-canvas templates (slotCount null) print one flat row per
 *  page. Legacy small labels keep the fixed 12-per-page grid, legacy box
 *  labels one page per row. */
async function pagesFor(target: "small" | "box"): Promise<Record<string, unknown>[]> {
  const side = target === "small" ? sides.value.small : sides.value.box;
  if (!side || side.rows.length === 0) return [];
  if (!currentIsV2.value) {
    return target === "small"
      ? chunkRows(side.rows, 12).map((items) => ({ items }))
      : side.rows.map((row) => ({ ...row }));
  }
  const runtime = await a4TemplateRuntime(side.templateId).catch(() => ({ slotCount: null as number | null }));
  if (runtime.slotCount != null) {
    return chunkRows(side.rows, runtime.slotCount).map((items) => ({ items }));
  }
  return side.rows.map((row) => ({ ...row }));
}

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

function buildPrintParams(templateId: string, params: Record<string, unknown>[], isBox: boolean) {
  const printParams: Record<string, unknown> = {
    templateId,
    printingParams: params,
  };
  if (!isBox) {
    const printer = selectedPrinter.value;
    printParams.serviceId = printer?.serviceId;
    printParams.deviceKey = printer?.deviceKey;
  } else {
    printParams.orientation = "landscape";
  }
  return printParams;
}

async function reprint(target: "small" | "box") {
  const isBox = target === "box";
  if (!selectedPrinter.value || printing.value || !current.value) return;
  printing.value = true;
  printTarget.value = target;
  printError.value = "";
  printDone.value = false;
  try {
    const side = target === "small" ? sides.value.small : sides.value.box;
    const params = await pagesFor(target);
    if (params.length === 0 || !side) {
      printError.value = t("admin.pages.customPrintLabel.nothingToPrint");
      return;
    }
    const printParams = buildPrintParams(side.templateId, params, isBox);
    const res = await printDynamic(printParams as unknown as Parameters<typeof printDynamic>[0]);
    for (const [i, job] of res.jobs.entries()) {
      progress.value = t("admin.pages.customPrintLabel.job", { n: i + 1, total: res.jobs.length });
      await waitForPrintJob(job.jobId);
    }
    localStorage.setItem(CUSTOM_LABEL_PRINTER_KEY, printerName.value.trim());
    doneCount.value = side.rows.length;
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
  const side = target === "small" ? sides.value.small : sides.value.box;
  if (!side || side.rows.length === 0) return;
  downloading.value = true;
  downloadTarget.value = target;
  printError.value = "";
  try {
    const params = await pagesFor(target);
    const { blob, filename } = await downloadPdf({
      templateId: side.templateId,
      printingParams: params,
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename || `${side.templateId}-reprint-${rStamp()}.pdf`;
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

// ---- edit dialog (v2 only) ----------------------------------------------------
// Cell-level edit of the stored row contexts, then PUT /:id/rows re-renders
// both sides: the same row count keeps every serial; a grown count appends
// fresh serial blocks (old serials stay live); a shrunk count leaves tail
// serials unused. Last-write — the audit trail lives in transaction logs.
const showEdit = ref(false);
const editRecord = ref<CustomLabelPrintRecord | null>(null);
const editRows = ref<Record<string, string>[]>([]);
const editColumns = ref<string[]>([]);
const savingEdit = ref(false);
const editError = ref("");

function openEdit(r: CustomLabelPrintSummary) {
  error.value = "";
  notice.value = "";
  editError.value = "";
  editRecord.value = null;
  showEdit.value = true;
  void (async () => {
    try {
      const record = await useApi().get<CustomLabelPrintRecord>(`/admin/custom-label-prints/${r.id}`);
      if (!isCustomLabelPayloadV2(record.payload)) {
        editError.value = t("admin.pages.customLabelPrints.legacyNotEditable");
        return;
      }
      editRecord.value = record;
      editRows.value = record.payload.rows.map((row) => ({ ...row }));
      // Edit surface: the upload's own columns + the engine qty (chunk qty).
      editColumns.value = [...new Set([...record.payload.header, "qty"])];
    } catch (e: any) {
      showEdit.value = false;
      error.value = e?.message ?? String(e);
    }
  })();
}

function closeEdit() {
  if (savingEdit.value) return;
  showEdit.value = false;
}
const editDlg = useOverlayDismiss(closeEdit);

function addEditRow() {
  const last = editRows.value[editRows.value.length - 1];
  editRows.value.push(last ? { ...last } : Object.fromEntries(editColumns.value.map((c) => [c, ""])));
}

function removeEditRow(i: number) {
  editRows.value.splice(i, 1);
}

async function saveEdit() {
  if (!editRecord.value || savingEdit.value) return;
  if (editRows.value.length === 0) {
    editError.value = t("admin.pages.customLabelPrints.editEmpty");
    return;
  }
  savingEdit.value = true;
  editError.value = "";
  try {
    const updated = await useApi().put<CustomLabelPrintRecord>(
      `/admin/custom-label-prints/${editRecord.value.id}/rows`,
      { rows: editRows.value }
    );
    editRecord.value = updated;
    editRows.value = (updated.payload as { rows: Record<string, string>[] }).rows.map((row) => ({ ...row }));
    notice.value = t("admin.pages.customLabelPrints.editSaved");
    showEdit.value = false;
    await load();
  } catch (e: any) {
    editError.value = e?.message ?? String(e);
  } finally {
    savingEdit.value = false;
  }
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
                v-if="r.innerRuleId || r.outerRuleId"
                type="button"
                class="btn btn-small"
                @click="openEdit(r)"
              >
                {{ t("admin.pages.customLabelPrints.edit") }}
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
        <p v-if="sides.small && sides.box">
          {{
            t("admin.pages.customLabelPrints.reprintSummary", {
              labels: sides.small.rows.length,
              boxes: sides.box.rows.length,
            })
          }}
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
            :disabled="!current || downloading || printing || !sides.small || sides.small.rows.length === 0"
            @click="download('small')"
          >
            {{ downloading && downloadTarget === 'small' ? t("admin.pages.customPrintLabel.downloading") : t("admin.pages.customPrintLabel.downloadInner") }}
          </button>
          <button
            class="btn"
            :disabled="!current || downloading || printing || !sides.box || sides.box.rows.length === 0"
            @click="download('box')"
          >
            {{ downloading && downloadTarget === 'box' ? t("admin.pages.customPrintLabel.downloading") : t("admin.pages.customPrintLabel.downloadOuter") }}
          </button>
          <button
            class="btn btn-primary"
            :disabled="!selectedPrinter || !current || printing || downloading || !sides.box || sides.box.rows.length === 0"
            @click="reprint('box')"
          >
            {{ printing && printTarget === 'box' ? t("admin.pages.customPrintLabel.printing", { progress }) : t("admin.pages.customPrintLabel.printOuter", { n: sides.box?.rows.length ?? 0 }) }}
          </button>
          <button
            class="btn btn-primary"
            :disabled="!selectedPrinter || !current || printing || downloading || !sides.small || sides.small.rows.length === 0"
            @click="reprint('small')"
          >
            {{ printing && printTarget === 'small' ? t("admin.pages.customPrintLabel.printing", { progress }) : t("admin.print.print") }}
          </button>
        </div>
      </div>
    </div>

    <div v-if="showEdit" class="overlay" @mousedown="editDlg.onMousedown" @click="editDlg.onClick">
      <div class="dialog dialog-wide">
        <button type="button" class="dialog-close" :disabled="savingEdit" @click="closeEdit" aria-label="Close">&times;</button>
        <h2>{{ t("admin.pages.customLabelPrints.editTitle") }}</h2>
        <p class="hint">{{ t("admin.pages.customLabelPrints.editHint") }}</p>

        <div v-if="editError" class="error-banner">{{ editError }}</div>

        <div class="table-wrap edit-table" v-if="editRecord">
          <table class="data">
            <thead>
              <tr>
                <th>#</th>
                <th v-for="c in editColumns" :key="c">{{ c }}</th>
                <th class="actions-col"></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, i) in editRows" :key="i">
                <td>{{ i + 1 }}</td>
                <td v-for="c in editColumns" :key="c">
                  <input v-model="row[c]" type="text" class="edit-input" :aria-label="c" />
                </td>
                <td class="actions-col">
                  <button type="button" class="btn btn-small btn-danger" @click="removeEditRow(i)">
                    {{ t("admin.pages.customLabelPrints.editRemoveRow") }}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="dialog-actions">
          <button class="btn" :disabled="savingEdit" @click="addEditRow">
            {{ t("admin.pages.customLabelPrints.editAddRow") }}
          </button>
          <button class="btn" :disabled="savingEdit" @click="closeEdit">
            {{ t("admin.common.close") }}
          </button>
          <button class="btn btn-primary" :disabled="savingEdit" @click="saveEdit">
            {{ savingEdit ? t("admin.pages.customLabelPrints.editSaving") : t("admin.pages.customLabelPrints.editSave") }}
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
.dialog-wide {
  max-width: min(1100px, 95vw);
}
.edit-table {
  max-height: 45vh;
}
.edit-input {
  width: 100%;
  min-width: 6rem;
}
</style>
