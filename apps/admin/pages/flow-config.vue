<script setup lang="ts">
import type { FlowConfigState, SubInventoryRuleGroupRow, FromSubinventoryOrgGroupRow } from "~/utils/flowApi";
import type { SearchableSelectOption } from "~/components/SearchableSelect.vue";

// Flow config editor (spec 2026-08-12-admin-flow-config-design.md): a
// structured form over the warehouse_config row "flow". Saves apply at
// runtime on the backend unless the FLOW_CONFIG env override is active.

const flow = useFlowApi();
const { t } = useI18n();

const STEPS = ["receiving", "receiving-cn", "put-away", "picking", "label-printing", "labeling", "label-check", "goods-verify", "verify", "packaging", "shipping", "put-back", "stock-search", "shelf-exchange", "internal-transfer"] as const;

/** Steps that default to OFF (missing config row → disabled until an admin
 *  enables them). Everything else defaults to ON. */
const STEP_DEFAULTS_ENABLED: Record<string, boolean> = {
  "receiving-cn": false,
  // Standalone label-check stage (檢查) — opt-in like receiving-cn.
  "label-check": false,
};

interface PatternDraft {
  poNoPattern: string;
  subInventoryCode: string;
}

interface GroupDraft {
  orgIdsText: string;
  defaultCode: string;
  patterns: PatternDraft[];
}

interface FromOrgGroupDraft {
  orgIdText: string;
  codesText: string;
}

const state = ref<FlowConfigState | null>(null);
const stepEnabled = reactive<Record<string, boolean>>({});
const allowDockStock = ref(true);
const autoCreateTasks = ref(false);
const suggestShelf = ref<"existing-stock" | "off">("existing-stock");
const skipScan = ref(false);
const pickingShelfScan = ref<"off" | "require-match" | "require-any">("off");
const dateCodeFormat = ref<"wwyy" | "yyww">("wwyy");
const dateCodeWeekConvention = ref<"iso" | "sunday">("iso");
const goodsVerifyMode = ref<"confirm" | "count">("confirm");
// Per-box packaging entries gate (spec 2026-11-23-packaging-per-box-entries):
// saved inside steps.packaging (hoisted to the top-level config key by the
// backend) — rebuilt here so the steps object survives every save.
const packagingBoxEntries = ref(false);
// Label apply+verify placement (spec 2026-11-28-labeling-apply-verify):
// "labeling" = apply at the labeling stage; "inline" = scan-while-printing
// at the label-PRINTING stage (print one per reel scan). Saved inside
// steps.labeling (hoisted to the top-level config key by the backend).
const labelingApplyMode = ref<"labeling" | "inline">("labeling");
// CN excel direct put-away switch (owner decisions 2026-12-14 + 2026-12-15):
// when on, ALL excel uploads (ordinary per-invoice sheets and KOA packlists)
// create the order in_hand + the CN put-away task immediately (truck-manifest
// semantics) — no confirm/scan step. Default off = the existing DocPal-free
// scan chain.
const cnDirectPutAway = ref(false);

const pickingShelfScanOptions = computed<SearchableSelectOption[]>(() => [
  { value: "off", label: t("admin.pages.flowConfig.pickingShelfScanModes.off") },
  { value: "require-match", label: t("admin.pages.flowConfig.pickingShelfScanModes.require-match") },
  { value: "require-any", label: t("admin.pages.flowConfig.pickingShelfScanModes.require-any") },
]);

const dateCodeFormatOptions = computed<SearchableSelectOption[]>(() => [
  { value: "wwyy", label: t("admin.pages.flowConfig.dateCodeFormatValues.wwyy") },
  { value: "yyww", label: t("admin.pages.flowConfig.dateCodeFormatValues.yyww") },
]);

const dateCodeWeekConventionOptions = computed<SearchableSelectOption[]>(() => [
  { value: "iso", label: t("admin.pages.flowConfig.dateCodeWeekConventionValues.iso") },
  { value: "sunday", label: t("admin.pages.flowConfig.dateCodeWeekConventionValues.sunday") },
]);

