-- ThermoHub cloud database (Cloudflare D1 / SQLite).
-- Apply with: npx wrangler d1 execute thermohub --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS businesses (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  tenant_id       TEXT UNIQUE,          -- Microsoft Entra tenant ID (tid claim)
  tenant_domain   TEXT,
  hub_token_hash  TEXT,                 -- SHA-256 of the hub's secret token
  hub_last_seen   INTEGER,
  hub_version     TEXT,
  config_version  INTEGER NOT NULL DEFAULT 0,  -- bumped on any change the hub must pick up
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS buildings (
  id           TEXT PRIMARY KEY,
  business_id  TEXT NOT NULL REFERENCES businesses(id),
  name         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_buildings_business ON buildings(business_id);

-- data: JSON { occupied, unoccupied, days, motionRule, recovery, localAdjust }
CREATE TABLE IF NOT EXISTS schedules (
  id           TEXT PRIMARY KEY,
  business_id  TEXT NOT NULL REFERENCES businesses(id),
  name         TEXT NOT NULL,
  data         TEXT NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_schedules_business ON schedules(business_id);

-- One-time schedules: hold these setpoints from start to end. At the start the API's timer puts a hold on each target
-- (a building's thermostats are looked up then); once ended it's deleted.
CREATE TABLE IF NOT EXISTS one_time_schedules (
  id              TEXT PRIMARY KEY,
  business_id     TEXT NOT NULL REFERENCES businesses(id),
  name            TEXT NOT NULL,
  heat            REAL NOT NULL,
  cool            REAL NOT NULL,
  start_ts        INTEGER NOT NULL,
  end_ts          INTEGER NOT NULL,
  building_ids    TEXT NOT NULL DEFAULT '[]',   -- JSON array: every thermostat in these buildings
  thermostat_ids  TEXT NOT NULL DEFAULT '[]',   -- JSON array: plus these thermostats
  started         INTEGER NOT NULL DEFAULT 0,   -- 1 once its holds have been put on
  created_by      TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  external_ref    TEXT,                         -- an outside system's own id (e.g. a booking), unique per business
  recover         INTEGER NOT NULL DEFAULT 0    -- 1 = start early (up to 2 h) to be at temperature by the start
);
CREATE INDEX IF NOT EXISTS idx_one_time_business ON one_time_schedules(business_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_time_ref ON one_time_schedules(business_id, external_ref);

-- Desired settings are set from the dashboard; state is reported by the hub.
CREATE TABLE IF NOT EXISTS thermostats (
  id           TEXT PRIMARY KEY,
  business_id  TEXT NOT NULL REFERENCES businesses(id),
  building_id  TEXT REFERENCES buildings(id),   -- NULL until an admin places it
  schedule_id  TEXT REFERENCES schedules(id),
  name         TEXT NOT NULL,
  entity       TEXT NOT NULL,                   -- Home Assistant entity id on the hub
  model        TEXT,
  mode         TEXT NOT NULL DEFAULT 'auto',
  disabled     INTEGER NOT NULL DEFAULT 0,      -- 1: kept Off, ignores schedules/holds/motion (Setup → Disable)
  hold        TEXT,                            -- JSON manual hold, or NULL
  hold_seq     INTEGER NOT NULL DEFAULT 0,      -- bumped on hold/resume so the hub applies it once
  state        TEXT,                            -- JSON last report from the hub
  reported_at  INTEGER,
  UNIQUE (business_id, entity)
);
CREATE INDEX IF NOT EXISTS idx_thermostats_business ON thermostats(business_id);

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  business_id   TEXT NOT NULL REFERENCES businesses(id),
  email         TEXT NOT NULL,                  -- lowercase work email (Microsoft 365 sign-in name)
  name          TEXT NOT NULL,
  role          TEXT NOT NULL,                  -- business_admin | building_manager | viewer
  building_ids  TEXT NOT NULL DEFAULT '[]',     -- JSON array; empty = all buildings
  oid           TEXT,                           -- Entra object id, recorded at first sign-in
  UNIQUE (business_id, email)
);

-- Keys for outside systems calling the API. A key acts as a user of its business with this role.
CREATE TABLE IF NOT EXISTS api_keys (
  id            TEXT PRIMARY KEY,
  business_id   TEXT NOT NULL REFERENCES businesses(id),
  name          TEXT NOT NULL,                  -- e.g. the integrator's name; shown in the activity log
  role          TEXT NOT NULL,                  -- business_admin | building_manager | viewer
  building_ids  TEXT NOT NULL DEFAULT '[]',     -- JSON array; empty = all buildings
  key_hash      TEXT NOT NULL UNIQUE,           -- SHA-256 of the key (the key itself is shown once)
  key_prefix    TEXT NOT NULL,                  -- first characters, to tell keys apart
  created_at    INTEGER NOT NULL,
  created_by    TEXT NOT NULL,
  last_used     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_api_keys_business ON api_keys(business_id);

CREATE TABLE IF NOT EXISTS audit (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  ts             INTEGER NOT NULL,
  business_id    TEXT NOT NULL,
  user_name      TEXT NOT NULL,
  text           TEXT NOT NULL,
  thermostat_id  TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_business_ts ON audit(business_id, ts DESC);

-- Motion periods, recorded from hub reports (occupied false -> true -> false). Kept one year.
CREATE TABLE IF NOT EXISTS motion (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id    TEXT NOT NULL,
  thermostat_id  TEXT NOT NULL,
  start_ts       INTEGER NOT NULL,
  end_ts         INTEGER                        -- NULL while motion continues
);
CREATE INDEX IF NOT EXISTS idx_motion_business_start ON motion(business_id, start_ts);
CREATE INDEX IF NOT EXISTS idx_motion_thermostat_open ON motion(thermostat_id, end_ts);
