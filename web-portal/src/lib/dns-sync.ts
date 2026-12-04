import { query, withTransaction } from "./db";
import { syncVpnTraffic } from "./traffic-sync";
import { readDnsLogs, type LiveVpnClient } from "./vpn-helper";

const globalForDns = globalThis as unknown as {
  __dnsSyncPromise?: Promise<number>;
  __dnsLastPruneAt?: number;
};

interface SessionOwnerRow {
  vpn_config_id: string;
  common_name: string;
  virtual_address: string;
  connected_since: Date;
  disconnected_at: Date | null;
  is_active: boolean;
  user_id: string;
}

interface ConfigOwnerRow {
  id: string;
  user_id: string;
  common_name: string;
}

function matchSessionOwner(
  clientIp: string,
  queriedAtMs: number,
  sessionsByIp: Map<string, SessionOwnerRow[]>,
  liveClientByIp: Map<string, LiveVpnClient>,
  configByCn: Map<string, ConfigOwnerRow>
): { userId: string | null; configId: string | null; commonName: string | null } {
  const candidates = sessionsByIp.get(clientIp);
  if (candidates && candidates.length > 0) {
    for (const s of candidates) {
      const startMs = s.connected_since.getTime();
      const endMs = s.disconnected_at ? s.disconnected_at.getTime() : Number.POSITIVE_INFINITY;
      // Allow slight clock/sync tolerance (5s before connect, 15s after disconnect)
      if (startMs <= queriedAtMs + 5_000 && (s.is_active || endMs >= queriedAtMs - 15_000)) {
        return {
          userId: s.user_id,
          configId: s.vpn_config_id,
          commonName: s.common_name,
        };
      }
    }
  }

  const live = liveClientByIp.get(clientIp);
  if (live) {
    const cfg = configByCn.get(live.commonName);
    if (cfg) {
      return {
        userId: cfg.user_id,
        configId: cfg.id,
        commonName: cfg.common_name,
      };
    }
  }

  return { userId: null, configId: null, commonName: null };
}

/**
 * Tails new entries from dnsmasq's query log via the privileged helper,
 * resolves each client tunnel IP to its owning VPN session & user at query time,
 * and persists the queries atomically with the log byte-offset cursor.
 */
