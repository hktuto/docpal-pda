<script setup lang="ts">
import { checkCnDraft, cnDraftToEntry, fillMergedCells, mergeCnPacklistDrafts, parseCnKoaPacklistAoa, parseCnManifestAoa, parseCnReceivingAoa, type AoaMergeRange, type CnDraftIssue, type CnReceivingDraft, type CnReceivingDraftMode, type CnReceivingParseResult } from "~/utils/cnReceivingExcel";
import { submitCnExcelUpload, submitCnPdfUpload } from "~/utils/flowApi";

const { t } = useI18n();
const parts = usePartsBrandCheck();

// Two upload paths (spec
// docs/superpowers/specs/2026-11-08-receiving-cn-excel-local-upload-design.md):
// - PDF(s): kick the DocPal OCR workflow, one upload per file set (unchanged).
// - Excel(s): decode LOCALLY in the browser, batch-check every part key and
//   the row shapes — the decode ALWAYS lands on the step-2 verify/edit screen
//   for the user to review and confirm, even when the sheet is clean (spec
//   2026-11-18-receiving-cn-upload-always-verify-design.md); gate problems
//   ride along as the error/warning banners. The two types never mix in one
//   upload.
const fileInput = ref<HTMLInputElement | null>(null);
const files = ref<File[]>([]); // PDFs
const drafts = ref<CnReceivingDraft[]>([]); // decoded Excels
const parsing = ref(false);
const error = ref("");
/** Non-blocking reminders (e.g. ambiguous part keys) — shown without the
 *  error styling; auto-create still proceeds. */
const warning = ref("");
const submitting = ref(false);
const step = ref<1 | 2>(1);
let nextUid = 1;

const PDF_EXT = /\.pdf$/i;
const EXCEL_EXT = /\.(xls|xlsx)$/i;

function triggerPick() {
  fileInput.value?.click();
}

function onFilePicked(e: Event) {
  const input = e.target as HTMLInputElement;
  const picked = input.files ? Array.from(input.files) : [];
  input.value = ""; // reset so the same file can be re-selected
  void acceptFiles(picked);
}

// ---- drag & drop ----

const dragOver = ref(false);
let dragDepth = 0;

function onDragEnter(e: DragEvent) {
  e.preventDefault();
  dragDepth++;
  dragOver.value = true;
}

function onDragLeave(e: DragEvent) {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dragOver.value = false;
}

function onDragOver(e: DragEvent) {
  e.preventDefault(); // required so the drop event fires
}

function onDrop(e: DragEvent) {
  e.preventDefault();
  dragDepth = 0;
  dragOver.value = false;
  const dropped = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
  void acceptFiles(dropped);
}

async function acceptFiles(picked: File[]) {
  if (picked.length === 0) return;
  if (picked.some((f) => !PDF_EXT.test(f.name) && !EXCEL_EXT.test(f.name))) {
    error.value = t("admin.pages.receivingCn.invalidFileType");
    return;
  }
  const pdfs = picked.filter((f) => PDF_EXT.test(f.name));
  const excels = picked.filter((f) => EXCEL_EXT.test(f.name));
  if ((pdfs.length > 0 && excels.length > 0) || (pdfs.length > 0 && drafts.value.length > 0) || (excels.length > 0 && files.value.length > 0)) {
    error.value = t("admin.pages.receivingCn.mixedTypes");
    return;
  }
  error.value = "";
  if (pdfs.length > 0) {
    // Skip exact duplicates (same name + size already in the list).
    const existing = new Set(files.value.map((f) => `${f.name}:${f.size}`));
    files.value = [...files.value, ...pdfs.filter((f) => !existing.has(`${f.name}:${f.size}`))];
    return;
  }
  parsing.value = true;
  try {
    const added: CnReceivingDraft[] = [];
    for (const f of excels) added.push(...(await addExcelDraft(f)));
    // Several KOA packlist Excels in one upload fold into ONE draft/order —
    // every Packlist on it as an invoice (spec 2026-11-24). TE sheets stay
    // per-file, one truck manifest per file.
    const merged = mergeCnPacklistDrafts(added);
    if (merged) {
      const keep = new Set([merged.uid]);
      for (const d of added) if (!keep.has(d.uid)) removeDraft(d.uid);
      drafts.value = [...drafts.value.filter((d) => d.uid !== merged.uid), merged];
      added.length = 0;
      added.push(merged);
    }
    await gateDrafts(added);
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    parsing.value = false;
  }
}

