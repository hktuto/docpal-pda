<template>
  <div>
    <EmptyState v-if="loading">{{ $t('common.loading') }}</EmptyState>
    <EmptyState v-else-if="error" error>{{ $t('common.errorPrefix', { message: error }) }}</EmptyState>

    <template v-else>
      <!-- Brand selection -->
      <section class="section">
        <label class="section__label" for="brand-select">{{ $t('adHocPutAway.brand') }}</label>
        <SearchableSelect
          id="brand-select"
          v-model="selectedBrand"
          :options="brands.map((b) => ({ value: b, label: b }))"
          :all-label="$t('adHocPutAway.brandPlaceholder')"
          :aria-label="$t('adHocPutAway.brand')"
          :disabled="committing"
        />
      </section>

      <!-- Location selector -->
      <section class="section">
        <label class="section__label" for="location-select">{{ $t('adHocPutAway.location') }}</label>
        <SearchableSelect
          id="location-select"
          v-model="selectedLocation"
          :options="locations.map((loc) => ({
            value: `${loc.orgId}:${loc.subInventoryCode}`,
            label: loc.label ?? `${loc.orgId} / ${loc.subInventoryCode}`,
          }))"
          :all-label="$t('adHocPutAway.locationPlaceholder')"
          :aria-label="$t('adHocPutAway.location')"
          :disabled="committing"
        />
      </section>

      <!-- Shelf banner (scan-only selection) -->
      <section v-if="selectedShelf" class="section">
        <div class="shelf-banner">
          <span class="shelf-banner__label">{{ $t('adHocPutAway.shelf') }}</span>
          <span class="shelf-banner__code">{{ selectedShelf }}</span>
          <button
            type="button"
            class="shelf-banner__clear"
            :disabled="committing"
            :aria-label="$t('adHocPutAway.shelfClear')"
            @click="selectedShelf = ''"
          >
            ✕
          </button>
        </div>
      </section>

      <!-- Scan FAB -->
      <ScanFab
        v-if="selectedBrand"
        :disabled="!selectedBrand || committing"
        @click="openScan"
      />

      <!-- Manual entry button (spec 2026-11-25-manual-entry-receiving-design) -->
      <button
        v-if="selectedBrand"
        type="button"
        class="btn btn--secondary manual-entry-btn"
        :disabled="committing"
        @click="manualEntryOpen = true"
      >
        {{ $t('manualEntry.title') }}
      </button>

      <!-- Item list -->
      <section v-if="items.length" class="section">
        <div class="section__header">
          <h4 class="section__title">{{ $t('adHocPutAway.items') }}</h4>
          <div class="batch-actions">
            <input
              v-model="batchDateCode"
              type="text"
              class="batch-input"
              :placeholder="$t('adHocPutAway.dateCode')"
              :disabled="committing"
            />
            <input
              v-model="batchLotCode"
              type="text"
              class="batch-input"
              :placeholder="$t('adHocPutAway.lotCode')"
              :disabled="committing"
            />
            <button
              type="button"
              class="btn btn--secondary"
              :disabled="committing"
              @click="applyBatch"
            >
              Y
              <!-- {{ $t('adHocPutAway.applyBatch') }} -->
            </button>
          </div>
        </div>

        <div class="item-list">
          <div v-for="(item, idx) in items" :key="idx" class="item-card">
            <div class="item-card__main">
              <span class="item-card__part">{{ item.wclItemNo ?? item.partNo }}</span>
              <span class="item-card__qty">{{ item.qty }} pcs</span>
            </div>
            <div class="item-card__meta">
              <span v-if="item.dateCode">{{ $t('adHocPutAway.dateCode') }}: {{ item.dateCode }}</span>
              <span v-if="item.lotCode">{{ $t('adHocPutAway.lotCode') }}: {{ item.lotCode }}</span>
              <span v-if="item.coo">COO: {{ item.coo }}</span>
            </div>
            <div class="item-card__actions">
              <input
                v-model="item.dateCode"
                type="text"
                class="item-input"
                :placeholder="$t('adHocPutAway.dateCode')"
                :disabled="committing"
              />
              <input
                v-model="item.lotCode"
                type="text"
                class="item-input"
                :placeholder="$t('adHocPutAway.lotCode')"
                :disabled="committing"
              />
              <button
                type="button"
                class="btn btn--danger btn--small"
                :disabled="committing"
                @click="removeItem(idx)"
              >
                ×
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- Confirm -->
      <section v-if="items.length && selectedShelf" class="section">
        <button
          type="button"
          class="btn btn--primary btn--large"
          :disabled="committing"
          @click="confirmCommit"
        >
          {{ $t('adHocPutAway.confirm', { count: items.length, qty: totalQty, shelf: selectedShelf }) }}
        </button>
      </section>

      </template>

    <ManualEntryModal
      v-model="manualEntryOpen"
      :items="[]"
      simple-qty
      :initial-brand="selectedBrand"
      :commit="commitManualEntry"
    />

    <!-- Blocking duplicate-scan dialog (like picking's ScanBlockDialog): a
         duplicate scan must be acknowledged manually with a full-page red
         flash — hardware intake pauses while it is open. -->
    <ScanBlockDialog
      :open="!!scanBlock"
      :raw="scanBlock?.raw ?? ''"
      :reason="scanBlock?.reason ?? ''"
      @confirm="scanBlock = null"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, toRaw } from "vue";
