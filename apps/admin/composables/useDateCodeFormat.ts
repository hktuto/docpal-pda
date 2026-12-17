// Shared accessor for the flow config dateCodeFormat — the receiving
// enclave's label date-code format ("wwyy" default | "yyww"). One GET /config
// fetch per session; falls back to "wwyy" (the backend default) until the
// config arrives. Consumers compare/filter enclave-format values (receiving
// item date codes) against canonical YYWW values by canonicalizing through
// utils/dateCode.ts toCanonicalDateCode (spec
// docs/superpowers/specs/2026-10-22-datecode-format-config-design.md).
// Also resolves the per-brand display overrides (dateCodeBrandFormats, spec
// 2026-11-24-brand-datecode-display-design.md): brandFormats maps
// parts.brand → display format; formatFor(brand) is the resolution rule
// every per-brand display site should use.
import { toBrandDateCodeDisplay, type BrandDateCodeFormat, type DateCodeFormat, type DateCodeRender, type WeekConvention } from "~/utils/dateCode";

const DEFAULT_FORMAT: DateCodeFormat = "wwyy";

const format = ref<DateCodeFormat>(DEFAULT_FORMAT);
const weekConvention = ref<WeekConvention>("iso");
const brandFormats = ref<Record<string, BrandDateCodeFormat>>({});
let loading: Promise<void> | null = null;

function ensureLoaded(): Promise<void> {
  if (!loading) {
    loading = useApi()
      .get<{ dateCodeFormat?: DateCodeFormat; dateCodeWeekConvention?: WeekConvention; dateCodeBrandFormats?: Record<string, BrandDateCodeFormat> }>("/config")
      .then((cfg) => {
        if (cfg.dateCodeFormat === "wwyy" || cfg.dateCodeFormat === "yyww") {
          format.value = cfg.dateCodeFormat;
        }
        if (cfg.dateCodeWeekConvention === "iso" || cfg.dateCodeWeekConvention === "sunday") {
          weekConvention.value = cfg.dateCodeWeekConvention;
        }
        if (cfg.dateCodeBrandFormats && typeof cfg.dateCodeBrandFormats === "object") {
          brandFormats.value = cfg.dateCodeBrandFormats;
        }
      })
      .catch(() => {
        // Keep the default; enclave values pass through unconverted.
      });
  }
  return loading;
}

export function useDateCodeFormat() {
  // Called from component setup — Nuxt context (runtime config etc.) is live.
  void ensureLoaded();
  /** Display format for a brand: the per-brand override when configured,
   *  else the warehouse-wide format (spec 2026-11-24). */
  function formatFor(brand?: string | null): BrandDateCodeFormat {
    if (brand && brandFormats.value[brand]) return brandFormats.value[brand];
    return format.value;
  }
  /** Render context for direct toBrandDateCode/toLabelDateCode call sites. */
  function dateCodeRender(exactDate?: string | null): DateCodeRender {
    return { convention: weekConvention.value, exactDate };
  }
  /** Canonical YYWW → the brand's display code (null-safe). The exact date,
   *  when the payload carries one, wins for the Sunday convention. When the
   *  brand's format differs from the warehouse default, the display carries
   *  the default-format render in parentheses — "1126(4826)" (2026-12-18
   *  owner rule 1: the inner value is the default render, not the raw
   *  canonical); no override / same format → single value. */
  function toDisplay(brand: string | null | undefined, code: string | null | undefined, exactDate?: string | null): string | null {
    return toBrandDateCodeDisplay(code, formatFor(brand), format.value, dateCodeRender(exactDate));
  }
  return {
    format: readonly(format),
    weekConvention: readonly(weekConvention),
    brandFormats: readonly(brandFormats),
    formatFor,
    dateCodeRender,
    toDisplay,
  };
}