export async function syncDnsQueries(): Promise<number> {
  if (globalForDns.__dnsSyncPromise) {
    return globalForDns.__dnsSyncPromise;
  }

  globalForDns.__dnsSyncPromise = (async () => {
    let liveStatus = await syncVpnTraffic(false).catch(() => null);

    let totalInserted = 0;

    for (let batch = 0; batch < 20; batch++) {
      await query(
        `INSERT INTO dns_ingest_state (id, inode, byte_offset)
         VALUES (1, '0', 0)
         ON CONFLICT (id) DO NOTHING`
      );
      const stateRes = await query<{ inode: string; byte_offset: string }>(
        `SELECT inode, byte_offset::text FROM dns_ingest_state WHERE id = 1`
      );
      const curInode = stateRes.rows[0]?.inode ?? "0";
      const curOffset = Number(stateRes.rows[0]?.byte_offset ?? 0);

      const readRes = await readDnsLogs(curInode, curOffset);
      const entries = Array.isArray(readRes.entries) ? readRes.entries : [];

      if (entries.length === 0) {
        if (readRes.inode !== curInode || readRes.offset !== curOffset) {
          await query(
            `UPDATE dns_ingest_state
             SET inode = $1, byte_offset = $2, updated_at = NOW()
             WHERE id = 1`,
            [readRes.inode, readRes.offset]
          );
        }
        if (!readRes.hasMore) break;
        continue;
      }

      const loadAttributionMaps = async () => {
        let minTs = Number.POSITIVE_INFINITY;
        for (const e of entries) {
          const ms = Date.parse(e.ts);
          if (!Number.isNaN(ms) && ms < minTs) {
            minTs = ms;
          }
        }
        const lookbackIso = Number.isFinite(minTs)
          ? new Date(minTs - 60 * 60 * 1000).toISOString()
          : new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

        const [sessionsRes, configsRes] = await Promise.all([
          query<SessionOwnerRow>(
            `SELECT s.vpn_config_id,
                    s.common_name,
                    s.virtual_address,
                    s.connected_since,
                    s.disconnected_at,
                    s.is_active,
                    c.user_id
             FROM vpn_sessions s
             JOIN vpn_configs c ON c.id = s.vpn_config_id
             WHERE s.virtual_address IS NOT NULL
               AND (s.is_active = TRUE OR s.disconnected_at >= $1)
             ORDER BY s.connected_since DESC`,
            [lookbackIso]
          ),
          query<ConfigOwnerRow>(`SELECT id, user_id, common_name FROM vpn_configs`),
        ]);

        const sessionsByIp = new Map<string, SessionOwnerRow[]>();
        for (const s of sessionsRes.rows) {
          const list = sessionsByIp.get(s.virtual_address);
          if (list) list.push(s);
          else sessionsByIp.set(s.virtual_address, [s]);
        }

        const liveClientByIp = new Map<string, LiveVpnClient>();
        if (liveStatus) {
          for (const c of liveStatus.clients) {
            if (c.virtualAddress) {
              liveClientByIp.set(c.virtualAddress, c);
            }
          }
        }

        const configByCn = new Map<string, ConfigOwnerRow>();
        for (const cfg of configsRes.rows) {
          configByCn.set(cfg.common_name, cfg);
        }

        return { sessionsByIp, liveClientByIp, configByCn };
      };

      let maps = await loadAttributionMaps();
      const hasUnmatched = entries.some((entry) => {
        const ms = Date.parse(entry.ts);
        if (Number.isNaN(ms)) return false;
        return !matchSessionOwner(
          entry.clientIp,
          ms,
          maps.sessionsByIp,
          maps.liveClientByIp,
          maps.configByCn
        ).userId;
      });
      if (hasUnmatched) {
        liveStatus = await syncVpnTraffic(true).catch(() => liveStatus);
        maps = await loadAttributionMaps();
      }

      const userIds: (string | null)[] = [];
      const configIds: (string | null)[] = [];
      const commonNames: (string | null)[] = [];
      const clientIps: string[] = [];
      const queryTypes: string[] = [];
      const domains: string[] = [];
      const queriedAts: string[] = [];

      for (const entry of entries) {
        const ms = Date.parse(entry.ts);
        if (Number.isNaN(ms)) continue;
        const owner = matchSessionOwner(
          entry.clientIp,
          ms,
          maps.sessionsByIp,
          maps.liveClientByIp,
          maps.configByCn
        );
        // Skip unattributed probes unless tied to a registered portal user
        if (!owner.userId) continue;

        userIds.push(owner.userId);
        configIds.push(owner.configId);
        commonNames.push(owner.commonName);
        clientIps.push(entry.clientIp);
        queryTypes.push(entry.qtype.slice(0, 24));
        domains.push(entry.domain.slice(0, 253));
        queriedAts.push(new Date(ms).toISOString());
      }

      await withTransaction(async (client) => {
        if (userIds.length > 0) {
          await client.query(
            `INSERT INTO dns_query_logs (
               user_id, vpn_config_id, common_name, client_ip, query_type, domain, queried_at
             )
             SELECT *
             FROM UNNEST(
               $1::uuid[],
               $2::uuid[],
               $3::text[],
               $4::text[],
               $5::text[],
               $6::text[],
               $7::timestamptz[]
             )`,
            [userIds, configIds, commonNames, clientIps, queryTypes, domains, queriedAts]
          );
          totalInserted += userIds.length;
        }

        await client.query(
          `UPDATE dns_ingest_state
           SET inode = $1, byte_offset = $2, updated_at = NOW()
           WHERE id = 1`,
          [readRes.inode, readRes.offset]
        );
      });

      if (!readRes.hasMore) break;
    }

    const now = Date.now();
    if (!globalForDns.__dnsLastPruneAt || now - globalForDns.__dnsLastPruneAt > 3_600_000) {
      globalForDns.__dnsLastPruneAt = now;
      await query(
        `DELETE FROM dns_query_logs WHERE queried_at < NOW() - INTERVAL '30 days'`
      ).catch(() => undefined);
    }

    return totalInserted;
  })().finally(() => {
    globalForDns.__dnsSyncPromise = undefined;
  });

  return globalForDns.__dnsSyncPromise;
}
