<script setup lang="ts">
import type { AdminColumnDef } from "~/composables/useAdminTable";
import { isCnQtyValid, type CnReceivingDraft, type CnReceivingDraftItem } from "~/utils/cnReceivingExcel";

/**
 * One locally decoded Excel receiving sheet with inline verify/edit: a
 * confirmation (收貨確認, spec
 * docs/superpowers/specs/2026-11-08-receiving-cn-excel-local-upload-design.md)
 * or a truck manifest (車單, spec
 * docs/superpowers/specs/2026-11-17-receiving-cn-manifest-single-order-design.md).
 * Lifted from the retired upload wizard (f9eab952^) step 2; the draft object
 * is mutated in place (the page keeps the array). Manifests differ: no brand
 * (the order number comes from the truck Ref :), no single 編號 (the invoice
 * numbers live on the rows), and no totals cross-check (the parse-time
 * fallback sum is self-referential once the admin edits a row).
 */
const props = defineProps<{ draft: CnReceivingDraft }>();
const emit = defineEmits<{ remove: [] }>();

const { t } = useI18n();

const isManifest = computed(() => props.draft.mode === "manifest");
// KOA packlist (spec 2026-11-24): rows carry their Packlist group like the
// manifest's INVOICE NO, but the order number is branded — the brand field
// stays editable (as on TE sheets).
const isGrouped = computed(() => props.draft.mode !== undefined);

const columnDefs = computed<AdminColumnDef<CnReceivingDraftItem>[]>(() => [
  { key: "index", label: t("admin.pages.receivingCn.fields.index"), size: 56 },
  // Grouped sheets: the INVOICE NO / Packlist grouping column — the order
  // carries one invoice row per distinct value (editable: a mis-grouped row
  // can be re-assigned).
  ...(isGrouped.value ? [{ key: "invoiceNo", label: t("admin.pages.receivingCn.fields.invoiceNo"), size: 120 } as AdminColumnDef<CnReceivingDraftItem>] : []),
  { key: "orderNo", label: t("admin.pages.receivingCn.fields.orderNo"), size: 130 },
  { key: "ctnNo", label: t("admin.pages.receivingCn.fields.ctnNo"), size: 90 },
  { key: "cartonNo", label: t("admin.pages.receivingCn.fields.cartonNo"), size: 80 },
  { key: "partNo", label: t("admin.pages.receivingCn.fields.partNo"), size: 220 },
  // Parts-master WCL 料號. The truck manifest's OURP/NO. and the KOA packlist's
  // Cus Item arrive here; picking a suggestion syncs BOTH keys from the master
  // row — part_no and wcl_item_no are both non-unique in parts, so the pair only
  // resolves server-side when both point at the same master row.
  { key: "wclItemNo", label: t("admin.pages.receivingCn.fields.wclItemNo"), size: 160 },
  { key: "dateCode", label: t("admin.pages.receivingCn.fields.dateCode"), size: 90 },
  { key: "qty", label: t("admin.pages.receivingCn.fields.qty"), size: 90 },
  { key: "weight", label: t("admin.pages.receivingCn.fields.weight"), size: 90 },
  { key: "office", label: t("admin.pages.receivingCn.fields.office"), size: 100 },
  { key: "poNo", label: t("admin.pages.receivingCn.fields.poNo"), size: 120 },
  { key: "remark", label: t("admin.pages.receivingCn.fields.remark"), size: 140 },
  { key: "actions", label: t("admin.common.actions"), size: 120 },
]);

let nextUid = 1;

const { table, resetColumnState } = useAdminTable<CnReceivingDraftItem>({
  // Shared column state across the per-file instances on one page.
  tableId: "receiving-cn-new-items",
  columns: columnDefs,
  rows: toRef(props.draft, "items"),
  getRowId: (r) => String(r.uid),
  // One section holds the whole sheet — the wizard has no pager.
  defaultPageSize: 500,
});

function removeItem(row: CnReceivingDraftItem) {
  props.draft.items = props.draft.items.filter((i) => i.uid !== row.uid);
}

function nextIndex(): number {
  return props.draft.items.reduce((max, i) => Math.max(max, i.index), 0) + 1;
}

function addItem() {
  props.draft.items.push({
    uid: -nextUid--,
    index: nextIndex(),
    orderNo: "",
    ctnNo: "",
    cartonNo: "",
    partNo: "",
    wclItemNo: "",
    dateCode: "",
    qty: "",
    weight: "",
    office: "",
    poNo: "",
    remark: "",
    // Grouped rows must land in an invoice group — start blank and let the
    // gate flag it until the admin fills it (TE sheets ignore the field).
    ...(isGrouped.value ? { invoiceNo: "" } : {}),
  });
}

function num(value: string): number {
  const n = Number(value.trim());
  return Number.isFinite(n) ? n : 0;
}

