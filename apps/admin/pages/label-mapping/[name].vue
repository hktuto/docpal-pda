<script setup lang="ts">
// Label Mapping detail — row-by-row CRUD of one lookup table's content
// (owner 2026-12-08). Columns = the key (a wcl_item_no / part_no value)
// plus one input per declared field; tables without a fields declaration
// edit a single scalar value. Saves go through PUT /admin/label-mapping/:name
// with the whole rebuilt content object (server re-validates the shape
// against the declared fields).
interface MappingDetail {
  id: string;
  name: string;
  description: string | null;
  keyField: string | null;
  fields: string[] | null;
  content: Record<string, string | Record<string, string>>;
  lastUpdateDate: string;
}

interface EditRow {
  key: string;
  /** Field name → value (empty object when the table has no declaration —
   *  the row uses `scalar` instead). */
  values: Record<string, string>;
  scalar: string;
}

const { t } = useI18n();
const api = useApi();
const route = useRoute();

const name = computed(() => String(route.params.name ?? ""));
const loading = ref(true);
const loadError = ref("");
const mapping = ref<MappingDetail | null>(null);
const rows = ref<EditRow[]>([]);
const dirty = ref(false);
const saving = ref(false);
const saveError = ref("");
const saveDone = ref(false);

const fields = computed<string[]>(() => mapping.value?.fields ?? []);

function toEditRow(key: string, value: MappingDetail["content"][string]): EditRow {
  if (typeof value === "object" && value !== null) {
    const values: Record<string, string> = {};
    for (const f of fields.value) values[f] = String(value[f] ?? "");
    return { key, values, scalar: "" };
  }
  return { key, values: {}, scalar: String(value ?? "") };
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
  const values: Record<string, string> = {};
  for (const f of fields.value) values[f] = "";
  rows.value.push({ key: "", values, scalar: "" });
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

/** Client-side check mirroring the server validator. */
function rowsError(): string {
  const seen = new Set<string>();
  for (const row of rows.value) {
    const key = row.key.trim();
    if (key === "") return t("admin.pages.labelMapping.contentEmptyKey");
    if (seen.has(key)) return t("admin.pages.labelMapping.contentDupKey", { key });
    seen.add(key);
    if (fields.value.length > 0) {
      const anyValue = Object.values(row.values).some((v) => v.trim() !== "");
      if (!anyValue) return t("admin.pages.labelMapping.contentRowEmpty", { key });
    } else if (row.scalar.trim() === "") {
      return t("admin.pages.labelMapping.contentRowEmpty", { key });
    }
  }
  return "";
}

async function save() {
  if (saving.value) return;
  saveError.value = "";
  const err = rowsError();
  if (err) {
    saveError.value = err;
    return;
  }
  const content: Record<string, unknown> = {};
  for (const row of rows.value) {
    const key = row.key.trim();
    if (fields.value.length > 0) {
      const value: Record<string, string> = {};
      for (const f of fields.value) {
        const v = row.values[f]?.trim() ?? "";
        if (v !== "") value[f] = v;
      }
      content[key] = value;
    } else {
      content[key] = row.scalar.trim();
    }
  }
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
      <template v-if="mapping?.keyField">
        {{ t("admin.pages.labelMapping.detailHintKeyed", { keyField: mapping.keyField }) }}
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
            <th>{{ mapping?.keyField ?? t("admin.pages.labelMapping.keyColumn") }}</th>
            <th v-for="f in fields" :key="f"><code>{{ f }}</code></th>
            <th v-if="fields.length === 0">{{ t("admin.pages.labelMapping.valueColumn") }}</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, i) in rows" :key="i">
            <td>
              <input v-model="row.key" type="text" class="cell" :placeholder="mapping?.keyField ?? ''" @input="markDirty" />
            </td>
            <td v-for="f in fields" :key="f">
              <input v-model="row.values[f]" type="text" class="cell" @input="markDirty" />
            </td>
            <td v-if="fields.length === 0">
              <input v-model="row.scalar" type="text" class="cell" @input="markDirty" />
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
.form-bottom {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  margin-top: 0.75rem;
}
</style>
