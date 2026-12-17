// Tests for scripts/convert-ncc-datecodes-after-restore.ts — the nightly
// post-restore NCC MMYY→YYWW date-code conversion (owner request 2026-12-17).
//
// Pure-logic tests cover the owner's detection rule (first pair 01–12 = month,
// second pair 13–32 = year 2013–2032 → MMYY; first pair ≥13 = canonical YYWW;
// everything else listed as unparseable, never rewritten) and the upstream-sync
// gate. CLI tests run the script against TEST_DATABASE_URL: dry run writes
// nothing, --apply converts exactly the MMYY rows and is idempotent, and a
// --after with no newer rows trips the "upstream 沒有 sync 新數據" skip branch
// (exit 3, nothing written).

import { before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { reseed, setupTestDb, TEST_DATABASE_URL, type TestDb } from "./test-helper.js";
import {
  classifyDateCode,
  mmyyToYyww,
  syncGateDecision,
} from "./nccDateCodeConvert.js";

const require = createRequire(import.meta.url);
const tsxCli = require.resolve("tsx/cli");
const scriptPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../scripts/convert-ncc-datecodes-after-restore.ts"
);

let client: TestDb;

// ---------------------------------------------------------------------------
// Pure logic
// ---------------------------------------------------------------------------

test("classifyDateCode: owner examples — 0425/1224 are MMYY, 2611/2632 are YYWW", () => {
  assert.equal(classifyDateCode("0425").kind, "mmyy");
  assert.equal(classifyDateCode("1224").kind, "mmyy");
  assert.equal(classifyDateCode("2611").kind, "yyww");
  assert.equal(classifyDateCode("2632").kind, "yyww");
});

test("classifyDateCode: MMYY window boundaries", () => {
  assert.equal(classifyDateCode("0113").kind, "mmyy"); // Jan 2013 — earliest
  assert.equal(classifyDateCode("1232").kind, "mmyy"); // Dec 2032 — latest
  assert.equal(classifyDateCode("0112").kind, "unparseable"); // year 2012 < 13
  assert.equal(classifyDateCode("1233").kind, "unparseable"); // year 2033 > 32
  assert.equal(classifyDateCode("0013").kind, "unparseable"); // month 00 — neither MMYY nor YYWW
  assert.equal(classifyDateCode("2099").kind, "unparseable"); // first pair ≥13 but week 99 impossible
  assert.equal(classifyDateCode("1313").kind, "yyww"); // first pair ≥13 → YYWW week 13
  assert.equal(classifyDateCode("2603").kind, "yyww"); // first pair ≥13 → YYWW week 3
});

test("classifyDateCode: YYWW and garbage handling", () => {
  assert.equal(classifyDateCode("2653").kind, "yyww"); // week 53 ok
  assert.equal(classifyDateCode("2654").kind, "unparseable"); // week 54 impossible
  assert.equal(classifyDateCode("2600").kind, "unparseable"); // week 00
  assert.equal(classifyDateCode("12ab").kind, "unparseable");
  assert.equal(classifyDateCode("261").kind, "unparseable"); // not 4 digits
  assert.equal(classifyDateCode("").kind, "unparseable");
  assert.equal(classifyDateCode(null).kind, "unparseable");
  assert.equal(classifyDateCode(undefined).kind, "unparseable");
});

test("mmyyToYyww: month 15th → canonical YYWW via the production helper", () => {
  assert.equal(mmyyToYyww("0425"), "2516"); // 2025-04-15 = ISO week 16
  assert.equal(mmyyToYyww("1224"), "2450"); // 2024-12-15 = ISO week 50
  assert.equal(mmyyToYyww("0113"), "1303"); // 2013-01-15 = ISO week 3
  assert.equal(mmyyToYyww("0326"), "2611"); // 2026-03-15 = ISO week 11
  assert.equal(mmyyToYyww("1126"), "2646"); // owner ref: renders back as 2611
  assert.equal(mmyyToYyww("1026"), "2642"); // owner ref: renders back as 2610
  assert.equal(mmyyToYyww("0126"), "2603"); // owner ref: renders back as 2601
  assert.equal(mmyyToYyww("0826"), "2633"); // owner ref: renders back as 2608
  assert.throws(() => mmyyToYyww("2611")); // never a conversion target
});

test("syncGateDecision: no row newer than backup → skip + owner message", () => {
  const after = new Date("2026-12-17T12:30:00Z");
  const d = syncGateDecision(new Date("2026-12-16T05:00:00Z"), 0, after);
  assert.equal(d.proceed, false);
  assert.match(d.reason, /upstream 沒有 sync 新數據/);
  assert.match(d.reason, /2026-12-17T12:30:00/);
  assert.match(d.reason, /2026-12-16T05:00:00/);
});

test("syncGateDecision: rows newer than backup → proceed", () => {
  const after = new Date("2026-12-17T12:30:00Z");
  const d = syncGateDecision(new Date("2026-12-17T13:05:00Z"), 412, after);
  assert.equal(d.proceed, true);
  assert.match(d.reason, /412/);
});

// ---------------------------------------------------------------------------
// CLI against TEST_DATABASE_URL
// ---------------------------------------------------------------------------

async function rows(query: ReturnType<typeof sql>): Promise<Record<string, any>[]> {
  return (await client.db.execute(query)) as unknown as Record<string, any>[];
}

