-- Microcontroller & Microprocessor Project Portal (mnm.gabrielseto.dev)
-- PostgreSQL 17 Schema

CREATE TABLE IF NOT EXISTS allowed_emails (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  note TEXT,
  added_by_email TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  firebase_uid TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  domain TEXT NOT NULL,
  full_name TEXT NOT NULL,
  photo_url TEXT,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS env_readings (
  id BIGSERIAL PRIMARY KEY,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  device_ts_ms BIGINT,
  source TEXT NOT NULL DEFAULT 'opencr',
  dht_ok BOOLEAN NOT NULL DEFAULT TRUE,
  temp_c DOUBLE PRECISION,
  humidity_pct DOUBLE PRECISION,
  dht_status TEXT,
  ldr_ok BOOLEAN NOT NULL DEFAULT TRUE,
  ldr_raw INTEGER,
  ldr_voltage DOUBLE PRECISION,
  light_pct DOUBLE PRECISION
);

CREATE INDEX IF NOT EXISTS idx_env_readings_recorded_at
  ON env_readings (recorded_at DESC);

CREATE TABLE IF NOT EXISTS pir_events (
  id BIGSERIAL PRIMARY KEY,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  device_ts_ms BIGINT,
  source TEXT NOT NULL DEFAULT 'opencr',
  motion BOOLEAN NOT NULL,
  raw INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pir_events_recorded_at
  ON pir_events (recorded_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip_address TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at
  ON audit_logs (created_at DESC);

INSERT INTO allowed_emails (email, role, note, added_by_email)
VALUES ('gabrielseto@student.ub.ac.id', 'admin', 'Primary project administrator', 'system')
ON CONFLICT (email) DO UPDATE SET role = 'admin';
