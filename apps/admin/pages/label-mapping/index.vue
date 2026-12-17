<script setup lang="ts">
// Label Mapping — user-maintained lookup tables for label print rules
// (owner 2026-12-08). This page manages the table DEFINITIONS (name, the
// catalog key fields, the optional value_fields declaration); the content
// rows are CRUDed on the detail page (label-mapping/[name]) row-by-row
// instead of raw JSON. value_fields (owner 2026-12-18) switches the table
// to multi-field mode: one value column per declared field on the detail
// page, content values stored as flat objects.
interface MappingRow {
  id: string;
  name: string;
  description: string | null;
  keyFields: string[] | null;
  valueFields: string[] | null;
  content: Record<string, unknown>;
  createdDate: string;
  lastUpdateDate: string;
}

const { t } = useI18n();
const api = useApi();

const loading = ref(true);
const loadError = ref("");
const mappings = ref<MappingRow[]>([]);
const catalog = ref<{ name: string }[]>([]);

const showEdit = ref(false);
const editing = ref<MappingRow | null>(null); // null = create
const editName = ref("");
const editDescription = ref("");
const editKeyFields = ref<string[]>([]);
/** Comma-separated value_fields declaration (empty = scalar mode). */
const editValueFields = ref("");
const saving = ref(false);
const saveError = ref("");
const dlg = useOverlayDismiss(closeEdit);

async function load() {
  loading.value = true;
  loadError.value = "";
  try {
    const res = await api.get<{ mappings: MappingRow[] }>("/admin/label-mapping");
    mappings.value = res.mappings;
  } catch (e) {
    loadError.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

async function loadCatalog() {
  try {
    const res = await api.get<{ fields: { name: string }[] }>("/admin/label-print-rules/field-catalog");
    catalog.value = res.fields;
  } catch {
    catalog.value = [];
  }
}

function openCreate() {
  editing.value = null;
  editName.value = "";
  editDescription.value = "";
  editKeyFields.value = [];
  editValueFields.value = "";
  saveError.value = "";
  showEdit.value = true;
}

function openEdit(row: MappingRow) {
  editing.value = row;
  editName.value = row.name;
  editDescription.value = row.description ?? "";
  editKeyFields.value = [...(row.keyFields ?? [])];
  editValueFields.value = (row.valueFields ?? []).join(", ");
  saveError.value = "";
  showEdit.value = true;
}

function toggleKeyField(name: string) {
  const i = editKeyFields.value.indexOf(name);
  if (i >= 0) editKeyFields.value.splice(i, 1);
  else editKeyFields.value.push(name);
}

function closeEdit() {
  if (saving.value) return;
  showEdit.value = false;
}

async function save() {
  if (saving.value) return;
  saveError.value = "";
  const name = editName.value.trim();
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
    saveError.value = t("admin.pages.labelMapping.nameInvalid");
    return;
  }
  saving.value = true;
  try {
    const valueFields = editValueFields.value
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "");
    if (editing.value) {
      await api.put(`/admin/label-mapping/${encodeURIComponent(editing.value.name)}`, {
        description: editDescription.value.trim() || null,
        keyFields: editKeyFields.value,
        valueFields,
      });
    } else {
      await api.post("/admin/label-mapping", {
        name,
        description: editDescription.value.trim() || null,
        keyFields: editKeyFields.value,
        valueFields,
        content: {},
      });
    }
    showEdit.value = false;
    await load();
  } catch (e) {
    saveError.value = e instanceof Error ? e.message : String(e);
  } finally {
    saving.value = false;
  }
}

async function remove(row: MappingRow) {
  if (!confirm(t("admin.pages.labelMapping.deleteConfirm", { name: row.name }))) return;
  try {
    await api.delete(`/admin/label-mapping/${encodeURIComponent(row.name)}`);
    await load();
  } catch (e) {
    loadError.value = e instanceof Error ? e.message : String(e);
  }
}

const entryCount = (row: MappingRow): number => Object.keys(row.content ?? {}).length;

onMounted(() => {
  load();
  loadCatalog();
});
</script>

