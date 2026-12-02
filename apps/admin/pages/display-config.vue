<script setup lang="ts">
import type { FlowConfigState } from "~/utils/flowApi";
import { formatDateCodeDisplay } from "~/utils/dateCodeDisplay";
import { formatReceivingOrderName } from "~/utils/receivingOrderName";
import { toBrandDateCode, BRAND_DATE_CODE_FORMATS, type BrandDateCodeFormat } from "~/utils/dateCode";

// Display template editors (specs
// docs/superpowers/specs/2026-09-17-date-code-display-template-design.md and
// docs/superpowers/specs/2026-09-21-receiving-order-name-template-design.md):
// - dateCodeDisplayTemplate — how lot date code / lot code / COO / COW render
//   in the receiving and picking detail screens.
// - receivingOrderNameTemplate — how the receiving order NAME renders on the
//   PDA and in the admin receiving list/detail (backend-computed displayName).
// The PDA view editor (pdaViewConfig) lives on the dedicated
// pages/pda-view-config.vue page. Saves through the same /admin/flow-config
// endpoint; the backend PUT stores the raw body as the whole row, so we merge
// our keys over the stored JSON (which preserves the stored pdaViewConfig).

const flow = useFlowApi();
const { t } = useI18n();

const PLACEHOLDERS = ["date_code", "lot_code", "coo", "cow", "coo_short", "cow_short"] as const;
const RO_PLACEHOLDERS = [
  "batch_no",
  "invoice_no",
  "invoice_no_first",
  "supplier_code",
  "supplier_name",
  "delivery_date",
  "date_code",
] as const;

// Preview samples: a full lot and one with no COO/COW (shows the empty-
// placeholder behavior — no dangling separator).
const SAMPLE_FULL = { dateCode: "3626", lotCode: "L01", coo: "cn", cow: "tw" };
const SAMPLE_PARTIAL = { dateCode: "3626", lotCode: "L01", coo: null, cow: null };
// Sample country_list.short_code lookup for the [coo_short]/[cow_short] preview.
const SAMPLE_SHORT_CODES = { CN: "C", TW: "T" };

// Preview samples for the receiving order name: a full order and one with no
// invoice (shows the batch-no fallback when the render would be empty).
const RO_SAMPLE_FULL = {
  batchNo: "BATCH-20260921-01",
  invoiceNo: "INV-100234, INV-100235",
  supplierCode: "SUP",
  supplierName: "Supplier Ltd",
  deliveryDate: "2026-09-21",
  dateCode: "3626",
};
const RO_SAMPLE_NO_INVOICE = {
  batchNo: "BATCH-20260921-01",
  invoiceNo: null,
  supplierCode: null,
  supplierName: null,
  deliveryDate: null,
  dateCode: null,
};

const state = ref<FlowConfigState | null>(null);
const templateText = ref("");
const templateInput = ref<HTMLInputElement | null>(null);
const roTemplateText = ref("");
const roTemplateInput = ref<HTMLInputElement | null>(null);
// Per-brand date-code display overrides (spec 2026-11-24): editable rows of
// brand → format, rendered live against a sample canonical week code.
const brandRows = ref<{ brand: string; format: BrandDateCodeFormat }[]>([]);
const newBrand = ref("");
const newBrandFormat = ref<BrandDateCodeFormat>("yymm");
const BRAND_FORMAT_OPTIONS = BRAND_DATE_CODE_FORMATS;
const BRAND_PREVIEW_CODE = "2646";
const loading = ref(true);
const saving = ref(false);
const error = ref("");
const saved = ref(false);

const previewFull = computed(() => formatDateCodeDisplay(SAMPLE_FULL, templateText.value, SAMPLE_SHORT_CODES) || "—");
const previewPartial = computed(() => formatDateCodeDisplay(SAMPLE_PARTIAL, templateText.value, SAMPLE_SHORT_CODES) || "—");
const roPreviewFull = computed(() => formatReceivingOrderName(RO_SAMPLE_FULL, roTemplateText.value) || "—");
const roPreviewFallback = computed(() => formatReceivingOrderName(RO_SAMPLE_NO_INVOICE, roTemplateText.value) || "—");

// Live per-brand preview: the sample canonical week code in each row's format.
function brandPreview(format: BrandDateCodeFormat): string {
  return toBrandDateCode(BRAND_PREVIEW_CODE, format, {
    convention: state.value?.config.dateCodeWeekConvention ?? "iso",
  }) ?? "—";
}

