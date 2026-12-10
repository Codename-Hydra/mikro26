import { NextResponse } from "next/server";
import { requireAuthorizedUser } from "@/lib/auth";
import { query } from "@/lib/db";
import { UUID_REGEX } from "@/lib/faces";

export const dynamic = "force-dynamic";

type RangeKey = "1h" | "6h" | "24h" | "7d" | "30d";

const RANGE_SECONDS: Record<RangeKey, number> = {
  "1h": 3600,
  "6h": 6 * 3600,
  "24h": 24 * 3600,
  "7d": 7 * 24 * 3600,
  "30d": 30 * 24 * 3600,
};

interface MetaRow {
  version: string;
  last_jetson_heartbeat_at: Date | null;
}

interface NamedPersonRow {
  id: string;
  name: string;
  note: string | null;
  cover_sample_id: string | null;
  match_threshold: number;
  verified_sample_count: number;
  sample_count: string;
  sightings_in_range: string;
  last_seen_at: Date | null;
}

interface UnidentifiedGroupRow {
  id: string;
  display_number: number;
  cover_sample_id: string | null;
  sample_count: number;
  first_seen_at: Date;
  last_seen_at: Date;
  sightings_in_range: string;
}

interface SightingRow {
  id: string;
  person_id: string | null;
  person_name: string | null;
  group_id: string | null;
  group_display_number: number | null;
  sample_id: string | null;
  fallback_sample_id: string | null;
  first_seen_at: Date;
  last_seen_at: Date;
  frame_count: number;
  det_score_avg: number;
  det_score_peak: number;
  match_cosine_avg: number | null;
  match_confidence_avg: number | null;
  match_confidence_peak: number | null;
}

