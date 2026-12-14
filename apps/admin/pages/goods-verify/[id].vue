<script setup lang="ts">
// Goods-verify task detail — the admin's count-mode comparison view. Each
// movement line shows the LIVE shelf total (computed at read time) next to the
// operator's submitted count; mismatch lines highlight red, uncounted lines
// stay muted. Confirm completes the task only when every line matches;
// reject sends it back to pending with the counts cleared (the backend
// guards return 409 snake codes, mapped to human-readable messages below).
// Spec 2026-11-18-goods-verify-count-mode-design.md; admin page 2026-12-13.
import type { GoodsVerifyTaskDetail, GoodsVerifyTaskLine } from "~/utils/flowApi";

const route = useRoute();
const taskId = route.params.id as string;
const flow = useFlowApi();
const { t } = useI18n();

const detail = ref<GoodsVerifyTaskDetail | null>(null);
const loading = ref(true);
const error = ref("");
const actionError = ref("");
const acting = ref<"" | "confirm" | "reject">("");

async function load() {
  loading.value = true;
  error.value = "";
  try {
    detail.value = await flow.getGoodsVerifyTask(taskId);
  } catch (e: any) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}

onMounted(load);

// The operator keeps counting while this page is open — reload on live events
// (the backend emits these on the /goods-verify-tasks topic).
const { pending: changePending, refreshNow, dismiss } = useChangeNotice(
  ["goods_verify.count_updated", "goods_verify.task_confirmed", "goods_verify.task_rejected"],
  load
);

/** 409 snake codes → human-readable text; unknown codes surface raw. */
function errorText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const key = `admin.pages.goodsVerify.error.${msg}`;
  const translated = t(key);
  return translated === key ? msg : translated;
}

async function confirmTask() {
  acting.value = "confirm";
  actionError.value = "";
  try {
    await flow.confirmGoodsVerifyTask(taskId);
    await load();
  } catch (e) {
    actionError.value = errorText(e);
  } finally {
    acting.value = "";
  }
}

async function rejectTask() {
  acting.value = "reject";
  actionError.value = "";
  try {
    await flow.rejectGoodsVerifyTask(taskId);
    await load();
  } catch (e) {
    actionError.value = errorText(e);
  } finally {
    acting.value = "";
  }
}

const task = computed(() => detail.value?.task ?? null);
const lines = computed(() => detail.value?.lines ?? []);
const progress = computed(() => detail.value?.progress ?? { countedLines: 0, totalLines: 0 });

/** Count mode only: the operator has submitted a count for this line. */
function isCounted(l: GoodsVerifyTaskLine): boolean {
  return l.countedQty !== null;
}
function isMismatch(l: GoodsVerifyTaskLine): boolean {
  return l.countedQty !== null && l.countedQty !== l.liveTotal;
}
function lineClass(l: GoodsVerifyTaskLine): string {
  if (isMismatch(l)) return "line-mismatch";
  if (!isCounted(l)) return "line-uncounted";
  return "";
}
</script>

