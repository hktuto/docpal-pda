<template>
  <div>
    <EmptyState v-if="loading">{{ $t("common.loading") }}</EmptyState>
    <EmptyState v-else-if="error" error>{{ $t("common.errorPrefix", { message: error }) }}</EmptyState>

    <template v-else>
      <!-- Source shelf banner -->
      <section class="section">
        <template v-if="sourceShelf">
          <div class="shelf-exchange__banner">
            <div>
              <p class="section__label">{{ $t("shelfExchange.sourceShelf") }}</p>
              <p class="shelf-exchange__banner-code">{{ sourceShelf }}</p>
            </div>
            <button
              type="button"
              class="btn"
              :disabled="previewing || committing"
              @click="clearSource"
            >
              {{ $t("shelfExchange.clear") }}
            </button>
          </div>
        </template>
        <template v-else>
          <p class="section__label">{{ $t("shelfExchange.stepSource") }}</p>
        </template>
      </section>

      <!-- Scanned-items list (batch mode — each label scan appends a row) -->
      <section v-if="items.length" class="section">
        <p class="section__label">
          {{ $t("shelfExchange.itemsTitle") }}（{{ items.length }}）
        </p>
        <div class="shelf-exchange__card" v-for="(item, index) in items" :key="item.lotId">
          <div class="shelf-exchange__item-head">
            <strong>{{ item.partNo }}</strong>
            <button
              type="button"
              class="btn btn--small"
              :disabled="previewing || committing"
              @click="removeItem(index)"
            >
              ✕
            </button>
          </div>
          <div v-if="item.wclItemNo" class="shelf-exchange__row">
            <span>{{ $t("shelfExchange.fields.wclItemNo") }}</span>
            <strong>{{ item.wclItemNo }}</strong>
          </div>
          <div v-if="item.dateCode" class="shelf-exchange__row">
            <span>{{ $t("shelfExchange.fields.dateCode") }}</span>
            <strong>{{ item.dateCode }}</strong>
          </div>
          <div v-if="item.lotCode" class="shelf-exchange__row">
            <span>{{ $t("shelfExchange.fields.lotCode") }}</span>
            <strong>{{ item.lotCode }}</strong>
          </div>
          <div v-if="item.coo" class="shelf-exchange__row">
            <span>{{ $t("shelfExchange.fields.coo") }}</span>
            <strong>{{ item.coo }}</strong>
          </div>
          <div v-if="item.cow" class="shelf-exchange__row">
            <span>{{ $t("shelfExchange.fields.cow") }}</span>
            <strong>{{ item.cow }}</strong>
          </div>
          <div class="shelf-exchange__row">
            <span>{{ $t("shelfExchange.fields.qty") }}</span>
            <strong>{{ item.qty }}</strong>
          </div>
        </div>
      </section>

      <!-- Target shelf / next item -->
      <section class="section">
        <template v-if="items.length && !targetShelf">
          <p class="section__label">{{ $t("shelfExchange.stepTarget") }}</p>
          <p class="section__label shelf-exchange__hint">{{ $t("shelfExchange.stepMore") }}</p>
          <button
            type="button"
            class="btn"
            :disabled="previewing || committing"
            @click="manualEntryOpen = true"
          >
            {{ $t("manualEntry.title") }}
          </button>
        </template>
        <template v-else-if="targetShelf">
          <div class="shelf-exchange__banner">
            <div>
              <p class="section__label">{{ $t("shelfExchange.targetShelf") }}</p>
              <p class="shelf-exchange__banner-code">{{ targetShelf }}</p>
            </div>
            <button type="button" class="btn" :disabled="committing" @click="targetShelf = ''">
              {{ $t("shelfExchange.clear") }}
            </button>
          </div>
        </template>
        <template v-else>
          <p class="section__label">{{ $t("shelfExchange.stepItem") }}</p>
          <button
            type="button"
            class="btn"
            :disabled="previewing || committing"
            @click="manualEntryOpen = true"
          >
            {{ $t("manualEntry.title") }}
          </button>
        </template>
      </section>
    </template>

    <ScanFab :loading="previewing || committing" @click="openScan" />

    <ShelfExchangeConfirmModal
      :open="confirmOpen"
      :items="items"
      :source-shelf-code="confirmSourceShelf"
      :target-shelf-code="confirmTargetShelf"
      :committing="committing"
      @confirm="confirm"
      @cancel="cancelConfirm"
    />

    <!-- Manual entry (spec 2026-11-25-manual-entry-receiving-design): key the
         item label fields in, resolved server-side like a label scan. -->
    <ManualEntryModal
      v-model="manualEntryOpen"
      :items="[]"
      simple-qty
      :commit="commitManualEntry"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useWarehouse } from "~/composables/useWarehouse";
