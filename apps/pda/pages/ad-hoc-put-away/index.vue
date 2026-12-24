<template>
  <div>
    <EmptyState v-if="loading">{{ $t('common.loading') }}</EmptyState>
    <EmptyState v-else-if="error" error>{{ $t('common.errorPrefix', { message: error }) }}</EmptyState>

    <template v-else>
      <!-- Scan-scope button (first-product rule): shows the brand whose QR
           codes are accepted; tap to choose. Empty = 沒有指定 (scan any
           template). The first accepted item auto-locks it; disabled while
           the batch has items. -->
      <section class="section">
        <button
          type="button"
          class="scope-btn"
          :disabled="committing || items.length > 0"
          :aria-label="$t('adHocPutAway.scanScope')"
          @click="scopeOpen = true"
        >
          <span class="scope-btn__label">{{ $t('adHocPutAway.scanScope') }}</span>
          <span class="scope-btn__value" :class="{ 'scope-btn__value--any': !selectedBrand }">
            {{ selectedBrand || $t('adHocPutAway.scopeAny') }}
          </span>
          <span v-if="items.length" class="scope-btn__lock">🔒</span>
        </button>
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

      <!-- Shelf-scan mode (BUG-072): with a locked brand the decoder
           whitelist excludes the shelf-code symbologies during item
           scanning, so wrong-symbology labels (e.g. QR in a PDF417-only KOA
           batch) cannot decode at all; this button temporarily re-enables
           them for a shelf scan and the mode exits after one shelf scan. -->
      <section class="section">
        <button
          type="button"
          class="scope-btn"
          :class="{ 'scope-btn--shelf-mode': shelfScanMode }"
          :disabled="committing"
          :aria-label="$t('adHocPutAway.scanShelf')"
          @click="toggleShelfMode"
        >
          <span class="scope-btn__label">{{ $t('adHocPutAway.scanShelf') }}</span>
          <span class="scope-btn__value" :class="{ 'scope-btn__value--any': !shelfScanMode }">
            {{ shelfScanMode ? $t('adHocPutAway.shelfModeActive') : $t('adHocPutAway.scanShelfHint') }}
          </span>
        </button>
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

      <!-- NCC drawno fallback (picking unified parity, owner 2026-12-14):
           after a drawno_not_found decode error the operator is prompted
           to scan the reel's parts-name barcode; on success the ORIGINAL
           label replays through the normal flow automatically. -->
      <section v-if="drawnoFallback.active.value" class="section">
        <div class="shelf-banner drawno-fallback-banner">
          <span class="shelf-banner__label">
            {{ $t('adHocPutAway.drawnoFallbackBanner', { drawingNo: drawnoFallback.fallback.value?.drawingNo ?? '' }) }}
          </span>
          <button
            type="button"
            class="shelf-banner__clear"
            :disabled="committing"
            :aria-label="$t('adHocPutAway.drawnoFallbackCancel')"
            @click="cancelFallback"
          >
            ✕
          </button>
        </div>
      </section>

      <!-- Scan FAB -->
      <ScanFab
        :disabled="committing"
        @click="openScan"
      />

      <!-- Manual entry button (spec 2026-11-25-manual-entry-receiving-design) -->
      <button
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
              inputmode="numeric"
              pattern="[0-9]*"
              class="batch-input"
              :placeholder="$t('adHocPutAway.dateCode')"
              :disabled="committing"
              @input="batchDateError = false"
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
          <div v-if="batchDateError" class="batch-date-error">{{ $t('adHocPutAway.dateCodeError') }}</div>
        </div>

        <div class="item-list">
          <div v-for="(item, idx) in items" :key="idx" class="item-card">
            <div class="item-card__main">
              <span class="item-card__part">{{ item.wclItemNo ?? item.partNo }}</span>
              <span class="item-card__qty">{{ item.qty }} pcs</span>
            </div>
            <div class="item-card__meta">
              <span v-if="item.lotCode">{{ $t('adHocPutAway.lotCode') }}: {{ item.lotCode }}</span>
              <span v-if="item.coo">COO: {{ item.coo }}</span>
            </div>
            <div class="item-card__actions">
              <!-- Inline date-code input (owner change 2026-12-09, no
                   dialog): an 8-digit YYYYMMDD date converts on the fly to
                   the flow's label-format code (same helper as the batch
                   input), a 4-digit week code is accepted verbatim, and an
                   impossible 8-digit date shows an inline red error with
                   the invalid value NOT applied. -->
              <div class="item-datecode">
                <input
                  :value="itemDateCodeValue(item)"
                  type="text"
                  inputmode="numeric"
                  pattern="[0-9]*"
                  class="item-input"
                  :placeholder="$t('adHocPutAway.dateCode')"
                  :disabled="committing"
                  @input="onItemDateCodeInput(item, $event)"
                />
                <div v-if="itemDateCodeErrors.has(item)" class="item-datecode__error">
                  {{ $t('adHocPutAway.dateCodeError') }}
                </div>
              </div>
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

    <!-- boxes-only (owner change 2026-12-11): 箱數 × QTY/盒 without the
         mode tabs — the page already has its own scan intake, a per-scan
         commit tab inside the modal would double-track the batch. The
         camera FAB stays for field-fill only (boxes mode never commits on
         a scan). -->
    <ManualEntryModal
      v-model="manualEntryOpen"
      :items="[]"
      boxes-only
      :initial-brand="selectedBrand"
      :commit="commitManualEntry"
    />

    <!-- Scan-scope picker: template-covered brands + 沒有指定. -->
    <div v-if="scopeOpen" class="modal-backdrop" @click.self="scopeOpen = false">
      <div class="modal">
        <h3 class="modal__title">{{ $t('adHocPutAway.scanScope') }}</h3>
        <button
          v-for="opt in scopeOptions"
          :key="opt.value"
          type="button"
          class="modal__option"
          :class="{ 'modal__option--active': opt.value === selectedBrand }"
          @click="chooseScope(opt.value)"
        >
          {{ opt.label }}
        </button>
      </div>
    </div>

    <!-- Blocking scan dialog (like picking's ScanBlockDialog): a failed
         scan (duplicate / wrong symbology on the camera path) must be
         acknowledged manually with a full-page red flash — hardware intake
         pauses while it is open. -->
    <ScanBlockDialog
      :open="!!scanBlock"
      :raw="scanBlock?.raw ?? ''"
      :reason="scanBlock?.reason ?? ''"
      @confirm="scanBlock = null"
    />

    <!-- Required batch fields supplement (spec 2026-12-17-brand-required-
         fields): the locked batch brand's required fields gate the commit;
         confirm stamps the values onto the lacking items and retries. -->
    <RequiredFieldsDialog
      v-if="adhocMissingFields"
      :missing="adhocMissingFields"
      :applying="committing"
      @confirm="onAdhocMissingFieldsConfirm"
      @cancel="adhocMissingFields = null"
    />

    <!-- Blocking date-code supplement (owner 2026-12-31): a commit with
         items that carry NO date code (scanned label without a date
         segment, manual entry left blank) is parked here — one input per
         missing item; confirm stamps the codes and retries the commit. -->
    <MissingDateCodeDialog
      v-if="missingDateCodeItems"
      :items="missingDateCodeItems"
      :format="dateCodeFormat"
      :applying="committing"
      @confirm="onMissingDateCodeConfirm"
      @cancel="missingDateCodeItems = null"
    />

    <!-- NCC drawno fallback prompt (owner 2026-12-16 fix): the same
         ScanBlockDialog look, but it does NOT pause hardware intake —
         while it is open the next scan (gun or camera) dismisses the
         prompt and is routed straight to the parts-name learning
         (handleFallbackScan), so the parts-name barcode can be
         burst-scanned without tapping 確認 first. -->
    <ScanBlockDialog
      :open="!!drawnoPrompt"
      :raw="drawnoPrompt?.raw ?? ''"
      :reason="drawnoPrompt?.reason ?? ''"
      @confirm="drawnoPrompt = null"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, toRaw } from "vue";