// Cross-check: Σ edited items vs the sheet's printed 合计 row (fallback: the
// Σ captured at parse time). Warning-level only — submit stays allowed. Merge
// -filled carton cells count once (same rule as the parse-time totals).
const itemTotals = computed(() => ({
  carton: props.draft.items.reduce((s, i) => s + (i.cartonMerged ? 0 : num(i.cartonNo)), 0),
  qty: props.draft.items.reduce((s, i) => s + num(i.qty), 0),
}));

const sheetTotals = computed(() => props.draft.sheetTotals ?? props.draft.totals);

// Grouped sheets skip the cross-check: with no printed 合计 row the fallback is
// the parse-time sum, which any intentional edit departs from — the banner
// could never clear. The per-row gate + server validation stay the guards.
const totalsMismatch = computed(() => {
  if (isGrouped.value) return false;
  const sheet = sheetTotals.value;
  return itemTotals.value.carton !== sheet.carton || itemTotals.value.qty !== sheet.qty;
});

const sheetTotalsLabel = computed(() => `${sheetTotals.value.carton} / ${sheetTotals.value.qty}`);

// Rows with no valid qty stay visible but are dropped from the payload on
// confirm (cnDraftToEntry filters them at submit time) — highlight them.
const invalidQtyCount = computed(() => props.draft.items.filter((i) => !isCnQtyValid(i.qty)).length);
</script>

