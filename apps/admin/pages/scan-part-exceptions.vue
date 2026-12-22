<script setup lang="ts">
import type { AdminColumnDef } from "~/composables/useAdminTable";

interface ScanPartExceptionRow {
  id: string;
  keyType: string;
  sourceKey: string;
  targetKey: string;
  brand: string | null;
  note: string | null;
  active: boolean;
  useCount: number;
  lastUsedDate: string | null;
  createdBy: string;
  createdDate: string;
  updatedBy: string | null;
}

interface PartMatchRow {
  id: string;
  brand: string;
  partNo: string;
  wclItemNo: string;
  description: string | null;
}

const { t } = useI18n();
const api = useApi();

const rows = ref<ScanPartExceptionRow[]>([]);
const total = ref(0);
const loading = ref(false);
const error = ref("");

// Server-side keyword search (source/target/note/brand) + active filter +
// use_count sort for the review pass; paging rides the shared Pager.
const search = ref("");
const activeFilter = ref<"" | "true" | "false">("");
const sort = ref<"created_date" | "use_count">("created_date");
const page = ref(1);
const pageSize = ref(20);

const columnDefs = computed<AdminColumnDef<ScanPartExceptionRow>[]>(() => [
  { key: "keyType", label: t("admin.pages.scanPartExceptions.keyType"), size: 100 },
  { key: "sourceKey", label: t("admin.pages.scanPartExceptions.sourceKey"), size: 220 },
  { key: "targetKey", label: t("admin.pages.scanPartExceptions.targetKey"), size: 220 },
  { key: "brand", label: t("admin.pages.scanPartExceptions.brand"), size: 110 },
  { key: "note", label: t("admin.pages.scanPartExceptions.note"), size: 220 },
  { key: "useCount", label: t("admin.pages.scanPartExceptions.useCount"), size: 100 },
  { key: "lastUsedDate", label: t("admin.pages.scanPartExceptions.lastUsedDate"), size: 160 },
  { key: "active", label: t("admin.pages.scanPartExceptions.active"), size: 90 },
  { key: "createdBy", label: t("admin.pages.scanPartExceptions.createdBy"), size: 130 },
  { key: "createdDate", label: t("admin.pages.scanPartExceptions.createdDate"), size: 160 },
]);

const { table, resetColumnState } = useAdminTable({
  tableId: "scan-part-exceptions",
  columns: columnDefs,
  rows: rows,
  getRowId: (r) => r.id,
  server: { total },
});

async function load() {
  loading.value = true;
  error.value = "";
  try {
    const params = new URLSearchParams();
    if (search.value.trim()) params.set("q", search.value.trim());
    if (activeFilter.value) params.set("active", activeFilter.value);
    params.set("sort", sort.value);
    params.set("page", String(page.value));
    params.set("pageSize", String(pageSize.value));
    const result = await api.get<{ rows: ScanPartExceptionRow[]; total: number }>(
      `/admin/scan-part-exceptions?${params.toString()}`
    );
    rows.value = result.rows;
    total.value = result.total;
  } catch (e: any) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}

// Debounced keyword search resets to page 1.
let searchTimer: ReturnType<typeof setTimeout> | null = null;
watch(search, () => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    page.value = 1;
    void load();
  }, 300);
});
watch([activeFilter, sort], () => {
  page.value = 1;
  void load();
});

const pagerPage = computed({
  get: () => page.value,
  set: (v: number) => {
    page.value = v;
    void load();
  },
});
const pagerPageSize = computed({
  get: () => pageSize.value,
  set: (v: number) => {
    pageSize.value = v;
    page.value = 1;
    void load();
  },
});

// --- New dialog -------------------------------------------------------------

const showNew = ref(false);
const newError = ref("");
const newSaving = ref(false);
const newForm = reactive({ keyType: "part_no", sourceKey: "", targetKey: "", brand: "", note: "" });
const newDlg = useOverlayDismiss(() => { showNew.value = false; });

// Parts picker: search the parts master by part_no / wcl_item_no, pick a row
// to backfill target_key (the master wcl_item_no) + brand.
const partQuery = ref("");
const partMatches = ref<PartMatchRow[]>([]);
const partSearching = ref(false);
const partPicked = ref<PartMatchRow | null>(null);
let partTimer: ReturnType<typeof setTimeout> | null = null;