export async function GET(req: Request) {
  const authRes = await requireAuthorizedUser();
  if (authRes.error) return authRes.error;

  const { searchParams } = new URL(req.url);
  const rawRange = (searchParams.get("range") || "24h").trim() as RangeKey;
  const range: RangeKey = rawRange in RANGE_SECONDS ? rawRange : "24h";
  const subjectType = (searchParams.get("subjectType") || "all").trim();
  const personIdParam = searchParams.get("personId")?.trim() || null;
  const groupIdParam = searchParams.get("groupId")?.trim() || null;

  const safePersonId = personIdParam && UUID_REGEX.test(personIdParam) ? personIdParam : null;
  const safeGroupId = groupIdParam && UUID_REGEX.test(groupIdParam) ? groupIdParam : null;

  const nowMs = Date.now();
  const sinceIso = new Date(nowMs - RANGE_SECONDS[range] * 1000).toISOString();

  const whereClauses = [
    "s.last_seen_at >= $1",
    "(s.person_id IS NOT NULL OR fg.status = 'unidentified')",
  ];
  const sightingParams: unknown[] = [sinceIso];

  if (safePersonId) {
    sightingParams.push(safePersonId);
    whereClauses.push(`s.person_id = $${sightingParams.length}`);
  } else if (safeGroupId) {
    sightingParams.push(safeGroupId);
    whereClauses.push(`s.person_id IS NULL AND s.group_id = $${sightingParams.length}`);
  } else if (subjectType === "named") {
    whereClauses.push("s.person_id IS NOT NULL");
  } else if (subjectType === "unidentified") {
    whereClauses.push("s.person_id IS NULL");
  }

  const [metaRes, peopleRes, groupsRes, sightingsRes] = await Promise.all([
    query<MetaRow>(
      `SELECT version::text, last_jetson_heartbeat_at FROM face_sync_meta WHERE id = 1 LIMIT 1`
    ),
    query<NamedPersonRow>(
      `SELECT p.id, p.name, p.note, p.cover_sample_id, p.match_threshold,
              p.verified_sample_count,
              COUNT(DISTINCT fs.id) FILTER (WHERE fs.status = 'active')::text AS sample_count,
              COUNT(DISTINCT si.id) FILTER (WHERE si.last_seen_at >= $1)::text AS sightings_in_range,
              MAX(si.last_seen_at) AS last_seen_at
       FROM face_people p
       LEFT JOIN face_samples fs ON fs.person_id = p.id
       LEFT JOIN face_sightings si ON si.person_id = p.id
       GROUP BY p.id
       ORDER BY MAX(si.last_seen_at) DESC NULLS LAST, p.name ASC`,
      [sinceIso]
    ),
    query<UnidentifiedGroupRow>(
      `SELECT g.id, g.display_number, g.cover_sample_id, g.sample_count,
              g.first_seen_at, g.last_seen_at,
              COUNT(DISTINCT si.id) FILTER (WHERE si.last_seen_at >= $1)::text AS sightings_in_range
       FROM face_groups g
       LEFT JOIN face_sightings si ON si.group_id = g.id AND si.person_id IS NULL
       WHERE g.status = 'unidentified' AND g.sample_count > 0
       GROUP BY g.id
       ORDER BY g.last_seen_at DESC`,
      [sinceIso]
    ),
    query<SightingRow>(
      `SELECT s.id::text, s.person_id, fp.name AS person_name,
              s.group_id, fg.display_number AS group_display_number,
              s.sample_id,
              COALESCE(fp.cover_sample_id, fg.cover_sample_id) AS fallback_sample_id,
              s.first_seen_at, s.last_seen_at, s.frame_count,
              s.det_score_avg, s.det_score_peak,
              s.match_cosine_avg, s.match_confidence_avg, s.match_confidence_peak
       FROM face_sightings s
       LEFT JOIN face_people fp ON fp.id = s.person_id
       LEFT JOIN face_groups fg ON fg.id = s.group_id
       WHERE ${whereClauses.join(" AND ")}
       ORDER BY s.last_seen_at DESC, s.id DESC
       LIMIT 150`,
      sightingParams
    ),
  ]);

  const meta = metaRes.rows[0];
  const lastHeartbeatAt = meta?.last_jetson_heartbeat_at ?? null;
  const engineOnline = Boolean(lastHeartbeatAt && nowMs - lastHeartbeatAt.getTime() <= 45_000);

  return NextResponse.json({
    range,
    serverTime: new Date(nowMs).toISOString(),
    engine: {
      online: engineOnline,
      syncVersion: Number(meta?.version ?? 1),
      lastHeartbeatAt: lastHeartbeatAt ? lastHeartbeatAt.toISOString() : null,
    },
    namedPeople: peopleRes.rows.map((p) => {
      const lastSeenMs = p.last_seen_at?.getTime() ?? null;
      return {
        id: p.id,
        name: p.name,
        note: p.note,
        coverSampleId: p.cover_sample_id,
        matchThreshold: p.match_threshold,
        verifiedSampleCount: p.verified_sample_count,
        sampleCount: Number(p.sample_count),
        sightingsInRange: Number(p.sightings_in_range),
        lastSeenAt: p.last_seen_at ? p.last_seen_at.toISOString() : null,
        isPresentNow: Boolean(lastSeenMs && nowMs - lastSeenMs <= 60_000),
      };
    }),
    unidentifiedGroups: groupsRes.rows.map((g) => {
      const lastSeenMs = g.last_seen_at.getTime();
      return {
        id: g.id,
        displayNumber: g.display_number,
        label: `Unidentified #${g.display_number}`,
        coverSampleId: g.cover_sample_id,
        sampleCount: g.sample_count,
        firstSeenAt: g.first_seen_at.toISOString(),
        lastSeenAt: g.last_seen_at.toISOString(),
        sightingsInRange: Number(g.sightings_in_range),
        isPresentNow: nowMs - lastSeenMs <= 60_000,
      };
    }),
    sightings: sightingsRes.rows.map((r) => {
      const isNamed = Boolean(r.person_id);
      const durationSec = Math.max(
        0,
        Math.round((r.last_seen_at.getTime() - r.first_seen_at.getTime()) / 1000)
      );
      return {
        id: r.id,
        subjectType: isNamed ? ("person" as const) : ("unidentified" as const),
        subjectId: isNamed ? r.person_id! : r.group_id!,
        subjectLabel: isNamed
          ? r.person_name || "Named Person"
          : r.group_display_number
            ? `Unidentified #${r.group_display_number}`
            : "Unidentified",
        sampleId: r.sample_id ?? r.fallback_sample_id,
        firstSeenAt: r.first_seen_at.toISOString(),
        lastSeenAt: r.last_seen_at.toISOString(),
        durationSec,
        frameCount: r.frame_count,
        detScoreAvg: r.det_score_avg,
        detScorePeak: r.det_score_peak,
        matchCosineAvg: r.match_cosine_avg,
        matchConfidenceAvg: r.match_confidence_avg,
        matchConfidencePeak: r.match_confidence_peak,
      };
    }),
  });
}
