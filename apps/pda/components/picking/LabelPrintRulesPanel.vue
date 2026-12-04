<template>
  <div class="printer-row">
    <label class="printer-row__label" for="lpr-printer">{{ $t('picking.printLabels.printer') }}</label>
    <select id="lpr-printer" v-model="printerName" class="printer-row__select">
      <option value="">{{ $t('picking.printLabels.printerDefault') }}</option>
      <option v-for="p in printers" :key="printerKey(p)" :value="printerKey(p)">
        {{ p.alias || p.name || p.deviceKey }}
      </option>
    </select>
  </div>
  <ul class="match-list">
    <li v-for="match in matches" :key="match.ruleId" class="match-row">
      <div class="match-info">
        <span class="match-name">{{ match.name }}</span>
        <span class="match-meta">
          {{ $t(`picking.printLabels.labelTypes.${match.labelType}`) }} · {{ match.printTemplateId }}
        </span>
        <span class="match-meta">{{ $t('picking.printLabels.labelsCount', { count: liveCount(match) }) }}</span>
        <span v-if="match.labelSource === 'external'" class="match-meta match-external">
          {{ $t('picking.printLabels.externalNote') }}
        </span>
        <span v-if="match.labelSource === 'auto_machine'" class="match-meta match-auto">
          {{ $t('picking.printLabels.autoMachineNote') }}
        </span>
        <span v-if="match.labelSource === 'auto_machine' && stateOf(match.ruleId) === 'printed'" class="match-meta match-auto">
          {{ $t('picking.printLabels.autoLoadHint') }}
        </span>
        <!-- Mapped rule (對照表, spec 2026-12-02): MOQ/MPQ review + chunk
             toggle before printing. Collapsed by default; the per-part rows
             load lazily on first expand. -->
        <button
          v-if="isMapped(match)"
          class="btn btn--small match-expand"
          @click="toggleExpand(match)"
        >
          {{ expandedOf(match.ruleId)
            ? $t('picking.printLabels.mappingCollapse')
            : $t('picking.printLabels.mappingExpand') }}
        </button>
      </div>
      <!-- Mapped-rule editor: per-part qty / MOQ / MPQ + chunk mode. -->
      <div v-if="isMapped(match) && expandedOf(match.ruleId)" class="mapping-editor">
        <div v-if="loadingOf(match.ruleId)" class="mapping-loading">
          <InlineSpinner /> {{ $t('picking.printLabels.mappingLoading') }}
        </div>
        <template v-else-if="partsOf(match.ruleId).length">
          <label class="mapping-chunk">
            <input
              type="checkbox"
              :disabled="!hasUsableChunk(match.ruleId)"
              :checked="chunkByOf(match.ruleId)"
              @change="chunkBy.value[match.ruleId] = ($event.target as HTMLInputElement).checked"
            />
            {{ $t(chunkModeOf(match.ruleId) === 'mpq'
              ? 'picking.printLabels.chunkToggleMpq'
              : 'picking.printLabels.chunkToggleMoq') }}
          </label>
          <p v-if="!hasUsableChunk(match.ruleId)" class="mapping-hint">
            {{ $t(chunkModeOf(match.ruleId) === 'mpq'
              ? 'picking.printLabels.chunkNoMpqHint'
              : 'picking.printLabels.chunkNoMoqHint') }}
          </p>
          <div
            v-for="part in partsOf(match.ruleId)"
            :key="part.partKey"
            class="mapping-part"
          >
            <div class="mapping-part-head">
              <span class="mapping-part-name">{{ part.wclItemNo || part.partNo }}</span>
              <span class="mapping-part-qty">{{ $t('picking.printLabels.mappingQty', { qty: part.qty }) }}</span>
            </div>
            <div class="mapping-part-inputs">
              <label>
                MOQ
                <input
                  type="number"
                  inputmode="numeric"
                  min="0"
                  v-model.number="editOf(match.ruleId, part.partKey).moq"
                  :placeholder="part.moq != null ? String(part.moq) : '—'"
                />
              </label>
              <label>
                MPQ
                <input
                  type="number"
                  inputmode="numeric"
                  min="0"
                  v-model.number="editOf(match.ruleId, part.partKey).mpq"
                  :placeholder="part.mpq != null ? String(part.mpq) : '—'"
                />
              </label>
              <span class="mapping-part-count">
                {{ $t('picking.printLabels.labelsCount', { count: partCount(match, part) }) }}
              </span>
            </div>
          </div>
        </template>
        <p v-else class="mapping-hint">{{ $t('picking.printLabels.mappingEmpty') }}</p>
      </div>
      <!-- External labels are provided by the customer — info row only,
           never printable (spec 2026-10-30). Auto-machine labels create a
           print job for the auto labeling machine (spec 2026-11-12): the
           button is "submit", the operator then loads material and presses
           the machine's physical button. -->
      <button
        v-if="match.labelSource !== 'external'"
        class="btn btn--small"
        :class="{
          'match-print--printed': stateOf(match.ruleId) === 'printed',
          'match-print--failed': stateOf(match.ruleId) === 'failed',
        }"
        :disabled="stateOf(match.ruleId) === 'printing'"
        @click="printMatch(match)"
      >
        <template v-if="stateOf(match.ruleId) === 'printing'">
          <InlineSpinner /> {{ $t('picking.printLabels.printing') }}
        </template>
        <template v-else-if="stateOf(match.ruleId) === 'printed'">
          {{ match.labelSource === 'auto_machine' ? $t('picking.printLabels.autoSubmitted') : $t('picking.printLabels.printed') }}
        </template>
        <template v-else-if="stateOf(match.ruleId) === 'failed'">
          {{ $t('picking.printLabels.printFailed') }}
        </template>
        <template v-else>
          {{ match.labelSource === 'auto_machine' ? $t('picking.printLabels.autoSubmit') : $t('picking.printLabels.print') }}
        </template>
      </button>
    </li>
  </ul>