async function addExcelDraft(picked: File): Promise<CnReceivingDraft[]> {
  const XLSX = await import("xlsx");
  const buf = await picked.arrayBuffer();
  const wb = XLSX.read(buf);
  // Some workbooks lead with an empty cover sheet (e.g. 入数) and multi-tab
  // sheets mirror subsets of the master — scan every sheet and use the first
  // one whose item table actually decodes. Truck manifests (車單) carry MANY
  // supplier invoices per file: the confirmation parse finds nothing, so fall
  // back to the manifest decoder → the rows are stamped per INVOICE NO and
  // fan out below into ONE whole-truck draft whose order carries every
  // invoice, created arrived with the put-away task (spec
  // docs/superpowers/specs/2026-11-17-receiving-cn-manifest-single-order-
  // design.md).
  let results: CnReceivingParseResult[] | null = null;
  let sheetMode: CnReceivingDraftMode | undefined = undefined;
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws) continue;
    const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
    if (aoa.length === 0) continue;
    const merged = fillMergedCells(aoa as unknown[][], (ws["!merges"] as AoaMergeRange[] | undefined) ?? []);
    const single = parseCnReceivingAoa(merged.aoa, merged.filled);
    // Fallback chain: truck manifest (車單), then KOA Packlist (spec
    // 2026-11-24-receiving-cn-koa-packlist-upload-design.md — one pending
    // order, each Packlist an invoice).
    let mode: CnReceivingDraftMode | undefined = undefined;
    let sheetResults: CnReceivingParseResult[] = [single];
    if (single.items.length === 0) {
      sheetResults = parseCnManifestAoa(merged.aoa);
      if (sheetResults.length > 0) mode = "manifest";
      else {
        sheetResults = parseCnKoaPacklistAoa(merged.aoa);
        if (sheetResults.length > 0) mode = "packlist";
      }
    }
    if (sheetResults.length > 0) {
      results = sheetResults;
      sheetMode = mode;
      break;
    }
    results ??= [single]; // keep the first decode for the error path below
    sheetMode = undefined;
  }
  const decoded = (results ?? []).filter((r) => r.items.length > 0);
  if (decoded.length === 0) {
    throw new Error(`${picked.name}: ${t("admin.pages.receivingCn.noItems")}`);
  }
  const created: CnReceivingDraft[] = [];
  if (sheetMode !== undefined) {
    // Grouped format (manifest / KOA packlist): ONE order for the whole file
    // — flat items each carrying their group key (the wire builder regroups
    // them per invoice). Manifest trucks are created arrived; KOA packlists
    // stay pending for the confirm → scan chain. The packlist keeps the
    // brand field (its order number is branded); manifests ignore it.
    // One order for the whole truck: flat items each carrying their INVOICE
    // NO (the wire builder regroups them per invoice). The Date:/Ref:/office
    // header fields are truck-level — identical on every decoded group.
    const truck = decoded[0]!;
    drafts.value = [
      ...drafts.value,
      {
        uid: nextUid++,
        filename: picked.name,
        mode: sheetMode,
        brand: "",
        header: {
          receivedOffice: truck.receivedOffice,
          supplier: "",
          receiptNo: truck.receiptNo,
          invoiceNo: "",
          receivedDate: truck.receivedDate,
        },
        items: decoded.flatMap((r) => r.items.map((item) => ({ ...item, uid: nextUid++ }))),
        totals: {
          carton: decoded.reduce((s, r) => s + r.totals.carton, 0),
          qty: decoded.reduce((s, r) => s + r.totals.qty, 0),
        },
        sheetTotals: null,
      },
    ];
    // Return the REACTIVE entries (raw-object writes skip the editor's inputs).
    created.push(drafts.value[drafts.value.length - 1]!);
    return created;
  }
  for (const result of decoded) {
    drafts.value = [
      ...drafts.value,
      {
        uid: nextUid++,
        filename: picked.name,
        brand: "",
        header: {
          receivedOffice: result.receivedOffice,
          supplier: result.supplier,
          receiptNo: result.receiptNo,
          invoiceNo: result.invoiceNo,
          receivedDate: result.receivedDate,
        },
        items: result.items.map((item) => ({ ...item, uid: nextUid++ })),
        totals: result.totals,
        sheetTotals: result.sheetTotals,
      },
    ];
    // Return the REACTIVE entries (raw-object writes skip the editor's inputs).
    created.push(drafts.value[drafts.value.length - 1]!);
  }
  return created;
}