import { useWarehouse } from "~/composables/useWarehouse";
import { useToast } from "~/composables/useToast";
import { useHardwareScanner } from "~/composables/useHardwareScanner";
import { useDrawnoFallback } from "~/composables/useDrawnoFallback";
import { useBrandSymbologyScope, brandWhitelistUnion } from "~/composables/useScannerConfig";
import { useErrorMessage } from "~/composables/errorMessage";
import { parseAndIdentify, type OcrParseResult } from "~/utils/parseOcrScan";
import { decodeLabel } from "~/utils/labelDecode";
import { resolveBatchDateCode, itemsMissingDateCode } from "~/utils/adHocPutAwayDateCode";
import { buildReelIdentity } from "~/utils/reelIdentity";
import { cnSerialGuardKey } from "~/utils/cnSerialGuard";
import {
  isUnexpectedSymbology,
  mlKitFormatToSymbology,
  normalizeSymbologyName,
} from "~/utils/scannerSymbology";
import { useFlowSteps } from "~/composables/useFlowSteps";
import { captureLabel, getCachedSupplierQrTemplates } from "~/composables/useLabelScan";
import { playScanError, playScanSuccess } from "~/utils/scanBeep";
import SearchableSelect from "~/components/SearchableSelect.vue";
import ScanFab from "~/components/ScanFab.vue";
import ManualEntryModal from "~/components/ManualEntryModal.vue";
import ScanBlockDialog from "~/components/ScanBlockDialog.vue";
import RequiredFieldsDialog from "~/components/RequiredFieldsDialog.vue";
import MissingDateCodeDialog from "~/components/MissingDateCodeDialog.vue";
import { requiredFieldsForBrands, missingRequiredFields, missingFieldsFromError } from "~/utils/requiredFields";
import type { AdHocPutAwayItem, Shelf } from "~/services/types";

