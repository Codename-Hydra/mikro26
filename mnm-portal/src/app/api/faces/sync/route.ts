import { NextResponse } from "next/server";
import { getFaceIngestToken } from "@/lib/config";
import { timingSafeEqualString } from "@/lib/crypto";
import { query, withTransaction } from "@/lib/db";
import {
  isValidPrivateJetsonUrl,
  selectDiversePrototypes,
  touchJetsonFaceHeartbeat,
} from "@/lib/faces";

export const dynamic = "force-dynamic";

interface SyncMetaRow {
  version: string;
}

interface PersonSyncRow {
  id: string;
  name: string;
  centroid: number[] | null;
  match_threshold: number;
}

interface GroupSyncRow {
  id: string;
  display_number: number;
  centroid: number[] | null;
  sample_count: number;
}

interface SampleSyncRow {
  id: string;
  group_id: string | null;
  person_id: string | null;
  embedding: number[];
  quality_score: number;
  admin_verified: boolean;
}

interface NegativeSyncRow {
  target_person_id: string | null;
  target_group_id: string | null;
  embedding: number[];
}

interface FalsePositiveSyncRow {
  embedding: number[];
  bbox_norm: number[] | null;
}

export async function GET(req: Request) {
  let expectedToken: string;
  try {
    expectedToken = getFaceIngestToken();
  } catch (err) {
    console.error("Face sync misconfigured:", err);
    return NextResponse.json({ error: "Face sync unavailable." }, { status: 500 });
  }

  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";

  if (!token || !timingSafeEqualString(token, expectedToken)) {
    return NextResponse.json({ error: "Unauthorized face sync client." }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const sinceRaw = searchParams.get("since_version");
  const sinceVersion = sinceRaw && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : null;
  const inferUrlRaw = searchParams.get("infer_url")?.trim() || null;
  const validInferUrl =
    inferUrlRaw && isValidPrivateJetsonUrl(inferUrlRaw) ? inferUrlRaw : null;

  const currentVersion = await withTransaction(async (client) => {
    await touchJetsonFaceHeartbeat(client, validInferUrl);
    const verRes = await client.query<SyncMetaRow>(
      `SELECT version::text FROM face_sync_meta WHERE id = 1 LIMIT 1`
    );
    return Number(verRes.rows[0]?.version ?? 1);
  });

  if (sinceVersion !== null && sinceVersion === currentVersion) {
    return NextResponse.json({
      version: currentVersion,
      changed: false,
    });
  }

  const [peopleRes, groupsRes, samplesRes, negativesRes, fpRes] = await Promise.all([
    query<PersonSyncRow>(
      `SELECT id, name, centroid, match_threshold
       FROM face_people
       ORDER BY created_at ASC`
    ),
    query<GroupSyncRow>(
      `SELECT id, display_number, centroid, sample_count
       FROM face_groups
       WHERE status = 'unidentified' AND sample_count > 0
       ORDER BY last_seen_at DESC
       LIMIT 200`
    ),
    query<SampleSyncRow>(
      `SELECT id, group_id, person_id, embedding, quality_score, admin_verified
       FROM face_samples
       WHERE status = 'active'
       ORDER BY admin_verified DESC, quality_score DESC, captured_at DESC`
    ),
    query<NegativeSyncRow>(
      `SELECT target_person_id, target_group_id, embedding
       FROM face_negative_examples
       ORDER BY created_at DESC
       LIMIT 1000`
    ),
    query<FalsePositiveSyncRow>(
      `SELECT embedding, bbox_norm
       FROM face_false_positives
       ORDER BY created_at DESC
       LIMIT 100`
    ),
  ]);

  const samplesByPerson = new Map<string, SampleSyncRow[]>();
  const samplesByGroup = new Map<string, SampleSyncRow[]>();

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
  const negsByGroup = new Map<string, number[][]>();

  for (const n of negativesRes.rows) {
    if (n.target_person_id) {
      const list = negsByPerson.get(n.target_person_id) ?? [];
      if (list.length < 32) {
        list.push(n.embedding);
        negsByPerson.set(n.target_person_id, list);
      }
    }
    if (n.target_group_id) {
      const list = negsByGroup.get(n.target_group_id) ?? [];
      if (list.length < 16) {
        list.push(n.embedding);
        negsByGroup.set(n.target_group_id, list);
      }
    }
  }

  return NextResponse.json({
    version: currentVersion,
    changed: true,
    people: peopleRes.rows.map((p) => {
      const pSamples = samplesByPerson.get(p.id) ?? [];
      return {
        id: p.id,
        name: p.name,
        centroid: p.centroid,
        matchThreshold: p.match_threshold,
        prototypes: selectDiversePrototypes(
          pSamples.map((s) => ({
            embedding: s.embedding,
            adminVerified: s.admin_verified,
            qualityScore: s.quality_score,
          })),
          16
        ),
        negatives: negsByPerson.get(p.id) ?? [],
      };
    }),
    unidentifiedGroups: groupsRes.rows.map((g) => {
      const gSamples = samplesByGroup.get(g.id) ?? [];
      return {
        id: g.id,
        displayNumber: g.display_number,
        centroid: g.centroid,
        sampleCount: g.sample_count,
        prototypes: selectDiversePrototypes(
          gSamples.map((s) => ({
            embedding: s.embedding,
            adminVerified: s.admin_verified,
            qualityScore: s.quality_score,
          })),
          8
        ),
        negatives: negsByGroup.get(g.id) ?? [],
      };
    }),
    falsePositives: fpRes.rows.map((fp) => ({
      embedding: fp.embedding,
      bboxNorm: fp.bbox_norm ?? null,
    })),
  });
}