// Decode→gate: batch-check every 型號 once and prefill the brand from the
// parts master. The gate NO LONGER auto-creates a clean sheet (spec
// 2026-11-18-receiving-cn-upload-always-verify-design.md — operators asked to
// eyeball every decoded draft before anything is created): every decode opens
// the step-2 verify/edit screen, and creation happens only from its Create
// button. The gate's role is now banner-only, for confirmation (TE) sheets
// AND truck manifests alike (inline fix beats a re-upload round-trip; spec
// 2026-11-17): ambiguous part keys stay a non-blocking warning (the canonical
// part keys resolve server-side; manifests without a match keep the raw key
// and the row stays editable here), invalid-qty rows are highlighted in the
// editor and dropped from the payload on submit, everything else lists as
// the error banner.
async function gateDrafts(added: CnReceivingDraft[]) {
  // Fresh gate pass: clear any banner left by a previous attempt so the
  // ambiguous warning isn't shown next to a stale error.
  error.value = "";
  warning.value = "";
  const keys = added
    .flatMap((d) => d.items.flatMap((i) => [i.partNo.trim(), (i.wclItemNo ?? "").trim()]))
    .filter((k) => k !== "");
  if (keys.length > 0) {
    const failed = await parts.ensure(keys);
    if (failed) {
      console.error("parts batch check failed — see the network tab for the /admin/parts-lookup response");
      error.value = t("admin.pages.receivingCn.partsCheckFailed");
      // Step 2 is also the only place drafts are visible/removable — a
      // draft stranded on step 1 (no file list there) would be a dead end.
      step.value = 2;
      return;
    }
  }
  const msgs: string[] = [];
  const warnings: string[] = [];
  for (const d of added) {
    const isManifest = d.mode === "manifest";
    for (const iss of checkCnDraft(d, (k) => {
      const c = parts.check(k);
      return c === undefined ? false : c.ambiguous ? "ambiguous" : c.found;
    })) {
      // Ambiguous part keys are a reminder, not an error — they ride the
      // warning banner into the verify step (brand falls back to server-side
      // derivation). Invalid qty rows are highlighted in the editor and
      // dropped from the payload on confirm. Everything else lists as the
      // error banner. Nothing auto-creates anymore.
      if (iss.code === "ambiguousPart" || iss.code === "invalidQty") warnings.push(fmtIssue(d.filename, iss));
      else msgs.push(fmtIssue(d.filename, iss));
    }
    // Brand drives the confirmation-sheet numbering only — manifest orders
    // number from the truck Ref : and ignore it.
    if (!isManifest && d.brand.trim() === "") {
      const b = parts.brandOf(d.items[0]?.partNo ?? "");
      if (typeof b === "string") d.brand = b;
    }
    for (const item of d.items) {
      const key = item.partNo.trim() || (item.wclItemNo ?? "").trim();
      if (key === "") continue;
      const c = parts.check(key);
      if (!c) continue;
      // Prefill blank keys from the batch check's master row: a unique match
      // wins; an ambiguous match takes the FIRST master row (the banner
      // already warns, and a wrong prefill is one combobox pick away from
      // fixing). WCL 料號 fills on the verify screen; part_no fills back
      // from it for the manifest's OURP/NO. rows (wclItemNo-only, blank
      // partNo). Only blank cells are filled — an admin edit or earlier
      // pick stays.
      if (!item.wclItemNo?.trim() && c.wclItemNo) item.wclItemNo = c.wclItemNo;
      if (!item.partNo.trim() && c.partNo) item.partNo = c.partNo;
    }
  }
  warning.value = warnings.join("\n");
  error.value = msgs.join("\n");
  // Clean or not, the user confirms the decode themselves on step 2.
  step.value = 2;
}