const goodsVerifyModeOptions = computed<SearchableSelectOption[]>(() => [
  { value: "confirm", label: t("admin.pages.flowConfig.goodsVerifyModes.confirm") },
  { value: "count", label: t("admin.pages.flowConfig.goodsVerifyModes.count") },
]);

const labelingApplyModeOptions = computed<SearchableSelectOption[]>(() => [
  { value: "labeling", label: t("admin.pages.flowConfig.labelingApplyModes.labeling") },
  { value: "inline", label: t("admin.pages.flowConfig.labelingApplyModes.inline") },
]);

// Picking-list download options (spec 2026-12-03-sz-picking-per-line-and-
// picking-list-options-design.md): the xlsx/print row order and whether the
// 同行/分行 date-code picker shows next to the download button.
const pickingListItemOrder = ref<"line" | "partNo">("line");
const pickingListDateCodeOption = ref(false);
const pickingListItemOrderOptions = computed<SearchableSelectOption[]>(() => [
  { value: "line", label: t("admin.pages.flowConfig.pickingListItemOrders.line") },
  { value: "partNo", label: t("admin.pages.flowConfig.pickingListItemOrders.partNo") },
]);

const suggestShelfOptions = computed<SearchableSelectOption[]>(() => [
  { value: "existing-stock", label: t("admin.pages.flowConfig.suggestShelfOn") },
  { value: "off", label: t("admin.pages.flowConfig.suggestShelfOff") },
]);
const allowedOrgIdsText = ref("");
const outdatedStockYearsText = ref("2");
const groups = ref<GroupDraft[]>([]);
const fromOrgGroups = ref<FromOrgGroupDraft[]>([]);

const loading = ref(true);
const saving = ref(false);
const error = ref("");
const saved = ref(false);

/** Comma/whitespace-separated integers; null when any token is invalid. */
function parseIntList(text: string): number[] | null {
  const tokens = text.split(/[,\s]+/).filter(Boolean);
  const nums = tokens.map(Number);
  return nums.every((n) => Number.isInteger(n)) ? nums : null;
}

async function load() {
  loading.value = true;
  error.value = "";
  try {
    state.value = await flow.getFlowConfig();
    for (const s of STEPS) stepEnabled[s] = state.value.config.steps[s]?.enabled ?? STEP_DEFAULTS_ENABLED[s] ?? true;
    allowDockStock.value = state.value.config.pickingAllocation.allowDockStock;
    autoCreateTasks.value = state.value.config.putAway.autoCreateTasks;
    suggestShelf.value = state.value.config.putAway.suggestShelf;
    skipScan.value = state.value.config.putAway.skipScan ?? false;
    pickingShelfScan.value = state.value.config.pickingShelfScan ?? "off";
    dateCodeFormat.value = state.value.config.dateCodeFormat ?? "wwyy";
    dateCodeWeekConvention.value = state.value.config.dateCodeWeekConvention ?? "iso";
    pickingListItemOrder.value = state.value.config.pickingList?.itemOrder ?? "line";
    pickingListDateCodeOption.value = state.value.config.pickingList?.dateCodeLayoutOption ?? false;
    goodsVerifyMode.value = state.value.config.goodsVerify?.mode ?? "confirm";
    cnDirectPutAway.value = state.value.config.receivingCn?.directPutAway ?? false;
    // These two live on the merged config as TOP-LEVEL keys (the backend
    // hoists steps.packaging.boxEntries / steps.labeling.applyMode out of
    // steps at parse time — cfg.steps only carries {enabled}); reading them
    // from steps.* always fell back to the default and a following save wrote
    // the default back over a configured value (owner report 2026-12-15).
    packagingBoxEntries.value = !!state.value.config.packagingBoxEntries;
    labelingApplyMode.value = state.value.config.labelingApplyMode ?? "labeling";
    allowedOrgIdsText.value = state.value.config.allowedOrgIds.join(", ");
    outdatedStockYearsText.value = String(state.value.config.outdatedStockYears);
    groups.value = state.value.config.receivingSubInventoryRules.map((g) => ({
      orgIdsText: g.orgIds.join(", "),
      defaultCode: g.default ?? "",
      patterns: g.patterns.map((p) => ({ poNoPattern: p.poNoPattern, subInventoryCode: p.subInventoryCode })),
    }));
    fromOrgGroups.value = (state.value.config.pickingFromSubinventoryOrgs ?? []).map((g) => ({
      orgIdText: String(g.orgId),
      codesText: g.fromSubinventories.join(", "),
    }));
  } catch (e: any) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}

