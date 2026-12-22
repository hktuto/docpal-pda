<script setup lang="ts">
import { buildItemEditFields, type AdHocItemEditForm, type AdHocItemEditable } from "~/utils/adhocPutAwayAdmin";

const { t } = useI18n();
const api = useApi();
const route = useRoute();
const router = useRouter();

const batch = ref<any | null>(null);
const loading = ref(false);
const error = ref("");
const deleting = ref(false);

async function load() {
  loading.value = true;
  error.value = "";
  try {
    batch.value = await api.get(`/admin/ad-hoc-put-aways/${route.params.id}`);
  } catch (e: any) {
    error.value = e.message;
    // Deleted elsewhere (SSE-triggered reload) → back to the list.
    if (batch.value && `${e.message}`.includes("404")) await router.replace("/ad-hoc-put-aways");
  } finally {
    loading.value = false;
  }
}

// Delete this batch AND the stock it credited (owner request 2026-12-18);
// lots with reservations are blocked by the backend (409).
async function deleteBatch() {
  if (!batch.value) return;
  const id = String(route.params.id);
  if (!window.confirm(t("admin.pages.adHocPutAways.deleteConfirm", { id: id.slice(0, 8) }))) return;
  deleting.value = true;
  error.value = "";
  try {
    await api.del(`/admin/ad-hoc-put-aways/${id}`);
    await router.replace("/ad-hoc-put-aways");
  } catch (e: any) {
    error.value = `${t("admin.pages.adHocPutAways.deleteFailed")}: ${e.message}`;
  } finally {
    deleting.value = false;
  }
}

// ---------------------------------------------------------------------------
// Per-item maintenance (owner request 2026-12-23): the backend reverses the
// item's stock credit and re-applies the new values (delete / edit); lots
// with reservations are blocked (409 lot_has_allocations), a batch changed
// by someone else trips the optimistic guard (409 batch_modified).
// ---------------------------------------------------------------------------

/** Map a failed maintenance-op response body to a friendly message. */
function opErrorMessage(e: any, blockedKey: string): string {
  const msg = `${e?.message ?? e}`;
  if (msg.includes("lot_has_allocations")) return t(blockedKey);
  if (msg.includes("batch_modified")) return t("admin.pages.adHocPutAways.batchModified");
  if (msg.includes("item_credit_not_found")) return t("admin.pages.adHocPutAways.itemEditGone");
  return msg;
}

// ---- per-item delete -------------------------------------------------------
const deletingIndex = ref<number | null>(null);

async function deleteItem(idx: number) {
  if (!batch.value) return;
  const item = batch.value.items[idx];
  if (!window.confirm(t("admin.pages.adHocPutAways.itemDeleteConfirm", { partNo: item.partNo }))) return;
  deletingIndex.value = idx;
  error.value = "";
  try {
    await api.del(`/admin/ad-hoc-put-aways/${route.params.id}/items/${idx}?expectedLastUpdate=${encodeURIComponent(batch.value.lastUpdateDate)}`);
    await load();
  } catch (e: any) {
    error.value = `${t("admin.pages.adHocPutAways.itemDeleteFailed")}: ${opErrorMessage(e, "admin.pages.adHocPutAways.itemBlocked")}`;
  } finally {
    deletingIndex.value = null;
  }
}

// ---- per-item edit dialog --------------------------------------------------
const editDialog = ref<{ idx: number; partNo: string; current: AdHocItemEditable; form: AdHocItemEditForm } | null>(null);
const editBusy = ref(false);
const editError = ref("");
const editDismiss = useOverlayDismiss(() => {
  editDialog.value = null;
  editError.value = "";
});

function openEditItem(idx: number) {
  if (!batch.value) return;
  const item = batch.value.items[idx];
  editDialog.value = {
    idx,
    partNo: item.partNo,
    current: {
      qty: item.qty,
      dateCode: item.dateCode ?? null,
      lotCode: item.lotCode ?? null,
      coo: item.coo ?? null,
      cow: item.cow ?? null,
    },
    form: {
      qty: String(item.qty),
      dateCode: item.dateCode ?? "",
      lotCode: item.lotCode ?? "",
      coo: item.coo ?? "",
      cow: item.cow ?? "",
    },
  };
  editError.value = "";
}

