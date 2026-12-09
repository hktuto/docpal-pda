// i18n key-completeness check: every t('a.b.c') / $t('a.b.c') / t(`a.b.c`)
// literal key used in an app's source must exist in that app's merged locale
// dictionary (shared layer base + app file, same merge the runtime does).
//
// Template literals with ${...} cannot be resolved statically — their static
// prefix (e.g. `status.${code}` → status.) is checked instead; anything past
// the prefix is unverifiable and reported as a NOTE.
//
// Usage: node scripts/verify-i18n-keys.mjs            (check both apps)
//        node scripts/verify-i18n-keys.mjs pda        (check one app)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LANGS = ["en-US", "zh-CN", "zh-HK"];

const loadObj = (text) => {
  const js = text.replace(/export default/, "module.exports =").replace(/\} as const;/, "};");
  const m = { exports: {} };
  new Function("module", "exports", js)(m, m.exports);
  return m.exports;
};
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const hasKey = (dict, key) => {
  let cur = dict;
  for (const part of key.split(".")) {
    if (!isPlain(cur) || !(part in cur)) return false;
    cur = cur[part];
  }
  return true;
};

function walk(dir, exts, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (["node_modules", ".nuxt", ".output", "dist", ".git", "android", "public"].includes(name)) continue;
      walk(p, exts, out);
    } else if (exts.includes(extname(name))) {
      out.push(p);
    }
  }
  return out;
}

// Extract t(...)-call keys. t may be preceded by $ or nothing; the first
// argument is a string literal or a template literal (with/without ${...}).
const CALL_RE = /[$]?[^\w$.]t\s*\(\s*(['"`])((?:[^\\]|\\.)*?)\1/g;

function scanFile(path) {
  const text = readFileSync(path, "utf-8");
  const found = [];
  for (const m of text.matchAll(CALL_RE)) {
    const quote = m[1];
    const raw = m[2];
    if (quote === "`" && raw.includes("${")) {
      found.push({ key: null, unverifiable: raw });
      continue;
    }
    // unescape minimal JS escapes to get the real key
    const key = raw.replace(/\\(['"`\\])/g, "$1");
    if (/^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)*$/.test(key)) {
      found.push({ key });
    }
  }
  return found;
}

const apps = process.argv[2] ? [process.argv[2]] : ["admin", "pda"];
let failures = 0;
const unverifiable = [];
for (const app of apps) {
  const appDir = resolve(root, `apps/${app}`);
  const files = walk(appDir, [".vue", ".ts", ".js", ".mjs"]);
  // simulate the runtime merge for en-US: layer files copied first, app file
  // copied second → app wins on overlap (deep merge at any nesting depth)
  const deepInto = (src, dst) => {
    for (const k of Object.keys(src)) {
      if (isPlain(src[k]) && isPlain(dst[k])) deepInto(src[k], dst[k]);
      else dst[k] = src[k];
    }
    return dst;
  };
  const dict = deepInto(
    loadObj(readFileSync(resolve(appDir, "i18n/locales/en-US.ts"), "utf-8")),
    JSON.parse(JSON.stringify(loadObj(readFileSync(resolve(root, "layers/i18n/i18n/locales/en-US.ts"), "utf-8"))))
  );

  const used = new Map();
  const dynPrefixes = new Map();
  for (const f of files) {
    for (const item of scanFile(f)) {
      if (item.unverifiable) {
        const prefix = item.unverifiable.replace(/\$\{[^}]*\}/g, "").split(".").slice(0, -1).join(".");
        if (prefix && !dynPrefixes.has(prefix)) dynPrefixes.set(prefix, f);
        unverifiable.push(`${app}:${item.unverifiable}`);
      } else if (!used.has(item.key)) used.set(item.key, f);
    }
  }
  const missing = [...used.keys()].filter((k) => !hasKey(dict, k));
  if (missing.length) {
    failures++;
    console.error(`FAIL ${app}: ${missing.length} used keys missing from merged dictionary`);
    for (const k of missing.slice(0, 20)) console.error(`  ${k}  (${used.get(k)})`);
  } else {
    console.log(`OK ${app}: ${used.size} literal keys all present in the merged dictionary`);
  }
  const missingPrefixes = [...dynPrefixes.keys()].filter((p) => !hasKey(dict, p));
  if (missingPrefixes.length) {
    failures++;
    console.error(`FAIL ${app}: ${missingPrefixes.length} dynamic-key prefixes missing from merged dictionary`);
    for (const k of missingPrefixes.slice(0, 20)) console.error(`  ${k}.*  (${dynPrefixes.get(k)})`);
  } else {
    console.log(`OK ${app}: ${dynPrefixes.size} dynamic-key prefixes all present in the merged dictionary`);
  }
}
if (unverifiable.length) {
  console.warn(`NOTE: ${unverifiable.length} dynamic template-literal keys skipped (verify manually):`);
  for (const u of unverifiable) console.warn("  " + u);
}
process.exit(failures ? 1 : 0);
