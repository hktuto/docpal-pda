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
import { toBrandDateCode, type BrandDateCodeFormat, type DateCodeFormat } from "~/utils/dateCode";

const DEFAULT_FORMAT: DateCodeFormat = "wwyy";

const format = ref<DateCodeFormat>(DEFAULT_FORMAT);
const brandFormats = ref<Record<string, BrandDateCodeFormat>>({});
let loading: Promise<void> | null = null;

function ensureLoaded(): Promise<void> {
  if (!loading) {
    loading = useApi()
      .get<{ dateCodeFormat?: DateCodeFormat; dateCodeBrandFormats?: Record<string, BrandDateCodeFormat> }>("/config")
      .then((cfg) => {
        if (cfg.dateCodeFormat === "wwyy" || cfg.dateCodeFormat === "yyww") {
          format.value = cfg.dateCodeFormat;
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
  /** Canonical YYWW → the brand's display code (null-safe). */
  function toDisplay(brand: string | null | undefined, code: string | null | undefined): string | null {
    return toBrandDateCode(code, formatFor(brand));
  }
  return { format: readonly(format), brandFormats: readonly(brandFormats), formatFor, toDisplay };
}
