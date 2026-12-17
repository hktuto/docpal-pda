<script setup lang="ts">
// Label Mapping detail — row-by-row CRUD of one lookup table's content
// (owner 2026-12-08). Columns = one key input per declared keyField (the
// stored content key is the values joined with "|") plus the value area:
// multi-field mode (value_fields declared, owner 2026-12-18) renders one
// input per declared value field and stores a flat object per key; scalar
// mode keeps the single value input. The row logic lives in
// utils/labelMappingRows.ts (vitest-covered); saves go through
// PUT /admin/label-mapping/:name with the whole rebuilt content object
// (the server re-validates the shape).
interface MappingDetail {
  id: string;
  name: string;
  description: string | null;
  keyFields: string[] | null;
  valueFields: string[] | null;
  content: Record<string, string | number | Record<string, string | number>>;
  lastUpdateDate: string;
}

import {
  labelMappingContentOf,
  labelMappingRowsError,
  labelMappingStoredKeyOf,
  toLabelMappingEditRow,
  type LabelMappingEditRow,
} from "~/utils/labelMappingRows";

const { t } = useI18n();
const api = useApi();
const route = useRoute();

const name = computed(() => String(route.params.name ?? ""));
const loading = ref(true);
const loadError = ref("");
const mapping = ref<MappingDetail | null>(null);
const rows = ref<LabelMappingEditRow[]>([]);
const dirty = ref(false);
const saving = ref(false);
const saveError = ref("");
const saveDone = ref(false);

const keyFields = computed<string[]>(() => mapping.value?.keyFields ?? []);
const valueFields = computed<string[]>(() => mapping.value?.valueFields ?? []);
const multiField = computed(() => valueFields.value.length > 0);

function toEditRow(storedKey: string, value: MappingDetail["content"][string]): LabelMappingEditRow {
  return toLabelMappingEditRow(storedKey, value, keyFields.value, valueFields.value);
}

async function load() {
  loading.value = true;
  loadError.value = "";
  try {
    const res = await api.get<MappingDetail>(`/admin/label-mapping/${encodeURIComponent(name.value)}`);
    mapping.value = res;
    rows.value = Object.entries(res.content ?? {}).map(([key, value]) => toEditRow(key, value));
    dirty.value = false;
  } catch (e) {
    loadError.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

function addRow() {
  const values: Record<string, string> = multiField.value
    ? Object.fromEntries(valueFields.value.map((f) => [f, ""]))
    : { "": "" };
  rows.value.push({ keys: keyFields.value.map(() => ""), values });
  dirty.value = true;
}

function removeRow(i: number) {
  rows.value.splice(i, 1);
  dirty.value = true;
}

function markDirty() {
  dirty.value = true;
  saveDone.value = false;
}

/** Stored content key for a row. */
function storedKeyOf(row: LabelMappingEditRow): string {
  return labelMappingStoredKeyOf(row, keyFields.value);
}

/** Client-side check mirroring the server validator (i18n-mapped). */
function rowsError(): string {
  const err = labelMappingRowsError(rows.value, keyFields.value, valueFields.value);
  if (!err) return "";
  if (err.code === "emptyKey") return t("admin.pages.labelMapping.contentEmptyKey");
  if (err.code === "dupKey") return t("admin.pages.labelMapping.contentDupKey", { key: err.key });
  return t("admin.pages.labelMapping.contentRowEmpty", { key: err.key });
}

async function save() {
  if (saving.value) return;
  saveError.value = "";
  const err = rowsError();
  if (err) {
    saveError.value = err;
    return;
  }
  const content = labelMappingContentOf(rows.value, keyFields.value, valueFields.value);
  saving.value = true;
  try {
    await api.put(`/admin/label-mapping/${encodeURIComponent(name.value)}`, { content });
    dirty.value = false;
    saveDone.value = true;
    await load();
  } catch (e) {
    saveError.value = e instanceof Error ? e.message : String(e);
  } finally {
    saving.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div>
    <div class="page-head">
      <h1>
        <NuxtLink to="/label-mapping" class="crumb">{{ t("admin.pages.labelMapping.title") }}</NuxtLink>
        / <code>{{ name }}</code>
      </h1>
      <div>
        <button type="button" class="btn" :disabled="!dirty || saving" @click="load">
          {{ t("admin.common.refresh") }}
        </button>
        <button type="button" class="btn btn-primary" :disabled="!dirty || saving" @click="save">
          {{ saving ? t("admin.common.saving") : t("admin.common.save") }}
        </button>
      </div>
    </div>

    <p class="hint">
      <template v-if="multiField">
        {{ t("admin.pages.labelMapping.detailHintMultiField") }}
      </template>
      <template v-else-if="keyFields.length > 0">
        {{ t("admin.pages.labelMapping.detailHintKeyed", { keyFields: keyFields.join(" + ") }) }}
      </template>
      <template v-else>{{ t("admin.pages.labelMapping.detailHint") }}</template>
      {{ t("admin.pages.labelMapping.detailDirtyHint") }}
    </p>
    <div v-if="loadError" class="error-banner">{{ loadError }}</div>
    <div v-if="saveDone && !dirty" class="success-banner">{{ t("admin.common.saved") }}</div>

    <div v-if="loading" class="hint">{{ t("admin.common.loading") }}</div>
    <template v-else>
      <table class="data">
        <thead>
          <tr>
            <th v-for="f in keyFields" :key="f"><code>{{ f }}</code></th>
            <th v-if="keyFields.length === 0">{{ t("admin.pages.labelMapping.keyColumn") }}</th>
            <template v-if="multiField">
              <th v-for="f in valueFields" :key="f"><code>{{ f }}</code></th>
            </template>
            <th v-else>{{ t("admin.pages.labelMapping.valueColumn") }}</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, i) in rows" :key="i">
            <td v-for="(kf, ki) in keyFields" :key="kf">
              <input v-model="row.keys[ki]" type="text" class="cell" :placeholder="kf" @input="markDirty" />
            </td>
            <td v-if="keyFields.length === 0">
              <input v-model="row.keys[0]" type="text" class="cell" @input="markDirty" />
            </td>
            <template v-if="multiField">
              <td v-for="f in valueFields" :key="f">
                <input v-model="row.values[f]" type="text" class="cell cell--value" :placeholder="f" @input="markDirty" />
              </td>
            </template>
            <td v-else>
              <input v-model="row.values['']" type="text" class="cell cell--value" @input="markDirty" />
            </td>
            <td>
              <button type="button" class="btn btn-sm" @click="removeRow(i)">
                {{ t("admin.common.delete") }}
              </button>
            </td>
          </tr>
        </tbody>
      </table>
      <div class="form-bottom">
        <button type="button" class="btn" @click="addRow">
          {{ t("admin.pages.labelMapping.addRow") }}
        </button>
        <span v-if="rows.length === 0" class="hint">{{ t("admin.pages.labelMapping.noRows") }}</span>
      </div>
    </template>

    <div v-if="saveError" class="error-banner">{{ saveError }}</div>
  </div>
</template>

<style scoped>
.page-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 1rem;
  flex-wrap: wrap;
}
.crumb {
  color: var(--muted);
  text-decoration: none;
}
.cell {
  width: 100%;
  min-width: 8rem;
}
.cell--value {
  min-width: 14rem;
}
.form-bottom {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  margin-top: 0.75rem;
}
</style>