function addGroup() {
  groups.value.push({ orgIdsText: "", defaultCode: "", patterns: [{ poNoPattern: "", subInventoryCode: "" }] });
}

function removeGroup(index: number) {
  groups.value.splice(index, 1);
}

function addPattern(group: GroupDraft) {
  group.patterns.push({ poNoPattern: "", subInventoryCode: "" });
}

function removePattern(group: GroupDraft, index: number) {
  group.patterns.splice(index, 1);
}

function addFromOrgGroup() {
  fromOrgGroups.value.push({ orgIdText: "", codesText: "" });
}

function removeFromOrgGroup(index: number) {
  fromOrgGroups.value.splice(index, 1);
}

async function save() {
  saving.value = true;
  error.value = "";
  saved.value = false;
  try {
    const allowedOrgIds = parseIntList(allowedOrgIdsText.value);
    if (allowedOrgIds === null) {
      error.value = t("admin.pages.flowConfig.allowedOrgIdsInvalid");
      return;
    }
    const outdatedStockYears = Number(outdatedStockYearsText.value.trim());
    if (!Number.isInteger(outdatedStockYears) || outdatedStockYears < 1) {
      error.value = t("admin.pages.flowConfig.outdatedStockYearsInvalid");
      return;
    }
    const receivingSubInventoryRules: SubInventoryRuleGroupRow[] = [];
    for (const g of groups.value) {
      const orgIds = parseIntList(g.orgIdsText);
      const patterns = g.patterns
        .filter((p) => p.poNoPattern.trim() !== "" || p.subInventoryCode.trim() !== "")
        .map((p) => ({ poNoPattern: p.poNoPattern.trim(), subInventoryCode: p.subInventoryCode.trim() }));
      if (
        orgIds === null ||
        orgIds.length === 0 ||
        patterns.some((p) => p.poNoPattern === "" || p.subInventoryCode === "")
      ) {
        error.value = t("admin.pages.flowConfig.rulesInvalid");
        return;
      }
      receivingSubInventoryRules.push({
        orgIds,
        patterns,
        default: g.defaultCode.trim() === "" ? null : g.defaultCode.trim(),
      });
    }
    const pickingFromSubinventoryOrgs: FromSubinventoryOrgGroupRow[] = [];
    for (const g of fromOrgGroups.value) {
      const orgId = Number(g.orgIdText.trim());
      const fromSubinventories = g.codesText.split(/[,\s]+/).filter(Boolean);
      if (!Number.isInteger(orgId) || fromSubinventories.length === 0) {
        error.value = t("admin.pages.flowConfig.fromOrgsInvalid");
        return;
      }
      pickingFromSubinventoryOrgs.push({ orgId, fromSubinventories });
    }
    // Fully-expanded steps JSON — same shape the boot merge produces.
    const steps: Record<string, unknown> = {};
    for (const s of STEPS) steps[s] = { enabled: !!stepEnabled[s] };
    steps["picking"] = { ...steps["picking"], allocation: { allowDockStock: allowDockStock.value } };
    steps["put-away"] = {
      ...steps["put-away"],
      autoCreateTasks: autoCreateTasks.value,
      suggestShelf: suggestShelf.value,
      skipScan: skipScan.value,
    };
    // Carry the goods-verify mode inside its step key (hoisted to
    // goodsVerify.mode by the boot merge) — without this the rebuilt steps
    // object would wipe the mode back to the default on every save.
    steps["goods-verify"] = { ...steps["goods-verify"], mode: goodsVerifyMode.value };
    steps["packaging"] = { ...steps["packaging"], boxEntries: packagingBoxEntries.value };
    steps["labeling"] = { ...steps["labeling"], applyMode: labelingApplyMode.value };
    // The backend PUT stores the raw body as the whole "flow" row, so merge
    // over the stored JSON — otherwise keys owned by the other config editors
    // (dateCodeDisplayTemplate / receivingOrderNameTemplate on display-config,
    // pdaListTemplates / pdaViewConfig on pda-view-config) are wiped back to
    // defaults (same convention as those pages).
    state.value = await flow.saveFlowConfig({
      ...(state.value?.stored ?? {}),
      steps,
      allowedOrgIds,
      outdatedStockYears,
      receivingSubInventoryRules,
      pickingFromSubinventoryOrgs,
      pickingShelfScan: pickingShelfScan.value,
      dateCodeFormat: dateCodeFormat.value,
      dateCodeWeekConvention: dateCodeWeekConvention.value,
      pickingList: {
        itemOrder: pickingListItemOrder.value,
        dateCodeLayoutOption: pickingListDateCodeOption.value,
      },
      receivingCn: { directPutAway: cnDirectPutAway.value },
    });
    saved.value = true;
    // Nav visibility (e.g. the CN receiving link) follows the saved steps.
    await loadFlowSteps(useApi());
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
      <h1>{{ $t("admin.pages.flowConfig.title") }}</h1>
    </div>

    <p v-if="loading">{{ $t("admin.common.loading") }}</p>
    <template v-else-if="state">
      <div v-if="state.envOverride" class="warn-banner">
        {{ $t("admin.pages.flowConfig.envOverrideWarning") }}
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.flowConfig.stepsSection") }}</h2>
        <label v-for="s in STEPS" :key="s" class="check-row">
          <input v-model="stepEnabled[s]" type="checkbox" />
          {{ $t(`admin.pages.flowConfig.steps.${s}`) }}
        </label>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.receivingCnStepHint") }}</p>
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.flowConfig.pickingSection") }}</h2>
        <label class="check-row">
          <input v-model="allowDockStock" type="checkbox" />
          {{ $t("admin.pages.flowConfig.allowDockStock") }}
        </label>
        <div class="form-row">
          <label for="fc-shelf-scan">{{ $t("admin.pages.flowConfig.pickingShelfScan") }}</label>
          <SearchableSelect
            v-model="pickingShelfScan"
            :options="pickingShelfScanOptions"
            :all-label="$t('admin.pages.flowConfig.pickingShelfScan')"
            :aria-label="$t('admin.pages.flowConfig.pickingShelfScan')"
            :multiple="false"
            :show-all="false"
          />
        </div>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.pickingShelfScanHint") }}</p>
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.flowConfig.pickingListSection") }}</h2>
        <div class="form-row">
          <label for="fc-pl-item-order">{{ $t("admin.pages.flowConfig.pickingListItemOrder") }}</label>
          <SearchableSelect
            id="fc-pl-item-order"
            v-model="pickingListItemOrder"
            :options="pickingListItemOrderOptions"
            :all-label="$t('admin.pages.flowConfig.pickingListItemOrder')"
            :aria-label="$t('admin.pages.flowConfig.pickingListItemOrder')"
            :multiple="false"
            :show-all="false"
          />
        </div>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.pickingListItemOrderHint") }}</p>
        <label class="check-row">
          <input v-model="pickingListDateCodeOption" type="checkbox" />
          {{ $t("admin.pages.flowConfig.pickingListDateCodeOption") }}
        </label>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.pickingListDateCodeOptionHint") }}</p>
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.flowConfig.putAwaySection") }}</h2>
        <label class="check-row">
          <input v-model="autoCreateTasks" type="checkbox" />
          {{ $t("admin.pages.flowConfig.autoCreateTasks") }}
        </label>
        <label class="check-row">
          <input v-model="skipScan" type="checkbox" />
          {{ $t("admin.pages.flowConfig.skipScan") }}
        </label>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.skipScanHint") }}</p>
        <div class="form-row">
          <label for="fc-suggest">{{ $t("admin.pages.flowConfig.suggestShelf") }}</label>
          <SearchableSelect
            v-model="suggestShelf"
            :options="suggestShelfOptions"
            :all-label="$t('admin.pages.flowConfig.suggestShelf')"
            :aria-label="$t('admin.pages.flowConfig.suggestShelf')"
            :multiple="false"
            :show-all="false"
          />
        </div>
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.flowConfig.receivingCnSection") }}</h2>
        <label class="check-row">
          <input v-model="cnDirectPutAway" type="checkbox" />
          {{ $t("admin.pages.flowConfig.cnDirectPutAway") }}
        </label>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.cnDirectPutAwayHint") }}</p>
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.flowConfig.goodsVerifySection") }}</h2>
        <div class="form-row">
          <label for="fc-goods-verify-mode">{{ $t("admin.pages.flowConfig.goodsVerifyMode") }}</label>
          <SearchableSelect
            id="fc-goods-verify-mode"
            v-model="goodsVerifyMode"
            :options="goodsVerifyModeOptions"
            :all-label="$t('admin.pages.flowConfig.goodsVerifyMode')"
            :aria-label="$t('admin.pages.flowConfig.goodsVerifyMode')"
            :multiple="false"
            :show-all="false"
          />
        </div>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.goodsVerifyModeHint") }}</p>
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.flowConfig.packagingSection") }}</h2>
        <div class="form-row form-row--checkbox">
          <label for="fc-packaging-box-entries">
            <input id="fc-packaging-box-entries" v-model="packagingBoxEntries" type="checkbox" />
            {{ $t("admin.pages.flowConfig.packagingBoxEntries") }}
          </label>
        </div>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.packagingBoxEntriesHint") }}</p>
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.flowConfig.labelingApplySection") }}</h2>
        <div class="form-row">
          <label for="fc-labeling-apply-mode">{{ $t("admin.pages.flowConfig.labelingApplyMode") }}</label>
          <SearchableSelect
            id="fc-labeling-apply-mode"
            v-model="labelingApplyMode"
            :options="labelingApplyModeOptions"
            :all-label="$t('admin.pages.flowConfig.labelingApplyMode')"
            :aria-label="$t('admin.pages.flowConfig.labelingApplyMode')"
            :multiple="false"
            :show-all="false"
          />
        </div>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.labelingApplyModeHint") }}</p>
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.flowConfig.orgIdsSection") }}</h2>
        <div class="form-row">
          <label for="fc-org-ids">{{ $t("admin.pages.flowConfig.allowedOrgIds") }}</label>
          <input id="fc-org-ids" v-model="allowedOrgIdsText" type="text" placeholder="2, 3" />
        </div>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.allowedOrgIdsHint") }}</p>
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.flowConfig.stockSection") }}</h2>
        <div class="form-row">
          <label for="fc-outdated-years">{{ $t("admin.pages.flowConfig.outdatedStockYears") }}</label>
          <input id="fc-outdated-years" v-model="outdatedStockYearsText" type="number" min="1" step="1" class="years-input" />
        </div>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.outdatedStockYearsHint") }}</p>
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.flowConfig.dateCodeSection") }}</h2>
        <div class="form-row">
          <label for="fc-datecode-format">{{ $t("admin.pages.flowConfig.dateCodeFormat") }}</label>
          <SearchableSelect
            id="fc-datecode-format"
            v-model="dateCodeFormat"
            :options="dateCodeFormatOptions"
            :all-label="$t('admin.pages.flowConfig.dateCodeFormat')"
            :aria-label="$t('admin.pages.flowConfig.dateCodeFormat')"
            :multiple="false"
            :show-all="false"
          />
        </div>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.dateCodeFormatHint") }}</p>
        <div class="form-row">
          <label for="fc-datecode-week-convention">{{ $t("admin.pages.flowConfig.dateCodeWeekConvention") }}</label>
          <SearchableSelect
            id="fc-datecode-week-convention"
            v-model="dateCodeWeekConvention"
            :options="dateCodeWeekConventionOptions"
            :all-label="$t('admin.pages.flowConfig.dateCodeWeekConvention')"
            :aria-label="$t('admin.pages.flowConfig.dateCodeWeekConvention')"
            :multiple="false"
            :show-all="false"
          />
        </div>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.dateCodeWeekConventionHint") }}</p>
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.flowConfig.rulesSection") }}</h2>
        <div v-for="(group, gi) in groups" :key="gi" class="rule-group">
          <div class="rule-row">
            <input
              v-model="group.orgIdsText"
              type="text"
              class="rule-orgs"
              :placeholder="$t('admin.pages.flowConfig.ruleOrgIds')"
              :title="$t('admin.pages.flowConfig.ruleOrgIds')"
            />
            <input
              v-model="group.defaultCode"
              type="text"
              class="rule-code"
              :placeholder="$t('admin.pages.flowConfig.groupDefault')"
              :title="$t('admin.pages.flowConfig.groupDefaultHint')"
            />
            <button class="btn btn-danger" type="button" @click="removeGroup(gi)">
              {{ $t("admin.pages.flowConfig.removeGroup") }}
            </button>
          </div>
          <div v-for="(pattern, pi) in group.patterns" :key="pi" class="rule-row rule-pattern-row">
            <input
              v-model="pattern.poNoPattern"
              type="text"
              class="rule-prefix"
              :placeholder="$t('admin.pages.flowConfig.rulePoPattern')"
              :title="$t('admin.pages.flowConfig.rulePoPattern')"
            />
            <input
              v-model="pattern.subInventoryCode"
              type="text"
              class="rule-code"
              :placeholder="$t('admin.pages.flowConfig.ruleSubInventory')"
              :title="$t('admin.pages.flowConfig.ruleSubInventory')"
            />
            <button class="btn btn-danger" type="button" @click="removePattern(group, pi)">
              {{ $t("admin.pages.flowConfig.removeRule") }}
            </button>
          </div>
          <div class="rule-pattern-row">
            <button class="btn" type="button" @click="addPattern(group)">
              {{ $t("admin.pages.flowConfig.addPattern") }}
            </button>
          </div>
        </div>
        <button class="btn" type="button" @click="addGroup">
          {{ $t("admin.pages.flowConfig.addGroup") }}
        </button>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.rulesHint") }}</p>
      </div>

      <div class="card form-card">
        <h2>{{ $t("admin.pages.flowConfig.fromOrgsSection") }}</h2>
        <div v-for="(group, gi) in fromOrgGroups" :key="gi" class="rule-group">
          <div class="rule-row">
            <input
              v-model="group.orgIdText"
              type="text"
              class="rule-code"
              :placeholder="$t('admin.pages.flowConfig.ruleTargetOrgId')"
              :title="$t('admin.pages.flowConfig.ruleTargetOrgId')"
            />
            <input
              v-model="group.codesText"
              type="text"
              class="rule-codes"
              :placeholder="$t('admin.pages.flowConfig.ruleFromSubinventories')"
              :title="$t('admin.pages.flowConfig.ruleFromSubinventories')"
            />
            <button class="btn btn-danger" type="button" @click="removeFromOrgGroup(gi)">
              {{ $t("admin.pages.flowConfig.removeGroup") }}
            </button>
          </div>
        </div>
        <button class="btn" type="button" @click="addFromOrgGroup">
          {{ $t("admin.pages.flowConfig.addGroup") }}
        </button>
        <p class="hint-text">{{ $t("admin.pages.flowConfig.fromOrgsHint") }}</p>
      </div>

      <div class="actions-row">
        <button class="btn btn-primary" :disabled="saving" @click="save">
          {{ saving ? $t("admin.common.saving") : $t("admin.common.save") }}
        </button>
        <span v-if="saved" class="ok-text">{{ $t("admin.pages.flowConfig.saved") }}</span>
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

.check-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.25rem 0;
}

.form-row {
  margin-top: 0.75rem;
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.form-row--checkbox label {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  cursor: pointer;
}

.years-input {
  width: 5rem;
}

.rule-group {
  border: 1px solid #dde4ea;
  border-radius: 0.375rem;
  padding: 0.75rem;
  margin-bottom: 0.75rem;
}

.rule-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.5rem;
}

.rule-pattern-row {
  margin-left: 1.5rem;
}

/* match the global .form-row input look (main.css) — rule rows are inline,
   so they don't inherit it */
.rule-row input {
  padding: 0.4375rem 0.5625rem;
  border: 1px solid #b6c2cd;
  border-radius: 0.25rem;
  font-size: 0.875rem;
  font-family: inherit;
}

.rule-row .rule-orgs {
  width: 12rem;
}

.rule-row .rule-prefix {
  width: 12rem;
}

.rule-row .rule-code {
  width: 10rem;
}

.rule-row .rule-codes {
  width: 22rem;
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