async function dateCodeOf(id: string): Promise<string | null> {
  const r = await rows(sql`SELECT date_code FROM inventory_lots WHERE id = ${id}`);
  return (r[0]?.date_code as string) ?? null;
}

async function runCli(extra: string[] = []): Promise<{ out: string; code: number }> {
  try {
    const out = execFileSync(process.execPath, [tsxCli, scriptPath, ...extra], {
      env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { out, code: 0 };
  } catch (err: any) {
    return { out: `${err.stdout ?? ""}${err.stderr ?? ""}`, code: err.status ?? 1 };
  }
}

const ids = {
  mmyy1: "ncc-lot-0425",
  mmyy2: "ncc-lot-1224",
  yyww: "ncc-lot-2611",
  weird: "ncc-lot-1111",
  nonNcc: "other-lot-0425",
};

async function makeWorld(): Promise<void> {
  await reseed(client);
  await client.db.execute(sql`DELETE FROM inventory_lots`);
  await client.db.execute(sql`
    INSERT INTO inventory_lots
      (id, part_no, wcl_item_no, date_code, lot_code, org_id, sub_inventory_code, total_qty, created_date, last_update_date)
    VALUES
      (${ids.mmyy1}, 'NCC-PART-1', 'NCC-1', '0425', 'L1', 2, 'STORE1', 5, now(), '2026-12-16T05:00:00Z'),
      (${ids.mmyy2}, 'NCC-PART-2', 'NCC-2', '1224', 'L2', 2, 'STORE1', 5, now(), '2026-12-16T05:00:00Z'),
      (${ids.yyww},  'NCC-PART-3', 'NCC-3', '2611', 'L3', 2, 'STORE1', 5, now(), '2026-12-16T05:00:00Z'),
      (${ids.weird}, 'NCC-PART-4', 'NCC-4', '1111', 'L4', 2, 'STORE1', 5, now(), '2026-12-16T05:00:00Z'),
      (${ids.nonNcc},'OTHER-PART', 'KOA-1', '0425', 'L5', 2, 'STORE1', 5, now(), '2026-12-16T05:00:00Z')`);
}

before(async () => {
  client = await setupTestDb();
});

test("dry run lists exactly the MMYY NCC rows, writes nothing, non-NCC untouched", async () => {
  await makeWorld();
  const { out, code } = await runCli(["--skip-sync-check"]);
  assert.equal(code, 0);
  assert.match(out, /convert=2/);
  assert.match(out, /alreadyYYWW=1/);
  assert.match(out, /unparseable=1/);
  assert.match(out, /0425 -> 2516/);
  assert.match(out, /1224 -> 2450/);
  assert.match(out, /UNPARSEABLE '1111'/);
  assert.match(out, /DRY RUN/);
  // untouched
  assert.equal(await dateCodeOf(ids.mmyy1), "0425");
  assert.equal(await dateCodeOf(ids.mmyy2), "1224");
  assert.equal(await dateCodeOf(ids.nonNcc), "0425");
});

test("sync gate: no row newer than --after → skip branch, exit 3, nothing written", async () => {
  await makeWorld();
  // All seeded last_update_date = 2026-12-16; a later backup instant means no
  // upstream sync happened since the backup.
  const { out, code } = await runCli(["--after", "2026-12-17T12:30:00Z"]);
  assert.equal(code, 3);
  assert.match(out, /upstream 沒有 sync 新數據/);
  assert.match(out, /notify owner/i);
  assert.equal(await dateCodeOf(ids.mmyy1), "0425");
  assert.equal(await dateCodeOf(ids.mmyy2), "1224");
});

test("sync gate: row newer than --after → proceeds into conversion dry run", async () => {
  await makeWorld();
  const { out, code } = await runCli(["--after", "2026-12-15T00:00:00Z"]);
  assert.equal(code, 0);
  assert.match(out, /newer than backup 2026-12-15T00:00:00/);
  assert.match(out, /convert=2/);
});

test("--apply converts exactly the MMYY NCC rows, guarded; re-run is a no-op", async () => {
  await makeWorld();
  const { out, code } = await runCli(["--skip-sync-check", "--apply"]);
  assert.equal(code, 0);
  assert.match(out, /APPLIED — 2 NCC lot/);
  assert.equal(await dateCodeOf(ids.mmyy1), "2516");
  assert.equal(await dateCodeOf(ids.mmyy2), "2450");
  assert.equal(await dateCodeOf(ids.yyww), "2611");
  assert.equal(await dateCodeOf(ids.weird), "1111");
  assert.equal(await dateCodeOf(ids.nonNcc), "0425");

  // Idempotent: converted rows are now YYWW, nothing left to do.
  const again = await runCli(["--skip-sync-check", "--apply"]);
  assert.equal(again.code, 0);
  assert.match(again.out, /Nothing to convert/);
  assert.equal(await dateCodeOf(ids.mmyy1), "2516");
});

test("apply without --after or --skip-sync-check is a usage error (exit 2)", async () => {
  await makeWorld();
  const { code } = await runCli(["--apply"]);
  assert.equal(code, 2);
  assert.equal(await dateCodeOf(ids.mmyy1), "0425");
});

test("invalid --after is a usage error (exit 2)", async () => {
  const { code } = await runCli(["--after", "not-a-date"]);
  assert.equal(code, 2);
});
