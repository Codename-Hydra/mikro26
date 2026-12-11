import fs from "fs/promises";
import path from "path";
import type { PoolClient } from "pg";
import { getFaceStorageDir } from "./config";

export const EMBEDDING_DIM = 512;
export const DEFAULT_MATCH_THRESHOLD = 0.42;
export const GROUP_MATCH_THRESHOLD = 0.48;
export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_IMAGE_FILENAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/i;

export function normalizeVec(vec: readonly number[]): number[] {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = Number.isFinite(vec[i]) ? vec[i] : 0;
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  if (norm <= 1e-12) {
    return vec.map(() => 0);
  }
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

export function dotVec(a: readonly number[] | null, b: readonly number[] | null): number {
  if (!a || !b || a.length === 0 || b.length === 0) return 0;
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    sum += a[i] * b[i];
  }
  return sum;
}

export function computeWeightedCentroid(
  items: ReadonlyArray<{ embedding: readonly number[]; weight: number }>
): number[] | null {
  if (items.length === 0) return null;
  const dim = items[0].embedding.length;
  if (dim === 0) return null;
  const acc = new Array<number>(dim).fill(0);
  let totalWeight = 0;
  for (const item of items) {
    if (item.embedding.length !== dim) continue;
    const w = item.weight > 0 ? item.weight : 1;
    totalWeight += w;
    for (let i = 0; i < dim; i += 1) {
      acc[i] += item.embedding[i] * w;
    }
  }
  if (totalWeight <= 0) return null;
  return normalizeVec(acc);
}

export interface PrototypeCandidate {
  embedding: number[];
  adminVerified: boolean;
  qualityScore: number;
}

export function selectDiversePrototypes(
  samples: ReadonlyArray<PrototypeCandidate>,
  maxCount = 16
): number[][] {
  if (samples.length === 0) return [];
  const remaining = [...samples].sort((a, b) => {
    if (a.adminVerified !== b.adminVerified) return a.adminVerified ? -1 : 1;
    return b.qualityScore - a.qualityScore;
  });

  const selected: number[][] = [normalizeVec(remaining[0].embedding)];
  remaining.splice(0, 1);

  while (selected.length < maxCount && remaining.length > 0) {
    // Prefer picking diverse admin-verified prototypes before unverified samples.
    const hasVerifiedLeft = remaining.some((r) => r.adminVerified);
    let bestIdx = 0;
    let lowestMaxSim = Infinity;

    for (let i = 0; i < remaining.length; i += 1) {
      const cand = remaining[i];
      if (hasVerifiedLeft && !cand.adminVerified) continue;
      let maxSim = -1;
      for (const proto of selected) {
        const sim = dotVec(cand.embedding, proto);
        if (sim > maxSim) maxSim = sim;
      }
      if (maxSim < lowestMaxSim) {
        lowestMaxSim = maxSim;
        bestIdx = i;
      }
    }

    selected.push(normalizeVec(remaining[bestIdx].embedding));
    remaining.splice(bestIdx, 1);
  }

  return selected;
}

export function cosineToConfidence(
  cosine: number | null | undefined,
  threshold = DEFAULT_MATCH_THRESHOLD
): number | null {
  if (cosine === null || cosine === undefined || !Number.isFinite(cosine)) return null;
  if (cosine <= 0.1) return 0;
  if (cosine >= threshold) {
    const span = Math.max(0.12, 0.78 - threshold);
    const conf = 0.6 + 0.4 * Math.min(1, (cosine - threshold) / span);
    return Number(Math.max(0, Math.min(1, conf)).toFixed(4));
  }
  const lowSpan = Math.max(0.1, threshold - 0.1);
  const conf = 0.6 * Math.max(0, (cosine - 0.1) / lowSpan);
  return Number(Math.max(0, Math.min(1, conf)).toFixed(4));
}

export function bboxIou(a: readonly number[], b: readonly number[]): number {
  if (a.length < 4 || b.length < 4) return 0;
  const ix1 = Math.max(a[0], b[0]);
  const iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(a[2], b[2]);
  const iy2 = Math.min(a[3], b[3]);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - inter;
  return union > 1e-9 ? inter / union : 0;
}

export function computeEmbeddingBins64(vec: readonly number[] | null): number[] {
  if (!vec || vec.length < 64) return [];
  const step = Math.floor(vec.length / 64);
  const bins: number[] = [];
  for (let i = 0; i < 64; i += 1) {
    let sum = 0;
    const start = i * step;
    for (let j = 0; j < step; j += 1) {
      sum += Number.isFinite(vec[start + j]) ? vec[start + j] : 0;
    }
    bins.push(Number((sum / step).toFixed(5)));
  }
  return bins;
}

