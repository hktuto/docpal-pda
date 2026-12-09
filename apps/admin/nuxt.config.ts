// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  ssr: false,
  devtools: { enabled: false },
  compatibilityDate: "2024-06-30",
  app: {
    head: {
      title: "Warehouse Admin",
      link: [
        { rel: "icon", type: "image/x-icon", href: "/favicon.ico" },
        { rel: "icon", type: "image/png", sizes: "32x32", href: "/favicon-32x32.png" },
        { rel: "icon", type: "image/png", sizes: "16x16", href: "/favicon-16x16.png" },
        { rel: "apple-touch-icon", href: "/apple-touch-icon.png" },
      ],
    },
  },
  // Bundled label font (@fontsource/roboto-mono, latin 700 only): the canvas
  // label renderer needs the exact same face on every machine — the OS
  // monospace stack (ui-monospace -> SF Mono / Consolas / DejaVu…) differs per
  // computer and silently changes the printed labels.
  css: ["~/assets/main.css", "@fontsource/roboto-mono/latin-700.css"],
  experimental: {
    // Same rationale as apps/pda: the AppUpdate toast's outdated-build check
    // polls once per interval after app start — the 1h default delays
    // "reload to update" detection far too long.
    checkOutdatedBuildInterval: 60_000,
  },
  extends: ["../../layers/i18n", "../../layers/app-update"],
  // Shared i18n base (common keys, LanguageSwitcher, persistence) comes from
  // the extended layer; app-specific sections live in i18n/locales/ below.
  // Nuxt i18n merges same-code locales across layers (app layer wins on
  // overlap) — https://i18n.nuxtjs.org/docs/guide/layers
  i18n: {
    locales: [
      { code: "en-US", file: "en-US.ts" },
      { code: "zh-CN", file: "zh-CN.ts" },
      { code: "zh-HK", file: "zh-HK.ts" },
    ],
  },
  runtimeConfig: {
    public: {
      apiBaseUrl: "http://localhost:3002", // override with NUXT_PUBLIC_API_BASE_URL
    },
  },
});