</template>

<script setup lang="ts">
// The printer picker + per-rule match list + print logic shared by the
// picking-finish LabelPrintPrompt modal and the labeling detail page (spec
// docs/superpowers/specs/2026-10-28-picking-labeling-step-design.md).
import { useToast } from "~/composables/useToast";
import { useErrorMessage } from "~/composables/errorMessage";
import { useWarehouse } from "~/composables/useWarehouse";
import InlineSpinner from "~/components/InlineSpinner.vue";
import {
  listPrinters,
  parsePrinterKey,
  printerKey,
  waitForPrintJob,
  type PrinterInfo,
} from "~/utils/print";
import type {
  LabelPrintRuleMatch,
  MappedPartSummary,
  PickingOrderDetail,
  PrintLabelOverride,
} from "~/services/types";

const props = defineProps<{
  order: PickingOrderDetail;
  matches: LabelPrintRuleMatch[];
}>();

const { showToast } = useToast();
const { t } = useI18n();
const getErrorMessage = useErrorMessage();
const warehouse = useWarehouse();

// Printer picker — the print service's agent printers (same "label_printer"
// localStorage key as the admin dialogs); empty = the template's default
// printer. A remembered key that is no longer listed still prints (the raw
// serviceId/deviceKey pair is sent as-is).
const printerName = ref(import.meta.client ? (localStorage.getItem("label_printer") ?? "") : "");
const printers = ref<PrinterInfo[]>([]);

const selectedPrinter = computed(() => parsePrinterKey(printerName.value.trim()) ?? undefined);

watch(printerName, (value) => {
  if (import.meta.client) localStorage.setItem("label_printer", value.trim());
});

// Non-fatal: without the list the picker just offers the default printer.
onMounted(async () => {
  try {
    printers.value = await listPrinters();
  } catch {
    printers.value = [];
  }
});

type RowState = "idle" | "printing" | "printed" | "failed";

const rowStates = ref<Record<string, RowState>>({});
const printingAll = ref(false);

// ---------------------------------------------------------------------------
// Mapped-rule editor (spec 2026-12-02-label-print-field-mapping): lazy per-
// part preview + editable MOQ/MPQ + print-time chunk mode. Only rules whose
// match carries printParams get the editor; overrides are sent at print
// time and recorded in the payload — the parts master is never written back.
// ---------------------------------------------------------------------------

function isMapped(match: LabelPrintRuleMatch): boolean {
  return (
    match.labelSource !== "external" &&
    !!match.printParams &&
    typeof match.printParams === "object" &&
    Object.keys(match.printParams).length > 0
  );
}

const expanded = ref<Record<string, boolean>>({});
const loading = ref<Record<string, boolean>>({});
const partsByRule = ref<Record<string, MappedPartSummary[]>>({});
// Per rule → per part edited values ("" = untouched → use the master value).
const edits = ref<Record<string, Record<string, { moq: number | null; mpq: number | null }>>>({});
const chunkBy = ref<Record<string, boolean>>({});
// Chunk mode per rule: the rule's stored print_params "chunkBy" ("mpq" =
// 最小包裝 chunking, spec 2026-12-04; anything else keeps the legacy "moq").
const chunkMode = ref<Record<string, "moq" | "mpq">>({});

function expandedOf(ruleId: string): boolean {
  return !!expanded.value[ruleId];
}