definePageMeta({ title: "meta.adHocPutAway" });

const { t } = useI18n();
const warehouse = useWarehouse();
const { showToast } = useToast();
const errorMessage = useErrorMessage();
const { dateCodeFormat } = useFlowSteps();

const loading = ref(true);
const error = ref<string | null>(null);
const shelves = ref<Shelf[]>([]);
const locations = ref<{ orgId: number; subInventoryCode: string }[]>([]);
// Scan-scope state (first-product rule): '' = 沒有指定 — any supplier
// template is scannable. The first accepted item (scan / OCR / manual)
// auto-locks the scope to its brand; later scans of other brands are
// rejected. Reset when the batch commits or empties.
const selectedBrand = ref("");
// Brands with a configured QR template — the scope picker's options.
const templateBrands = ref<string[]>([]);
// Full /scan-templates rows (templates + per-brand barcodeTypes) — the
// source of the locked brand's expected scanner symbologies (BUG-072).
const scanTemplates = ref<Awaited<ReturnType<typeof getCachedSupplierQrTemplates>>>([]);
const scopeOpen = ref(false);
const selectedLocation = ref("");
const selectedShelf = ref("");
const items = ref<AdHocPutAwayItem[]>([]);
const batchDateCode = ref("");
// Invalid 8-digit batch date (e.g. 20261332): shown inline in red, and the
// batch is NOT applied — cleared on the next input.
const batchDateError = ref(false);
const batchLotCode = ref("");
const committing = ref(false);
// Blocking scan dialog (same UX as picking order detail): a failed scan
// (duplicate, camera-path symbology mismatch) opens the blocking modal +
// red flash and pauses hardware intake until the operator acknowledges it.
const scanBlock = ref<{ raw: string; reason: string } | null>(null);
// NCC drawno fallback prompt (owner 2026-12-16 fix): a separate state from
// scanBlock — while it is open the hardware scanner STAYS enabled and the
// next scan dismisses the prompt and is routed to the parts-name learning
// (handleFallbackScan). Only a real failed scan (scanBlock) pauses intake.
const drawnoPrompt = ref<{ raw: string; reason: string } | null>(null);

// Shelf-scan mode (BUG-072): while active, the decoder whitelist
// temporarily re-includes the shelf-code symbologies and the scan handler
// only accepts shelf codes. Off (default) = shelf-code symbologies are
// hardware-ignored under a locked brand, so wrong-symbology item labels
// (QR in a PDF417-only batch) cannot decode at all.
const shelfScanMode = ref(false);

function toggleShelfMode() {
  shelfScanMode.value = !shelfScanMode.value;
  if (shelfScanMode.value) showToast(t("adHocPutAway.shelfModeActive"));
}
// Uniqueness guard (2026-12 reel-identity extension): the primary key is
// the label's reel identity part|LOT|SERIAL|qty (buildReelIdentity) — two
// different raw strings of the SAME physical label (KOA QR tail variants,
// QR vs Code128, whitespace noise) collide on identity, not on raw, which
// the whole-raw comparison missed (owner's 2026-12 leak: two KOA QRs
// differing only in the tail segment both passed a raw guard). The builder
// falls back to the date code as the lot component when the template decodes
// no lot code (KOA's "lot" segment IS its date code); anything still
// missing → NULL identity → the legacy whole-raw comparison applies, and
// serial-only keys cover captures without a raw QR value (OCR path).
const seenScanKeys = ref<Set<string>>(new Set());
const itemScanKeys = new Map<AdHocPutAwayItem, string>();

// Scanner setup — useHardwareScanner manages its own lifecycle
useHardwareScanner({
  // The drawno fallback prompt does NOT pause intake: the next scan
  // dismisses it and runs the parts-name learning (owner 2026-12-16).
  enabled: () => !manualEntryOpen.value && (!scanBlock.value || !!drawnoPrompt.value),
  onScan: handleHardwareScan,
});

