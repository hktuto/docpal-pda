// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  ssr: false,
  devtools: { enabled: false },
  compatibilityDate: "2024-06-30",
  app: {
    head: {
      title: "Warehouse PDA",
      viewport: "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no",
    },
  },
  css: ["~/assets/css/main.scss"],
  experimental: {
    // Nuxt's outdated-build check (which fires app:manifest:update → the
    // AppUpdate toast) polls _nuxt/builds/latest.json only once per interval,
    // and the FIRST poll runs one full interval after app start — the default
    // 1h means a redeploy goes unnoticed for up to an hour on a PDA left
    // open. 1 min keeps the banner timely.
    checkOutdatedBuildInterval: 60_000,
  },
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
  extends: ["../../layers/i18n", "../../layers/app-update"],
  runtimeConfig: {
    public: {
      // 127.0.0.1, not localhost: some Android ROMs (NLS-MT95) fail to resolve
      // "localhost" inside the WebView, breaking adb-reverse API access.
      apiBaseUrl: "http://127.0.0.1:3002", // override with NUXT_PUBLIC_API_BASE_URL (device builds need a LAN-reachable host)
      // Set NUXT_PUBLIC_SHOW_LOCAL_SERVER_HOST=1 to add a "Local (dev)"
      // (http://127.0.0.1:3002) entry to the /server backend picker in bundled
      // builds; always on under the dev server.
      showLocalServerHost: "",
    },
  },
});
