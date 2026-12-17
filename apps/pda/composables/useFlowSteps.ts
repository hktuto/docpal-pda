import type { FlowStep } from "~/services/types";
import type { BrandDateCodeFormat, DateCodeFormat, DateCodeRender, WeekConvention } from "~/utils/dateCode";
import { toBrandDateCodeDisplay } from "~/utils/dateCode";
import { applyListTemplates } from "~/composables/useListTemplates";
import { applyLegacyListTemplates, applyViewConfig } from "~/composables/useViewConfig";

/**
 * Flow-step config (backend warehouse_config row "flow" — FLOW_CONFIG env
 * override, legacy FLOW_STEPS_DISABLED deprecated — served as GET /config).
 *
 * Module-level shared refs (same pattern as useToast): every step defaults to
 * enabled so tiles render before the first fetch resolves, and
 * loadFlowSteps() is wired from the layout's session watch — a safe no-op
 * while logged out, re-fetched on each login. The config only changes on a
 * backend restart, so there is no polling. putAwayConfig carries the resolved
 * steps.put-away section (autoCreateTasks / suggestShelf) and defaults to
 * manual mode.
 */
const steps = ref<Record<FlowStep, boolean>>({
  receiving: true,
  "receiving-cn": false, // opt-in CN flow — backend default disabled, no home tile
  "put-away": true,
  picking: true,
  "label-printing": true,
  labeling: true,
  "label-check": false, // opt-in standalone pairing-check stage (檢查, spec 2026-12-01) — backend default disabled
  "goods-verify": true,
  verify: true,
  packaging: false, // opt-in CN packaging stage (spec 2026-11-10) — backend default disabled
  shipping: true,
  "put-back": true,
  "stock-search": true,
  "ad-hoc-put-away": true,
  "shelf-exchange": true,
  "internal-transfer": true,
});

// Resolved steps.put-away config (GET /config putAway). Defaults = manual
// mode (derived candidates list, no task queue, no skip-scan checkboxes) so
// pages behave as before until the first fetch resolves.
const putAwayConfig = ref<{ autoCreateTasks: boolean; suggestShelf: string; skipScan: boolean }>({
  autoCreateTasks: false,
  suggestShelf: "existing-stock",
  skipScan: false,
});

// Resolved steps.picking.allocation config (GET /config pickingAllocation).
// Default = dock stock allocatable (cross-dock), so pages behave as before
// until the first fetch resolves.
const pickingAllocation = ref<{ allowDockStock: boolean }>({
  allowDockStock: true,
});

// Resolved pickingShelfScan mode (GET /config pickingShelfScan). Default
// "off" — pages behave as before until the first fetch resolves, and backends
// predating the key omit it entirely.
const pickingShelfScan = ref<"off" | "require-match" | "require-any">("off");

// Resolved dateCodeFormat (GET /config dateCodeFormat): the receiving
// enclave's label date-code format. Default "wwyy" — pages behave as before
// until the first fetch resolves, and backends predating the key omit it.
const dateCodeFormat = ref<DateCodeFormat>("wwyy");

// Resolved dateCodeWeekConvention (GET /config dateCodeWeekConvention, spec
// 2026-12-02-datecode-week-convention-design): the week-numbering convention
// used when RENDERING date codes — "iso" (default) = ISO Monday-start;
// "sunday" = Sunday-start, Jan 1 always week 1. Render-only; backends
// predating the key omit it and keep "iso".
const dateCodeWeekConvention = ref<WeekConvention>("iso");

// Resolved per-brand display date-code formats (GET /config
// dateCodeBrandFormats, spec 2026-11-24-brand-datecode-display-design.md):
// parts.brand → display format for brands whose physical labels carry a
// different shape (NCC = YYMM). {} default — every brand uses dateCodeFormat
// until the first fetch resolves; older backends omit the key entirely.
const dateCodeBrandFormats = ref<Record<string, BrandDateCodeFormat>>({});

// Resolved pickingScanRecord mode (GET /config pickingScanRecord): "item"
// = legacy per-line item-bound scans; "aggregate" = order-level reel scans
// (POST /picking-orders/:id/scan-reel, one package row per scan).
// Default "aggregate" — matches the backend default; the first /config fetch
// overrides it (older backends omit the key entirely).
const pickingScanRecord = ref<"item" | "aggregate">("aggregate");

// Resolved cnReceiving flag (GET /config cnReceiving): the CN
// customer-receiving flow. Default false — pages behave as before until the
// first fetch resolves, and backends predating the key omit it.
const cnReceiving = ref<boolean>(false);

// Resolved goodsVerify mode (GET /config goodsVerify.mode): "confirm"
// (default — one-press pure confirmation) | "count" (PDA blind-counts per
// line; an admin compares against live totals and confirms/rejects). Default
// "confirm" — pages behave as before until the first fetch resolves, and
// backends predating the key omit it.
const goodsVerifyMode = ref<"confirm" | "count">("confirm");