function loadingOf(ruleId: string): boolean {
  return !!loading.value[ruleId];
}

function partsOf(ruleId: string): MappedPartSummary[] {
  return partsByRule.value[ruleId] ?? [];
}

function editOf(ruleId: string, partKey: string): { moq: number | null; mpq: number | null } {
  const byRule = edits.value[ruleId] ?? (edits.value[ruleId] = {});
  return byRule[partKey] ?? (byRule[partKey] = { moq: null, mpq: null });
}

function chunkByOf(ruleId: string): boolean {
  return !!chunkBy.value[ruleId];
}

function chunkModeOf(ruleId: string): "moq" | "mpq" {
  return chunkMode.value[ruleId] ?? "moq";
}

async function toggleExpand(match: LabelPrintRuleMatch): Promise<void> {
  const ruleId = match.ruleId;
  expanded.value = { ...expanded.value, [ruleId]: !expanded.value[ruleId] };
  // Reserved print_params "chunkBy" ("moq" from the converter migration,
  // "mpq" since 2026-12-04) defaults the toggle ON with that mode — the
  // operator can still flip it off per print run.
  if (chunkBy.value[ruleId] === undefined) {
    chunkBy.value[ruleId] = match.printParams?.chunkBy === "moq" || match.printParams?.chunkBy === "mpq";
    chunkMode.value[ruleId] = match.printParams?.chunkBy === "mpq" ? "mpq" : "moq";
  }
  if (!expanded.value[ruleId] || partsByRule.value[ruleId]) return;
  loading.value = { ...loading.value, [ruleId]: true };
  try {
    const res = await warehouse.getMappedLabelPreview(props.order.id, ruleId);
    partsByRule.value = { ...partsByRule.value, [ruleId]: res.parts };
  } catch (e) {
    showToast(getErrorMessage(e));
  } finally {
    loading.value = { ...loading.value, [ruleId]: false };
  }
}

/** Effective MOQ / MPQ for a part: page edit → master-resolved value → null. */
function effectiveMoq(ruleId: string, part: MappedPartSummary): number | null {
  const edited = edits.value[ruleId]?.[part.partKey]?.moq;
  return edited != null && edited > 0 ? edited : part.moq;
}

function effectiveMpq(ruleId: string, part: MappedPartSummary): number | null {
  const edited = edits.value[ruleId]?.[part.partKey]?.mpq;
  return edited != null && edited > 0 ? edited : part.mpq;
}

/** Whether the rule's current chunk mode has any usable chunk size across
 *  its parts (the toggle is disabled without one). */
function hasUsableChunk(ruleId: string): boolean {
  const mpqMode = chunkModeOf(ruleId) === "mpq";
  return partsOf(ruleId).some((p) => {
    const edited = edits.value[ruleId]?.[p.partKey]?.[mpqMode ? "mpq" : "moq"];
    const master = mpqMode ? p.mpq : p.moq;
    return (edited != null && edited > 0) || (master != null && master > 0);
  });
}

/** Label count for one part under the rule's current chunk mode + edits. */
function partCount(match: LabelPrintRuleMatch, part: MappedPartSummary): number {
  if (chunkByOf(match.ruleId)) {
    const chunkSize = chunkModeOf(match.ruleId) === "mpq"
      ? effectiveMpq(match.ruleId, part)
      : effectiveMoq(match.ruleId, part);
    return chunkSize && chunkSize > 0 ? Math.floor(part.qty / chunkSize) : 0;
  }
  return part.plainCount;
}

/** Live rule label count: mapped + expanded rules compute from the editor;
 *  everything else keeps the backend-converted count. */
function liveCount(match: LabelPrintRuleMatch): number {
  if (!isMapped(match) || !partsByRule.value[match.ruleId]) return match.labelCount;
  return partsOf(match.ruleId).reduce((sum, p) => sum + partCount(match, p), 0);
}

/** Overrides = edited values that DIFFER from the master-resolved ones. */
function overridesFor(ruleId: string): PrintLabelOverride[] {
  const parts = partsOf(ruleId);
  const byRule = edits.value[ruleId] ?? {};
  const out: PrintLabelOverride[] = [];
  for (const part of parts) {
    const edited = byRule[part.partKey];
    if (!edited) continue;
    const override: PrintLabelOverride = { partKey: part.partKey };
    if (edited.moq != null && edited.moq > 0 && edited.moq !== part.moq) override.moq = edited.moq;
    if (edited.mpq != null && edited.mpq > 0 && edited.mpq !== part.mpq) override.mpq = edited.mpq;
    if (override.moq !== undefined || override.mpq !== undefined) out.push(override);
  }
  return out;
}

