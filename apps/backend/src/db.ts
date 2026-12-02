import "dotenv/config";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDb } from "./db/client.js";
import { seedIfEmpty } from "./db/seed.js";
import { loadFlowConfig, loadBrandDateCodeFormats } from "./config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const { sql, db } = createDb();

// Migrations are applied automatically on server startup; DB_MIGRATE=off skips
// them when the schema is provisioned externally (e.g. warehouse_DB's per-
// warehouse schemas — the migration SQL hardcodes "public" FK targets and is
// not schema-agnostic).
if (process.env.DB_MIGRATE !== "off") {
  await migrate(db, { migrationsFolder: path.join(__dirname, "../drizzle") });
}

export { sql, db };
export type AppDb = typeof db;

// Auto-seed demo data on an empty database; disable with WAREHOUSE_SEED=off.
if (process.env.WAREHOUSE_SEED !== "off") {
  await seedIfEmpty(sql, db);
}

// Resolve the flow config after migrate+seed: FLOW_CONFIG env wins, else the
// warehouse_config "flow" row (created with defaults when missing).
await loadFlowConfig(db);
// Brand_config date-code display overrides (spec 2026-12-02) — layered over
// the flow config dateCodeBrandFormats map by dateCodeBrandFormats().
await loadBrandDateCodeFormats(db);