async function confirmEditItem() {
  const dialog = editDialog.value;
  if (!dialog || editBusy.value) return;
  const payload = buildItemEditFields(dialog.current, dialog.form);
  if (payload.error === "qty_invalid") {
    editError.value = t("admin.pages.adHocPutAways.itemQtyInvalid");
    return;
  }
  if (payload.error === "no_changes" || !payload.changedFields.length) {
    editError.value = t("admin.pages.adHocPutAways.itemEditNoChange");
    return;
  }
  editBusy.value = true;
  editError.value = "";
  try {
    await api.patch(`/admin/ad-hoc-put-aways/${route.params.id}/items/${dialog.idx}`, {
      fields: payload.fields,
      expectedLastUpdate: batch.value?.lastUpdateDate,
    });
    editDialog.value = null;
    await load();
  } catch (e: any) {
    editError.value = `${t("admin.pages.adHocPutAways.itemEditFailed")}: ${opErrorMessage(e, "admin.pages.adHocPutAways.itemBlocked")}`;
  } finally {
    editBusy.value = false;
  }
}

// Any console deleting/editing this batch → reload (or leave if deleted).
const { subscribe } = useAdminEvents();
let unsubFns: Array<() => void> = [];
onMounted(() => {
  load();
  const id = String(route.params.id);
  unsubFns.push(
    subscribe("ad_hoc_put_away.deleted", (event) => {
      const data = event.data as { batchId?: string } | undefined;
      if (data?.batchId === id) void router.replace("/ad-hoc-put-aways");
    })
  );
  for (const type of ["ad_hoc_put_away.shelf_moved", "ad_hoc_put_away.item_removed", "ad_hoc_put_away.item_updated"]) {
    unsubFns.push(
      subscribe(type, (event) => {
        const data = event.data as { batchId?: string } | undefined;
        if (data?.batchId === id) void load();
      })
    );
  }
});
onBeforeUnmount(() => unsubFns.forEach((fn) => fn()));
</script>