watch(partQuery, () => {
  partPicked.value = null;
  if (partTimer) clearTimeout(partTimer);
  partTimer = setTimeout(searchParts, 300);
});

async function searchParts() {
  const q = partQuery.value.trim();
  partMatches.value = [];
  if (!q) return;
  partSearching.value = true;
  try {
    const result = await api.get<{ rows?: PartMatchRow[] } | PartMatchRow[]>(
      `/admin/parts?q=${encodeURIComponent(q)}&pageSize=15`
    );
    partMatches.value = Array.isArray(result) ? result : result.rows ?? [];
  } catch {
    // the picker stays empty; the admin can type the key by hand
  } finally {
    partSearching.value = false;
  }
}

function pickPart(row: PartMatchRow) {
  partPicked.value = row;
  newForm.targetKey = row.wclItemNo;
  newForm.brand = row.brand;
}

function openNew() {
  Object.assign(newForm, { keyType: "part_no", sourceKey: "", targetKey: "", brand: "", note: "" });
  partQuery.value = "";
  partMatches.value = [];
  partPicked.value = null;
  newError.value = "";
  showNew.value = true;
}

async function createException() {
  newError.value = "";
  if (!newForm.sourceKey.trim() || !newForm.targetKey.trim()) {
    newError.value = t("admin.pages.scanPartExceptions.errors.required");
    return;
  }
  newSaving.value = true;
  try {
    await api.post("/admin/scan-part-exceptions", {
      keyType: newForm.keyType,
      sourceKey: newForm.sourceKey.trim(),
      targetKey: newForm.targetKey.trim(),
      brand: newForm.brand.trim() || null,
      note: newForm.note.trim() || null,
    });
    showNew.value = false;
    await load();
  } catch (e: any) {
    newError.value = translateError(e);
  } finally {
    newSaving.value = false;
  }
}

// --- Edit dialog ------------------------------------------------------------

const editing = ref<ScanPartExceptionRow | null>(null);
const editForm = reactive({ targetKey: "", brand: "", note: "" });
const editError = ref("");
const editSaving = ref(false);
const editDlg = useOverlayDismiss(() => { editing.value = null; });

function openEdit(row: ScanPartExceptionRow) {
  editing.value = row;
  editForm.targetKey = row.targetKey;
  editForm.brand = row.brand ?? "";
  editForm.note = row.note ?? "";
  editError.value = "";
}

async function saveEdit() {
  if (!editing.value) return;
  editError.value = "";
  editSaving.value = true;
  try {
    await api.patch(`/admin/scan-part-exceptions/${editing.value.id}`, {
      targetKey: editForm.targetKey.trim() || null,
      brand: editForm.brand.trim() || null,
      note: editForm.note.trim() || null,
    });
    editing.value = null;
    await load();
  } catch (e: any) {
    editError.value = translateError(e);
  } finally {
    editSaving.value = false;
  }
}

// Soft-off toggle (never a physical delete — retired rows stay for review).
async function toggleActive(row: ScanPartExceptionRow) {
  error.value = "";
  try {
    await api.patch(`/admin/scan-part-exceptions/${row.id}`, { active: !row.active });
    await load();
  } catch (e: any) {
    error.value = e.message;
  }
}

/** Backend error messages → localized form hints (unknown = pass through). */
function translateError(e: any): string {
  const msg = String(e?.message ?? e);
  if (msg.includes("target_part_not_found")) return t("admin.pages.scanPartExceptions.errors.targetNotFound");
  if (msg.includes("source_key_conflict")) return t("admin.pages.scanPartExceptions.errors.sourceConflict");
  return msg;
}

function fmtDate(v: string | null): string {
  if (!v) return "—";
  return new Date(v).toLocaleString();
}

onMounted(load);
</script>