// Per-box packaging entries gate (GET /config packagingBoxEntries): when on,
// the packaging confirm gains the 每箱 mode. Default false — backends
// predating the key omit it.
const packagingBoxEntries = ref<boolean>(false);

// Label apply+verify mode (GET /config labelingApplyMode, spec
// 2026-11-28-labeling-apply-verify): "labeling" default — apply+verify at the
// labeling stage; "inline" — at the label-PRINTING stage (print one per reel
// scan).
const labelingApplyMode = ref<"labeling" | "inline">("labeling");

let loading: Promise<void> | null = null;

async function loadFlowSteps(): Promise<void> {
  // No session → /config would 401; tiles stay at the all-enabled default.
  if (!useAuth().currentUser.value) return;
  loading ??= (async () => {
    try {
      const config = await useWarehouse().getFlowConfig();
      steps.value = { ...steps.value, ...config.flowSteps };
      if (config.putAway) {
        putAwayConfig.value = { ...putAwayConfig.value, ...config.putAway };
      }
      if (config.pickingAllocation) {
        pickingAllocation.value = { ...pickingAllocation.value, ...config.pickingAllocation };
      }
      if (config.pickingShelfScan) {
        pickingShelfScan.value = config.pickingShelfScan;
      }
      if (config.pickingScanRecord) {
        pickingScanRecord.value = config.pickingScanRecord;
      }
      if (config.dateCodeFormat) {
        dateCodeFormat.value = config.dateCodeFormat;
      }
      if (config.dateCodeWeekConvention) {
        dateCodeWeekConvention.value = config.dateCodeWeekConvention;
      }
      if (config.dateCodeBrandFormats) {
        dateCodeBrandFormats.value = config.dateCodeBrandFormats;
      }
      if (config.cnReceiving) {
        cnReceiving.value = config.cnReceiving;
      }
      if (config.goodsVerify?.mode) {
        goodsVerifyMode.value = config.goodsVerify.mode;
      }
      if (config.packagingBoxEntries !== undefined) {
        packagingBoxEntries.value = !!config.packagingBoxEntries;
      }
      if (config.labelingApplyMode) {
        labelingApplyMode.value = config.labelingApplyMode;
      }
      if (config.viewConfig) {
        applyViewConfig(config.viewConfig);
      } else {
        // Old backend: keep the legacy listTemplates path — list pages render
        // from the mapped view-config lists with their pre-viewConfig extras.
        applyListTemplates(config.listTemplates);
        applyLegacyListTemplates(config.listTemplates);
      }
    } catch {
      // Config unavailable (old backend, offline) — keep the defaults.
    } finally {
      loading = null;
    }
  })();
  return loading;
}

export function useFlowSteps() {
  /** Display date-code format for a brand: the per-brand override when
   *  configured, else the warehouse-wide format (spec 2026-11-24). */
  function dateCodeFormatFor(brand?: string | null): BrandDateCodeFormat {
    if (brand && dateCodeBrandFormats.value[brand]) return dateCodeBrandFormats.value[brand];
    return dateCodeFormat.value;
  }
  /** Week-convention render context for toBrandDateCode/toLabelDateCode:
   *  the resolved convention plus the row's exact date when the backend
   *  payload carries one (spec 2026-12-02). */
  function dateCodeRender(exactDate?: string | null): DateCodeRender {
    return { convention: dateCodeWeekConvention.value, exactDate };
  }
  return {
    flowSteps: readonly(steps),
    putAwayConfig: readonly(putAwayConfig),
    pickingAllocation: readonly(pickingAllocation),
    pickingShelfScan: readonly(pickingShelfScan),
    dateCodeFormat: readonly(dateCodeFormat),
    dateCodeWeekConvention: readonly(dateCodeWeekConvention),
    dateCodeBrandFormats: readonly(dateCodeBrandFormats),
    dateCodeFormatFor,
    dateCodeRender,
    /** Parenthetical brand display (2026-12-18 owner rule 1): the brand's
     *  render when the brand format differs from the warehouse default, with
     *  the default-format render of the SAME canonical in parentheses —
     *  "1126(4826)" (not the raw canonical); no override / same format →
     *  single value. The shared display helper for every PDA screen. */
    dateCodeDisplayFor(brand: string | null | undefined, code: string | null | undefined, exactDate?: string | null): string | null {
      return toBrandDateCodeDisplay(code, dateCodeFormatFor(brand), dateCodeFormat.value, dateCodeRender(exactDate));
    },
    pickingScanRecord: readonly(pickingScanRecord),
    labelingApplyMode: readonly(labelingApplyMode),
    cnReceiving: readonly(cnReceiving),
    goodsVerifyMode: readonly(goodsVerifyMode),
    packagingBoxEntries: readonly(packagingBoxEntries),
    loadFlowSteps,
  };
}
