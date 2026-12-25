// LabelPrintRulesPanel.vue template regression (BUG-079 follow-up, owner
// 2026-12-25): the chunk-toggle change handler used `chunkBy.value[...]`
// inside the template — `<script setup>` refs auto-unwrap there, so
// `.value` is undefined and clicking the 切件 checkbox crashed with
// "Cannot set properties of undefined", making the chunk mode (and the
// MPQ-override → chunk path) unreachable. No component-mount test infra
// exists (vitest node env, no @vue/test-utils), so this guards the CLASS
// of bug statically: the template block must not reference `.value`.
import { test } from "vitest";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import path from "path";

const SFC = path.resolve(__dirname, "../components/picking/LabelPrintRulesPanel.vue");

function templateBlock(src: string): string {
  const start = src.indexOf("<template>");
  const scriptStart = src.indexOf("<script", start);
  assert.ok(start >= 0 && scriptStart > start, "SFC must have a template before script");
  return src.slice(start, scriptStart);
}

test("LabelPrintRulesPanel template never dereferences .value (refs auto-unwrap in script setup)", () => {
  const src = readFileSync(SFC, "utf8");
  const tpl = templateBlock(src);
  const offenders = tpl.split("\n").filter((l) => /\.value\b/.test(l));
  assert.deepEqual(offenders, []);
});

test("chunk-toggle change handler assigns through the auto-unwrapped ref", () => {
  const src = readFileSync(SFC, "utf8");
  const tpl = templateBlock(src);
  // The fixed handler shape (mutating the Record inside the ref).
  assert.ok(
    /@change="chunkBy\[match\.ruleId\] = \(\$event\.target as HTMLInputElement\)\.checked"/.test(tpl),
    "chunk toggle @change must set chunkBy[match.ruleId] (no .value)"
  );
});
