/**
 * Decode helper for scripts/backfill-package-scanned-datecode.mjs: resolve the
 * canonical YYWW date code for picking_packages rows that carry a scanned lot
 * but no explicit scanned date (2026-12-11 batch backfill following commit
 * 16092945). Uses the PRODUCTION resolvers (lotExactDate + dateToDateCode) so
 * the backfill stamps exactly what a new scan would stamp — no logic copy.
 *
 * Reads stdin JSON  { periods: DateCodePeriod[], items: [{id, brand, lotCode}] }
 * Writes stdout JSON { results: [{id, exactDate, canonical, error}] }
 *   exactDate  "YYYY-MM-DD" | null
 *   canonical  YYWW | null
 *   error      short skip reason | null
 *
 * Run directly:
 *   cd apps/backend && echo '{"periods":[],"items":[]}' | \
 *       node_modules/.bin/tsx scripts/backfill-scanned-datecode-decode.ts
 */
import { lotExactDate } from "../src/db/lotExactDate.js";
import { dateToDateCode } from "../src/db/dateCode.js";
import type { DateCodePeriod } from "../src/decode/codecs.js";

interface DecodeItem {
  id: string;
  brand: string | null;
  lotCode: string;
}

const input = JSON.parse(await new Promise<string>((resolve, reject) => {
  let buf = "";
  process.stdin.on("data", (c) => (buf += c));
  process.stdin.on("end", () => resolve(buf));
  process.stdin.on("error", reject);
}));

const periods: DateCodePeriod[] = Array.isArray(input.periods) ? input.periods : [];
const items: DecodeItem[] = Array.isArray(input.items) ? input.items : [];

const results = items.map((item) => {
  try {
    const brand = item.brand?.trim() || null;
    if (!brand) return { id: item.id, exactDate: null, canonical: null, error: "brand not found for picking_part_no" };
    const exactDate = lotExactDate(brand, item.lotCode, periods);
    if (!exactDate) {
      return { id: item.id, exactDate: null, canonical: null, error: `lot not decodable for brand ${brand}` };
    }
    const canonical = dateToDateCode(new Date(`${exactDate}T00:00:00Z`));
    if (!/^\d{4}$/.test(canonical)) {
      return { id: item.id, exactDate, canonical: null, error: `canonical code "${canonical}" not 4 digits` };
    }
    return { id: item.id, exactDate, canonical, error: null };
  } catch (err) {
    return { id: item.id, exactDate: null, canonical: null, error: `decode threw: ${(err as Error).message}` };
  }
});

process.stdout.write(JSON.stringify({ results }));