<template>
  <div class="list-fill-page">
    <div class="page-head">
      <h1>{{ $t("admin.pages.scanPartExceptions.title") }}</h1>
      <div class="head-actions">
        <button class="btn" :disabled="loading" @click="load">{{ $t("admin.common.refresh") }}</button>
        <button class="btn btn-primary" @click="openNew">{{ $t("admin.common.new") }}</button>
      </div>
    </div>

    <p class="muted">{{ $t("admin.pages.scanPartExceptions.explainer") }}</p>

    <div class="filter-bar">
      <input
        v-model="search"
        type="search"
        class="search-input"
        :placeholder="$t('admin.pages.scanPartExceptions.filterPlaceholder')"
      />
      <SearchableSelect
        class="filter-select"
        v-model="activeFilter"
        :options="[
          { value: '', label: $t('admin.pages.scanPartExceptions.allStates') },
          { value: 'true', label: $t('admin.pages.scanPartExceptions.active') },
          { value: 'false', label: $t('admin.pages.scanPartExceptions.inactive') },
        ]"
        all-label=""
        :aria-label="$t('admin.pages.scanPartExceptions.active')"
        :multiple="false"
        :show-all="true"
      />
      <button
        class="btn"
        :class="{ 'btn-primary': sort === 'use_count' }"
        @click="sort = sort === 'use_count' ? 'created_date' : 'use_count'"
      >
        {{ $t("admin.pages.scanPartExceptions.sortByUseCount") }}
      </button>
    </div>

    <div v-if="error" class="error-banner">{{ error }}</div>

    <DataTable
      fill
      :loading="loading"
      :table="table"
      :empty-text="$t('admin.pages.scanPartExceptions.none')"
      :on-reset-columns="resetColumnState"
    >
      <template #cell-brand="{ row }">{{ row.brand ?? "—" }}</template>
      <template #cell-note="{ row }">{{ row.note ?? "—" }}</template>
      <template #cell-useCount="{ row }">{{ row.useCount }}</template>
      <template #cell-lastUsedDate="{ row }">{{ fmtDate(row.lastUsedDate) }}</template>
      <template #cell-active="{ row }">
        <span :class="row.active ? 'state-active' : 'state-inactive'">
          {{ row.active ? $t("admin.pages.scanPartExceptions.active") : $t("admin.pages.scanPartExceptions.inactive") }}
        </span>
      </template>
      <template #cell-createdDate="{ row }">{{ fmtDate(row.createdDate) }}</template>
      <template #cell-keyType="{ row }">
        <code class="key-type">{{ row.keyType }}</code>
      </template>
      <template #actions="{ row }">
        <button class="btn-link" @click="openEdit(row)">{{ $t("admin.common.edit") }}</button>
        <button class="btn-link" @click="toggleActive(row)">
          {{ row.active ? $t("admin.pages.scanPartExceptions.deactivate") : $t("admin.pages.scanPartExceptions.reactivate") }}
        </button>
      </template>
      <template #footer>
        <Pager v-model:page="pagerPage" v-model:page-size="pagerPageSize" :total="total" />
      </template>
    </DataTable>

    <div v-if="showNew" class="overlay" @mousedown="newDlg.onMousedown" @click="newDlg.onClick">
      <div class="dialog">
        <button type="button" class="dialog-close" @click="showNew = false" aria-label="Close">&times;</button>
        <h2>{{ $t("admin.pages.scanPartExceptions.newTitle") }}</h2>
        <div v-if="newError" class="error-banner">{{ newError }}</div>
        <form @submit.prevent="createException">
          <div class="form-row">
            <label for="spe-keytype">{{ $t("admin.pages.scanPartExceptions.keyType") }} <span class="req">*</span></label>
            <select id="spe-keytype" v-model="newForm.keyType">
              <option value="part_no">part_no</option>
              <option value="wcl_item_no">wcl_item_no</option>
            </select>
          </div>
          <div class="form-row">
            <label for="spe-source">{{ $t("admin.pages.scanPartExceptions.sourceKey") }} <span class="req">*</span></label>
            <input id="spe-source" v-model="newForm.sourceKey" type="text" required />
            <div class="hint">{{ $t("admin.pages.scanPartExceptions.sourceKeyHint") }}</div>
          </div>
          <div class="form-row">
            <label for="spe-part-query">{{ $t("admin.pages.scanPartExceptions.partsPicker") }}</label>
            <input id="spe-part-query" v-model="partQuery" type="search" :placeholder="$t('admin.pages.scanPartExceptions.partsPickerPlaceholder')" />
            <div v-if="partSearching" class="hint">{{ $t("admin.common.loading") }}</div>
            <div v-else-if="partMatches.length" class="part-matches">
              <button
                v-for="p in partMatches"
                :key="p.id"
                type="button"
                class="part-match"
                :class="{ picked: partPicked?.id === p.id }"
                @click="pickPart(p)"
              >
                <span class="part-match-wcl">{{ p.wclItemNo }}</span>
                <span class="part-match-desc">{{ p.partNo }}<template v-if="p.description"> — {{ p.description }}</template> [{{ p.brand }}]</span>
              </button>
            </div>
          </div>
          <div class="form-row">
            <label for="spe-target">{{ $t("admin.pages.scanPartExceptions.targetKey") }} <span class="req">*</span></label>
            <input id="spe-target" v-model="newForm.targetKey" type="text" required />
            <div class="hint">{{ $t("admin.pages.scanPartExceptions.targetKeyHint") }}</div>
          </div>
          <div class="form-row">
            <label for="spe-brand">{{ $t("admin.pages.scanPartExceptions.brand") }}</label>
            <input id="spe-brand" v-model="newForm.brand" type="text" />
          </div>
          <div class="form-row">
            <label for="spe-note">{{ $t("admin.pages.scanPartExceptions.note") }}</label>
            <input id="spe-note" v-model="newForm.note" type="text" />
          </div>
          <div class="dialog-actions">
            <button type="button" class="btn" @click="showNew = false">{{ $t("admin.common.cancel") }}</button>
            <button type="submit" class="btn btn-primary" :disabled="newSaving">
              {{ newSaving ? $t("admin.common.saving") : $t("admin.common.create") }}
            </button>
          </div>
        </form>
      </div>
    </div>

    <div v-if="editing" class="overlay" @mousedown="editDlg.onMousedown" @click="editDlg.onClick">
      <div class="dialog">
        <button type="button" class="dialog-close" @click="editing = null" aria-label="Close">&times;</button>
        <h2>{{ $t("admin.pages.scanPartExceptions.editTitle", { key: editing.sourceKey }) }}</h2>
        <div v-if="editError" class="error-banner">{{ editError }}</div>
        <form @submit.prevent="saveEdit">
          <div class="form-row">
            <label>{{ $t("admin.pages.scanPartExceptions.sourceKey") }}</label>
            <input type="text" :value="editing.sourceKey" disabled />
          </div>
          <div class="form-row">
            <label for="ese-target">{{ $t("admin.pages.scanPartExceptions.targetKey") }}</label>
            <input id="ese-target" v-model="editForm.targetKey" type="text" />
            <div class="hint">{{ $t("admin.pages.scanPartExceptions.targetKeyHint") }}</div>
          </div>
          <div class="form-row">
            <label for="ese-brand">{{ $t("admin.pages.scanPartExceptions.brand") }}</label>
            <input id="ese-brand" v-model="editForm.brand" type="text" />
          </div>
          <div class="form-row">
            <label for="ese-note">{{ $t("admin.pages.scanPartExceptions.note") }}</label>
            <input id="ese-note" v-model="editForm.note" type="text" />
          </div>
          <div class="dialog-actions">
            <button type="button" class="btn" @click="editing = null">{{ $t("admin.common.close") }}</button>
            <button type="submit" class="btn btn-primary" :disabled="editSaving">
              {{ editSaving ? $t("admin.common.saving") : $t("admin.common.save") }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>

<style scoped>
.filter-bar {
  display: flex;
  gap: 0.625rem;
  align-items: center;
  margin-bottom: 0.75rem;
}
.filter-bar .search-input {
  flex: 1;
  min-width: 0;
}
.filter-select {
  width: 11.25rem;
}
.key-type {
  font-size: 0.75rem;
}
.state-active {
  color: #166534;
  font-weight: 600;
}
.state-inactive {
  color: #9a3412;
  font-weight: 600;
}
.part-matches {
  max-height: 14rem;
  overflow-y: auto;
  border: 1px solid #d8e1ea;
  border-radius: 0.5rem;
  margin-top: 0.375rem;
}
.part-match {
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
  width: 100%;
  padding: 0.375rem 0.625rem;
  border: 0;
  border-bottom: 1px solid #eef2f6;
  background: #fff;
  cursor: pointer;
  text-align: left;
  font-size: 0.8125rem;
}
.part-match:last-child {
  border-bottom: 0;
}
.part-match:hover,
.part-match.picked {
  background: #f0fafa;
}
.part-match-wcl {
  font-weight: 600;
}
.part-match-desc {
  color: #64748b;
  font-size: 0.75rem;
}
</style>
