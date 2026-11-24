// Shared accessor for the date-code display template (warehouse_config row
// "flow" key dateCodeDisplayTemplate). One fetch per session — every consumer
// (receiving/picking detail pages, allocation tooltip) shares the same
// template ref and re-renders when it loads. Falls back to the backend
// default "[date_code][coo]" until the config arrives. Also fetches the
// country list once to resolve the [coo_short]/[cow_short] placeholders via
// country_list.short_code (spec 2026-09-22-coo-cow-short-code-design.md).
import { formatDateCodeDisplay, type DateCodeFields } from "~/utils/dateCodeDisplay";
import { toBrandDateCode, type BrandDateCodeFormat } from "~/utils/dateCode";

const DEFAULT_TEMPLATE = "[date_code][coo]";

const template = ref(DEFAULT_TEMPLATE);
const shortCodes = ref<Record<string, string>>({});
/** Per-brand display date-code overrides (flow config dateCodeBrandFormats,
 *  spec 2026-11-24-brand-datecode-display-design.md): parts.brand → format;
 *  {} = every brand uses the warehouse-wide dateCodeFormat. */
const brandFormats = ref<Record<string, BrandDateCodeFormat>>({});
const warehouseFormat = ref<BrandDateCodeFormat>("wwyy");
let loading: Promise<void> | null = null;

function ensureLoaded(): Promise<void> {
  if (!loading) {
    const api = useApi();
    loading = Promise.all([
      useFlowApi()
        .getFlowConfig()
        .then((state) => {
          if (typeof state.config.dateCodeDisplayTemplate === "string" && state.config.dateCodeDisplayTemplate.trim() !== "") {
            template.value = state.config.dateCodeDisplayTemplate;
          }
          if (state.config.dateCodeFormat === "wwyy" || state.config.dateCodeFormat === "yyww") {
            warehouseFormat.value = state.config.dateCodeFormat;
          }
          if (state.config.dateCodeBrandFormats && typeof state.config.dateCodeBrandFormats === "object") {
            brandFormats.value = state.config.dateCodeBrandFormats as Record<string, BrandDateCodeFormat>;
          }
        }),
      api
        .get<Array<{ code: string; shortCode: string | null }>>("/admin/countries")
        .then((rows) => {
          const map: Record<string, string> = {};
          for (const row of rows) {
            if (row.shortCode) map[row.code.toUpperCase()] = row.shortCode;
          }
          shortCodes.value = map;
        }),
    ]).catch(() => {
      // Keep the defaults; display sites render with them.
    });
  }
  return loading;
}

export function useDateCodeDisplay() {
  // Called from component setup — Nuxt context (runtime config etc.) is live.
  void ensureLoaded();
  const dcFormat = useDateCodeFormat();
  function format(fields: DateCodeFields): string {
    return formatDateCodeDisplay(fields, template.value, shortCodes.value);
  }
  /** Canonical-source variant: stock lots / picking packages store canonical
   *  YYWW — convert to the resolved display format before rendering. The
   *  per-brand override (spec 2026-11-24) wins when the row knows its brand;
   *  otherwise the warehouse-wide dateCodeFormat applies. Receiving enclave
   *  values are already label format: use `format` for those (spec
   *  docs/superpowers/specs/2026-10-22-datecode-format-config-design.md). */
  function formatLabel(fields: DateCodeFields, brand?: string | null): string {
    const fmt = (brand && brandFormats.value[brand]) || warehouseFormat.value || dcFormat.format.value;
    return format({ ...fields, dateCode: toBrandDateCode(fields.dateCode, fmt) });
  }
  return { template: readonly(template), format, formatLabel };
}
