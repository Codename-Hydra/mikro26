import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import { getAdminEmail } from "./config";

const globalForDb = globalThis as unknown as {
  __mnmPgPool?: Pool;
  __mnmSchemaPromise?: Promise<void>;
};

function getPool(): Pool {
  if (!globalForDb.__mnmPgPool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL environment variable is not set.");
    }
    globalForDb.__mnmPgPool = new Pool({
      connectionString,
      max: 15,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }
  return globalForDb.__mnmPgPool;
}

const SCHEMA_SQL = `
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

CREATE TABLE IF NOT EXISTS face_people (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  note TEXT,
  cover_sample_id UUID,
  centroid REAL[],
  match_threshold REAL NOT NULL DEFAULT 0.42,
  verified_sample_count INTEGER NOT NULL DEFAULT 0,
  created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_face_people_name_lower
  ON face_people (LOWER(TRIM(name)));

CREATE TABLE IF NOT EXISTS face_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  display_number SERIAL UNIQUE,
  status TEXT NOT NULL DEFAULT 'unidentified' CHECK (status IN ('unidentified', 'identified', 'dismissed')),
  person_id UUID REFERENCES face_people(id) ON DELETE SET NULL,
  cover_sample_id UUID,
  centroid REAL[],
  sample_count INTEGER NOT NULL DEFAULT 0,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_face_groups_status_seen
  ON face_groups (status, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS face_samples (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID REFERENCES face_groups(id) ON DELETE SET NULL,
  person_id UUID REFERENCES face_people(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed', 'false_positive')),
  admin_verified BOOLEAN NOT NULL DEFAULT FALSE,
  embedding REAL[] NOT NULL,
  det_score REAL NOT NULL,
  match_cosine REAL,
  match_confidence REAL,
  quality_score REAL NOT NULL DEFAULT 0,
  bbox_norm REAL[],
  image_path TEXT NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_face_samples_group_status
  ON face_samples (group_id, status, captured_at DESC);

CREATE INDEX IF NOT EXISTS idx_face_samples_person_status
  ON face_samples (person_id, status, captured_at DESC);

CREATE TABLE IF NOT EXISTS face_sightings (
  id BIGSERIAL PRIMARY KEY,
  person_id UUID REFERENCES face_people(id) ON DELETE SET NULL,
  group_id UUID REFERENCES face_groups(id) ON DELETE SET NULL,
  sample_id UUID REFERENCES face_samples(id) ON DELETE SET NULL,
  first_seen_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL,
  frame_count INTEGER NOT NULL DEFAULT 1,
  det_score_avg REAL NOT NULL DEFAULT 0,
  det_score_peak REAL NOT NULL DEFAULT 0,
  match_cosine_avg REAL,
  match_confidence_avg REAL,
  match_confidence_peak REAL
);

CREATE INDEX IF NOT EXISTS idx_face_sightings_last_seen
  ON face_sightings (last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_face_sightings_person_seen
  ON face_sightings (person_id, last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_face_sightings_group_seen
  ON face_sightings (group_id, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS face_negative_examples (
  id BIGSERIAL PRIMARY KEY,
  target_person_id UUID REFERENCES face_people(id) ON DELETE CASCADE,
  target_group_id UUID REFERENCES face_groups(id) ON DELETE CASCADE,
  sample_id UUID REFERENCES face_samples(id) ON DELETE SET NULL,
  embedding REAL[] NOT NULL,
  created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS face_false_positives (
  id BIGSERIAL PRIMARY KEY,
  sample_id UUID REFERENCES face_samples(id) ON DELETE SET NULL,
  embedding REAL[] NOT NULL,
  bbox_norm REAL[],
  created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS face_sync_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version BIGINT NOT NULL DEFAULT 1,
  last_jetson_heartbeat_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO face_sync_meta (id, version)
VALUES (1, 1)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE face_samples ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'camera';
ALTER TABLE face_people ADD COLUMN IF NOT EXISTS threshold_override REAL;
ALTER TABLE face_sync_meta ADD COLUMN IF NOT EXISTS jetson_infer_url TEXT;
ALTER TABLE face_sync_meta ADD COLUMN IF NOT EXISTS model_spec_json JSONB;

CREATE TABLE IF NOT EXISTS face_model_snapshots (
  id BIGSERIAL PRIMARY KEY,
  sync_version BIGINT NOT NULL,
  trigger_event TEXT NOT NULL,
  people_count INTEGER NOT NULL,
  unidentified_group_count INTEGER NOT NULL,
  active_sample_count INTEGER NOT NULL,
  verified_sample_count INTEGER NOT NULL,
  negative_count INTEGER NOT NULL,
  false_positive_count INTEGER NOT NULL,
  avg_threshold REAL,
  avg_intra_cosine REAL,
  avg_inter_cosine REAL,
  min_inter_margin REAL,
  loocv_accuracy REAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_face_model_snapshots_created
  ON face_model_snapshots (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_face_model_snapshots_version
  ON face_model_snapshots (sync_version DESC);
`;

export async function ensureSchema(): Promise<void> {
  if (!globalForDb.__mnmSchemaPromise) {
    globalForDb.__mnmSchemaPromise = (async () => {
      const pool = getPool();
      await pool.query(SCHEMA_SQL);
      await pool.query(
        `INSERT INTO allowed_emails (email, role, note, added_by_email)
         VALUES ($1, 'admin', 'Primary project administrator', 'system')
         ON CONFLICT (email) DO UPDATE SET role = 'admin'`,
        [getAdminEmail()]
      );
    })().catch((err) => {
      globalForDb.__mnmSchemaPromise = undefined;
      throw err;
    });
  }
  return globalForDb.__mnmSchemaPromise;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<QueryResult<T>> {
  await ensureSchema();
  return getPool().query<T>(text, params);
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