// NCC drawno fallback (picking unified parity, owner 2026-12-14): an NCC
// label whose drawing code has no wcl_part_drawno row hard-fails decode
// with drawno_not_found — instead of a dead-end error the page activates
// the fallback mode (請掃描零件名稱條碼 — blocking ScanBlockDialog prompt
// + persistent amber banner): the next scan is the
// reel's parts-name barcode → POST /scan/drawno-learn, then the ORIGINAL
// label replays through the normal flow. No order targets on this blind
// page — empty targets let the server resolve a unique parts master.
const drawnoFallback = useDrawnoFallback(warehouse, () => []);

// Banner ✕ exit: cancel the fallback mode AND close the prompt dialog if
// it is still up (otherwise the dialog would linger with no banner).
function cancelFallback() {
  drawnoFallback.cancel();
  drawnoPrompt.value = null;
}

// Manual entry (spec 2026-11-25-manual-entry-receiving-design): free part
// entry through the shared modal, master-resolved, staged like a scan.
const manualEntryOpen = ref(false);

// Inline per-item date-code editing (owner change 2026-12-09, no dialog):
// the input converts on the fly through resolveBatchDateCode (the same
// YYYYMMDD quick entry as the batch input / ManualEntryModal) — a real
// 8-digit date replaces the item's dateCode with the flow's label-format
// code (ISO week + dateCodeFormat pair swap), a 4-digit week code passes
// verbatim, an empty input clears to NULL (KOA no-date labels), and an
// impossible 8-digit date shows an inline red error while the invalid
// value is NOT applied (the item keeps its previous code). The draft map
// holds the raw text only while it is invalid — on every valid edit the
// input snaps back to the committed code.
const itemDateCodeDrafts = ref(new Map<AdHocPutAwayItem, string>());
const itemDateCodeErrors = ref(new Set<AdHocPutAwayItem>());

function itemDateCodeValue(item: AdHocPutAwayItem): string {
  return itemDateCodeDrafts.value.get(item) ?? item.dateCode ?? "";
}

function onItemDateCodeInput(item: AdHocPutAwayItem, event: Event) {
  const raw = (event.target as HTMLInputElement).value;
  if (!raw.trim()) {
    item.dateCode = null;
    itemDateCodeDrafts.value.delete(item);
    itemDateCodeErrors.value.delete(item);
    return;
  }
  const result = resolveBatchDateCode(raw, dateCodeFormat.value);
  if (!result.ok) {
    itemDateCodeDrafts.value.set(item, raw);
    itemDateCodeErrors.value.add(item);
    return;
  }
  item.dateCode = result.code;
  itemDateCodeDrafts.value.delete(item);
  itemDateCodeErrors.value.delete(item);
}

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
      // First-product rule: the first manual item locks the scan brand; a
      // different brand is rejected once locked (same gate as scans).
      if (master.brand) {
        if (!selectedBrand.value) selectedBrand.value = master.brand;
        else if (master.brand !== selectedBrand.value) {
          showToast(t("adHocPutAway.wrongBrand", { brand: selectedBrand.value }));
          return;
        }
      }
    }
  } catch { /* unknown part — the commit re-validates server-side */ }
  addItem({
    partNo,
    wclItemNo,
    qty: payload.qty,
    // Manual-entry path: no date-code default on any path — an empty date
    // code stays NULL (owner decision 2026-12-09; a fabricated production
    // date is worse than a NULL lot boundary).
    dateCode: payload.dateCode || null,
    lotCode: payload.lotCode || null,
    coo: payload.coo || null,
    cow: payload.cow || null,
    serialNo: null,
    orgId: 0,
    subInventoryCode: "",
  });
}

// Brand symbology scope — watches selectedBrand internally; 沒有指定 leaves
// the device unrestricted, a locked brand applies its template whitelist.
// The shelf-code symbologies only join the whitelist in shelf-scan mode
// (BUG-072): during item scanning they are hardware-ignored, so a QR label
// in a PDF417-only KOA batch cannot decode at all.
// Widened to no restriction while the NCC drawno fallback is active — the
// parts-name barcode's symbology (usually Code128) is outside the locked
// brand's whitelist (picking unified parity).
const brandList = computed(() =>
  drawnoFallback.active.value ? [] : selectedBrand.value ? [selectedBrand.value] : []
);
useBrandSymbologyScope(brandList, { withShelfCodes: shelfScanMode });

// Expected scanner symbologies of the locked brand (BUG-072) — the same
// whitelist union useBrandSymbologyScope applies to the hardware decoder.
// null = no whitelist data for the brand → the symbology gate is skipped.
const expectedSymbologies = computed(() =>
  selectedBrand.value
    ? brandWhitelistUnion(scanTemplates.value, [selectedBrand.value])
    : null
);

