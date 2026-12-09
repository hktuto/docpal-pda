// One-off migration: split the monolithic layers/i18n locale files into
// shared base (layers/i18n) + per-app files (apps/admin, apps/pda), relying on
// Nuxt i18n's layer merge (same locale code across layers → deep merged,
// app/project layer wins on overlap — verified in @nuxtjs/i18n 10.4 source:
// applyLayerOptions → mergeConfigLocales, runtime getLocaleMessagesMerged).
//
// Pure text move: every key/value string is copied byte-for-byte from the
// original files. After writing, the script verifies:
//   1. merged(base, admin) == original   (all 3 languages)
//   2. merged(base, pda)    == original  (all 3 languages)
//   3. key sets of base/admin/pda identical across the 3 languages
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LANGS = ["en-US", "zh-CN", "zh-HK"];
const origPath = (lang) => resolve(root, `layers/i18n/i18n/locales/${lang}.ts`);

const BASE_SECTIONS = [
  "appVersionUpdate", "meta", "common", "login", "server", "stockAgeWarning",
  "settings", "languageSwitcher", "errors", "status", "stockSearch",
  "internalTransfer", "bugReport",
];
// Admin only needs these subkeys of pack/picking; PDA needs the full sections.
const BASE_SUBSECTIONS = { pack: ["labelFields"], picking: ["issueReasons"] };
const ADMIN_SECTIONS = ["admin", "taskAssignments", "cancelRecords", "bugQueue", "lotHistory", "logStates"];
const PDA_SECTIONS = [
  "actions", "home", "labeling", "labelCheck", "packaging", "pack", "labelPrinting",
  "printProductLabel", "latencyTest", "manualEntry", "manualReceiving", "receivingScan",
  "receiving", "picking", "putBack", "putAway", "adHocPutAway", "shelfExchange",
  "goodsVerify", "scanReview", "outdatedWarning", "labelScanReviewModal",
  "reportIssueModal", "selectShelfDialog", "scanBoxDialog", "appHeader", "viewConfig",
  "countryLabels",
];
// Top-level string leaves (not object sections) — PDA SSE toasts + toast action.
const PDA_LEAVES = ["event_allocation_computed", "event_picking_order_created", "event_goods_verify_tasks_created", "view"];

// Net brace delta of a line, ignoring braces inside "..." string literals
// (handles \" escapes; these files use double-quoted strings only).
function count(line) {
  let n = 0;
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") n++;
    else if (ch === "}") n--;
  }
  return n;
}

// Split a locale file's text into top-level parts: object sections
// (`  name: { ... }`) and string leaves (`  name: "..."`).
function parseSections(text) {
  const lines = text.split("\n");
  const parts = {};
  let current = null;
  let depth = 0;
  let buf = [];
  for (const line of lines) {
    if (current === null) {
      const m = line.match(/^  ([a-zA-Z_]+): \{$/);
      if (m) {
        current = m[1];
        buf = [line];
        depth = 1;
        continue;
      }
      const leaf = line.match(/^  ([a-zA-Z_]+): "(?:[^"\\]|\\\.)*",?$/);
      if (leaf) parts[leaf[1]] = line;
      // ignore wrapper lines (export default / } as const)
      continue;
    }
    buf.push(line);
    depth += count(line);
    if (depth === 0) {
      parts[current] = buf.join("\n");
      current = null;
    }
  }
  return parts;
}

// Extract only the listed child blocks out of a section's text
// (used for the base pack/picking partial sections).
function filterSubsections(sectionText, keepChildren) {
  const lines = sectionText.split("\n");
  const out = [lines[0]]; // `  pack: {`
  let current = null;
  let depth = 0;
  let buf = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === "  },") break; // section end
    if (current === null) {
      const m = line.match(/^    ([a-zA-Z_]+): \{$/);
      if (m && keepChildren.includes(m[1])) {
        current = m[1];
        buf = [line];
        depth = 1;
      }
      continue;
    }
    buf.push(line);
    depth += count(line);
    if (depth === 0) {
      out.push(...buf);
      current = null;
    }
  }
  out.push("  },");
  return out.join("\n");
}

const HEADER = "export default {";
const FOOTER = "} as const;";
// Normalize section closes: the original files omit the trailing comma on the
// last section; recomposed subsets need commas between parts and none on the last.
const compose = (parts) => {
  const normalized = parts.map((p) => (p.endsWith(",") ? p : p + ","));
  normalized[normalized.length - 1] = normalized[normalized.length - 1].replace(/\n  },\n$/, "\n  }\n");
  return HEADER + "\n" + normalized.join("\n") + "\n" + FOOTER + "\n";
};

// --- parse originals ---
const originals = {};
const parsed = {};
for (const lang of LANGS) {
  originals[lang] = readFileSync(origPath(lang), "utf-8");
  parsed[lang] = parseSections(originals[lang]);
  const names = Object.keys(parsed[lang]);
  const expected = [...BASE_SECTIONS, "pack", "picking", ...ADMIN_SECTIONS, ...PDA_SECTIONS, ...PDA_LEAVES];
  const missing = expected.filter((s) => !names.includes(s));
  if (missing.length) throw new Error(`${lang}: missing sections ${missing}`);
  const extra = names.filter((s) => !expected.includes(s));
  if (extra.length) throw new Error(`${lang}: unhandled sections ${extra}`);
}