async function load() {
  loading.value = true;
  error.value = "";
  try {
    state.value = await flow.getFlowConfig();
    templateText.value = state.value.config.dateCodeDisplayTemplate ?? "[date_code][coo]";
    roTemplateText.value = state.value.config.receivingOrderNameTemplate ?? "[batch_no]";
    brandRows.value = Object.entries(state.value.config.dateCodeBrandFormats ?? {}).map(([brand, format]) => ({
      brand,
      format,
    }));
  } catch (e: any) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}

function insertPlaceholder(name: (typeof PLACEHOLDERS)[number] | (typeof RO_PLACEHOLDERS)[number], target: "lot" | "order") {
  const token = `[${name}]`;
  const textRef = target === "lot" ? templateText : roTemplateText;
  const el = target === "lot" ? templateInput.value : roTemplateInput.value;
  if (!el) {
    textRef.value += token;
    return;
  }
  const start = el.selectionStart ?? textRef.value.length;
  const end = el.selectionEnd ?? start;
  textRef.value = textRef.value.slice(0, start) + token + textRef.value.slice(end);
  nextTick(() => {
    el.focus();
    el.setSelectionRange(start + token.length, start + token.length);
  });
}

function addBrandRow() {
  const brand = newBrand.value.trim();
  if (!brand) return;
  const existing = brandRows.value.find((r) => r.brand.toUpperCase() === brand.toUpperCase());
  if (existing) {
    existing.format = newBrandFormat.value;
  } else {
    brandRows.value.push({ brand, format: newBrandFormat.value });
  }
  brandRows.value.sort((a, b) => a.brand.localeCompare(b.brand));
  newBrand.value = "";
}