import { useToast } from "~/composables/useToast";
import { useHardwareScanner } from "~/composables/useHardwareScanner";
import { useBrandSymbologyScope } from "~/composables/useScannerConfig";
import { useVisibleReload } from "~/composables/useVisibleReload";
import { I18nError } from "~/composables/i18nError";
import { parseAndIdentify } from "~/utils/parseOcrScan";
import { decodeLabel } from "~/utils/labelDecode";
import { captureLabel } from "~/composables/useLabelScan";
import { playScanError, playScanSuccess } from "~/utils/scanBeep";
import ScanFab from "~/components/ScanFab.vue";
import ShelfExchangeConfirmModal from "~/components/ShelfExchangeConfirmModal.vue";
import ManualEntryModal from "~/components/ManualEntryModal.vue";
import type { Shelf, ShelfExchangePreview } from "~/services/types";

// Shelf exchange (spec 2026-10-12 + 2026-12-03 batch design): scan-driven
// shelf→shelf stock move with an accumulating item list. Step state machine —
// source shelf (banner) → item labels appended to the list (preview resolves
// each source lot server-side) → target shelf (confirm dialog opens with the
// whole list) → one atomic batch commit.
definePageMeta({ title: "meta.shelfExchange" });

const { t } = useI18n();
const warehouse = useWarehouse();
const { showToast } = useToast();

const loading = ref(true);
const error = ref<string | null>(null);
const shelves = ref<Shelf[]>([]);
const sourceShelf = ref("");
const items = ref<ShelfExchangePreview[]>([]);
const targetShelf = ref("");
const previewing = ref(false);
const committing = ref(false);
const confirmSourceShelf = ref("");
const confirmTargetShelf = ref("");
const confirmOpen = ref(false);

// Scanner setup — useHardwareScanner manages its own lifecycle and beeps:
// the handler returns false on a rejected scan (error buzz), true otherwise
// (success beep). Scanning is disabled while the confirm dialog is open.
useHardwareScanner({
  enabled: () => !confirmOpen.value && !committing.value && !manualEntryOpen.value,
  onScan: handleHardwareScan,
});

// Manual entry (spec 2026-11-25-manual-entry-receiving-design): key the item
// label in when the product has no QR — resolved through the same server
// preview as a label scan. Identity rides both keys; the backend resolves
// the lot on the source shelf.
const manualEntryOpen = ref(false);

async function commitManualEntry(payload: {
  partNo: string;
  qty: number;
  dateCode: string;
  lotCode: string;
  coo: string;
  cow: string;
}) {
  await previewItem({
    partNo: payload.partNo,
    wclItemNo: payload.partNo,
    qty: payload.qty,
    dateCode: payload.dateCode || null,
    lotCode: payload.lotCode || null,
    coo: payload.coo || null,
    cow: payload.cow || null,
  });
}

// No supplier/brand context exists on this page → no symbology whitelist
// applied; shelf QRs must stay decodable (withShelfCodes).
useBrandSymbologyScope(computed(() => []), { withShelfCodes: true });

async function load() {
  try {
    loading.value = true;
    error.value = null;
    shelves.value = await warehouse.getShelves();
  } catch (err) {
    error.value = err instanceof Error ? err.message : "unknown error";
  } finally {
    loading.value = false;
  }
}

useVisibleReload(load);
load();

function findShelf(code: string): Shelf | undefined {
  return shelves.value.find((s) => s.code.toUpperCase() === code.toUpperCase());
}

function clearSource() {
  sourceShelf.value = "";
  items.value = [];
  targetShelf.value = "";
  confirmOpen.value = false;
}

// Hardware scan handler — routed by the step state machine. Returns false on
// a rejected scan so useHardwareScanner plays the error buzz (and true for
// the success beep); the camera path beeps explicitly instead.
async function handleHardwareScan(code: string) {
  const shelf = findShelf(code);
  if (shelf) {
    if (items.value.length) {
      // Items queued — this scan is the target shelf.
      if (shelf.code === sourceShelf.value) {
        showToast(t("shelfExchange.errors.same_shelf"));
        return false;
      }
      targetShelf.value = shelf.code;
      openConfirm();
      return true;
    }
    // Awaiting the first item — (re)set the source shelf.
    sourceShelf.value = shelf.code;
    showToast(t("shelfExchange.sourceSelected", { shelf: shelf.code }));
    return true;
  }

  // Not a shelf → item label scan. Requires a source shelf first.
  if (!sourceShelf.value) {
    showToast(t("shelfExchange.errors.scanSourceFirst"));
    return false;
  }

  const result = await decodeLabel(warehouse, code);
  if (!result.matched) {
    showToast(t("shelfExchange.errors.scanParse"));
    return false;
  }
  return previewItem({
    partNo: result.parsed.itemId ?? "",
    wclItemNo: result.parsed.wclItemNo ?? null,
    qty: result.parsed.qty ?? 1,
    dateCode: result.parsed.dateCode ?? null,
    lotCode: result.parsed.lotCode ?? null,
    coo: result.parsed.coo ?? null,
    cow: result.parsed.cow ?? null,
  });
}