export function computeAutoMatchThreshold(params: {
  centroid: readonly number[] | null;
  prototypes: ReadonlyArray<readonly number[]>;
  negatives: ReadonlyArray<readonly number[]>;
  verifiedCount: number;
}): number {
  const { centroid, prototypes, negatives, verifiedCount } = params;
  let maxNegProtoSim = 0;
  for (const neg of negatives) {
    if (centroid) {
      const cSim = dotVec(neg, centroid);
      if (cSim > maxNegProtoSim) maxNegProtoSim = cSim;
    }
    for (const proto of prototypes) {
      const pSim = dotVec(neg, proto);
      if (pSim > maxNegProtoSim) maxNegProtoSim = pSim;
    }
  }

  let matchThreshold = DEFAULT_MATCH_THRESHOLD;
  if (negatives.length > 0 && maxNegProtoSim >= 0.36) {
    matchThreshold = Math.min(0.62, Math.max(DEFAULT_MATCH_THRESHOLD, maxNegProtoSim + 0.06));
  } else if (negatives.length === 0 && verifiedCount >= 5) {
    matchThreshold = 0.4;
  }
  return Number(matchThreshold.toFixed(3));
}

export function scoreAgainstIdentity(params: {
  query: readonly number[];
  centroid: readonly number[] | null;
  prototypes: ReadonlyArray<readonly number[]>;
  negatives?: ReadonlyArray<readonly number[]>;
}): { score: number; cosine: number; blockedByNegative: boolean } {
  const { query, centroid, prototypes, negatives = [] } = params;
  const centroidSim = centroid ? dotVec(query, centroid) : 0;
  let maxProtoSim = -1;
  for (const proto of prototypes) {
    const sim = dotVec(query, proto);
    if (sim > maxProtoSim) maxProtoSim = sim;
  }
  const effectiveProto = maxProtoSim > -1 ? maxProtoSim : centroidSim;
  const fused = centroid && prototypes.length > 0 ? 0.45 * centroidSim + 0.55 * effectiveProto : centroidSim || effectiveProto;

  let maxNegSim = -1;
  for (const neg of negatives) {
    const sim = dotVec(query, neg);
    if (sim > maxNegSim) maxNegSim = sim;
  }
  const blockedByNegative = negatives.length > 0 && maxNegSim >= Math.max(effectiveProto, fused) - 0.04;

  return {
    score: Number(fused.toFixed(4)),
    cosine: Number(Math.max(centroidSim, effectiveProto).toFixed(4)),
    blockedByNegative,
  };
}

export async function saveFaceThumbnail(
  sampleId: string,
  base64Jpeg: string
): Promise<string> {
  if (!UUID_REGEX.test(sampleId)) {
    throw new Error("Invalid sample ID.");
  }
  const cleaned = base64Jpeg.replace(/^data:image\/[a-zA-Z+.-]+;base64,/, "").trim();
  const buf = Buffer.from(cleaned, "base64");
  if (buf.length < 100 || buf.length > 150 * 1024) {
    throw new Error("Face crop payload size out of bounds.");
  }
  if (buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error("Face crop must be a valid JPEG image.");
  }

  const dir = getFaceStorageDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const filename = `${sampleId.toLowerCase()}.jpg`;
  const target = path.join(dir, filename);
  const tmp = path.join(dir, `.${filename}.tmp`);
  await fs.writeFile(tmp, buf, { mode: 0o600 });
  await fs.rename(tmp, target);
  return filename;
}

export async function readFaceThumbnail(imagePath: string): Promise<Buffer> {
  if (!SAFE_IMAGE_FILENAME.test(imagePath)) {
    throw new Error("Invalid face image filename.");
  }
  const fullPath = path.join(getFaceStorageDir(), imagePath);
  return fs.readFile(fullPath);
}

export async function deleteFaceThumbnail(imagePath: string): Promise<void> {
  if (!SAFE_IMAGE_FILENAME.test(imagePath)) return;
  const fullPath = path.join(getFaceStorageDir(), imagePath);
  await fs.unlink(fullPath).catch(() => undefined);
}

export async function bumpFaceSyncVersion(client: PoolClient): Promise<number> {
  const res = await client.query<{ version: string }>(
    `INSERT INTO face_sync_meta (id, version, updated_at)
     VALUES (1, 2, NOW())
     ON CONFLICT (id) DO UPDATE
       SET version = face_sync_meta.version + 1,
           updated_at = NOW()
     RETURNING version::text`
  );
  return Number(res.rows[0]?.version ?? 1);
}

const JETSON_PRIVATE_URL_RE =
  /^http:\/\/(192\.168\.1\.\d{1,3}|192\.168\.194\.\d{1,3}):(\d{2,5})$/;

export function isValidPrivateJetsonUrl(url: string): boolean {
  const m = url.trim().match(JETSON_PRIVATE_URL_RE);
  if (!m) return false;
  const lastOctet = Number(m[1].split(".")[3]);
  const port = Number(m[2]);
  return lastOctet >= 1 && lastOctet <= 254 && port >= 1024 && port <= 65535;
}

