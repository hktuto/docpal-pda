<script setup lang="ts">
// Label Mapping — user-maintained lookup tables for label print rules
// (owner 2026-12-08). Each row is a named flat map (content jsonb) that a
// rule's print_params `lookups` block joins on a catalog field
// (wcl_item_no / part_no). Values are strings/numbers, or flat objects of
// strings when one key feeds several virtual fields.
interface MappingRow {
  id: string;
  name: string;
  description: string | null;
  content: Record<string, unknown>;
  createdDate: string;
  lastUpdateDate: string;
}

const { t } = useI18n();
const api = useApi();

const loading = ref(true);
const loadError = ref("");
const mappings = ref<MappingRow[]>([]);

const showEdit = ref(false);
const editing = ref<MappingRow | null>(null); // null = create
const editName = ref("");
const editDescription = ref("");
const editContent = ref("");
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

function openCreate() {
  editing.value = null;
  editName.value = "";
  editDescription.value = "";
  editContent.value = "{}";
  saveError.value = "";
  showEdit.value = true;
}

function openEdit(row: MappingRow) {
  editing.value = row;
  editName.value = row.name;
  editDescription.value = row.description ?? "";
  editContent.value = JSON.stringify(row.content, null, 2);
  saveError.value = "";
  showEdit.value = true;
}

function closeEdit() {
  if (saving.value) return;
  showEdit.value = false;
}

/** Client-side shape check mirroring the server validator (the server
 *  re-validates and its 400 message is shown verbatim either way). */
function contentShapeError(content: unknown): string {
  if (typeof content !== "object" || content === null || Array.isArray(content)) {
    return t("admin.pages.labelMapping.contentNotObject");
  }
  for (const [key, value] of Object.entries(content as Record<string, unknown>)) {
    if (key.trim() === "") return t("admin.pages.labelMapping.contentEmptyKey");
    if (value === null || value === undefined) return t("admin.pages.labelMapping.contentBadValue", { key });
    if (typeof value === "object") {
      if (Array.isArray(value)) return t("admin.pages.labelMapping.contentBadValue", { key });
      for (const sub of Object.values(value as Record<string, unknown>)) {
        if (typeof sub !== "string" && typeof sub !== "number") {
          return t("admin.pages.labelMapping.contentBadValue", { key });
        }
      }
    } else if (typeof value !== "string" && typeof value !== "number") {
      return t("admin.pages.labelMapping.contentBadValue", { key });
    }
  }
  return "";
}

async function save() {
  if (saving.value) return;
  saveError.value = "";
  const name = editName.value.trim();
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
    saveError.value = t("admin.pages.labelMapping.nameInvalid");
    return;
  }
  let content: unknown;
  try {
    content = JSON.parse(editContent.value);
  } catch {
    saveError.value = t("admin.pages.labelMapping.contentJsonInvalid");
    return;
  }
  const shapeError = contentShapeError(content);
  if (shapeError) {
    saveError.value = shapeError;
    return;
  }
  saving.value = true;
  try {
    if (editing.value) {
      await api.put(`/admin/label-mapping/${encodeURIComponent(editing.value.name)}`, {
        description: editDescription.value.trim() || null,
        content,
      });
    } else {
      await api.post("/admin/label-mapping", {
        name,
        description: editDescription.value.trim() || null,
        content,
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

onMounted(load);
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
          <th>{{ t("admin.pages.labelMapping.entries") }}</th>
          <th>{{ t("admin.fields.lastUpdateDate") }}</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in mappings" :key="row.id">
          <td><code>{{ row.name }}</code></td>
          <td>{{ row.description }}</td>
          <td>{{ entryCount(row) }}</td>
          <td>{{ row.lastUpdateDate?.slice?.(0, 10) ?? row.lastUpdateDate }}</td>
          <td>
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
          <label for="lm-content">{{ t("admin.pages.labelMapping.content") }}<span class="req"> *</span></label>
          <textarea id="lm-content" v-model="editContent" rows="12" class="mono" spellcheck="false" />
          <p class="hint">{{ t("admin.pages.labelMapping.contentHint") }}</p>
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
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  width: 100%;
}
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