// Camera capture — same parse path as the hardware scan: a single detected
// barcode goes through the backend decode authority (symbology-agnostic — QR, Data
// Matrix, …); generic OCR text parsing needs an expected part number, which
// this blind page does not have.
async function openScan() {
  if (!sourceShelf.value) {
    playScanError();
    showToast(t("shelfExchange.errors.scanSourceFirst"));
    return;
  }
  const capture = await captureLabel();
  if (!capture) return;
  const barcodes = JSON.parse(capture.barcodes || "[]");
  const single = barcodes.length === 1 ? barcodes[0] : undefined;
  const result = single
    ? await decodeLabel(warehouse, single.value)
    : parseAndIdentify({ text: capture.text, barcodes }, []);

  if (!result.matched) {
    playScanError();
    showToast(t("shelfExchange.errors.scanParse"));
    return;
  }
  const ok = await previewItem({
    partNo: result.parsed.itemId ?? "",
    wclItemNo: result.parsed.wclItemNo ?? null,
    qty: result.parsed.qty ?? 1,
    dateCode: result.parsed.dateCode ?? null,
    lotCode: result.parsed.lotCode ?? null,
    coo: result.parsed.coo ?? null,
    cow: result.parsed.cow ?? null,
  });
  if (ok) playScanSuccess();
  else playScanError();
}

// Resolve + validate the source lot server-side (step 3 feedback: 409s surface
// here, before the target shelf is scanned), then append it to the queued
// list. A label resolving to a lot that is already queued MERGES its qty into
// the existing row — capped at the lot's available qty (the preview's
// lot-level available is still fully unallocated: queued rows have not moved
// yet). Returns success — the caller owns the beep (hardware path: the
// scanner composable; camera path: below).
async function previewItem(label: {
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
}): Promise<boolean> {
  previewing.value = true;
  try {
    const preview = await warehouse.previewShelfExchange({
      sourceShelfCode: sourceShelf.value,
      ...label,
    });
    const existing = items.value.find((i) => i.lotId === preview.lotId);
    if (existing) {
      if (existing.qty + preview.qty > preview.availableQty) {
        showToast(t("shelfExchange.errors.insufficient_available_qty"));
        return false;
      }
      existing.qty += preview.qty;
      showToast(t("shelfExchange.itemQtyMerged", { partNo: preview.partNo }));
      return true;
    }
    items.value.push(preview);
    showToast(t("shelfExchange.itemMatched", { partNo: preview.partNo }));
    return true;
  } catch (err) {
    targetShelf.value = "";
    showToast(toastMessage(err));
    return false;
  } finally {
    previewing.value = false;
  }
}

function removeItem(index: number) {
  items.value.splice(index, 1);
  if (!items.value.length) targetShelf.value = "";
}

function openConfirm() {
  if (!items.value.length || !targetShelf.value) return;
  confirmSourceShelf.value = sourceShelf.value;
  confirmTargetShelf.value = targetShelf.value;
  confirmOpen.value = true;
}

// Cancel closes the dialog; the queued list stays so a mis-scanned target
// can be retried without rescanning the labels.
function cancelConfirm() {
  confirmOpen.value = false;
  targetShelf.value = "";
}

async function confirm() {
  if (!items.value.length || !targetShelf.value) return;
  committing.value = true;
  try {
    const result = await warehouse.commitShelfExchangeBatch({
      sourceShelfCode: sourceShelf.value,
      targetShelfCode: targetShelf.value,
      items: items.value.map((i) => ({ lotId: i.lotId, qty: i.qty })),
    });
    playScanSuccess();
    showToast(
      t("shelfExchange.batchDone", {
        count: result.items.length,
        qty: result.totalQty,
        shelf: targetShelf.value,
      })
    );
    // Source shelf stays selected for the next item; clear list + target.
    confirmOpen.value = false;
    items.value = [];
    targetShelf.value = "";
  } catch (err) {
    playScanError();
    showToast(toastMessage(err));
    // All-or-nothing failure — keep the list so the offending row can be
    // removed and the batch retried.
    confirmOpen.value = false;
    targetShelf.value = "";
  } finally {
    committing.value = false;
  }
}

// Snake-case backend errors are i18n keys; fall back to the raw message.
function toastMessage(err: unknown): string {
  if (err instanceof I18nError) return t(`shelfExchange.errors.${err.code}`);
  if (err instanceof Error) return err.message;
  return "unknown error";
}
</script>

<style scoped>
.shelf-exchange__banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.75rem 1rem;
  background: var(--primary-soft, rgba(37, 99, 235, 0.08));
  border: 1px solid var(--border);
  border-radius: var(--radius);
}

.shelf-exchange__banner-code {
  margin: 0;
  font-size: 1.1rem;
  font-weight: 700;
}

.shelf-exchange__card {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.75rem 1rem;
  display: grid;
  gap: 0.35rem;
  margin-bottom: 0.5rem;
}

.shelf-exchange__item-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 1rem;
}

.shelf-exchange__hint {
  margin-top: 0.25rem;
}

.shelf-exchange__row {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
}

.shelf-exchange__row span {
  color: var(--text-muted);
}
</style>
