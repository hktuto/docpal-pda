// One-off template fix (2026-12-03): COPAL sub-kiloohm trimmer reels print the
// resistance WITHOUT the K — "500 ohm(52)" (ST-32ETA 52), "100 ohm(101)"
// (ST-4ETB 101) — real HK scans failed with matched=false (scan_events) while
// the K-required template matched every kiloohm label. Makes the K optional
// in the qr_code_profiles COPAL/NIDEC template (exact-match guarded, so only
// the old byte-identical template is touched; re-running is a no-op).
//
// Usage (DATABASE_URL points at the target DB):
//   node apps/backend/scripts/fix-copal-subkiloohm.mjs
//
// The backend caches decode templates in-process (src/decode/cache.ts) —
// restart the backend (or save any admin supplier-profile) after running.

import postgres from "postgres";
import "dotenv/config";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const sql = postgres(process.env.DATABASE_URL);

const OLD = String.raw`(?:\s{2,}\d+K\s+[Oo][Hh][Mm]\((?<resCode>\d+)\))?`;
const NEW = String.raw`(?:\s{2,}\d+[Kk]?\s+[Oo][Hh][Mm]\((?<resCode>\d+)\))?`;

const rows = await sql`
  SELECT qp.id, bc.brand, qp.name
  FROM qr_code_profiles qp
  JOIN brand_config bc ON bc.id = qp.brand_config_id
  WHERE position(${OLD} in qp.qr_template) > 0 AND qp.active = true`;

if (rows.length === 0) {
  console.log("no active qr_code_profiles rows carry the old COPAL template — nothing to do");
  await sql.end();
  process.exit(0);
}

for (const r of rows) {
  const res = await sql`
    UPDATE qr_code_profiles
    SET qr_template = replace(qr_template, ${OLD}, ${NEW}),
        last_update_date = now()
    WHERE id = ${r.id}`;
  console.log(`updated ${r.brand}/${r.name} (${r.id}) — ${res.count} row(s)`);
}

// sanity: no old-template rows remain
const left = await sql`
  SELECT count(*)::int AS n FROM qr_code_profiles WHERE position(${OLD} in qr_template) > 0 AND active = true`;
console.log(`remaining old-template rows: ${left[0].n}`);
await sql.end();