<template>
  <div class="detail-page">
    <div class="page-head">
      <h1 class="page-title">
        <span class="clickable" @click="navigateTo('/goods-verify')">{{ $t("admin.pages.goodsVerify.title") }}</span>
        <span class="sep">›</span>
        {{ task ? `${task.taskDate} · ${task.shelfCode}` : "…" }}
      </h1>
      <div class="head-actions">
        <NuxtLink to="/goods-verify" class="btn">{{ $t("admin.common.back") }}</NuxtLink>
        <button class="btn" :disabled="loading" @click="load">{{ $t("admin.common.refresh") }}</button>
      </div>
    </div>

    <div v-if="error" class="error-banner">{{ error }}</div>

    <template v-else-if="task">
      <div class="detail-grid">
        <div><div class="dt">{{ $t("admin.pages.goodsVerify.taskDate") }}</div><div class="dd">{{ task.taskDate }}</div></div>
        <div><div class="dt">{{ $t("admin.pages.goodsVerify.shelfCode") }}</div><div class="dd">{{ task.shelfCode }}</div></div>
        <div><div class="dt">{{ $t("admin.pages.goodsVerify.status") }}</div><div class="dd"><span :class="`status-${task.status}`">{{ $t(`status.goodsVerify.${task.status}`) }}</span></div></div>
        <div><div class="dt">{{ $t("admin.pages.goodsVerify.progress") }}</div><div class="dd">{{ progress.countedLines }} / {{ progress.totalLines }}</div></div>
        <div v-if="task.verifiedBy">
          <div class="dt">{{ $t("admin.pages.goodsVerify.verifiedBy") }}</div><div class="dd">{{ task.verifiedBy }}<template v-if="task.verifiedAt"> · {{ formatDateTime(task.verifiedAt) }}</template></div>
        </div>
      </div>

      <div v-if="changePending" class="change-pending">
        {{ $t("admin.pages.goodsVerify.updatedElsewhere") }}
        <button class="btn btn-small" @click="refreshNow">{{ $t("admin.common.refresh") }}</button>
        <button class="btn-link" @click="dismiss">{{ $t("admin.common.dismiss") }}</button>
      </div>

      <!-- Count mode actions: status "counted" only ever appears in count
           mode, so the buttons key off status (confirm-mode tasks stay
           read-only monitoring here). -->
      <div v-if="task.status === 'counted'" class="action-bar">
        <button class="btn btn-primary" :disabled="acting !== ''" @click="confirmTask">
          {{ acting === "confirm" ? $t("admin.common.saving") : $t("admin.pages.goodsVerify.confirm") }}
        </button>
        <button class="btn btn-danger" :disabled="acting !== ''" @click="rejectTask">
          {{ $t("admin.pages.goodsVerify.reject") }}
        </button>
        <span v-if="actionError" class="action-error">{{ actionError }}</span>
      </div>

      <div class="table-wrap">
        <table class="data">
          <thead>
            <tr>
              <th>{{ $t("admin.pages.goodsVerify.partNo") }}</th>
              <th>{{ $t("admin.pages.goodsVerify.wclItemNo") }}</th>
              <th>{{ $t("admin.pages.goodsVerify.description") }}</th>
              <th class="num">{{ $t("admin.pages.goodsVerify.qtyChange") }}</th>
              <th class="num">{{ $t("admin.pages.goodsVerify.liveTotal") }}</th>
              <th class="num">{{ $t("admin.pages.goodsVerify.countedQty") }}</th>
              <th>{{ $t("admin.pages.goodsVerify.countedBy") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="l in lines" :key="l.partNo" :class="lineClass(l)">
              <td>{{ l.partNo }}</td>
              <td>{{ l.wclItemNo ?? "—" }}</td>
              <td>{{ l.description ?? "—" }}</td>
              <td class="num">{{ l.qtyChange }}</td>
              <td class="num">{{ l.liveTotal }}</td>
              <td class="num">
                <template v-if="isCounted(l)">
                  <span :class="{ 'mismatch-qty': isMismatch(l) }">{{ l.countedQty }}</span>
                  <span v-if="isMismatch(l)" class="mismatch-hint">
                    {{ $t("admin.pages.goodsVerify.mismatchShort") }}
                  </span>
                </template>
                <span v-else class="muted">{{ $t("admin.pages.goodsVerify.notCounted") }}</span>
              </td>
              <td>
                <template v-if="isCounted(l)">
                  {{ l.countedBy }}<template v-if="l.countedAt"> · {{ formatDateTime(l.countedAt) }}</template>
                </template>
                <span v-else class="muted">—</span>
              </td>
            </tr>
            <tr v-if="lines.length === 0">
              <td colspan="7" class="muted">{{ $t("admin.pages.goodsVerify.noLines") }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>

<style scoped>
.detail-page {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  height: 100%;
  min-height: 0;
}
.page-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem;
}
.page-head h1 {
  font-size: 1.125rem;
  margin: 0;
}
.sep {
  color: #9aa5b1;
  margin: 0 0.25rem;
}
.clickable {
  cursor: pointer;
  color: #0b5cab;
}
.action-bar {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  padding: 0.5rem 0;
}
.action-error {
  color: var(--danger, #b3261e);
  font-size: 0.875rem;
}
.change-pending {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  padding: 0.375rem 0.625rem;
  border: 1px solid var(--brand-teal);
  border-radius: var(--radius);
  font-size: 0.875rem;
}
.table-wrap {
  overflow: auto;
  min-height: 0;
}
.num {
  text-align: right;
}
.status-counted {
  font-weight: 600;
  color: var(--brand-teal-dark);
}
.status-verified {
  color: #2e7d32;
}
tr.line-mismatch {
  background: #fdecea;
}
tr.line-uncounted {
  color: #9aa5b1;
}
.mismatch-qty {
  font-weight: 700;
  color: #b3261e;
}
.mismatch-hint {
  margin-left: 0.375rem;
  font-size: 0.75rem;
  color: #b3261e;
}
.muted {
  color: #9aa5b1;
}
</style>
