-- Adds the Disabled switch (Setup page): a disabled thermostat is kept Off and ignores schedules, holds and motion.
-- Run once: npx wrangler d1 execute thermohub --remote --file=migrations/2026-12-12-thermostat-disabled.sql
ALTER TABLE thermostats ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0;
