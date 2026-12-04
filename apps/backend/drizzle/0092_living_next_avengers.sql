-- parts.mpq already exists on the upstream-synced prod DBs (HK/SZ/SH) —
-- idempotent ADD so the migration is a no-op there (pattern of 0002/0006/0007).
ALTER TABLE "parts" ADD COLUMN IF NOT EXISTS "mpq" numeric;