async function save() {
  if (templateText.value.trim() === "" || roTemplateText.value.trim() === "") {
    error.value = t("admin.pages.displayConfig.templateInvalid");
    return;
  }
  saving.value = true;
  error.value = "";
  saved.value = false;
  try {
    // Re-merge the rows (last wins per brand, case-insensitive) into the
    // config object the backend validates against.
    const brandFormats: Record<string, BrandDateCodeFormat> = {};
    for (const row of brandRows.value) {
      if (row.brand.trim() === "") continue;
      brandFormats[row.brand.trim()] = row.format;
    }
    state.value = await flow.saveFlowConfig({
      ...(state.value?.stored ?? {}),
      dateCodeDisplayTemplate: templateText.value,
      receivingOrderNameTemplate: roTemplateText.value,
      dateCodeBrandFormats: brandFormats,
    });
    saved.value = true;
  } catch (e: any) {
    error.value = e.message;
  } finally {
    saving.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div>
    <div class="page-head">
      <h1>{{ $t("admin.pages.displayConfig.title") }}</h1>
    </div>

    <p v-if="loading">{{ $t("admin.common.loading") }}</p>
    <template v-else-if="state">
      <div v-if="state.envOverride" class="warn-banner">
        {{ $t("admin.pages.displayConfig.envOverrideWarning") }}
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.displayConfig.templateSection") }}</h2>
        <div class="form-row">
          <label for="dc-template">{{ $t("admin.pages.displayConfig.template") }}</label>
          <input id="dc-template" ref="templateInput" v-model="templateText" type="text" class="template-input" />
        </div>
        <div class="chip-row">
          <button
            v-for="p in PLACEHOLDERS"
            :key="p"
            type="button"
            class="btn chip"
            :title="$t(`admin.pages.displayConfig.placeholderLabels.${p}`)"
            @click="insertPlaceholder(p, 'lot')"
          >
            [{{ p }}]
          </button>
        </div>
        <p class="hint-text">{{ $t("admin.pages.displayConfig.templateHint") }}</p>

        <h2>{{ $t("admin.pages.displayConfig.previewSection") }}</h2>
        <div class="preview-row">
          <span class="preview-label">{{ $t("admin.pages.displayConfig.previewFull") }}</span>
          <code class="preview-value">{{ previewFull }}</code>
        </div>
        <div class="preview-row">
          <span class="preview-label">{{ $t("admin.pages.displayConfig.previewNoCoo") }}</span>
          <code class="preview-value">{{ previewPartial }}</code>
        </div>
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.displayConfig.roTemplateSection") }}</h2>
        <div class="form-row">
          <label for="ro-template">{{ $t("admin.pages.displayConfig.roTemplate") }}</label>
          <input id="ro-template" ref="roTemplateInput" v-model="roTemplateText" type="text" class="template-input" />
        </div>
        <div class="chip-row">
          <button
            v-for="p in RO_PLACEHOLDERS"
            :key="p"
            type="button"
            class="btn chip"
            :title="$t(`admin.pages.displayConfig.roPlaceholderLabels.${p}`)"
            @click="insertPlaceholder(p, 'order')"
          >
            [{{ p }}]
          </button>
        </div>
        <p class="hint-text">{{ $t("admin.pages.displayConfig.roTemplateHint") }}</p>

        <h2>{{ $t("admin.pages.displayConfig.previewSection") }}</h2>
        <div class="preview-row">
          <span class="preview-label">{{ $t("admin.pages.displayConfig.roPreviewFull") }}</span>
          <code class="preview-value">{{ roPreviewFull }}</code>
        </div>
        <div class="preview-row">
          <span class="preview-label">{{ $t("admin.pages.displayConfig.roPreviewFallback") }}</span>
          <code class="preview-value">{{ roPreviewFallback }}</code>
        </div>
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.displayConfig.brandFormatsSection") }}</h2>
        <p class="hint-text">{{ $t("admin.pages.displayConfig.brandFormatsHint") }}</p>
        <div v-for="row in brandRows" :key="row.brand" class="brand-row">
          <code class="brand-name">{{ row.brand }}</code>
          <select v-model="row.format" class="format-select">
            <option v-for="f in BRAND_FORMAT_OPTIONS" :key="f" :value="f">{{ f }}</option>
          </select>
          <span class="preview-label--inline">{{ $t("admin.pages.displayConfig.brandFormatsPreview") }}</span>
          <code class="preview-value">{{ brandPreview(row.format) }}</code>
          <button type="button" class="btn" @click="brandRows = brandRows.filter((r) => r !== row)">
            {{ $t("admin.pages.displayConfig.brandFormatsRemove") }}
          </button>
        </div>
        <div class="brand-row brand-row--add">
          <input
            v-model="newBrand"
            type="text"
            class="brand-input"
            :placeholder="$t('admin.pages.displayConfig.brandFormatsBrandPlaceholder')"
            @keyup.enter="addBrandRow"
          />
          <select v-model="newBrandFormat" class="format-select">
            <option v-for="f in BRAND_FORMAT_OPTIONS" :key="f" :value="f">{{ f }}</option>
          </select>
          <button type="button" class="btn" :disabled="newBrand.trim() === ''" @click="addBrandRow">
            {{ $t("admin.pages.displayConfig.brandFormatsAdd") }}
          </button>
        </div>
      </div>

      <div class="actions-row">
        <button class="btn btn-primary" :disabled="saving" @click="save">
          {{ saving ? $t("admin.common.saving") : $t("admin.common.save") }}
        </button>
        <span v-if="saved" class="ok-text">{{ $t("admin.pages.displayConfig.saved") }}</span>
        <span v-if="error" class="error-text">{{ error }}</span>
      </div>
    </template>
    <p v-else class="error-text">{{ error }}</p>
  </div>
</template>

<style scoped>
.form-card {
  margin-bottom: 1rem;
}

.form-card h2 {
  margin: 0 0 0.75rem;
  font-size: 1rem;
}

.form-card h2 + .preview-row,
.form-row + .chip-row {
  margin-top: 0.5rem;
}

.form-card h2:not(:first-child) {
  margin-top: 1.25rem;
}

.form-row {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  margin-bottom: 0.25rem;
}

.form-row label {
  min-width: 10rem;
}

.template-input {
  width: 24rem;
  font-family: ui-monospace, monospace;
}

.chip-row {
  display: flex;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.chip {
  font-family: ui-monospace, monospace;
  font-size: 0.8125rem;
  padding: 0.25rem 0.625rem;
}

.preview-row {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.25rem 0;
}

.preview-label {
  min-width: 14rem;
  font-size: 0.875rem;
}

.preview-value {
  padding: 0.125rem 0.5rem;
  background: #f2f5f8;
  border-radius: 0.25rem;
}

.hint-text {
  margin: 0.5rem 0 0;
  font-size: 0.85rem;
  color: var(--muted, #666);
}

.warn-banner {
  background: #fff8e1;
  border: 1px solid #f0c36d;
  border-radius: 0.375rem;
  padding: 0.75rem 1rem;
  margin-bottom: 1rem;
}

.brand-row {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.25rem 0;
}

.brand-name {
  min-width: 8rem;
  padding: 0.125rem 0.5rem;
  background: #f2f5f8;
  border-radius: 0.25rem;
}

.brand-input {
  min-width: 8rem;
}

.format-select {
  width: 7rem;
}

.preview-label--inline {
  font-size: 0.85rem;
  color: var(--muted, #666);
}

.actions-row {
  display: flex;
  align-items: center;
  gap: 1rem;
}

.ok-text {
  color: var(--ok, #2e7d32);
}

.error-text {
  color: var(--danger, #c62828);
}
</style>