import { useWarehouse } from "~/composables/useWarehouse";
import { useToast } from "~/composables/useToast";
import { useHardwareScanner } from "~/composables/useHardwareScanner";
import { useBrandSymbologyScope } from "~/composables/useScannerConfig";
import { I18nError } from "~/composables/i18nError";
import { parseAndIdentify, type OcrParseResult } from "~/utils/parseOcrScan";
import { decodeLabel } from "~/utils/labelDecode";
import { dateToDateCode, toLabelDateCode } from "~/utils/dateCode";
import { useFlowSteps } from "~/composables/useFlowSteps";
import { captureLabel } from "~/composables/useLabelScan";
import { playScanError, playScanSuccess } from "~/utils/scanBeep";
import SearchableSelect from "~/components/SearchableSelect.vue";
import ScanFab from "~/components/ScanFab.vue";
import ManualEntryModal from "~/components/ManualEntryModal.vue";
import ScanBlockDialog from "~/components/ScanBlockDialog.vue";
import type { AdHocPutAwayItem, Shelf } from "~/services/types";

definePageMeta({ title: "meta.adHocPutAway" });

const { t } = useI18n();
const warehouse = useWarehouse();
const { showToast } = useToast();
const errorMessage = useErrorMessage();
const { dateCodeFormat } = useFlowSteps();

const loading = ref(true);
const error = ref<string | null>(null);
const brands = ref<string[]>([]);
const shelves = ref<Shelf[]>([]);
const locations = ref<{ orgId: number; subInventoryCode: string }[]>([]);
const selectedBrand = ref("");
const selectedLocation = ref("");
const selectedShelf = ref("");
const items = ref<AdHocPutAwayItem[]>([]);
const batchDateCode = ref("");
const batchLotCode = ref("");
const committing = ref(false);
// Blocking duplicate-scan dialog (same UX as picking order detail): a
// duplicate scan opens the blocking modal + red flash and pauses hardware
// intake until the operator acknowledges it.
const scanBlock = ref<{ raw: string; reason: string } | null>(null);
// Uniqueness guard: the full raw scan string (whole QR content) — supplier
// serials alone (KOA "S601"…) repeat across parts/reels, so serial-only
// dedupe both false-rejected different reels and missed same-label re-scans.
// Falls back to the serial for captures without a raw QR value (OCR path).
const seenScanKeys = ref<Set<string>>(new Set());
const itemScanKeys = new Map<AdHocPutAwayItem, string>();