function fmtIssue(file: string, iss: CnDraftIssue): string {
  const key = `admin.pages.receivingCn.gate.${iss.code}`;
  const msg = iss.partNo !== undefined ? t(key, { partNo: iss.partNo }) : t(key);
  return `${file}${iss.row !== undefined ? ` #${iss.row}` : ""}: ${msg}`;
}

function removeFile(index: number) {
  files.value = files.value.filter((_, i) => i !== index);
}

function removeDraft(uid: number) {
  drafts.value = drafts.value.filter((d) => d.uid !== uid);
  if (drafts.value.length === 0) error.value = "";
  warning.value = "";
}

function backToPick() {
  step.value = 1;
  error.value = "";
  warning.value = "";
}

async function submit() {
  if (submitting.value || (files.value.length === 0 && drafts.value.length === 0)) return;
  if (drafts.value.length > 0) {
    await submitExcelDrafts();
    return;
  }
  submitting.value = true;
  error.value = "";
  warning.value = "";
  try {
    await submitCnPdfUpload(files.value);
    await navigateTo("/receiving-cn");
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    submitting.value = false;
  }
}

/** POST all decoded drafts — blank brand derives server-side from each
 *  confirmation sheet's first item. Failures land in the verify/edit step
 *  with the message banner (the data is fixable there for both sheet
 *  kinds). */
async function submitExcelDrafts() {
  if (submitting.value || drafts.value.length === 0) return;
  submitting.value = true;
  error.value = "";
  try {
    const { orders } = await submitCnExcelUpload(drafts.value.map(cnDraftToEntry));
    // Open the created order detail (multi-file uploads land on the first;
    // back returns to the tracking list with the rest).
    await navigateTo(orders[0] ? `/receiving-cn/${encodeURIComponent(orders[0].batchNo)}` : "/receiving-cn");
  } catch (e: any) {
    error.value = e?.message ?? String(e);
    step.value = 2;
  } finally {
    submitting.value = false;
  }
}

function cancel() {
  navigateTo("/receiving-cn");
}
</script>