function stateOf(ruleId: string): RowState {
  return rowStates.value[ruleId] ?? "idle";
}

// External matches (customer-provided labels) are info rows — excluded from
// printAll and from the allPrinted computation (they are not printable).
const printableMatches = computed(() =>
  props.matches.filter((m) => m.labelSource !== "external")
);

const allPrinted = computed(() =>
  printableMatches.value.every((m) => stateOf(m.ruleId) === "printed")
);

/** Clear per-row print state (the modal calls this each time it opens).
 *  The mapped-rule editor state is kept — re-opening the prompt after a
 *  partial print keeps the operator's MOQ corrections. */
function reset(): void {
  rowStates.value = {};
  printingAll.value = false;
}

async function printMatch(match: LabelPrintRuleMatch): Promise<void> {
  if (stateOf(match.ruleId) === "printing") return;
  rowStates.value = { ...rowStates.value, [match.ruleId]: "printing" };
  try {
    const mappedOpts = isMapped(match)
      ? { chunkBy: chunkByOf(match.ruleId) ? chunkModeOf(match.ruleId) : undefined, overrides: overridesFor(match.ruleId) }
      : undefined;
    if (match.labelSource === "auto_machine") {
      // Auto labeling machine (spec 2026-11-12): no print-service call — the
      // backend records a pending job; the machine claims it at its physical
      // button after the operator loads the material.
      await warehouse.createAutoLabelingJob(props.order.id, match.ruleId, mappedOpts);
    } else {
      const { jobs } = await warehouse.printPickingLabel(
        props.order.id,
        match.ruleId,
        selectedPrinter.value,
        undefined,
        mappedOpts
      );
      for (const job of jobs) {
        await waitForPrintJob(job.jobId);
      }
    }
    rowStates.value = { ...rowStates.value, [match.ruleId]: "printed" };
    if (match.labelSource === "auto_machine") {
      showToast(t("picking.printLabels.autoLoadHint"));
    }
  } catch (e) {
    rowStates.value = { ...rowStates.value, [match.ruleId]: "failed" };
    showToast(getErrorMessage(e));
  }
}

async function printAll(): Promise<void> {
  if (printingAll.value) return;
  printingAll.value = true;
  try {
    for (const match of printableMatches.value) {
      if (stateOf(match.ruleId) !== "printed") {
        await printMatch(match);
      }
    }
  } finally {
    printingAll.value = false;
  }
}

defineExpose({ printAll, reset, printingAll, allPrinted });
</script>

<style scoped>
.printer-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.75rem;
}

.printer-row__label {
  color: var(--muted);
  font-size: 0.8125rem;
  white-space: nowrap;
}

.printer-row__select {
  flex: 1;
  min-width: 0;
  padding: 0.375rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
}

.match-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.match-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.75rem;
}

.match-info {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
  min-width: 0;
}

.match-name {
  font-weight: 600;
}

.match-meta {
  color: var(--muted);
  font-size: 0.8125rem;
}

.match-external {
  color: var(--warning);
}

.match-auto {
  color: var(--primary);
}

.match-print--printed {
  background: #10b981;
  border-color: #10b981;
}

.match-print--failed {
  background: var(--danger);
  border-color: var(--danger);
}

.match-expand {
  align-self: flex-start;
  margin-top: 0.25rem;
}

.mapping-editor {
  width: 100%;
  border-top: 1px dashed var(--border);
  margin-top: 0.25rem;
  padding-top: 0.5rem;
}

.mapping-loading {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  color: var(--muted);
  font-size: 0.8125rem;
  padding: 0.25rem 0;
}

.mapping-chunk {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  font-size: 0.8125rem;
  padding: 0.25rem 0;
}

.mapping-chunk input {
  width: auto;
}

.mapping-hint {
  color: var(--muted);
  font-size: 0.75rem;
  margin: 0.125rem 0 0.25rem;
}

.mapping-part {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.5rem;
  margin-top: 0.375rem;
}

.mapping-part-head {
  display: flex;
  justify-content: space-between;
  gap: 0.5rem;
}

.mapping-part-name {
  font-size: 0.8125rem;
  font-weight: 600;
  overflow-wrap: anywhere;
}

.mapping-part-qty {
  color: var(--muted);
  font-size: 0.8125rem;
  white-space: nowrap;
}

.mapping-part-inputs {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-top: 0.375rem;
}

.mapping-part-inputs label {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  font-size: 0.75rem;
  color: var(--muted);
}

.mapping-part-inputs input {
  width: 5rem;
  padding: 0.25rem 0.375rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
}

.mapping-part-count {
  margin-left: auto;
  color: var(--muted);
  font-size: 0.75rem;
  white-space: nowrap;
}
</style>
