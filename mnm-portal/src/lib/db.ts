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