export async function touchJetsonFaceHeartbeat(
  client: PoolClient,
  inferUrl?: string | null
): Promise<void> {
  const cleanUrl = inferUrl && isValidPrivateJetsonUrl(inferUrl) ? inferUrl.trim() : null;
  await client.query(
    `INSERT INTO face_sync_meta (id, version, last_jetson_heartbeat_at, jetson_infer_url)
     VALUES (1, 1, NOW(), $1)
     ON CONFLICT (id) DO UPDATE
       SET last_jetson_heartbeat_at = NOW(),
           jetson_infer_url = COALESCE($1, face_sync_meta.jetson_infer_url)`,
    [cleanUrl]
  );
}

export async function recomputeGroupModel(client: PoolClient, groupId: string): Promise<void> {
  const groupRes = await client.query<{ status: string; cover_sample_id: string | null }>(
    `SELECT status, cover_sample_id FROM face_groups WHERE id = $1 LIMIT 1`,
    [groupId]
  );
  const group = groupRes.rows[0];
  if (!group) return;

  const samplesRes = await client.query<{
    id: string;
    embedding: number[];
    det_score: number;
    quality_score: number;
  }>(
    `SELECT id, embedding, det_score, quality_score
     FROM face_samples
     WHERE group_id = $1 AND status = 'active'
     ORDER BY quality_score DESC, captured_at DESC`,
    [groupId]
  );

  const samples = samplesRes.rows;
  if (samples.length === 0) {
    const nextStatus = group.status === "unidentified" ? "dismissed" : group.status;
    await client.query(
      `UPDATE face_groups
       SET status = $1,
           sample_count = 0,
           centroid = NULL,
           cover_sample_id = NULL
       WHERE id = $2`,
      [nextStatus, groupId]
    );
    return;
  }

  const centroid = computeWeightedCentroid(
    samples.map((s) => ({
      embedding: s.embedding,
      weight: Math.max(0.5, s.det_score + s.quality_score / 200),
    }))
  );
  const stillHasCover =
    group.cover_sample_id && samples.some((s) => s.id === group.cover_sample_id);
  const coverSampleId = stillHasCover ? group.cover_sample_id : samples[0].id;

  await client.query(
    `UPDATE face_groups
     SET sample_count = $1,
         centroid = $2,
         cover_sample_id = $3
     WHERE id = $4`,
    [samples.length, centroid, coverSampleId, groupId]
  );
}

export async function recomputePersonModel(client: PoolClient, personId: string): Promise<void> {
  const personRes = await client.query<{
    cover_sample_id: string | null;
    threshold_override: number | null;
  }>(
    `SELECT cover_sample_id, threshold_override FROM face_people WHERE id = $1 LIMIT 1`,
    [personId]
  );
  const person = personRes.rows[0];
  if (!person) return;

  const [samplesRes, negativesRes] = await Promise.all([
    client.query<{
      id: string;
      embedding: number[];
      det_score: number;
      quality_score: number;
      admin_verified: boolean;
    }>(
      `SELECT id, embedding, det_score, quality_score, admin_verified
       FROM face_samples
       WHERE person_id = $1 AND status = 'active'
       ORDER BY admin_verified DESC, quality_score DESC, captured_at DESC`,
      [personId]
    ),
    client.query<{ embedding: number[] }>(
      `SELECT embedding
       FROM face_negative_examples
       WHERE target_person_id = $1
       ORDER BY created_at DESC
       LIMIT 64`,
      [personId]
    ),
  ]);

  const samples = samplesRes.rows;
  const negatives = negativesRes.rows;

  const verifiedCount = samples.filter((s) => s.admin_verified).length;
  const centroid = computeWeightedCentroid(
    samples.map((s) => ({
      embedding: s.embedding,
      weight:
        (s.admin_verified ? 2.5 : 1.0) *
        Math.max(0.5, Math.min(2.0, s.det_score + s.quality_score / 200)),
    }))
  );

  const prototypes = selectDiversePrototypes(
    samples.map((s) => ({
      embedding: s.embedding,
      adminVerified: s.admin_verified,
      qualityScore: s.quality_score,
    })),
    16
  );

  const autoThreshold = computeAutoMatchThreshold({
    centroid,
    prototypes,
    negatives: negatives.map((n) => n.embedding),
    verifiedCount,
  });

  const matchThreshold =
    person.threshold_override !== null && Number.isFinite(person.threshold_override)
      ? Number(Math.min(0.8, Math.max(0.25, person.threshold_override)).toFixed(3))
      : autoThreshold;

  const stillHasCover =
    person.cover_sample_id && samples.some((s) => s.id === person.cover_sample_id);
  const coverSampleId = stillHasCover ? person.cover_sample_id : samples[0]?.id ?? null;

  await client.query(
    `UPDATE face_people
     SET centroid = $1,
         cover_sample_id = $2,
         match_threshold = $3,
         verified_sample_count = $4,
         updated_at = NOW()
     WHERE id = $5`,
    [centroid, coverSampleId, matchThreshold, verifiedCount, personId]
  );
}
