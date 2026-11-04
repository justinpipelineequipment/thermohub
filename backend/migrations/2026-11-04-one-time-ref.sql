-- Adds externalRef and recover to one-time schedules created before 2026-11-04 (schema.sql has them for new databases).
-- Run once: npx wrangler d1 execute thermohub --remote --file=migrations/2026-11-04-one-time-ref.sql
ALTER TABLE one_time_schedules ADD COLUMN external_ref TEXT;
ALTER TABLE one_time_schedules ADD COLUMN recover INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_time_ref ON one_time_schedules(business_id, external_ref);