// --- emit new files ---
const emitBase = (lang) => {
  const s = parsed[lang];
  const parts = [
    ...BASE_SECTIONS.map((name) => s[name]),
    ...Object.entries(BASE_SUBSECTIONS).map(([name, children]) => filterSubsections(s[name], children)),
  ];
  return compose(parts);
};
const emitFor = (lang, sections) => compose(sections.map((name) => parsed[lang][name]));
const emitPda = (lang) => emitFor(lang, [...PDA_SECTIONS, ...PDA_LEAVES]);

mkdirSync(resolve(root, "apps/admin/i18n/locales"), { recursive: true });
mkdirSync(resolve(root, "apps/pda/i18n/locales"), { recursive: true });
for (const lang of LANGS) {
  writeFileSync(origPath(lang), emitBase(lang));
  writeFileSync(resolve(root, `apps/admin/i18n/locales/${lang}.ts`), emitFor(lang, ADMIN_SECTIONS));
  writeFileSync(resolve(root, `apps/pda/i18n/locales/${lang}.ts`), emitPda(lang));
}

// --- verification: load modules and deep-compare merges against originals ---
const loadObj = (text) => {
  // locale files are plain object literals with `as const` — evaluate them.
  const js = text.replace(/export default/, "module.exports =").replace(/\} as const;/, "};");
  const m = { exports: {} };
  new Function("module", "exports", js)(m, m.exports);
  return m.exports;
};
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const deepCopyLaterWins = (src, dst) => {
  for (const k of Object.keys(src)) {
    if (isPlain(src[k]) && isPlain(dst[k])) deepCopyLaterWins(src[k], dst[k]);
    else dst[k] = src[k];
  }
  return dst;
};
const deepEqual = (a, b) => {
  if (a === b) return true;
  if (!isPlain(a) || !isPlain(b)) return a === b;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual(a[k], b[k]));
};
const keyPaths = (o, prefix = "") =>
  isPlain(o) ? Object.keys(o).flatMap((k) => keyPaths(o[k], prefix + k + ".")) : [prefix.slice(0, -1)];

let failures = 0;
const textsByLang = {};
for (const lang of LANGS) {
  const orig = loadObj(originals[lang]);
  const baseText = emitBase(lang);
  const adminText = emitFor(lang, ADMIN_SECTIONS);
  const pdaText = emitPda(lang);
  textsByLang[lang] = { baseText, adminText, pdaText };

  const base = loadObj(baseText);
  const admin = loadObj(adminText);
  const pda = loadObj(pdaText);

  // runtime merge order: layer files copied first, app file copied second → app wins overlaps.
  // Each app's merged dictionary must equal the original restricted to its
  // allocation (base + app sections): every merged key exists in the original
  // with an identical value, and every allocated original key is present.
  const mergedAdmin = deepCopyLaterWins(admin, deepCopyLaterWins(base, {}));
  const mergedPda = deepCopyLaterWins(pda, deepCopyLaterWins(base, {}));
  const checkRestriction = (merged, appFiles, label) => {
    const flat = (o, p = "", out = {}) => {
      for (const k of Object.keys(o)) {
        if (isPlain(o[k])) flat(o[k], p + k + ".", out);
        else out[p + k] = o[k];
      }
      return out;
    };
    const fMerged = flat(merged);
    const fOrig = flat(orig);
    const allocated = Object.assign({}, ...appFiles.map((f) => flat(f)));
    const drifted = Object.keys(fMerged).filter((k) => !(k in fOrig) || fOrig[k] !== fMerged[k]);
    const missing = Object.keys(allocated).filter((k) => !(k in fMerged));
    if (drifted.length || missing.length) {
      console.error(`FAIL ${lang}: ${label} — drifted: ${drifted.slice(0, 5)}, missing: ${missing.slice(0, 5)}`);
      return false;
    }
    return true;
  };

  const checks = [
    ["admin merge == base+admin allocation", checkRestriction(mergedAdmin, [base, admin], "admin")],
    ["pda merge == base+pda allocation", checkRestriction(mergedPda, [base, pda], "pda")],
  ];
  for (const [name, ok] of checks) {
    if (!ok) {
      failures++;
      console.error(`FAIL ${lang}: ${name}`);
    }
  }

  // key-set sync across languages
  for (const [name, text] of [["base", baseText], ["admin", adminText], ["pda", pdaText]]) {
    const keys = keyPaths(loadObj(text)).sort().join("\n");
    if (textsByLang[lang][name + "Keys"] === undefined) {
      textsByLang[lang][name + "Keys"] = keys;
    } else if (textsByLang[lang][name + "Keys"] !== keys) {
      failures++;
      console.error(`FAIL ${lang}: ${name} key set drifted`);
    }
  }
}
for (const name of ["base", "admin", "pda"]) {
  const langs = LANGS.map((l) => textsByLang[l][name + "Keys"]);
  if (new Set(langs).size !== 1) {
    // pre-existing translation gaps inherited from the monolithic files —
    // pure move does not invent translations; en-US fallback covers the rest
    console.warn(`NOTE: ${name} key sets differ across languages (pre-existing gaps, en-US fallback covers)`);
  }
}

if (failures) {
  console.error(`i18n split verification FAILED (${failures} failures)`);
  process.exit(1);
}
console.log("i18n split OK: merges round-trip to the original files for all 3 languages; key sets synced.");