// Symbology gate (BUG-072) — camera path only. The gun path is covered by
// the decoder whitelist itself (unexpected symbologies stay disabled until
// shelf-scan mode), but the camera decodes every symbology, so a wrong-
// symbology label (e.g. a QR in a PDF417-only KOA batch) must be blocked in
// software using the capture's ML Kit format. Hard-block with the same
// dialog pattern as duplicate scans; unknown format (OCR-only captures)
// passes. Known shelf codes are exempt — legitimately QR whatever the
// locked brand expects.
function blockUnexpectedSymbology(symbology: string | null | undefined, raw: string): boolean {
  // NCC drawno fallback: the capture is the reel's parts-name barcode —
  // its symbology (usually Code128) is outside the locked brand's
  // whitelist, so the camera gate must not block it (gun-path parity: the
  // hardware whitelist is widened while the fallback is active).
  if (drawnoFallback.active.value) return false;
  if (shelves.value.some((s) => s.code === raw)) return false;
  if (!isUnexpectedSymbology(symbology, expectedSymbologies.value)) return false;
  scanBlock.value = {
    raw,
    reason: t("adHocPutAway.wrongSymbology", {
      brand: selectedBrand.value,
      actual: normalizeSymbologyName(symbology) ?? symbology ?? "?",
      expected: (expectedSymbologies.value ?? []).join(", "),
    }),
  };
  return true;
}

// Scope picker options: 沒有指定 first, then the template-covered brands.
const scopeOptions = computed(() => [
  { value: "", label: t("adHocPutAway.scopeAny") },
  ...templateBrands.value.map((b) => ({ value: b, label: b })),
]);

function chooseScope(brand: string) {
  selectedBrand.value = brand;
  scopeOpen.value = false;
  showToast(
    brand
      ? t("adHocPutAway.scopeChosen", { brand })
      : t("adHocPutAway.scopeAnyChosen"),
  );
}

const totalQty = computed(() => items.value.reduce((sum, i) => sum + i.qty, 0));