// Scanner setup — useHardwareScanner manages its own lifecycle
useHardwareScanner({
  enabled: () => !manualEntryOpen.value && !scanBlock.value,
  onScan: handleHardwareScan,
});

// Manual entry (spec 2026-11-25-manual-entry-receiving-design): free part
// entry through the shared modal, master-resolved, staged like a scan.
const manualEntryOpen = ref(false);

async function commitManualEntry(payload: {
  partNo: string;
  qty: number;
  dateCode: string;
  lotCode: string;
  coo: string;
  cow: string;
}) {
  let partNo = payload.partNo;
  let wclItemNo: string | null = payload.partNo;
  try {
    const master = await warehouse.lookupAdHocPutAwayPart(payload.partNo);
    if (master) {
      partNo = master.partNo;
      wclItemNo = master.wclItemNo || wclItemNo;
    }
  } catch { /* unknown part — the commit re-validates server-side */ }
  addItem({
    partNo,
    wclItemNo,
    qty: payload.qty,
    dateCode: payload.dateCode || null,
    lotCode: payload.lotCode || null,
    coo: payload.coo || null,
    cow: payload.cow || null,
    serialNo: null,
    orgId: 0,
    subInventoryCode: "",
  });
}

// Brand symbology scope — watches selectedBrand internally
const brandList = computed(() => (selectedBrand.value ? [selectedBrand.value] : []));
useBrandSymbologyScope(brandList, { withShelfCodes: true });

const totalQty = computed(() => items.value.reduce((sum, i) => sum + i.qty, 0));

