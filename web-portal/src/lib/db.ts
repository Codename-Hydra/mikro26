import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";

const globalForDb = globalThis as unknown as {
  __pgPool?: Pool;
  __schemaPromise?: Promise<void>;
};

function getPool(): Pool {
  if (!globalForDb.__pgPool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL environment variable is not set.");
    }
    globalForDb.__pgPool = new Pool({
      connectionString,
      max: 15,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }
  return globalForDb.__pgPool;
}

const SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS invite_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  note TEXT,
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
  revoked_at TIMESTAMPTZ,
  created_by_user_id UUID,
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
  status TEXT NOT NULL DEFAULT 'pending_invite' CHECK (status IN ('pending_invite', 'authorized', 'banned')),
  ban_reason TEXT,
  banned_at TIMESTAMPTZ,
  authorized_at TIMESTAMPTZ,
  invited_by_code_id UUID REFERENCES invite_codes(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS invite_redemptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invite_code_id UUID NOT NULL REFERENCES invite_codes(id) ON DELETE CASCADE,
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  redeemed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS vpn_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  common_name TEXT NOT NULL UNIQUE,
  cert_serial TEXT,
  ovpn_content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  revoked_reason TEXT,
  revoked_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_vpn_configs_user_status ON vpn_configs (user_id, status);

CREATE TABLE IF NOT EXISTS vpn_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vpn_config_id UUID REFERENCES vpn_configs(id) ON DELETE SET NULL,
  common_name TEXT NOT NULL,
  real_address TEXT,
  virtual_address TEXT,
  cipher TEXT,
  connected_since TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  disconnected_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  bytes_rx BIGINT NOT NULL DEFAULT 0,
  bytes_tx BIGINT NOT NULL DEFAULT 0,
  UNIQUE (common_name, connected_since)
);

CREATE INDEX IF NOT EXISTS idx_vpn_sessions_active ON vpn_sessions (is_active, common_name);
CREATE INDEX IF NOT EXISTS idx_vpn_sessions_config ON vpn_sessions (vpn_config_id);

CREATE TABLE IF NOT EXISTS traffic_samples (
  id BIGSERIAL PRIMARY KEY,
  sampled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  active_clients INTEGER NOT NULL DEFAULT 0,
  delta_rx BIGINT NOT NULL DEFAULT 0,
  delta_tx BIGINT NOT NULL DEFAULT 0,
  total_rx BIGINT NOT NULL DEFAULT 0,
  total_tx BIGINT NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_traffic_samples_time ON traffic_samples (sampled_at DESC);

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

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC);

CREATE TABLE IF NOT EXISTS vpn_consumed_tokens (
  jti TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_vpn_consumed_tokens_exp ON vpn_consumed_tokens (expires_at);

CREATE TABLE IF NOT EXISTS dns_query_logs (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  vpn_config_id UUID REFERENCES vpn_configs(id) ON DELETE SET NULL,
  common_name TEXT,
  client_ip TEXT NOT NULL,
  query_type TEXT NOT NULL,
  domain TEXT NOT NULL,
  queried_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dns_query_logs_user_time ON dns_query_logs (user_id, queried_at DESC);
CREATE INDEX IF NOT EXISTS idx_dns_query_logs_user_domain ON dns_query_logs (user_id, domain);
CREATE INDEX IF NOT EXISTS idx_dns_query_logs_queried_at ON dns_query_logs (queried_at DESC);

CREATE TABLE IF NOT EXISTS dns_ingest_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  inode TEXT NOT NULL DEFAULT '0',
  byte_offset BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS raspi_uptime_checks (
  id BIGSERIAL PRIMARY KEY,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_up BOOLEAN NOT NULL,
  latency_ms REAL,
  target_ip TEXT,
  error TEXT
);

CREATE INDEX IF NOT EXISTS idx_raspi_uptime_checks_time
  ON raspi_uptime_checks (checked_at DESC);
`;

export async function ensureSchema(): Promise<void> {
  if (!globalForDb.__schemaPromise) {
    globalForDb.__schemaPromise = (async () => {
      const pool = getPool();
      await pool.query(SCHEMA_SQL);
    })().catch((err) => {
      globalForDb.__schemaPromise = undefined;
      throw err;
    });
  }
  return globalForDb.__schemaPromise;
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
