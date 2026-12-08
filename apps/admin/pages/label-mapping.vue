<script setup lang="ts">
// Label Mapping — user-maintained lookup tables for label print rules
// (owner 2026-12-08). This page manages the table DEFINITIONS (name, the
// catalog key field, the value entry names); the content rows are CRUDed on
// the detail page (label-mapping/[name]) row-by-row instead of raw JSON.
interface MappingRow {
  id: string;
  name: string;
  description: string | null;
  keyField: string | null;
  fields: string[] | null;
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
const editKeyField = ref("");
const editFields = ref("");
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
  editKeyField.value = "";
  editFields.value = "";
  saveError.value = "";
  showEdit.value = true;
}

function openEdit(row: MappingRow) {
  editing.value = row;
  editName.value = row.name;
  editDescription.value = row.description ?? "";
  editKeyField.value = row.keyField ?? "";
  editFields.value = (row.fields ?? []).join(", ");
  saveError.value = "";
  showEdit.value = true;
}

function closeEdit() {
  if (saving.value) return;
  showEdit.value = false;
}

/** Parse the comma-separated entry names; returns an error string or the
 *  array (possibly empty for a scalar-value table). */
function parseFieldsInput(): string[] | string {
  const raw = editFields.value.trim();
  if (raw === "") return [];
  const names = raw.split(",").map((s) => s.trim()).filter((s) => s !== "");
  for (const n of names) {
    if (!/^[a-zA-Z0-9_]{1,64}$/.test(n)) {
      return t("admin.pages.labelMapping.fieldsInvalid", { name: n });
    }
  }
  return names;
}

async function save() {
  if (saving.value) return;
  saveError.value = "";
  const name = editName.value.trim();
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
    saveError.value = t("admin.pages.labelMapping.nameInvalid");
    return;
  }
  const fields = parseFieldsInput();
  if (typeof fields === "string") {
    saveError.value = fields;
    return;
  }
  saving.value = true;
  try {
    if (editing.value) {
      await api.put(`/admin/label-mapping/${encodeURIComponent(editing.value.name)}`, {
        description: editDescription.value.trim() || null,
        keyField: editKeyField.value || null,
        fields,
      });
    } else {
      await api.post("/admin/label-mapping", {
        name,
        description: editDescription.value.trim() || null,
        keyField: editKeyField.value || null,
        fields,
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
          <th>{{ t("admin.pages.labelMapping.keyField") }}</th>
          <th>{{ t("admin.pages.labelMapping.fields") }}</th>
          <th>{{ t("admin.pages.labelMapping.entries") }}</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in mappings" :key="row.id">
          <td><code>{{ row.name }}</code></td>
          <td>{{ row.description }}</td>
          <td><code v-if="row.keyField">{{ row.keyField }}</code><span v-else>—</span></td>
          <td><code v-if="row.fields?.length">{{ row.fields.join(", ") }}</code><span v-else>—</span></td>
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
          <label for="lm-key">{{ t("admin.pages.labelMapping.keyField") }}</label>
          <select id="lm-key" v-model="editKeyField">
            <option value="">{{ t("admin.pages.labelMapping.keyFieldEmpty") }}</option>
            <option v-for="f in catalog" :key="f.name" :value="f.name">{{ f.name }}</option>
          </select>
          <p class="hint">{{ t("admin.pages.labelMapping.keyFieldHint") }}</p>
        </div>
        <div class="form-row">
          <label for="lm-fields">{{ t("admin.pages.labelMapping.fields") }}</label>
          <input id="lm-fields" v-model="editFields" type="text" placeholder="partName, custAlias" />
          <p class="hint">{{ t("admin.pages.labelMapping.fieldsHint") }}</p>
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
</style>