<template>
  <div class="draft">
    <div class="draft-head">
      <div class="parse-summary">
        <div>
          <span class="dt">{{ $t("admin.pages.receivingCn.filename") }}:</span>
          {{ draft.filename }}
        </div>
        <div>
          <span class="dt">{{ $t("admin.pages.receivingCn.supplier") }}:</span>
          {{ draft.header.supplier || "—" }}
        </div>
        <div v-if="!isGrouped">
          <span class="dt">{{ $t("admin.pages.receivingCn.invoiceNo") }}:</span>
          {{ draft.header.invoiceNo || "—" }}
        </div>
        <div v-else>
          <span class="dt">{{ $t("admin.pages.receivingCn.fields.receiptNo") }}:</span>
          {{ draft.header.receiptNo || "—" }}
        </div>
        <div>
          <span class="dt">{{ $t("admin.pages.receivingCn.itemCount") }}:</span>
          {{ draft.items.length }}
        </div>
      </div>
      <button class="btn btn-small btn-danger" @click="emit('remove')">
        {{ $t("admin.common.delete") }}
      </button>
    </div>

    <fieldset class="header-form">
      <div v-if="!isManifest" class="form-row">
        <label :for="`cn-brand-${draft.uid}`">{{ $t("admin.pages.receivingCn.fields.brand") }}</label>
        <input :id="`cn-brand-${draft.uid}`" v-model="draft.brand" type="text" :placeholder="$t('admin.pages.receivingCn.brandAuto')" />
      </div>
      <div class="form-row">
        <label :for="`cn-receivedOffice-${draft.uid}`">{{ $t("admin.pages.receivingCn.fields.receivedOffice") }}</label>
        <input :id="`cn-receivedOffice-${draft.uid}`" v-model="draft.header.receivedOffice" type="text" />
      </div>
      <div class="form-row">
        <label :for="`cn-supplier-${draft.uid}`">{{ $t("admin.pages.receivingCn.fields.supplier") }}</label>
        <input :id="`cn-supplier-${draft.uid}`" v-model="draft.header.supplier" type="text" />
      </div>
      <div v-if="!isGrouped" class="form-row">
        <label :for="`cn-invoiceNo-${draft.uid}`">{{ $t("admin.pages.receivingCn.fields.invoiceNo") }}</label>
        <input :id="`cn-invoiceNo-${draft.uid}`" v-model="draft.header.invoiceNo" type="text" />
      </div>
      <div class="form-row">
        <label :for="`cn-receiptNo-${draft.uid}`">{{ $t("admin.pages.receivingCn.fields.receiptNo") }}</label>
        <input :id="`cn-receiptNo-${draft.uid}`" v-model="draft.header.receiptNo" type="text" />
      </div>
      <div class="form-row">
        <label :for="`cn-receivedDate-${draft.uid}`">{{ $t("admin.pages.receivingCn.fields.receivedDate") }}</label>
        <input :id="`cn-receivedDate-${draft.uid}`" v-model="draft.header.receivedDate" type="date" />
      </div>
    </fieldset>

    <div v-if="invalidQtyCount > 0" class="warning-banner">
      {{ $t("admin.pages.receivingCn.qtySkipHint", { count: invalidQtyCount }) }}
    </div>

    <div v-if="totalsMismatch" class="error-banner">
      {{
        $t("admin.pages.receivingCn.totalsMismatch", {
          carton: itemTotals.carton,
          qty: itemTotals.qty,
          sheet: sheetTotalsLabel,
        })
      }}
    </div>

    <div class="table-actions">
      <button class="btn" @click="addItem">{{ $t("admin.pages.receivingCn.addItem") }}</button>
    </div>

    <DataTable :table="table" :empty-text="$t('admin.pages.receivingCn.noItems')" :on-reset-columns="resetColumnState">
      <template #cell-index="{ row }">{{ row.index }}</template>
      <template v-if="isGrouped" #cell-invoiceNo="{ row }">
        <input v-model="row.invoiceNo" class="cell-input" type="text" />
      </template>
      <template #cell-orderNo="{ row }">
        <input v-model="row.orderNo" class="cell-input" type="text" />
      </template>
      <template #cell-ctnNo="{ row }">
        <input v-model="row.ctnNo" class="cell-input" type="text" />
      </template>
      <template #cell-cartonNo="{ row }">
        <input v-model="row.cartonNo" class="cell-input" type="text" />
      </template>
      <template #cell-partNo="{ row }">
        <!-- Derived/read-only once the row has a wcl_item_no — the wcl column
             is the editing surface and a pick syncs both keys. Rows without a
             wcl key (TE confirmation sheets carry none; unknown parts) keep
             the combobox as the manual-fix escape hatch. -->
        <span v-if="row.wclItemNo?.trim()">{{ row.partNo }}</span>
        <ReceivingCnPartNoSelect v-else v-model="row.partNo" @pick="(o) => (row.wclItemNo = o.wclItemNo)" />
      </template>
      <template #cell-wclItemNo="{ row }">
        <ReceivingCnPartNoSelect v-model="row.wclItemNo" @pick="(o) => (row.partNo = o.partNo)" />
      </template>
      <template #cell-dateCode="{ row }">
        <input v-model="row.dateCode" class="cell-input" type="number" inputmode="numeric" />
      </template>
      <template #cell-qty="{ row }">
        <input v-model="row.qty" class="cell-input" :class="{ 'qty-invalid': !isCnQtyValid(row.qty) }" type="number" inputmode="numeric" min="1" step="1" />
      </template>
      <template #cell-weight="{ row }">
        <input v-model="row.weight" class="cell-input" type="text" inputmode="decimal" />
      </template>
      <template #cell-office="{ row }">
        <input v-model="row.office" class="cell-input" type="text" />
      </template>
      <template #cell-poNo="{ row }">
        <input v-model="row.poNo" class="cell-input" type="text" />
      </template>
      <template #cell-remark="{ row }">
        <input v-model="row.remark" class="cell-input" type="text" />
      </template>
      <template #cell-actions="{ row }">
        <button class="btn btn-small btn-danger" @click="removeItem(row)">
          {{ $t("admin.common.delete") }}
        </button>
      </template>
    </DataTable>

    <div class="totals-row">
      <span class="dt">Σ {{ $t("admin.pages.receivingCn.fields.cartonNo") }}:</span> {{ itemTotals.carton }}
      · <span class="dt">Σ {{ $t("admin.pages.receivingCn.fields.qty") }}:</span> {{ itemTotals.qty }}
      · <span class="dt">{{ $t("admin.pages.receivingCn.sheetTotals") }}:</span> {{ sheetTotalsLabel }}
    </div>
  </div>
</template>

<style scoped>
.draft {
  display: grid;
  gap: 0.75rem;
  justify-items: start;
  width: 100%;
}
.draft-head {
  display: flex;
  align-items: center;
  gap: 1rem;
  width: 100%;
}
.draft-head .parse-summary {
  flex: 1;
}
.parse-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 1rem;
  font-size: 0.875rem;
}
.parse-summary .dt,
.totals-row .dt {
  font-weight: 600;
}
.header-form {
  border: none;
  padding: 0;
  margin: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 0.5rem 1rem;
  width: 100%;
}
.form-row {
  display: grid;
  gap: 0.25rem;
}
.form-row label {
  font-size: 0.75rem;
  color: #52606d;
}
.table-actions {
  display: flex;
  gap: 0.5rem;
}
.cell-input {
  width: 100%;
  min-width: 0;
  padding: 0.25rem 0.375rem;
  border: 1px solid transparent;
  border-radius: 0.25rem;
  background: transparent;
  font-size: 0.8125rem;
  box-sizing: border-box;
}
.cell-input:hover {
  border-color: #b6c2cd;
}
.cell-input:focus {
  border-color: var(--brand-teal);
  background: #fff;
  outline: none;
}
.qty-invalid {
  background: #fdf3f2;
  border-color: #d64541;
}
.totals-row {
  font-size: 0.875rem;
}
.btn-danger {
  color: #fff;
}
</style>
