import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { query } from "@/lib/db";
import {
  cosineToConfidence,
  scoreAgainstIdentity,
  selectDiversePrototypes,
} from "@/lib/faces";

export const dynamic = "force-dynamic";

interface MetaRow {
  version: string;
  last_jetson_heartbeat_at: Date | null;
}

interface PersonAdminRow {
  id: string;
  name: string;
  note: string | null;
  cover_sample_id: string | null;
  centroid: number[] | null;
  match_threshold: number;
  verified_sample_count: number;
  created_at: Date;
  updated_at: Date;
  sighting_count: string;
  negative_count: string;
  last_seen_at: Date | null;
}

interface GroupAdminRow {
  id: string;
  display_number: number;
  cover_sample_id: string | null;
  centroid: number[] | null;
  sample_count: number;
  first_seen_at: Date;
  last_seen_at: Date;
  sighting_count: string;
}

interface SampleAdminRow {
  id: string;
  group_id: string | null;
  person_id: string | null;
  admin_verified: boolean;
  embedding: number[];
  det_score: number;
  match_cosine: number | null;
  match_confidence: number | null;
  quality_score: number;
  captured_at: Date;
}

interface NegativeRow {
  target_person_id: string;
  embedding: number[];
}

export async function GET() {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;

  const [metaRes, peopleRes, groupsRes, samplesRes, negRes, fpCountRes] = await Promise.all([
    query<MetaRow>(
      `SELECT version::text, last_jetson_heartbeat_at FROM face_sync_meta WHERE id = 1 LIMIT 1`
    ),
    query<PersonAdminRow>(
      `SELECT p.id, p.name, p.note, p.cover_sample_id, p.centroid, p.match_threshold,
              p.verified_sample_count, p.created_at, p.updated_at,
              COUNT(DISTINCT si.id)::text AS sighting_count,
              COUNT(DISTINCT ne.id)::text AS negative_count,
              MAX(si.last_seen_at) AS last_seen_at
       FROM face_people p
       LEFT JOIN face_sightings si ON si.person_id = p.id
       LEFT JOIN face_negative_examples ne ON ne.target_person_id = p.id
       GROUP BY p.id
       ORDER BY MAX(si.last_seen_at) DESC NULLS LAST, p.name ASC`
    ),
    query<GroupAdminRow>(
      `SELECT g.id, g.display_number, g.cover_sample_id, g.centroid, g.sample_count,
              g.first_seen_at, g.last_seen_at,
              COUNT(DISTINCT si.id)::text AS sighting_count
       FROM face_groups g
       LEFT JOIN face_sightings si ON si.group_id = g.id AND si.person_id IS NULL
       WHERE g.status = 'unidentified' AND g.sample_count > 0
       GROUP BY g.id
       ORDER BY g.last_seen_at DESC`
    ),
    query<SampleAdminRow>(
      `SELECT id, group_id, person_id, admin_verified, embedding,
              det_score, match_cosine, match_confidence, quality_score, captured_at
       FROM face_samples
       WHERE status = 'active'
       ORDER BY admin_verified ASC, COALESCE(match_confidence, 1.0) ASC, captured_at DESC`
    ),
    query<NegativeRow>(
      `SELECT target_person_id, embedding
       FROM face_negative_examples
       WHERE target_person_id IS NOT NULL
       ORDER BY created_at DESC
       LIMIT 500`
    ),
    query<{ total: string }>(`SELECT COUNT(*)::text AS total FROM face_false_positives`),
  ]);

  const samplesByPerson = new Map<string, SampleAdminRow[]>();
  const samplesByGroup = new Map<string, SampleAdminRow[]>();

  for (const s of samplesRes.rows) {
    if (s.person_id) {
      const list = samplesByPerson.get(s.person_id) ?? [];
      list.push(s);
      samplesByPerson.set(s.person_id, list);
    } else if (s.group_id) {
      const list = samplesByGroup.get(s.group_id) ?? [];
      list.push(s);
      samplesByGroup.set(s.group_id, list);
    }
  }

  const negsByPerson = new Map<string, number[][]>();
  for (const n of negRes.rows) {
    const list = negsByPerson.get(n.target_person_id) ?? [];
    if (list.length < 32) {
      list.push(n.embedding);
      negsByPerson.set(n.target_person_id, list);
    }
  }

  const personModels = peopleRes.rows.map((p) => {
    const pSamples = samplesByPerson.get(p.id) ?? [];
    const prototypes = selectDiversePrototypes(
      pSamples.map((s) => ({
        embedding: s.embedding,
        adminVerified: s.admin_verified,
        qualityScore: s.quality_score,
      })),
      16
    );
    return {
      row: p,
      samples: pSamples,
      prototypes,
      negatives: negsByPerson.get(p.id) ?? [],
    };
  });

  const nowMs = Date.now();
  const meta = metaRes.rows[0];
  const lastHeartbeatAt = meta?.last_jetson_heartbeat_at ?? null;

  const unverifiedClassifiedCount = personModels.reduce(
    (sum, pm) => sum + pm.samples.filter((s) => !s.admin_verified).length,
    0
  );

  return NextResponse.json({
    syncVersion: Number(meta?.version ?? 1),
    engineOnline: Boolean(lastHeartbeatAt && nowMs - lastHeartbeatAt.getTime() <= 45_000),
    lastHeartbeatAt: lastHeartbeatAt ? lastHeartbeatAt.toISOString() : null,
    falsePositiveCount: Number(fpCountRes.rows[0]?.total ?? 0),
    unverifiedClassifiedCount,
    unidentifiedGroups: groupsRes.rows.map((g) => {
      const gSamples = samplesByGroup.get(g.id) ?? [];
      let suggestedPerson: {
        personId: string;
        personName: string;
        confidence: number;
        cosine: number;
      } | null = null;

      if (g.centroid && personModels.length > 0) {
        let bestScore = -1;
        for (const pm of personModels) {
          if (!pm.row.centroid && pm.prototypes.length === 0) continue;
          const res = scoreAgainstIdentity({
            query: g.centroid,
            centroid: pm.row.centroid,
            prototypes: pm.prototypes,
            negatives: pm.negatives,
          });
          if (!res.blockedByNegative && res.score >= pm.row.match_threshold - 0.04 && res.score > bestScore) {
            bestScore = res.score;
            const conf = cosineToConfidence(res.cosine, pm.row.match_threshold) ?? 0;
            if (conf >= 0.52) {
              suggestedPerson = {
                personId: pm.row.id,
                personName: pm.row.name,
                confidence: conf,
                cosine: res.cosine,
              };
            }
          }
        }
      }

      return {
        id: g.id,
        displayNumber: g.display_number,
        label: `Unidentified #${g.display_number}`,
        coverSampleId: g.cover_sample_id,
        sampleCount: g.sample_count,
        sightingCount: Number(g.sighting_count),
        firstSeenAt: g.first_seen_at.toISOString(),
        lastSeenAt: g.last_seen_at.toISOString(),
        suggestedPerson,
        samples: gSamples.map((s) => ({
          id: s.id,
          detScore: s.det_score,
          matchCosine: s.match_cosine,
          matchConfidence: s.match_confidence,
          qualityScore: s.quality_score,
          adminVerified: s.admin_verified,
          capturedAt: s.captured_at.toISOString(),
        })),
      };
    }),
    people: personModels.map(({ row, samples }) => {
      const unverifiedSampleCount = samples.filter((s) => !s.admin_verified).length;
      return {
        id: row.id,
        name: row.name,
        note: row.note,
        coverSampleId: row.cover_sample_id,
        matchThreshold: row.match_threshold,
        verifiedSampleCount: row.verified_sample_count,
        unverifiedSampleCount,
        sampleCount: samples.length,
        negativeCount: Number(row.negative_count),
        sightingCount: Number(row.sighting_count),
        lastSeenAt: row.last_seen_at ? row.last_seen_at.toISOString() : null,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        samples: samples.map((s) => ({
          id: s.id,
          detScore: s.det_score,
          matchCosine: s.match_cosine,
          matchConfidence: s.match_confidence,
          qualityScore: s.quality_score,
          adminVerified: s.admin_verified,
          capturedAt: s.captured_at.toISOString(),
        })),
      };
    }),
  });
}