<template>
  <div>
    <div class="page-head">
      <h1>{{ $t("admin.pages.receivingCn.newTitle") }}</h1>
      <div class="head-actions">
        <button class="btn" @click="cancel">{{ $t("admin.common.cancel") }}</button>
      </div>
    </div>

    <div v-if="drafts.length > 0" class="steps">
      <span :class="['step', { active: step === 1 }]">1. {{ $t("admin.pages.receivingCn.stepUpload") }}</span>
      <span :class="['step', { active: step === 2 }]">2. {{ $t("admin.pages.receivingCn.stepVerify") }}</span>
    </div>

    <div v-if="error" class="error-banner">{{ error }}</div>
    <div v-if="warning" class="warning-banner">{{ warning }}</div>

    <!-- Step 1: pick PDF(s) or Excel(s) (click to browse or drag & drop) -->
    <div v-if="step === 1" class="panel">
      <div
        class="dropzone"
        :class="{ over: dragOver }"
        role="button"
        tabindex="0"
        @click="triggerPick"
        @keydown.enter.prevent="triggerPick"
        @dragenter="onDragEnter"
        @dragleave="onDragLeave"
        @dragover="onDragOver"
        @drop="onDrop"
      >
        <p class="hint">{{ $t("admin.pages.receivingCn.uploadHint") }}</p>
        <p class="drop-hint">{{ $t("admin.pages.receivingCn.dropHint") }}</p>
        <button class="btn btn-primary" :disabled="parsing" @click.stop="triggerPick">
          {{ parsing ? $t("admin.common.loading") : $t("admin.pages.receivingCn.pickFile") }}
        </button>
      </div>
      <input
        ref="fileInput"
        type="file"
        accept=".pdf,.xls,.xlsx"
        multiple
        style="display: none"
        @change="onFilePicked"
      />

      <ul v-if="files.length > 0" class="selected-files">
        <li v-for="(f, i) in files" :key="`${f.name}:${f.size}`" class="selected-file">
          {{ f.name }}
          <button class="btn btn-small" @click="removeFile(i)">×</button>
        </li>
      </ul>

      <div class="wizard-actions">
        <button class="btn" @click="cancel">{{ $t("admin.common.cancel") }}</button>
        <button class="btn btn-primary" :disabled="submitting || parsing || files.length === 0" @click="submit">
          {{ submitting ? $t("admin.pages.receivingCn.submitting") : $t("admin.pages.receivingCn.submit") }}
        </button>
      </div>
    </div>

    <!-- Step 2: verify/edit one section per decoded Excel, then create -->
    <div v-else class="panel">
      <ReceivingCnExcelDraftEditor
        v-for="draft in drafts"
        :key="draft.uid"
        :draft="draft"
        @remove="removeDraft(draft.uid)"
      />

      <div class="wizard-actions">
        <button class="btn" :disabled="submitting" @click="backToPick">
          {{ $t("admin.common.back") }}
        </button>
        <button
          class="btn btn-primary"
          :disabled="submitting || drafts.length === 0"
          @click="submit"
        >
          {{ submitting ? $t("admin.pages.receivingCn.submitting") : $t("admin.pages.receivingCn.submit") }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.head-actions {
  display: flex;
  gap: 0.625rem;
}
.steps {
  display: flex;
  gap: 1rem;
  margin-bottom: 0.75rem;
  font-size: 0.875rem;
}
.step {
  color: #9aa5b1;
}
.step.active {
  color: #0b5cab;
  font-weight: 600;
}
.panel {
  display: grid;
  gap: 0.75rem;
  justify-items: start;
  width: 100%;
  overflow: auto;
}
.hint {
  color: #52606d;
  margin: 0;
}
.dropzone {
  display: grid;
  gap: 0.5rem;
  justify-items: center;
  width: 100%;
  padding: 2.5rem 1rem;
  border: 2px dashed #b6c2cd;
  border-radius: var(--radius);
  background: #fff;
  cursor: pointer;
  text-align: center;
  box-sizing: border-box;
}
.dropzone:hover,
.dropzone.over {
  border-color: var(--brand-teal);
  background: #f4fafb;
}
.dropzone:focus-visible {
  outline: 2px solid var(--brand-teal);
  outline-offset: 2px;
}
.drop-hint {
  margin: 0;
  font-size: 0.8125rem;
  color: #7d8a97;
}
.selected-files {
  display: grid;
  gap: 0.375rem;
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: 0.875rem;
}
.selected-file {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.wizard-actions {
  display: flex;
  gap: 0.625rem;
}
/* Gate issue lists are newline-joined. */
.error-banner {
  white-space: pre-line;
}
</style>
