import { Hono } from "hono";
import {
  FLOW_STEPS,
  allowDockStock,
  allowedOrgIds,
  cnReceiving,
  dateCodeBrandFormats,
  dateCodeFormat,
  dateCodeWeekConvention,
  goodsVerify,
  isStepEnabled,
  pickingListConfig,
  labelingApplyMode,
  pdaListTemplates,
  pdaViewConfig,
  pickingScanRecord,
  packagingBoxEntries,
  pickingShelfScan,
  putAwayConfig,
  receivingCnDirectPutAway,
  type FlowStep,
} from "../config.js";

export const configRoute = new Hono();

// Flow config (FLOW_CONFIG env; spec 2026-08-10-flow-config-design.md): the
// PDA fetches this once after login to hide disabled home tiles and pick the
// put-away list source; changes need a backend restart.
// pickingAllocation.allowDockStock=false = put-away is a hard gate for
// picking allocation; putAway carries the put-away task/suggestion config.
// allowedOrgIds is informational — org filtering happens server-side.
// listTemplates carries the resolved per-list {title, meta} display templates
// (spec 2026-09-21-pda-list-row-templates-design.md), applied client-side.
// dateCodeFormat is the receiving enclave's label date-code format ("wwyy" |
// "yyww"); canonical storage downstream is always YYWW (spec
// 2026-10-22-datecode-format-config-design.md).
// warehouseCode is the instance's warehouse selector (WAREHOUSE_CODE env) —
// the admin console uses it to pick warehouse-specific layouts (e.g. shelf
// label borders).
configRoute.get("/config", async (c) => {
  const flowSteps = Object.fromEntries(FLOW_STEPS.map((s) => [s, isStepEnabled(s)])) as Record<FlowStep, boolean>;
  return c.json(
    {
      flowSteps,
      pickingAllocation: { allowDockStock: allowDockStock() },
      putAway: putAwayConfig(),
      labelingApplyMode: labelingApplyMode(),
      goodsVerify: goodsVerify(),
      packagingBoxEntries: packagingBoxEntries(),
      allowedOrgIds: allowedOrgIds(),
      listTemplates: pdaListTemplates(),
      viewConfig: pdaViewConfig(),
      pickingShelfScan: pickingShelfScan(),
      pickingScanRecord: pickingScanRecord(),
      // Admin picking-list download options (item order + whether the
      // 同行/分行 date-code picker shows at download; spec
      // 2026-12-03-sz-picking-per-line-and-picking-list-options-design.md).
      pickingList: pickingListConfig(),
      dateCodeFormat: dateCodeFormat(),
      dateCodeBrandFormats: dateCodeBrandFormats(),
      dateCodeWeekConvention: dateCodeWeekConvention(),
      cnReceiving: cnReceiving(),
      receivingCn: { directPutAway: receivingCnDirectPutAway() },
      warehouseCode: (process.env.WAREHOUSE_CODE ?? "").toLowerCase(),
    },
    200
  );
});