// Load initial data
async function load() {
  try {
    loading.value = true;
    error.value = null;
    const [shs, locs, templates] = await Promise.all([
      warehouse.getShelves(),
      warehouse.getAdHocPutAwayLocations(),
      getCachedSupplierQrTemplates(warehouse),
    ]);
    shelves.value = shs;
    locations.value = locs.locations;
    scanTemplates.value = templates;
    // Scope picker: every brand covered by a configured QR template.
    templateBrands.value = [
      ...new Set(templates.flatMap((tpl) => (tpl.qrcodeTemplate ? tpl.brands ?? [] : []))),
    ].sort();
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

// Decode options for the backend decode authority — the locked brand gets
// template priority; 沒有指定 sends no brand context (any template matches).
function decodeOptions(): { brands?: string[] } {
  return selectedBrand.value ? { brands: [selectedBrand.value] } : {};
}

// Brand lock: a scan that decoded through a template not covering the locked
// brand is the wrong QR and is rejected (shelf codes never reach the decode).
// No-template OCR fallback carries no brand info — the parsed part's master
// brand decides; unknown parts pass (the commit revalidates server-side).
async function rejectWrongBrand(result: OcrParseResult): Promise<boolean> {
  if (!selectedBrand.value) return false;
  const brands = result.supplier?.brands;
  if (brands?.length) return !brands.includes(selectedBrand.value);
  try {
    const master = await warehouse.lookupAdHocPutAwayPart(result.parsed.itemId ?? "");
    return !!master?.brand && master.brand !== selectedBrand.value;
  } catch {
    return false;
  }
}

// First-product rule: the batch's first accepted item defines the scan
// brand — the template's single brand, else the part's master brand, else
// the template's supplier code.
async function resolveItemBrand(
  partNo: string,
  supplier?: { code: string; brands?: string[] }
): Promise<string | null> {
  if (supplier?.brands?.length === 1) return supplier.brands[0];
  try {
    const master = await warehouse.lookupAdHocPutAwayPart(partNo);
    if (master?.brand) return master.brand;
  } catch { /* unknown part — the commit revalidates server-side */ }
  return supplier?.code ?? null;
}

// Add a parsed label to the batch. Canonical part_no / wcl_item_no ride in
// the decode itself — the backend resolves TE truncated MPNs against the
// parts master and NCC drawing codes via wcl_part_drawno, so parsed.itemId /
// parsed.wclItemNo are already the stored keys for those suppliers. Commit
// re-validates against the master regardless.
async function addParsedItem(result: OcrParseResult, rawScan?: string): Promise<boolean> {
  const added = await addItem({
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
  // First accepted item locks the batch's scan brand (first-product rule).
  if (added && !selectedBrand.value) {
    const brand = await resolveItemBrand(result.parsed.itemId ?? "", result.supplier);
    if (brand) selectedBrand.value = brand;
  }
  return added;
}

// Shared item-scan tail (gun + camera): backend decode, brand check, stage.
// Returns whether the item was accepted — callers own the beep.
async function acceptScanValue(rawValue: string): Promise<boolean> {
  // Parse as item label via the backend decode authority (POST /scan/decode)
  let result: OcrParseResult;
  try {
    result = await decodeLabel(warehouse, rawValue, decodeOptions());
  } catch (e) {
    // NCC drawno fallback (picking unified parity): the drawno_not_found
    // hard error becomes the actionable parts-name prompt — the scan is
    // handled (no scanner error-bubble/beep); other errors rethrow.
    if (!drawnoFallback.start(e, rawValue)) throw e;
    // Owner feedback 2026-12-14 (post PR #68): a toast vanishes mid
    // burst-scan — the prompt uses the same ScanBlockDialog look as every
    // other failed scan (picking unified parity, which already shows it
    // as a dialog). Unlike a failed scan the prompt does NOT pause intake:
    // the next scan (gun or camera) dismisses it and is routed to the
    // fallback learning (handleFallbackScan); 確認 just closes the dialog
    // and the fallback stays active (banner below) awaiting the scan.
    drawnoPrompt.value = {
      raw: rawValue.trim(),
      reason: t("adHocPutAway.drawnoFallbackPrompt", {
        drawingNo: drawnoFallback.fallback.value?.drawingNo ?? "",
      }),
    };
    return true;
  }
  if (!result.matched) {
    showToast(t("adHocPutAway.scanError"));
    return false;
  }
  if (await rejectWrongBrand(result)) {
    showToast(t("adHocPutAway.wrongBrand", { brand: selectedBrand.value }));
    return false;
  }
  return addParsedItem(result, rawValue);
}

// Parts-name scan while the NCC drawno fallback is active (gun + camera
// share it): learn the drawing-code association; on success replay the
// ORIGINAL failed label through the normal flow (brand gate included —
// the replayed NCC label decodes through the locked brand's template);
// on failure keep the fallback active and surface the server reason.
async function handleFallbackScan(rawValue: string): Promise<boolean> {
  // The prompt dialog (if open) is dismissed by this scan — whatever the
  // scanned value, it is the parts-name attempt (gun + camera paths).
  drawnoPrompt.value = null;
  const drawingNo = drawnoFallback.fallback.value?.drawingNo ?? "";
  try {
    const outcome = await drawnoFallback.scanPartName(rawValue);
    if (!outcome.ok || !outcome.replay) {
      scanBlock.value = {
        raw: rawValue.trim(),
        reason: t(`errors.${outcome.message ?? "part_not_found"}`),
      };
      return false;
    }
    showToast(t("adHocPutAway.drawnoLearned", { drawingNo }));
    return await handleHardwareScan(outcome.replay);
  } catch (e) {
    // Network/request failure: the fallback stays active, report like any
    // other failed request.
    scanBlock.value = { raw: rawValue.trim(), reason: errorMessage(e) };
    return false;
  }
}

// Hardware scan handler. useHardwareScanner owns the beep and drives it off
// the return value (audit 2026-11-03 #13) — no beeps in here; the old void
// return read as "success" to the composable even right after the error buzz.
async function handleHardwareScan(code: string): Promise<boolean> {
  // NCC drawno fallback active: the scan is the reel's parts-name barcode —
  // learn it, then replay the original label. Takes priority over shelf
  // mode and shelf codes; the symbology scope is widened while the mode is
  // on so the usually-Code128 name barcode can decode.
  if (drawnoFallback.active.value) return handleFallbackScan(code);
  const shelf = shelves.value.find((s) => s.code === code);
  // Shelf-scan mode (BUG-072): ONLY shelf codes are accepted — an item label
  // scanned here is rejected so the mode can't re-open the symbology hole.
  if (shelfScanMode.value) {
    if (shelf) {
      selectedShelf.value = code;
      shelfScanMode.value = false;
      showToast(t("adHocPutAway.shelfSelected", { shelf: code }));
      return true;
    }
    showToast(t("adHocPutAway.shelfModeRejected"));
    return false;
  }
  // Outside shelf mode a shelf code still works when the decoder can read it
  // (沒有指定 brand = unrestricted whitelist; camera/gun with an unrestricted
  // brand) — with a locked brand the whitelist keeps shelf symbologies off.
  if (shelf) {
    selectedShelf.value = code;
    showToast(t("adHocPutAway.shelfSelected", { shelf: code }));
    return true;
  }

  return acceptScanValue(code);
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
  // Symbology gate (BUG-072): the camera capture carries the ML Kit format,
  // so a wrong-symbology label (e.g. QR in a PDF417-only KOA batch) is
  // blocked before the decode round-trip. The gun path does not need this —
  // its whitelist keeps the unexpected symbologies disabled entirely.
  if (single && blockUnexpectedSymbology(mlKitFormatToSymbology(single.format), single.value)) {
    playScanError();
    return;
  }
  if (single) {
    // NCC drawno fallback active: the capture is the reel's parts-name
    // barcode — learn + replay; the brand-locked software symbology gate
    // must not block the usually-Code128 name barcode (BUG-072 parity).
    if (drawnoFallback.active.value) {
      if (await handleFallbackScan(single.value)) playScanSuccess();
      else playScanError();
      return;
    }
    if (await acceptScanValue(single.value)) playScanSuccess();
    else playScanError();
    return;
  }
  const result = parseAndIdentify(
    { text: capture.text, barcodes },
    []
  );

  if (!result.matched) {
    playScanError();
    showToast(t("adHocPutAway.scanError"));
    return;
  }
  // A wrong-brand or duplicate rejection is an error too — a success chime
  // after the reject toast was exactly the audit #13 bug on this page.
  if (await rejectWrongBrand(result)) {
    playScanError();
    showToast(t("adHocPutAway.wrongBrand", { brand: selectedBrand.value }));
    return;
  }
  const added = await addParsedItem(result);
  if (added) playScanSuccess();
  else playScanError();
}

function addItem(item: AdHocPutAwayItem, rawScan?: string): boolean {
  // Reject duplicate labels within the current batch: the reel identity
  // (part|LOT|SERIAL|qty, with the date code standing in as lot when the
  // brand decodes no lot code — see seenScanKeys above) blocks the same
  // physical label whatever raw string it scanned through; a different qty
  // is a different identity (owner decision 2026-12), never blocked.
  // Owner rule (2026-12-13): the raw/serial fallback keys apply ONLY when
  // the label decoded a serial — serial-less labels (OKAYA) share byte-
  // identical raws across different reels; the backend remaining-qty cap
  // is the protection. Returns whether the item was added — the caller owns
  // the beep.
  const identity = buildReelIdentity({
    partNo: item.partNo,
    lotCode: item.lotCode,
    dateCode: item.dateCode,
    serialNo: item.serialNo,
    qty: item.qty,
  });
  const trimmed = rawScan?.trim();
  // Serial-only fallback (no raw, no lot/date → no reel identity) is scoped
  // to the label's part + lot (cnSerialGuardKey — owner 2026-12-18: KOA
  // reel serials repeat across parts/lots of one delivery; an empty lot
  // collapses to an empty segment, the guard is never skipped).
  const key = identity
    ? `id:${identity}`
    : item.serialNo && trimmed
      ? `raw:${trimmed}`
      : item.serialNo
        ? `serial:${cnSerialGuardKey(item, item.lotCode, item.serialNo)}`
        : undefined;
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
  // Date code: posted verbatim in the label format — scanned label codes
  // already ARE label format, and a scanned label with no date (e.g. KOA QR
  // without a date segment) keeps NULL (label facts win; BUG fix 2026-12-09:
  // the old today-default here wrongly stamped scanned items). The commit
  // endpoint canonicalizes server-side at the lot boundary (spec 2026-10-22).
  // No path defaults an empty code to today (owner decision 2026-12-09:
  // manual entry posts payload.dateCode || null directly).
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
  if (removed) {
    itemDateCodeDrafts.value.delete(removed);
    itemDateCodeErrors.value.delete(removed);
  }
  // Last item gone → the batch is empty again; the next first product
  // re-picks the scan brand.
  if (!items.value.length) selectedBrand.value = "";
}

function applyBatch() {
  const rawDate = batchDateCode.value.trim();
  if (!rawDate && !batchLotCode.value) return;
  // YYYYMMDD quick entry (same conversion as the dialog / ManualEntryModal):
  // a real 8-digit date converts to the flow's label format, an impossible
  // 8-digit date rejects the whole batch application with an inline error
  // (never applied silently), and a 4-digit week code passes verbatim. The
  // commit endpoint canonicalizes server-side at the lot boundary.
  let dateCode: string | null = null;
  if (rawDate) {
    const result = resolveBatchDateCode(rawDate, dateCodeFormat.value);
    if (!result.ok) {
      batchDateError.value = true;
      return;
    }
    dateCode = result.code;
  }
  for (const item of items.value) {
    if (dateCode) {
      item.dateCode = dateCode;
      itemDateCodeDrafts.value.delete(item);
      itemDateCodeErrors.value.delete(item);
    }
    if (batchLotCode.value) item.lotCode = batchLotCode.value;
  }
  batchDateCode.value = "";
  batchLotCode.value = "";
  batchDateError.value = false;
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

  // Date-code gate (owner 2026-12-31): EVERY item must carry a date code
  // before the batch commits — scanned labels without a date segment and
  // manual entries left blank are collected into the supplement dialog;
  // confirm stamps the codes and retries. Runs before the brand
  // required-fields gate (which only covers configured brands).
  const missingDate = itemsMissingDateCode(items.value);
  if (missingDate.length > 0) {
    missingDateCodeItems.value = missingDate;
    return;
  }

  // Brand required-fields pre-gate (spec 2026-12-17-brand-required-fields):
  // the locked batch brand's required fields — any item with an empty
  // effective value parks the commit in the supplement dialog; confirm
  // stamps the values onto the lacking items and retries.
  let required: string[] = [];
  try {
    required = requiredFieldsForBrands(await getCachedSupplierQrTemplates(warehouse), [selectedBrand.value]);
  } catch {
    required = []; // cache read failed — the server gate is the safety net
  }
  if (required.length > 0) {
    const missing = new Set<string>();
    for (const item of items.value) {
      for (const f of missingRequiredFields(required, item)) missing.add(f);
    }
    if (missing.size > 0) {
      adhocMissingFields.value = [...missing];
      return;
    }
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
    itemDateCodeDrafts.value.clear();
    itemDateCodeErrors.value.clear();
    selectedShelf.value = "";
    selectedBrand.value = "";
    shelfScanMode.value = false;
  } catch (err) {
    // useErrorMessage translates snake_case server codes through errors.*
    // (structured 409 bodies carry {partNo, candidates} as i18n params).
    const msg = errorMessage(err);
    // Server-side required gate (spec 2026-12-17): the HTTP 409 body carries
    // the missing enum members — same dialog, then stamp + retry.
    const missing = missingFieldsFromError(err);
    if (missing.length > 0) {
      adhocMissingFields.value = missing;
      return;
    }
    showToast(t("adHocPutAway.commitError", { message: msg }));
  } finally {
    committing.value = false;
  }
}

const adhocMissingFields = ref<string[] | null>(null);

// Items parked for the missing-date-code supplement dialog (owner
// 2026-12-31) — the page pre-filter (itemsMissingDateCode) guarantees at
// least one entry while the ref is set.
const missingDateCodeItems = ref<AdHocPutAwayItem[] | null>(null);

async function onMissingDateCodeConfirm(entries: Array<{ item: AdHocPutAwayItem; code: string }>) {
  missingDateCodeItems.value = null;
  for (const { item, code } of entries) item.dateCode = code;
  await confirmCommit();
}

async function onAdhocMissingFieldsConfirm(values: { dateCode: string; coo: string; cow: string; lotCode: string }) {
  adhocMissingFields.value = null;
  for (const item of items.value) {
    if (!item.dateCode && values.dateCode) item.dateCode = values.dateCode;
    if (!item.lotCode && values.lotCode) item.lotCode = values.lotCode;
    if (!item.coo && values.coo) item.coo = values.coo;
    if (!item.cow && values.cow) item.cow = values.cow;
  }
  await confirmCommit();
}
</script>

<style scoped>
.section {
  margin-bottom: 1rem;
}

.scope-btn {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--text);
  font-size: 0.9375rem;
  cursor: pointer;
}

.scope-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.scope-btn__label {
  color: var(--muted);
  font-size: 0.8125rem;
}

.scope-btn__value {
  font-weight: 700;
  flex: 1;
  text-align: right;
}

.scope-btn__value--any {
  color: var(--muted);
  font-weight: 500;
}

.scope-btn__lock {
  font-size: 0.875rem;
}

.scope-btn--shelf-mode {
  border-color: var(--primary);
  background: var(--primary);
}

.scope-btn--shelf-mode .scope-btn__label,
.scope-btn--shelf-mode .scope-btn__value {
  color: white;
}

.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}

.modal {
  background: var(--surface);
  border-radius: 1rem;
  padding: 1rem;
  width: 100%;
  max-width: 22rem;
  max-height: 70vh;
  overflow-y: auto;
  display: grid;
  gap: 0.5rem;
}

.modal__title {
  margin: 0 0 0.25rem;
  font-size: 1rem;
}

.modal__option {
  padding: 0.625rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: var(--surface);
  color: var(--text);
  font-size: 0.9375rem;
  text-align: left;
  cursor: pointer;
}

.modal__option--active {
  border-color: var(--primary);
  font-weight: 700;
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

.drawno-fallback-banner {
  background: #fef3c7;
  color: #92400e;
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

.batch-date-error {
  margin-top: 0.25rem;
  font-size: 0.8125rem;
  color: var(--danger, #dc2626);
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

.item-datecode {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
}

.item-datecode__error {
  font-size: 0.75rem;
  color: var(--danger, #dc2626);
  white-space: nowrap;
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