<template>
  <div>
    <div class="page-head">
      <h1>{{ t("admin.pages.labelMapping.title") }}</h1>
      <button type="button" class="btn btn-primary" @click="openCreate">
        {{ t("admin.pages.labelMapping.create") }}
      </button>
    </div>

    <p class="hint">{{ t("admin.pages.labelMapping.hint") }}</p>
    <div v-if="loadError" class="error-banner">{{ loadError }}</div>

    <div v-if="loading" class="hint">{{ t("admin.common.loading") }}</div>
    <table v-else class="data">
      <thead>
        <tr>
          <th>{{ t("admin.fields.name") }}</th>
          <th>{{ t("admin.fields.description") }}</th>
          <th>{{ t("admin.pages.labelMapping.keyFields") }}</th>
          <th>{{ t("admin.pages.labelMapping.valueFieldsColumn") }}</th>
          <th>{{ t("admin.pages.labelMapping.entries") }}</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in mappings" :key="row.id">
          <td><code>{{ row.name }}</code></td>
          <td>{{ row.description }}</td>
          <td><code v-if="row.keyFields?.length">{{ row.keyFields.join(" + ") }}</code><span v-else>—</span></td>
          <td>
            <code v-if="row.valueFields?.length">{{ row.valueFields.join(" + ") }}</code>
            <span v-else class="hint">{{ t("admin.pages.labelMapping.scalarMode") }}</span>
          </td>
          <td>{{ entryCount(row) }}</td>
          <td>
            <NuxtLink :to="`/label-mapping/${encodeURIComponent(row.name)}`" class="btn btn-sm">
              {{ t("admin.pages.labelMapping.manageContent") }}
            </NuxtLink>
            <button type="button" class="btn btn-sm" @click="openEdit(row)">
              {{ t("admin.common.edit") }}
            </button>
            <button type="button" class="btn btn-sm btn-danger" @click="remove(row)">
              {{ t("admin.common.delete") }}
            </button>
          </td>
        </tr>
      </tbody>
    </table>

    <div v-if="showEdit" class="overlay" @mousedown="dlg.onMousedown" @click="dlg.onClick">
      <div class="dialog">
        <button type="button" class="dialog-close" :disabled="saving" @click="closeEdit" aria-label="Close">&times;</button>
        <h2>{{ editing ? t("admin.pages.labelMapping.editTitle") : t("admin.pages.labelMapping.createTitle") }}</h2>

        <div class="form-row">
          <label for="lm-name">{{ t("admin.fields.name") }}<span class="req"> *</span></label>
          <input id="lm-name" v-model="editName" type="text" :disabled="!!editing" placeholder="rifeng_part_names" />
          <p class="hint">{{ t("admin.pages.labelMapping.nameHint") }}</p>
        </div>
        <div class="form-row">
          <label for="lm-desc">{{ t("admin.fields.description") }}</label>
          <input id="lm-desc" v-model="editDescription" type="text" />
        </div>
        <div class="form-row">
          <label>{{ t("admin.pages.labelMapping.keyFields") }}<span class="req"> *</span></label>
          <div class="keyfield-list">
            <label v-for="f in catalog" :key="f.name" class="keyfield-item">
              <input
                type="checkbox"
                :checked="editKeyFields.includes(f.name)"
                @change="toggleKeyField(f.name)"
              />
              <code>{{ f.name }}</code>
            </label>
          </div>
          <p class="hint">{{ t("admin.pages.labelMapping.keyFieldsHint") }}</p>
        </div>

        <div class="form-row">
          <label for="lm-value-fields">{{ t("admin.pages.labelMapping.valueFieldsColumn") }}</label>
          <input id="lm-value-fields" v-model="editValueFields" type="text" placeholder="partName, code" />
          <p class="hint">{{ t("admin.pages.labelMapping.valueFieldsHint") }}</p>
        </div>

        <div v-if="saveError" class="error-banner">{{ saveError }}</div>
        <div class="dialog-actions">
          <button type="button" class="btn" :disabled="saving" @click="closeEdit">
            {{ t("admin.common.cancel") }}
          </button>
          <button type="button" class="btn btn-primary" :disabled="saving" @click="save">
            {{ saving ? t("admin.common.saving") : t("admin.common.save") }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.page-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 1rem;
}
.btn-danger {
  margin-left: 0.4rem;
}
.keyfield-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem 1rem;
}
.keyfield-item {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  font-weight: 400;
}
</style>