<template>
  <div>
    <div class="page-head">
      <h1>{{ $t("admin.pages.adHocPutAways.detailTitle", { id: String(route.params.id).slice(0, 8) }) }}</h1>
      <div class="head-actions">
        <NuxtLink to="/ad-hoc-put-aways" class="btn">
          {{ $t("admin.pages.adHocPutAways.backToList") }}
        </NuxtLink>
        <button class="btn btn-danger" :disabled="deleting || loading" @click="deleteBatch">
          {{ deleting ? $t("admin.pages.adHocPutAways.deleting") : $t("admin.pages.adHocPutAways.delete") }}
        </button>
        <button class="btn" :disabled="loading" @click="load">
          {{ $t("admin.common.refresh") }}
        </button>
      </div>
    </div>

    <div v-if="error" class="error-banner">{{ error }}</div>
    <div v-if="loading" class="loading">{{ $t("admin.common.loading") }}</div>

    <template v-else-if="batch">
      <!-- Batch header info -->
      <div class="detail-grid">
        <div class="detail-item">
          <span class="dt">{{ $t("admin.pages.adHocPutAways.id") }}</span>
          <span class="dd">{{ batch.id }}</span>
        </div>
        <div class="detail-item">
          <span class="dt">{{ $t("admin.pages.adHocPutAways.supplier") }}</span>
          <span class="dd">{{ batch.brand }}</span>
        </div>
        <div class="detail-item">
          <span class="dt">{{ $t("admin.pages.adHocPutAways.shelf") }}</span>
          <span class="dd">{{ batch.shelfCode }}</span>
        </div>
        <div class="detail-item">
          <span class="dt">{{ $t("admin.pages.adHocPutAways.org") }}</span>
          <span class="dd">{{ batch.orgId }}</span>
        </div>
        <div class="detail-item">
          <span class="dt">{{ $t("admin.pages.adHocPutAways.subInventory") }}</span>
          <span class="dd">{{ batch.subInventoryCode }}</span>
        </div>
        <div class="detail-item">
          <span class="dt">{{ $t("admin.pages.adHocPutAways.itemCount") }}</span>
          <span class="dd">{{ batch.itemCount }}</span>
        </div>
        <div class="detail-item">
          <span class="dt">{{ $t("admin.pages.adHocPutAways.totalQty") }}</span>
          <span class="dd">{{ batch.totalQty }}</span>
        </div>
        <div class="detail-item">
          <span class="dt">{{ $t("admin.pages.adHocPutAways.actor") }}</span>
          <span class="dd">{{ batch.actorName || batch.actorId }}</span>
        </div>
        <div class="detail-item">
          <span class="dt">{{ $t("admin.pages.adHocPutAways.created") }}</span>
          <span class="dd">{{ new Date(batch.createdDate).toLocaleString() }}</span>
        </div>
      </div>

      <!-- Items table -->
      <h2 class="items-title">{{ $t("admin.pages.adHocPutAways.items") }}</h2>
      <table class="items-table">
        <thead>
          <tr>
            <th>{{ $t("admin.pages.adHocPutAways.partNo") }}</th>
            <th>{{ $t("admin.pages.adHocPutAways.wclItemNo") }}</th>
            <th>{{ $t("admin.pages.adHocPutAways.qty") }}</th>
            <th>{{ $t("admin.pages.adHocPutAways.dateCode") }}</th>
            <th>{{ $t("admin.pages.adHocPutAways.lotCode") }}</th>
            <th>{{ $t("admin.pages.adHocPutAways.coo") }}</th>
            <th>{{ $t("admin.pages.adHocPutAways.cow") }}</th>
            <th>{{ $t("admin.pages.adHocPutAways.serialNo") }}</th>
            <th>{{ $t("admin.pages.adHocPutAways.actions") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(item, idx) in batch.items" :key="idx">
            <td>{{ item.partNo }}</td>
            <td>{{ item.wclItemNo || "—" }}</td>
            <td>{{ item.qty }}</td>
            <td>{{ item.dateCode || "—" }}</td>
            <td>{{ item.lotCode || "—" }}</td>
            <td>{{ item.coo || "—" }}</td>
            <td>{{ item.cow || "—" }}</td>
            <td>{{ item.serialNo || "—" }}</td>
            <td class="item-actions">
              <button class="btn btn-sm" :disabled="deletingIndex !== null || editBusy" @click="openEditItem(Number(idx))">
                {{ $t("admin.pages.adHocPutAways.itemEdit") }}
              </button>
              <button
                class="btn btn-danger btn-sm"
                :disabled="deletingIndex !== null || editBusy"
                @click="deleteItem(Number(idx))"
              >
                {{ deletingIndex === idx ? $t("admin.pages.adHocPutAways.deleting") : $t("admin.pages.adHocPutAways.delete") }}
              </button>
            </td>
          </tr>
          <tr v-if="!batch.items.length">
            <td colspan="9" class="items-empty">{{ $t("admin.pages.adHocPutAways.noResults") }}</td>
          </tr>
        </tbody>
      </table>

      <!-- Per-item edit dialog -->
      <div
        v-if="editDialog"
        class="overlay"
        @mousedown="editDismiss.onMousedown"
        @click="editDismiss.onClick"
      >
        <div class="dialog">
          <button type="button" class="dialog-close" @click="editDialog = null" aria-label="Close">&times;</button>
          <h2>{{ $t("admin.pages.adHocPutAways.itemEditTitle", { partNo: editDialog.partNo }) }}</h2>
          <div v-if="editError" class="error-banner">{{ editError }}</div>
          <form @submit.prevent="confirmEditItem">
            <div class="form-row">
              <label for="adhoc-edit-qty">{{ $t("admin.pages.adHocPutAways.qty") }} <span class="req">*</span></label>
              <input id="adhoc-edit-qty" v-model="editDialog.form.qty" type="number" min="1" step="1" required />
            </div>
            <div class="form-row">
              <label for="adhoc-edit-date">{{ $t("admin.pages.adHocPutAways.dateCode") }}</label>
              <input id="adhoc-edit-date" v-model="editDialog.form.dateCode" type="text" placeholder="YYYYWW / WWYY" />
            </div>
            <div class="form-row">
              <label for="adhoc-edit-lot">{{ $t("admin.pages.adHocPutAways.lotCode") }}</label>
              <input id="adhoc-edit-lot" v-model="editDialog.form.lotCode" type="text" />
            </div>
            <div class="form-row">
              <label for="adhoc-edit-coo">{{ $t("admin.pages.adHocPutAways.coo") }}</label>
              <input id="adhoc-edit-coo" v-model="editDialog.form.coo" type="text" />
            </div>
            <div class="form-row">
              <label for="adhoc-edit-cow">{{ $t("admin.pages.adHocPutAways.cow") }}</label>
              <input id="adhoc-edit-cow" v-model="editDialog.form.cow" type="text" />
            </div>
            <p class="hint">{{ $t("admin.pages.adHocPutAways.itemEditHint") }}</p>
            <div class="dialog-actions">
              <button type="button" class="btn" @click="editDialog = null">
                {{ $t("admin.common.cancel") }}
              </button>
              <button type="submit" class="btn btn-primary" :disabled="editBusy">
                {{ editBusy ? $t("admin.common.saving") : $t("admin.common.save") }}
              </button>
            </div>
          </form>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.detail-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 1rem;
  margin-bottom: 1.5rem;
}
.detail-item {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}
.detail-item .dt {
  font-size: 0.8125rem;
  color: var(--muted-foreground, #64748b);
}
.detail-item .dd {
  font-size: 0.9375rem;
  font-weight: 600;
}
.items-title {
  font-size: 1rem;
  margin-bottom: 0.5rem;
}
.items-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.875rem;
}
.items-table th,
.items-table td {
  padding: 0.5rem 0.75rem;
  border-bottom: 1px solid var(--border, #e2e8f0);
  text-align: left;
}
.items-table th {
  font-weight: 600;
  background: var(--surface, #f8fafc);
}
.item-actions {
  white-space: nowrap;
}
.item-actions .btn + .btn {
  margin-left: 0.375rem;
}
.items-empty {
  color: var(--muted-foreground, #64748b);
  text-align: center;
}
.btn-danger {
  color: var(--danger, #b91c1c);
}
.btn-sm {
  padding: 0.25rem 0.5rem;
  font-size: 0.75rem;
}
.overlay {
  position: fixed;
  inset: 0;
  background: rgb(0 0 0 / 0.4);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 50;
}
.dialog {
  background: var(--surface, #fff);
  border-radius: var(--radius, 0.5rem);
  padding: 1.25rem;
  min-width: 22rem;
  max-width: 90vw;
  position: relative;
}
.dialog-close {
  position: absolute;
  top: 0.5rem;
  right: 0.75rem;
  border: 0;
  background: transparent;
  font-size: 1.25rem;
  cursor: pointer;
  color: var(--muted-foreground, #64748b);
}
.dialog h2 {
  font-size: 1rem;
  margin: 0 0 0.75rem;
}
.form-row {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  margin-bottom: 0.75rem;
  font-size: 0.8125rem;
}
.form-row input {
  padding: 0.375rem 0.5rem;
  border: 1px solid var(--border, #e2e8f0);
  border-radius: var(--radius, 0.5rem);
  font-size: 0.875rem;
}
.req {
  color: var(--danger, #b91c1c);
}
.hint {
  font-size: 0.75rem;
  color: var(--muted-foreground, #64748b);
  margin: 0.25rem 0 0.75rem;
}
.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
}
.btn-primary {
  background: var(--primary, #1d4ed8);
  color: #fff;
}
</style>