// Load initial data
async function load() {
  try {
    loading.value = true;
    error.value = null;
    const [brandsList, shs, locs] = await Promise.all([
      warehouse.getAdHocPutAwayBrands(),
      warehouse.getShelves(),
      warehouse.getAdHocPutAwayLocations(),
    ]);
    brands.value = brandsList;
    shelves.value = shs;
    locations.value = locs.locations;
    // Pre-select the warehouse's default sub-inventory
    // (ADHOC_PUTAWAY_DEFAULT_SUB env on the backend) — the operator can still
    // change it per batch.
    if (locs.defaultLocation && !selectedLocation.value) {
      selectedLocation.value = `${locs.defaultLocation.orgId}:${locs.defaultLocation.subInventoryCode}`;
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : "unknown error";
  } finally {
    loading.value = false;
  }
}

load();

// Add a parsed label to the batch. Canonical part_no / wcl_item_no ride in
// the decode itself — the backend resolves TE truncated MPNs against the
// parts master and NCC drawing codes via wcl_part_drawno, so parsed.itemId /
// parsed.wclItemNo are already the stored keys for those suppliers. Commit
// re-validates against the master regardless.
async function addParsedItem(result: OcrParseResult, rawScan?: string): Promise<boolean> {
  return addItem({
    partNo: result.parsed.itemId ?? "",
    wclItemNo: result.parsed.wclItemNo ?? null,
    qty: result.parsed.qty ?? 1,
    dateCode: result.parsed.dateCode ?? null,
    lotCode: result.parsed.lotCode ?? null,
    coo: result.parsed.coo ?? null,
    cow: result.parsed.cow ?? null,
    serialNo: result.parsed.serialNo ?? null,
    orgId: 0,
    subInventoryCode: "",
  }, rawScan);
}

// Hardware scan handler. useHardwareScanner owns the beep and drives it off
// the return value (audit 2026-11-03 #13) — no beeps in here; the old void
// return read as "success" to the composable even right after the error buzz.
async function handleHardwareScan(code: string): Promise<boolean> {
  // Check if it's a shelf code
  const shelf = shelves.value.find((s) => s.code === code);
  if (shelf) {
    selectedShelf.value = code;
    showToast(t("adHocPutAway.shelfSelected", { shelf: code }));
    return true;
  }

  // Parse as item label via the backend decode authority (POST /scan/decode)
  const result = await decodeLabel(warehouse, code, { brands: [selectedBrand.value] });
  if (!result.matched) {
    showToast(t("adHocPutAway.scanError"));
    return false;
  }
  return addParsedItem(result, code);
}

// OCR capture handler (camera path — beeps are explicit; no composable here)
async function openScan() {
  const capture = await captureLabel();
  if (!capture) return;
  const barcodes = JSON.parse(capture.barcodes || "[]");
  // A single detected barcode always goes through the backend decode
  // authority (POST /scan/decode) — symbology-agnostic (QR, Data Matrix, …),
  // the supplier template regexes decide what matches. Generic OCR text
  // parsing needs an expected part number to match against, which this
  // blind page does not have.
  const single = barcodes.length === 1 ? barcodes[0] : undefined;
  const result = single
    ? await decodeLabel(warehouse, single.value, { brands: [selectedBrand.value] })
    : parseAndIdentify(
        { text: capture.text, barcodes },
        []
      );

  if (!result.matched) {
    playScanError();
    showToast(t("adHocPutAway.scanError"));
    return;
  }
  // Duplicate rejection is an error too — a success chime after the reject
  // toast was exactly the audit #13 bug on this page.
  const added = await addParsedItem(result, single?.value);
  if (added) playScanSuccess();
  else playScanError();
}

function addItem(item: AdHocPutAwayItem, rawScan?: string): boolean {
  // Reject duplicate labels within the current batch: same reel scanned
  // twice has an identical raw string; different reels only collide when
  // every label field (incl. serial) is identical — indistinguishable by
  // any label content. Returns whether the item was added — the caller owns
  // the beep.
  const trimmed = rawScan?.trim();
  const key = trimmed ? `raw:${trimmed}` : item.serialNo ? `serial:${item.serialNo}` : undefined;
  if (key && seenScanKeys.value.has(key)) {
    // Blocking dialog instead of a toast — the operator MUST acknowledge a
    // duplicate before scanning resumes (picking order detail UX).
    scanBlock.value = {
      raw: trimmed ?? item.serialNo ?? "",
      reason: item.serialNo
        ? t("adHocPutAway.duplicateSerial", { serialNo: item.serialNo })
        : t("adHocPutAway.duplicateScan"),
    };
    return false;
  }
  if (key) {
    seenScanKeys.value.add(key);
    itemScanKeys.set(item, key);
  }
  // Apply current location if set
  if (selectedLocation.value) {
    const [orgId, subInventoryCode] = selectedLocation.value.split(":");
    item.orgId = Number(orgId);
    item.subInventoryCode = subInventoryCode;
  }
  // Default date code to today's code. The commit endpoint treats the whole
  // body as the label/upstream format and canonicalizes it server-side at the
  // lot boundary (spec 2026-10-22), so the default is converted canonical →
  // label before posting — the stored lot lands on canonical YYWW either way.
  // Scanned label codes are posted verbatim (they already ARE label format);
  // converting them here as well would double-swap on the backend.
  if (!item.dateCode) {
    item.dateCode = toLabelDateCode(dateToDateCode(new Date()), dateCodeFormat.value);
  }
  // Newest first: last scanned label shows at the top of the list.
  items.value.unshift(item);
  return true;
}

function removeItem(idx: number) {
  const [removed] = items.value.splice(idx, 1);
  const rawRemoved = removed ? toRaw(removed) : undefined;
  const key = rawRemoved ? itemScanKeys.get(rawRemoved) : undefined;
  if (rawRemoved && key) {
    itemScanKeys.delete(rawRemoved);
    seenScanKeys.value.delete(key);
  }
}

function applyBatch() {
  if (!batchDateCode.value && !batchLotCode.value) return;
  for (const item of items.value) {
    if (batchDateCode.value) item.dateCode = batchDateCode.value;
    if (batchLotCode.value) item.lotCode = batchLotCode.value;
  }
  batchDateCode.value = "";
  batchLotCode.value = "";
  showToast(t("adHocPutAway.batchApplied"));
}

async function confirmCommit() {
  if (!selectedBrand.value || !selectedShelf.value || !items.value.length) return;

  // Apply location to items that don't have one
  const loc = selectedLocation.value;
  if (loc) {
    const [orgId, subInventoryCode] = loc.split(":");
    for (const item of items.value) {
      if (!item.orgId) {
        item.orgId = Number(orgId);
        item.subInventoryCode = subInventoryCode;
      }
    }
  }

  // Validate all items have location
  const missingLoc = items.value.find((i) => !i.orgId || !i.subInventoryCode);
  if (missingLoc) {
    showToast(t("adHocPutAway.locationRequired"));
    return;
  }

  try {
    committing.value = true;
    await warehouse.commitAdHocPutAway({
      brand: selectedBrand.value,
      shelfCode: selectedShelf.value,
      items: items.value,
    });
    showToast(t("adHocPutAway.success", { count: items.value.length, shelf: selectedShelf.value }));
    items.value = [];
    seenScanKeys.value.clear();
    itemScanKeys.clear();
    selectedShelf.value = "";
  } catch (err) {
    const msg = err instanceof I18nError ? err.message : (err instanceof Error ? err.message : "unknown error");
    showToast(t("adHocPutAway.commitError", { message: msg }));
  } finally {
    committing.value = false;
  }
}
</script>

<style scoped>
.section {
  margin-bottom: 1rem;
}

.section__label {
  display: block;
  font-size: 0.875rem;
  font-weight: 600;
  color: var(--text);
  margin-bottom: 0.25rem;
}

.section__select {
  width: 100%;
  padding: 0.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 1rem;
  background: var(--surface);
  color: var(--text);
}

.shelf-banner {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 0.75rem;
  background: var(--primary);
  color: white;
  border-radius: var(--radius);
  font-size: 0.9375rem;
}

.shelf-banner__label {
  font-weight: 600;
  opacity: 0.9;
}

.shelf-banner__code {
  font-weight: 700;
  font-size: 1rem;
  flex: 1;
}

.shelf-banner__clear {
  background: rgba(255, 255, 255, 0.2);
  border: none;
  color: white;
  width: 1.75rem;
  height: 1.75rem;
  border-radius: 50%;
  font-size: 0.875rem;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.shelf-banner__clear:hover {
  background: rgba(255, 255, 255, 0.35);
}

.shelf-banner__clear:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.section__header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 0.5rem;
}

.section__title {
  font-size: 1rem;
  font-weight: 700;
  margin: 0;
}

.batch-actions {
  display: flex;
  gap: 0.25rem;
  align-items: center;
}

.batch-input {
  width: 5rem;
  padding: 0.25rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 0.875rem;
}

.scan-row {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.scan-count {
  font-size: 0.875rem;
  color: var(--muted);
}

.item-list {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.item-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.75rem;
}

.item-card__main {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 0.25rem;
}

.item-card__part {
  font-weight: 600;
  font-size: 1rem;
}

.item-card__qty {
  color: var(--muted);
  font-size: 0.875rem;
}

.item-card__meta {
  display: flex;
  gap: 0.75rem;
  font-size: 0.8125rem;
  color: var(--muted);
  margin-bottom: 0.5rem;
}

.item-card__actions {
  display: flex;
  gap: 0.25rem;
  align-items: center;
}

.item-input {
  width: 5rem;
  padding: 0.25rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 0.875rem;
}

.btn {
  padding: 0.5rem 1rem;
  border: none;
  border-radius: var(--radius);
  font-size: 0.9375rem;
  font-weight: 600;
  cursor: pointer;
  transition: opacity 0.15s ease;
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.btn--primary {
  background: var(--primary);
  color: white;
}

.btn--secondary {
  background: var(--surface);
  color: var(--text);
  border: 1px solid var(--border);
}

.btn--danger {
  background: #ef4444;
  color: white;
}

.btn--small {
  padding: 0.25rem 0.5rem;
  font-size: 0.875rem;
}

.btn--large {
  width: 100%;
  padding: 0.75rem;
  font-size: 1rem;
}
</style>
