// sync_events prune cron: deletes only rows older than the retention window
// (the id column is the external sync service's resume cursor, so recent rows
// must survive), batching until empty, and leaves recent rows untouched.

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { queryAll } from "../db/query.js";
import { sql } from "drizzle-orm";
import { setupTestDb, TEST_DATABASE_URL, type TestDb } from "../db/test-helper.js";
import { runSyncEventsPruneOnce } from "./syncEventsPrune.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

test("prune deletes old rows and keeps rows inside the retention window", async () => {
  const { db } = client;
  await db.execute(sql`DELETE FROM sync_events`);
  await db.execute(sql`
    INSERT INTO sync_events (event_type, event_data, created_date) VALUES
      ('parts.update', '{"table":"parts"}'::jsonb, now() - interval '10 days'),
      ('parts.update', '{"table":"parts"}'::jsonb, now() - interval '8 days'),
      ('parts.insert', '{"table":"parts"}'::jsonb, now() - interval '1 day'),
      ('parts.insert', '{"table":"parts"}'::jsonb, now())
  `);

  const deleted = await runSyncEventsPruneOnce(db);

  assert.equal(deleted, 2);
  const rows = await queryAll<{ age_days: number }>(db, sql`
    SELECT EXTRACT(day FROM now() - created_date)::int AS age_days
    FROM sync_events ORDER BY created_date
  `);
  assert.deepEqual(
    rows.map((r) => r.age_days),
    [1, 0]
  );
});

test("prune is idempotent — a second pass deletes nothing", async () => {
  const deleted = await runSyncEventsPruneOnce(client.db);
  assert.equal(deleted, 0);
});
