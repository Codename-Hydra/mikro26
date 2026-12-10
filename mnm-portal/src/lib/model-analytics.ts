import type { PoolClient } from "pg";
import { query } from "./db";
import {
  bboxIou,
  computeAutoMatchThreshold,
  computeEmbeddingBins64,
  computeWeightedCentroid,
  cosineToConfidence,
  dotVec,
  GROUP_MATCH_THRESHOLD,
  normalizeVec,
  scoreAgainstIdentity,
  selectDiversePrototypes,
} from "./faces";

export interface LiveSampleRecord {
  id: string;
  groupId: string | null;
  personId: string | null;
  adminVerified: boolean;
  embedding: number[];
  detScore: number;
  matchCosine: number | null;
  matchConfidence: number | null;
  qualityScore: number;
  bboxNorm: number[] | null;
  source: string;
  capturedAt: string;
}

export interface LivePersonRecord {
  id: string;
  name: string;
  note: string | null;
  coverSampleId: string | null;
  centroid: number[] | null;
  matchThreshold: number;
  thresholdOverride: number | null;
  autoThreshold: number;
  verifiedSampleCount: number;
  createdAt: string;
  updatedAt: string;
  samples: LiveSampleRecord[];
  prototypes: number[][];
  negatives: number[][];
}

export interface LiveGroupRecord {
  id: string;
  displayNumber: number;
  label: string;
  coverSampleId: string | null;
  centroid: number[] | null;
  sampleCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  samples: LiveSampleRecord[];
  prototypes: number[][];
  negatives: number[][];
}

export interface LiveFalsePositiveRecord {
  embedding: number[];
  bboxNorm: number[] | null;
}

export interface LiveFaceModelState {
  syncVersion: number;
  lastHeartbeatAt: string | null;
  engineOnline: boolean;
  people: LivePersonRecord[];
  unidentifiedGroups: LiveGroupRecord[];
  activeSamples: LiveSampleRecord[];
  totalNegativeCount: number;
  falsePositives: LiveFalsePositiveRecord[];
}

export interface PcaBasis {
  mean: number[];
  pc1: number[];
  pc2: number[];
  pc1VariancePct: number;
  pc2VariancePct: number;
  project: (vec: readonly number[]) => { x: number; y: number };
}

export interface PersonHealthMetrics {
  id: string;
  name: string;
  note: string | null;
  coverSampleId: string | null;
  sampleCount: number;
  verifiedCount: number;
  cameraCount: number;
  uploadedCount: number;
  prototypeCount: number;
  negativeCount: number;
  matchThreshold: number;
  thresholdOverride: number | null;
  autoThreshold: number;
  intraCohesionAvg: number | null;
  intraCohesionMin: number | null;
  nearestImpostor: {
    personId: string;
    personName: string;
    centroidCosine: number;
  } | null;
  safetyMargin: number | null;
  avgDetScore: number | null;
  avgQualityScore: number | null;
  avgLiveConfidence: number | null;
  loocvEvaluated: number;
  loocvCorrect: number;
  loocvRecall: number | null;
  loocvPrecision: number | null;
}

export interface HardestSampleDiagnostic {
  sampleId: string;
  truePersonId: string;
  truePersonName: string;
  predictedPersonId: string | null;
  predictedPersonName: string;
  status: "correct" | "misclassified" | "rejected";
  score: number;
  threshold: number;
  margin: number;
  qualityScore: number;
  detScore: number;
  source: string;
}

export interface ModelAnalyticsResult {
  personHealth: PersonHealthMetrics[];
  loocv: {
    evaluatedSamples: number;
    correctCount: number;
    misclassifiedCount: number;
    rejectedAsUnknownCount: number;
    top1Accuracy: number | null;
    confusionMatrix: {
      rowLabels: string[];
      colLabels: string[];
      counts: number[][];
    };
    hardestSamples: HardestSampleDiagnostic[];
  };
  similarityMatrix: {
    personIds: string[];
    personNames: string[];
    matrix: Array<Array<number | null>>;
    closestPairs: Array<{
      personAId: string;
      personAName: string;
      personBId: string;
      personBName: string;
      centroidCosine: number;
    }>;
  };
  embeddingSpace: {
    pc1VariancePct: number;
    pc2VariancePct: number;
    samples: Array<{
      id: string;
      personId: string | null;
      groupId: string | null;
      label: string;
      adminVerified: boolean;
      source: string;
      qualityScore: number;
      detScore: number;
      cosineToCentroid: number | null;
      isPrototype: boolean;
      x: number;
      y: number;
    }>;
    centroids: Array<{
      personId: string;
      name: string;
      sampleCount: number;
      matchThreshold: number;
      x: number;
      y: number;
    }>;
    unidentifiedCentroids: Array<{
      groupId: string;
      label: string;
      sampleCount: number;
      x: number;
      y: number;
    }>;
  };
  aggregates: {
    avgThreshold: number | null;
    avgIntraCosine: number | null;
    avgInterCosine: number | null;
    minInterMargin: number | null;
    loocvAccuracy: number | null;
  };
  pcaBasis: PcaBasis;
}

export interface SnapshotMetricsInput {
  syncVersion: number;
  triggerEvent: string;
  peopleCount: number;
  unidentifiedGroupCount: number;
  activeSampleCount: number;
  verifiedSampleCount: number;
  negativeCount: number;
  falsePositiveCount: number;
  avgThreshold: number | null;
  avgIntraCosine: number | null;
  avgInterCosine: number | null;
  minInterMargin: number | null;
  loocvAccuracy: number | null;
}

export async function loadLiveFaceModelState(): Promise<LiveFaceModelState> {
  const [metaRes, peopleRes, groupsRes, samplesRes, negRes, fpRes] = await Promise.all([
    query<{ version: string; last_jetson_heartbeat_at: Date | null }>(
      `SELECT version::text, last_jetson_heartbeat_at FROM face_sync_meta WHERE id = 1 LIMIT 1`
    ),
    query<{
      id: string;
      name: string;
      note: string | null;
      cover_sample_id: string | null;
      centroid: number[] | null;
      match_threshold: number;
      threshold_override: number | null;
      verified_sample_count: number;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, name, note, cover_sample_id, centroid, match_threshold,
              threshold_override, verified_sample_count, created_at, updated_at
       FROM face_people
       ORDER BY created_at ASC`
    ),
    query<{
      id: string;
      display_number: number;
      cover_sample_id: string | null;
      centroid: number[] | null;
      sample_count: number;
      first_seen_at: Date;
      last_seen_at: Date;
    }>(
      `SELECT id, display_number, cover_sample_id, centroid, sample_count, first_seen_at, last_seen_at
       FROM face_groups
       WHERE status = 'unidentified' AND sample_count > 0
       ORDER BY last_seen_at DESC
       LIMIT 200`
    ),
    query<{
      id: string;
      group_id: string | null;
      person_id: string | null;
      admin_verified: boolean;
      embedding: number[];
      det_score: number;
      match_cosine: number | null;
      match_confidence: number | null;
      quality_score: number;
      bbox_norm: number[] | null;
      source: string;
      captured_at: Date;
    }>(
      `SELECT id, group_id, person_id, admin_verified, embedding, det_score,
              match_cosine, match_confidence, quality_score, bbox_norm,
              COALESCE(source, 'camera') AS source, captured_at
       FROM face_samples
       WHERE status = 'active'
       ORDER BY admin_verified DESC, quality_score DESC, captured_at DESC`
    ),
    query<{
      target_person_id: string | null;
      target_group_id: string | null;
      embedding: number[];
    }>(
      `SELECT target_person_id, target_group_id, embedding
       FROM face_negative_examples
       ORDER BY created_at DESC
       LIMIT 1000`
    ),
    query<{ embedding: number[]; bbox_norm: number[] | null }>(
      `SELECT embedding, bbox_norm
       FROM face_false_positives
       ORDER BY created_at DESC
       LIMIT 100`
    ),
  ]);

  const activeSamples: LiveSampleRecord[] = samplesRes.rows.map((s) => ({
    id: s.id,
    groupId: s.group_id,
    personId: s.person_id,
    adminVerified: s.admin_verified,
    embedding: normalizeVec(s.embedding),
    detScore: s.det_score,
    matchCosine: s.match_cosine,
    matchConfidence: s.match_confidence,
    qualityScore: s.quality_score,
    bboxNorm: s.bbox_norm,
    source: s.source || "camera",
    capturedAt: s.captured_at.toISOString(),
  }));

  const samplesByPerson = new Map<string, LiveSampleRecord[]>();
  const samplesByGroup = new Map<string, LiveSampleRecord[]>();
  for (const s of activeSamples) {
    if (s.personId) {
      const list = samplesByPerson.get(s.personId) ?? [];
      list.push(s);
      samplesByPerson.set(s.personId, list);
    } else if (s.groupId) {
      const list = samplesByGroup.get(s.groupId) ?? [];
      list.push(s);
      samplesByGroup.set(s.groupId, list);
    }
  }

  const negsByPerson = new Map<string, number[][]>();
  const negsByGroup = new Map<string, number[][]>();
  for (const n of negRes.rows) {
    const emb = normalizeVec(n.embedding);
    if (n.target_person_id) {
      const list = negsByPerson.get(n.target_person_id) ?? [];
      if (list.length < 64) {
        list.push(emb);
        negsByPerson.set(n.target_person_id, list);
      }
    }
    if (n.target_group_id) {
      const list = negsByGroup.get(n.target_group_id) ?? [];
      if (list.length < 32) {
        list.push(emb);
        negsByGroup.set(n.target_group_id, list);
      }
    }
  }

  const people: LivePersonRecord[] = peopleRes.rows.map((p) => {
    const pSamples = samplesByPerson.get(p.id) ?? [];
    const prototypes = selectDiversePrototypes(
      pSamples.map((s) => ({
        embedding: s.embedding,
        adminVerified: s.adminVerified,
        qualityScore: s.qualityScore,
      })),
      16
    );
    const centroid = p.centroid ? normalizeVec(p.centroid) : null;
    const negs = negsByPerson.get(p.id) ?? [];
    const verifiedCount = pSamples.filter((s) => s.adminVerified).length;
    const autoThreshold = computeAutoMatchThreshold({
      centroid,
      prototypes,
      negatives: negs,
      verifiedCount,
    });
    return {
      id: p.id,
      name: p.name,
      note: p.note,
      coverSampleId: p.cover_sample_id,
      centroid,
      matchThreshold: p.match_threshold,
      thresholdOverride: p.threshold_override,
      autoThreshold,
      verifiedSampleCount: p.verified_sample_count,
      createdAt: p.created_at.toISOString(),
      updatedAt: p.updated_at.toISOString(),
      samples: pSamples,
      prototypes,
      negatives: negs.slice(0, 32),
    };
  });

  const unidentifiedGroups: LiveGroupRecord[] = groupsRes.rows.map((g) => {
    const gSamples = samplesByGroup.get(g.id) ?? [];
    const prototypes = selectDiversePrototypes(
      gSamples.map((s) => ({
        embedding: s.embedding,
        adminVerified: s.adminVerified,
        qualityScore: s.qualityScore,
      })),
      8
    );
    return {
      id: g.id,
      displayNumber: g.display_number,
      label: `Unidentified #${g.display_number}`,
      coverSampleId: g.cover_sample_id,
      centroid: g.centroid ? normalizeVec(g.centroid) : null,
      sampleCount: g.sample_count,
      firstSeenAt: g.first_seen_at.toISOString(),
      lastSeenAt: g.last_seen_at.toISOString(),
      samples: gSamples,
      prototypes,
      negatives: (negsByGroup.get(g.id) ?? []).slice(0, 16),
    };
  });

  const meta = metaRes.rows[0];
  const lastHeartbeat = meta?.last_jetson_heartbeat_at ?? null;
  const nowMs = Date.now();

  return {
    syncVersion: Number(meta?.version ?? 1),
    lastHeartbeatAt: lastHeartbeat ? lastHeartbeat.toISOString() : null,
    engineOnline: Boolean(lastHeartbeat && nowMs - lastHeartbeat.getTime() <= 45_000),
    people,
    unidentifiedGroups,
    activeSamples,
    totalNegativeCount: negRes.rows.length,
    falsePositives: fpRes.rows.map((fp) => ({
      embedding: normalizeVec(fp.embedding),
      bboxNorm: fp.bbox_norm ?? null,
    })),
  };
}

function l2Norm(vec: readonly number[]): number {
  let sq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    sq += vec[i] * vec[i];
  }
  return Math.sqrt(sq);
}

function normalizeAnyVec(vec: readonly number[]): number[] {
  const n = l2Norm(vec);
  if (n <= 1e-12) return vec.map(() => 0);
  return vec.map((v) => v / n);
}

function orientSign(vec: number[]): number[] {
  let maxAbs = 0;
  let maxVal = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const a = Math.abs(vec[i]);
    if (a > maxAbs) {
      maxAbs = a;
      maxVal = vec[i];
    }
  }
  if (maxVal < 0) {
    return vec.map((v) => -v);
  }
  return vec;
}

export function computePca2D(vectors: ReadonlyArray<readonly number[]>): PcaBasis {
  const dim = vectors[0]?.length || 512;
  const n = vectors.length;

  if (n === 0) {
    const mean = new Array<number>(dim).fill(0);
    const pc1 = new Array<number>(dim).fill(0);
    const pc2 = new Array<number>(dim).fill(0);
    pc1[0] = 1;
    if (dim > 1) pc2[1] = 1;
    return {
      mean,
      pc1,
      pc2,
      pc1VariancePct: 0,
      pc2VariancePct: 0,
      project: () => ({ x: 0, y: 0 }),
    };
  }

  const mean = new Array<number>(dim).fill(0);
  for (const v of vectors) {
    for (let d = 0; d < dim; d += 1) {
      mean[d] += v[d] ?? 0;
    }
  }
  for (let d = 0; d < dim; d += 1) {
    mean[d] /= n;
  }

  const centered: number[][] = vectors.map((v) => {
    const out = new Array<number>(dim);
    for (let d = 0; d < dim; d += 1) {
      out[d] = (v[d] ?? 0) - mean[d];
    }
    return out;
  });

  let totalVar = 0;
  let maxNormIdx = 0;
  let maxNormSq = -1;
  for (let i = 0; i < n; i += 1) {
    let sq = 0;
    const row = centered[i];
    for (let d = 0; d < dim; d += 1) {
      sq += row[d] * row[d];
    }
    totalVar += sq;
    if (sq > maxNormSq) {
      maxNormSq = sq;
      maxNormIdx = i;
    }
  }
  totalVar /= n;

  if (totalVar <= 1e-12) {
    const pc1 = new Array<number>(dim).fill(0);
    const pc2 = new Array<number>(dim).fill(0);
    pc1[0] = 1;
    if (dim > 1) pc2[1] = 1;
    return {
      mean,
      pc1,
      pc2,
      pc1VariancePct: 0,
      pc2VariancePct: 0,
      project: () => ({ x: 0, y: 0 }),
    };
  }

  // Deterministic initialization seeded from highest-energy centered sample + small trig offset.
  let pc1 = new Array<number>(dim);
  for (let d = 0; d < dim; d += 1) {
    pc1[d] = centered[maxNormIdx][d] + Math.cos(d * 0.37) * 1e-3;
  }
  pc1 = normalizeAnyVec(pc1);

  for (let iter = 0; iter < 25; iter += 1) {
    const next = new Array<number>(dim).fill(0);
    for (let i = 0; i < n; i += 1) {
      const row = centered[i];
      let proj = 0;
      for (let d = 0; d < dim; d += 1) proj += row[d] * pc1[d];
      for (let d = 0; d < dim; d += 1) next[d] += proj * row[d];
    }
    if (l2Norm(next) <= 1e-12) break;
    pc1 = normalizeAnyVec(next);
  }
  pc1 = orientSign(pc1);

  let lambda1 = 0;
  const residual: number[][] = new Array(n);
  let maxResIdx = 0;
  let maxResSq = -1;
  for (let i = 0; i < n; i += 1) {
    const row = centered[i];
    let proj = 0;
    for (let d = 0; d < dim; d += 1) proj += row[d] * pc1[d];
    lambda1 += proj * proj;
    const res = new Array<number>(dim);
    let rSq = 0;
    for (let d = 0; d < dim; d += 1) {
      const val = row[d] - proj * pc1[d];
      res[d] = val;
      rSq += val * val;
    }
    residual[i] = res;
    if (rSq > maxResSq) {
      maxResSq = rSq;
      maxResIdx = i;
    }
  }
  lambda1 /= n;

  let pc2 = new Array<number>(dim);
  for (let d = 0; d < dim; d += 1) {
    pc2[d] = residual[maxResIdx][d] + Math.sin(d * 0.53) * 1e-3;
  }
  let dot12 = dotVec(pc2, pc1);
  for (let d = 0; d < dim; d += 1) pc2[d] -= dot12 * pc1[d];
  pc2 = normalizeAnyVec(pc2);

  for (let iter = 0; iter < 25; iter += 1) {
    const next = new Array<number>(dim).fill(0);
    for (let i = 0; i < n; i += 1) {
      const row = residual[i];
      let proj = 0;
      for (let d = 0; d < dim; d += 1) proj += row[d] * pc2[d];
      for (let d = 0; d < dim; d += 1) next[d] += proj * row[d];
    }
    dot12 = dotVec(next, pc1);
    for (let d = 0; d < dim; d += 1) next[d] -= dot12 * pc1[d];
    if (l2Norm(next) <= 1e-12) break;
    pc2 = normalizeAnyVec(next);
  }
  pc2 = orientSign(pc2);

  let lambda2 = 0;
  for (let i = 0; i < n; i += 1) {
    const row = residual[i];
    let proj = 0;
    for (let d = 0; d < dim; d += 1) proj += row[d] * pc2[d];
    lambda2 += proj * proj;
  }
  lambda2 /= n;

  const pc1VariancePct = Number(Math.min(100, (lambda1 / totalVar) * 100).toFixed(1));
  const pc2VariancePct = Number(
    Math.min(100 - pc1VariancePct, (lambda2 / totalVar) * 100).toFixed(1)
  );

  const project = (vec: readonly number[]) => {
    let x = 0;
    let y = 0;
    for (let d = 0; d < dim; d += 1) {
      const c = (vec[d] ?? 0) - mean[d];
      x += c * pc1[d];
      y += c * pc2[d];
    }
    return {
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
    };
  };

  return {
    mean,
    pc1,
    pc2,
    pc1VariancePct,
    pc2VariancePct,
    project,
  };
}

function sampleCentroidWeight(s: LiveSampleRecord): number {
  return (
    (s.adminVerified ? 2.5 : 1.0) *
    Math.max(0.5, Math.min(2.0, s.detScore + s.qualityScore / 200))
  );
}

export function evaluateModelAnalytics(state: LiveFaceModelState): ModelAnalyticsResult {
  const { people, unidentifiedGroups, activeSamples } = state;

  // Build PCA over all active samples (or fallback cleanly if empty).
  const pcaBasis = computePca2D(activeSamples.map((s) => s.embedding));

  // Precompute pairwise centroid matrix & per-person stats.
  const sortedPeople = [...people].sort((a, b) => {
    if (b.samples.length !== a.samples.length) return b.samples.length - a.samples.length;
    return a.name.localeCompare(b.name);
  });

  const personIdxById = new Map<string, number>();
  sortedPeople.forEach((p, idx) => personIdxById.set(p.id, idx));

  const personLabelMap = new Map<string, string>();
  for (const p of sortedPeople) personLabelMap.set(p.id, p.name);
  const groupLabelMap = new Map<string, string>();
  for (const g of unidentifiedGroups) groupLabelMap.set(g.id, g.label);

  // Intra-class cosine vs person centroid
  const intraStats = new Map<string, { avg: number | null; min: number | null }>();
  for (const p of sortedPeople) {
    if (!p.centroid || p.samples.length === 0) {
      intraStats.set(p.id, { avg: null, min: null });
      continue;
    }
    let sum = 0;
    let minVal = Infinity;
    for (const s of p.samples) {
      const sim = dotVec(s.embedding, p.centroid);
      sum += sim;
      if (sim < minVal) minVal = sim;
    }
    intraStats.set(p.id, {
      avg: Number((sum / p.samples.length).toFixed(4)),
      min: Number(minVal.toFixed(4)),
    });
  }

  // Pairwise similarity matrix & nearest impostor per person
  const nPeople = sortedPeople.length;
  const matrix: Array<Array<number | null>> = Array.from({ length: nPeople }, () =>
    new Array<number | null>(nPeople).fill(null)
  );
  const interPairs: Array<{
    personAId: string;
    personAName: string;
    personBId: string;
    personBName: string;
    centroidCosine: number;
  }> = [];

  for (let i = 0; i < nPeople; i += 1) {
    const pi = sortedPeople[i];
    matrix[i][i] = intraStats.get(pi.id)?.avg ?? (pi.centroid ? 1 : null);
    for (let j = i + 1; j < nPeople; j += 1) {
      const pj = sortedPeople[j];
      if (!pi.centroid || !pj.centroid) continue;
      const sim = Number(dotVec(pi.centroid, pj.centroid).toFixed(4));
      matrix[i][j] = sim;
      matrix[j][i] = sim;
      interPairs.push({
        personAId: pi.id,
        personAName: pi.name,
        personBId: pj.id,
        personBName: pj.name,
        centroidCosine: sim,
      });
    }
  }
  const closestPairs = [...interPairs]
    .sort((a, b) => b.centroidCosine - a.centroidCosine)
    .slice(0, 8);

  // Precompute weighted unnormalized sum for O(D) LOO centroid construction.
  const personWeightedSums = new Map<string, number[]>();
  const personPrototypeSets = new Map<string, number[][]>();
  for (const p of sortedPeople) {
    personPrototypeSets.set(p.id, p.prototypes);
    if (p.samples.length === 0) continue;
    const dim = p.samples[0].embedding.length;
    const sumVec = new Array<number>(dim).fill(0);
    for (const s of p.samples) {
      const w = sampleCentroidWeight(s);
      for (let d = 0; d < dim; d += 1) {
        sumVec[d] += s.embedding[d] * w;
      }
    }
    personWeightedSums.set(p.id, sumVec);
  }

  // LOOCV evaluation over all people with >= 2 active samples
  const evaluablePeople = sortedPeople.filter((p) => p.samples.length >= 2);
  const evalPersonIdx = new Map<string, number>();
  evaluablePeople.forEach((p, idx) => evalPersonIdx.set(p.id, idx));

  const cmLabels = [
    ...evaluablePeople.map((p) => p.name),
    ...sortedPeople.filter((p) => p.samples.length < 2).map((p) => p.name),
    "Unrecognized",
  ];
  const cmIndexByPersonId = new Map<string, number>();
  sortedPeople.forEach((p) => {
    const evalIdx = evaluablePeople.findIndex((ep) => ep.id === p.id);
    if (evalIdx >= 0) cmIndexByPersonId.set(p.id, evalIdx);
  });
  let extraOffset = evaluablePeople.length;
  for (const p of sortedPeople) {
    if (!cmIndexByPersonId.has(p.id)) {
      cmIndexByPersonId.set(p.id, extraOffset);
      extraOffset += 1;
    }
  }
  // Keep confusion matrix strictly scoped to evaluable true rows vs all candidate classes + Unrecognized.
  const confusionCounts: number[][] = Array.from({ length: cmLabels.length }, () =>
    new Array<number>(cmLabels.length).fill(0)
  );
  const unrecCmIdx = cmLabels.length - 1;

  const loocvTrueByPerson = new Map<string, { evaluated: number; correct: number }>();
  const loocvPredByPerson = new Map<string, { predictedTotal: number; predictedCorrect: number }>();

  let evaluatedSamples = 0;
  let correctCount = 0;
  let misclassifiedCount = 0;
  let rejectedAsUnknownCount = 0;
  const diagnosticRecords: HardestSampleDiagnostic[] = [];

  for (const truePerson of evaluablePeople) {
    const fullSum = personWeightedSums.get(truePerson.id);
    if (!fullSum) continue;
    const dim = fullSum.length;

    let pEvaluated = 0;
    let pCorrect = 0;

    for (const s of truePerson.samples) {
      const w = sampleCentroidWeight(s);
      const looRaw = new Array<number>(dim);
      for (let d = 0; d < dim; d += 1) {
        looRaw[d] = fullSum[d] - s.embedding[d] * w;
      }
      const looCentroid = normalizeVec(looRaw);

      // Recompute LOO prototypes only if sample matches one of the selected prototypes (exact optimization).
      const isInFullProtos = truePerson.prototypes.some((pr) => dotVec(pr, s.embedding) >= 0.9999);
      const otherSamples = truePerson.samples.filter((cand) => cand.id !== s.id);
      const looProtos = isInFullProtos
        ? selectDiversePrototypes(
            otherSamples.map((cand) => ({
              embedding: cand.embedding,
              adminVerified: cand.adminVerified,
              qualityScore: cand.qualityScore,
            })),
            16
          )
        : truePerson.prototypes;

      const looVerifiedCount = otherSamples.filter((cand) => cand.adminVerified).length;
      const looAutoThresh = computeAutoMatchThreshold({
        centroid: looCentroid,
        prototypes: looProtos,
        negatives: truePerson.negatives,
        verifiedCount: looVerifiedCount,
      });
      const looThreshold =
        truePerson.thresholdOverride !== null && Number.isFinite(truePerson.thresholdOverride)
          ? Number(Math.min(0.8, Math.max(0.25, truePerson.thresholdOverride)).toFixed(3))
          : looAutoThresh;

      let bestCand: LivePersonRecord | null = null;
      let bestCandScore = -Infinity;
      let bestCandThresh = 0.42;
      let selfScore = 0;

      for (const cand of sortedPeople) {
        const isSelf = cand.id === truePerson.id;
        const cCentroid = isSelf ? looCentroid : cand.centroid;
        const cProtos = isSelf ? looProtos : cand.prototypes;
        const cThresh = isSelf ? looThreshold : cand.matchThreshold;
        if (!cCentroid && cProtos.length === 0) continue;

        const res = scoreAgainstIdentity({
          query: s.embedding,
          centroid: cCentroid,
          prototypes: cProtos,
          negatives: cand.negatives,
        });
        if (isSelf) selfScore = res.score;
        if (!res.blockedByNegative && res.score >= cThresh && res.score > bestCandScore) {
          bestCandScore = res.score;
          bestCand = cand;
          bestCandThresh = cThresh;
        }
      }

      evaluatedSamples += 1;
      pEvaluated += 1;
      const trueCmIdx = cmIndexByPersonId.get(truePerson.id)!;

      let status: "correct" | "misclassified" | "rejected";
      let predId: string | null = null;
      let predName = "Unrecognized";
      let scoreVal = selfScore;
      let threshVal = looThreshold;

      if (!bestCand) {
        status = "rejected";
        rejectedAsUnknownCount += 1;
        confusionCounts[trueCmIdx][unrecCmIdx] += 1;
      } else {
        predId = bestCand.id;
        predName = bestCand.name;
        scoreVal = bestCandScore;
        threshVal = bestCandThresh;
        const predCmIdx = cmIndexByPersonId.get(bestCand.id)!;
        confusionCounts[trueCmIdx][predCmIdx] += 1;

        const predStats = loocvPredByPerson.get(bestCand.id) ?? {
          predictedTotal: 0,
          predictedCorrect: 0,
        };
        predStats.predictedTotal += 1;

        if (bestCand.id === truePerson.id) {
          status = "correct";
          correctCount += 1;
          pCorrect += 1;
          predStats.predictedCorrect += 1;
        } else {
          status = "misclassified";
          misclassifiedCount += 1;
        }
        loocvPredByPerson.set(bestCand.id, predStats);
      }

      diagnosticRecords.push({
        sampleId: s.id,
        truePersonId: truePerson.id,
        truePersonName: truePerson.name,
        predictedPersonId: predId,
        predictedPersonName: predName,
        status,
        score: Number(scoreVal.toFixed(4)),
        threshold: threshVal,
        margin: Number((selfScore - looThreshold).toFixed(4)),
        qualityScore: s.qualityScore,
        detScore: s.detScore,
        source: s.source,
      });
    }

    loocvTrueByPerson.set(truePerson.id, { evaluated: pEvaluated, correct: pCorrect });
  }

  // Sort hardest samples: misclassified first, then rejected, then lowest positive margin
  const rankOrder = { misclassified: 0, rejected: 1, correct: 2 } as const;
  const hardestSamples = diagnosticRecords
    .sort((a, b) => {
      if (rankOrder[a.status] !== rankOrder[b.status]) {
        return rankOrder[a.status] - rankOrder[b.status];
      }
      return a.margin - b.margin;
    })
    .slice(0, 12);

  // Per-person health summary
  const personHealth: PersonHealthMetrics[] = sortedPeople.map((p, idx) => {
    const intra = intraStats.get(p.id) ?? { avg: null, min: null };
    let nearestImpostor: PersonHealthMetrics["nearestImpostor"] = null;
    for (let j = 0; j < nPeople; j += 1) {
      if (j === idx) continue;
      const sim = matrix[idx][j];
      if (sim !== null && (!nearestImpostor || sim > nearestImpostor.centroidCosine)) {
        nearestImpostor = {
          personId: sortedPeople[j].id,
          personName: sortedPeople[j].name,
          centroidCosine: sim,
        };
      }
    }

    const safetyMargin =
      intra.avg !== null && nearestImpostor !== null
        ? Number((intra.avg - nearestImpostor.centroidCosine).toFixed(4))
        : null;

    const detSum = p.samples.reduce((acc, s) => acc + s.detScore, 0);
    const qualSum = p.samples.reduce((acc, s) => acc + s.qualityScore, 0);
    const confSamples = p.samples.filter((s) => s.matchConfidence !== null);
    const confSum = confSamples.reduce((acc, s) => acc + (s.matchConfidence ?? 0), 0);

    const trueStats = loocvTrueByPerson.get(p.id) ?? { evaluated: 0, correct: 0 };
    const predStats = loocvPredByPerson.get(p.id) ?? { predictedTotal: 0, predictedCorrect: 0 };

    return {
      id: p.id,
      name: p.name,
      note: p.note,
      coverSampleId: p.coverSampleId,
      sampleCount: p.samples.length,
      verifiedCount: p.samples.filter((s) => s.adminVerified).length,
      cameraCount: p.samples.filter((s) => s.source !== "admin_upload").length,
      uploadedCount: p.samples.filter((s) => s.source === "admin_upload").length,
      prototypeCount: p.prototypes.length,
      negativeCount: p.negatives.length,
      matchThreshold: p.matchThreshold,
      thresholdOverride: p.thresholdOverride,
      autoThreshold: p.autoThreshold,
      intraCohesionAvg: intra.avg,
      intraCohesionMin: intra.min,
      nearestImpostor,
      safetyMargin,
      avgDetScore:
        p.samples.length > 0 ? Number((detSum / p.samples.length).toFixed(4)) : null,
      avgQualityScore:
        p.samples.length > 0 ? Number((qualSum / p.samples.length).toFixed(1)) : null,
      avgLiveConfidence:
        confSamples.length > 0 ? Number((confSum / confSamples.length).toFixed(4)) : null,
      loocvEvaluated: trueStats.evaluated,
      loocvCorrect: trueStats.correct,
      loocvRecall:
        trueStats.evaluated > 0
          ? Number((trueStats.correct / trueStats.evaluated).toFixed(4))
          : null,
      loocvPrecision:
        predStats.predictedTotal > 0
          ? Number((predStats.predictedCorrect / predStats.predictedTotal).toFixed(4))
          : null,
    };
  });

  // Compact confusion matrix only over evaluable rows (+ Unrecognized fallback if any)
  const usedCols = new Set<number>();
  for (let r = 0; r < evaluablePeople.length; r += 1) {
    usedCols.add(r);
    for (let c = 0; c < cmLabels.length; c += 1) {
      if (confusionCounts[r][c] > 0) usedCols.add(c);
    }
  }
  const activeColIndices = Array.from(usedCols).sort((a, b) => a - b);
  const compactLabels = activeColIndices.map((idx) => cmLabels[idx]);
  const compactCounts = evaluablePeople.map((_, rIdx) =>
    activeColIndices.map((cIdx) => confusionCounts[rIdx][cIdx])
  );

  // Project PCA coordinates
  const personCentroidMap = new Map<string, number[] | null>();
  const personProtoMap = new Map<string, number[][]>();
  for (const p of sortedPeople) {
    personCentroidMap.set(p.id, p.centroid);
    personProtoMap.set(p.id, p.prototypes);
  }

  const pcaSamples = activeSamples.map((s) => {
    const pt = pcaBasis.project(s.embedding);
    const centroid = s.personId ? personCentroidMap.get(s.personId) ?? null : null;
    const protos = s.personId ? personProtoMap.get(s.personId) ?? [] : [];
    const label = s.personId
      ? personLabelMap.get(s.personId) ?? "Named Person"
      : s.groupId
        ? groupLabelMap.get(s.groupId) ?? "Unidentified Group"
        : "Unassigned";

    return {
      id: s.id,
      personId: s.personId,
      groupId: s.groupId,
      label,
      adminVerified: s.adminVerified,
      source: s.source,
      qualityScore: s.qualityScore,
      detScore: s.detScore,
      cosineToCentroid: centroid ? Number(dotVec(s.embedding, centroid).toFixed(4)) : null,
      isPrototype: protos.some((pr) => dotVec(pr, s.embedding) >= 0.9999),
      x: pt.x,
      y: pt.y,
    };
  });

  const pcaCentroids = sortedPeople
    .filter((p) => p.centroid !== null)
    .map((p) => {
      const pt = pcaBasis.project(p.centroid!);
      return {
        personId: p.id,
        name: p.name,
        sampleCount: p.samples.length,
        matchThreshold: p.matchThreshold,
        x: pt.x,
        y: pt.y,
      };
    });

  const pcaUnidentified = unidentifiedGroups
    .filter((g) => g.centroid !== null)
    .map((g) => {
      const pt = pcaBasis.project(g.centroid!);
      return {
        groupId: g.id,
        label: g.label,
        sampleCount: g.sampleCount,
        x: pt.x,
        y: pt.y,
      };
    });

  // Aggregates for snapshot tracking
  const avgThreshold =
    sortedPeople.length > 0
      ? Number(
          (
            sortedPeople.reduce((s, p) => s + p.matchThreshold, 0) /
            sortedPeople.length
          ).toFixed(4)
        )
      : null;

  const validIntra = personHealth
    .map((ph) => ph.intraCohesionAvg)
    .filter((v): v is number => v !== null);
  const avgIntraCosine =
    validIntra.length > 0
      ? Number((validIntra.reduce((a, b) => a + b, 0) / validIntra.length).toFixed(4))
      : null;

  const avgInterCosine =
    interPairs.length > 0
      ? Number(
          (
            interPairs.reduce((a, b) => a + b.centroidCosine, 0) / interPairs.length
          ).toFixed(4)
        )
      : null;

  const validMargins = personHealth
    .map((ph) => ph.safetyMargin)
    .filter((v): v is number => v !== null);
  const minInterMargin =
    validMargins.length > 0 ? Number(Math.min(...validMargins).toFixed(4)) : null;

  const loocvAccuracy =
    evaluatedSamples > 0
      ? Number((correctCount / evaluatedSamples).toFixed(4))
      : null;

  return {
    personHealth,
    loocv: {
      evaluatedSamples,
      correctCount,
      misclassifiedCount,
      rejectedAsUnknownCount,
      top1Accuracy: loocvAccuracy,
      confusionMatrix: {
        rowLabels: evaluablePeople.map((p) => p.name),
        colLabels: compactLabels,
        counts: compactCounts,
      },
      hardestSamples,
    },
    similarityMatrix: {
      personIds: sortedPeople.map((p) => p.id),
      personNames: sortedPeople.map((p) => p.name),
      matrix,
      closestPairs,
    },
    embeddingSpace: {
      pc1VariancePct: pcaBasis.pc1VariancePct,
      pc2VariancePct: pcaBasis.pc2VariancePct,
      samples: pcaSamples,
      centroids: pcaCentroids,
      unidentifiedCentroids: pcaUnidentified,
    },
    aggregates: {
      avgThreshold,
      avgIntraCosine,
      avgInterCosine,
      minInterMargin,
      loocvAccuracy,
    },
    pcaBasis,
  };
}

export interface ScoredCandidateResult {
  personId: string;
  name: string;
  coverSampleId: string | null;
  centroidSim: number;
  maxProtoSim: number;
  fusedScore: number;
  bestCosine: number;
  threshold: number;
  confidence: number;
  passedThreshold: boolean;
  blockedByNegative: boolean;
  maxNegativeSim: number | null;
  marginOverThreshold: number;
  verifiedSampleCount: number;
  centroidBins64?: number[];
}

export interface ClassifiedGroupCandidate {
  groupId: string;
  label: string;
  coverSampleId: string | null;
  fusedScore: number;
  bestCosine: number;
  threshold: number;
  confidence: number;
  passedThreshold: boolean;
  blockedByNegative: boolean;
}

export interface FaceClassificationResult {
  verdict:
    | "matched_person"
    | "matched_group"
    | "unidentified_new"
    | "false_positive_suppressed";
  suppressedByFalsePositive: {
    similarity: number;
    iou: number | null;
  } | null;
  topMatch: {
    kind: "person" | "group" | null;
    id: string | null;
    name: string;
    fusedScore: number;
    cosine: number;
    threshold: number;
    confidence: number;
    coverSampleId: string | null;
  };
  runnerUp: {
    personId: string;
    name: string;
    fusedScore: number;
  } | null;
  decisionMargin: number | null;
  candidates: ScoredCandidateResult[];
  groupCandidates: ClassifiedGroupCandidate[];
}

export function classifyEmbeddingAgainstLiveModel(params: {
  embedding: readonly number[];
  bboxNorm?: readonly number[] | null;
  state: LiveFaceModelState;
}): FaceClassificationResult {
  const emb = normalizeVec(params.embedding);
  const bboxNorm = params.bboxNorm ?? null;
  const { people, unidentifiedGroups, falsePositives } = params.state;

  // 1. Check admin-marked false positives identically to jetson-face-recog.py
  let suppressedByFalsePositive: FaceClassificationResult["suppressedByFalsePositive"] = null;
  for (const fp of falsePositives) {
    const sim = Number(dotVec(emb, fp.embedding).toFixed(4));
    const iou =
      bboxNorm && fp.bboxNorm ? Number(bboxIou(bboxNorm, fp.bboxNorm).toFixed(4)) : null;
    if (sim >= 0.72 || (fp.bboxNorm && iou !== null && sim >= 0.58 && iou >= 0.45)) {
      suppressedByFalsePositive = { similarity: sim, iou };
      break;
    }
  }

  // 2. Score against all named people
  const candidates: ScoredCandidateResult[] = [];
  for (const pm of people) {
    if (!pm.centroid && pm.prototypes.length === 0) continue;
    const centroidSim = pm.centroid ? Number(dotVec(emb, pm.centroid).toFixed(4)) : 0;
    let maxProtoSim = -1;
    for (const pr of pm.prototypes) {
      const sim = dotVec(emb, pr);
      if (sim > maxProtoSim) maxProtoSim = sim;
    }
    const effectiveProto = maxProtoSim > -1 ? Number(maxProtoSim.toFixed(4)) : centroidSim;
    const fused =
      pm.centroid && pm.prototypes.length > 0
        ? Number((0.45 * centroidSim + 0.55 * effectiveProto).toFixed(4))
        : centroidSim || effectiveProto;

    let maxNeg = -1;
    for (const neg of pm.negatives) {
      const sim = dotVec(emb, neg);
      if (sim > maxNeg) maxNeg = sim;
    }
    const blockedByNegative =
      pm.negatives.length > 0 && maxNeg >= Math.max(effectiveProto, fused) - 0.04;
    const bestCosine = Number(Math.max(centroidSim, effectiveProto).toFixed(4));
    const confidence = cosineToConfidence(bestCosine, pm.matchThreshold) ?? 0;

    candidates.push({
      personId: pm.id,
      name: pm.name,
      coverSampleId: pm.coverSampleId,
      centroidSim,
      maxProtoSim: effectiveProto,
      fusedScore: fused,
      bestCosine,
      threshold: pm.matchThreshold,
      confidence,
      passedThreshold: !blockedByNegative && fused >= pm.matchThreshold,
      blockedByNegative,
      maxNegativeSim: maxNeg > -1 ? Number(maxNeg.toFixed(4)) : null,
      marginOverThreshold: Number((fused - pm.matchThreshold).toFixed(4)),
      verifiedSampleCount: pm.verifiedSampleCount,
    });
  }

  candidates.sort((a, b) => {
    if (a.passedThreshold !== b.passedThreshold) return a.passedThreshold ? -1 : 1;
    return b.fusedScore - a.fusedScore;
  });

  // Attach centroid bins only on top 3 candidates to keep response compact.
  const personById = new Map(people.map((p) => [p.id, p]));
  for (let i = 0; i < Math.min(3, candidates.length); i += 1) {
    const pm = personById.get(candidates[i].personId);
    if (pm?.centroid) {
      candidates[i].centroidBins64 = computeEmbeddingBins64(pm.centroid);
    }
  }

  // 3. Score unidentified groups
  const groupCandidates: ClassifiedGroupCandidate[] = [];
  for (const gm of unidentifiedGroups) {
    if (!gm.centroid && gm.prototypes.length === 0) continue;
    const res = scoreAgainstIdentity({
      query: emb,
      centroid: gm.centroid,
      prototypes: gm.prototypes,
      negatives: gm.negatives,
    });
    const confidence = cosineToConfidence(res.cosine, GROUP_MATCH_THRESHOLD) ?? 0;
    groupCandidates.push({
      groupId: gm.id,
      label: gm.label,
      coverSampleId: gm.coverSampleId,
      fusedScore: res.score,
      bestCosine: res.cosine,
      threshold: GROUP_MATCH_THRESHOLD,
      confidence,
      passedThreshold: !res.blockedByNegative && res.score >= GROUP_MATCH_THRESHOLD,
      blockedByNegative: res.blockedByNegative,
    });
  }
  groupCandidates.sort((a, b) => b.fusedScore - a.fusedScore);

  const bestPassedPerson = candidates.find((c) => c.passedThreshold) ?? null;
  const bestPassedGroup = groupCandidates.find((g) => g.passedThreshold) ?? null;
  const topCand = candidates[0] ?? null;

  if (suppressedByFalsePositive) {
    return {
      verdict: "false_positive_suppressed",
      suppressedByFalsePositive,
      topMatch: {
        kind: null,
        id: null,
        name: "Suppressed False Positive",
        fusedScore: topCand?.fusedScore ?? 0,
        cosine: topCand?.bestCosine ?? 0,
        threshold: topCand?.threshold ?? 0.42,
        confidence: 0,
        coverSampleId: null,
      },
      runnerUp: null,
      decisionMargin: null,
      candidates: candidates.slice(0, 10),
      groupCandidates: groupCandidates.slice(0, 5),
    };
  }

  if (bestPassedPerson) {
    const nextOther = candidates.find((c) => c.personId !== bestPassedPerson.personId) ?? null;
    return {
      verdict: "matched_person",
      suppressedByFalsePositive: null,
      topMatch: {
        kind: "person",
        id: bestPassedPerson.personId,
        name: bestPassedPerson.name,
        fusedScore: bestPassedPerson.fusedScore,
        cosine: bestPassedPerson.bestCosine,
        threshold: bestPassedPerson.threshold,
        confidence: bestPassedPerson.confidence,
        coverSampleId: bestPassedPerson.coverSampleId,
      },
      runnerUp: nextOther
        ? {
            personId: nextOther.personId,
            name: nextOther.name,
            fusedScore: nextOther.fusedScore,
          }
        : null,
      decisionMargin: nextOther
        ? Number((bestPassedPerson.fusedScore - nextOther.fusedScore).toFixed(4))
        : bestPassedPerson.marginOverThreshold,
      candidates: candidates.slice(0, 10),
      groupCandidates: groupCandidates.slice(0, 5),
    };
  }

  if (bestPassedGroup) {
    return {
      verdict: "matched_group",
      suppressedByFalsePositive: null,
      topMatch: {
        kind: "group",
        id: bestPassedGroup.groupId,
        name: bestPassedGroup.label,
        fusedScore: bestPassedGroup.fusedScore,
        cosine: bestPassedGroup.bestCosine,
        threshold: bestPassedGroup.threshold,
        confidence: bestPassedGroup.confidence,
        coverSampleId: bestPassedGroup.coverSampleId,
      },
      runnerUp: topCand
        ? {
            personId: topCand.personId,
            name: topCand.name,
            fusedScore: topCand.fusedScore,
          }
        : null,
      decisionMargin: topCand
        ? Number((bestPassedGroup.fusedScore - topCand.fusedScore).toFixed(4))
        : Number((bestPassedGroup.fusedScore - GROUP_MATCH_THRESHOLD).toFixed(4)),
      candidates: candidates.slice(0, 10),
      groupCandidates: groupCandidates.slice(0, 5),
    };
  }

  return {
    verdict: "unidentified_new",
    suppressedByFalsePositive: null,
    topMatch: {
      kind: null,
      id: null,
      name: "Unidentified (Would Create/Queue New Cluster)",
      fusedScore: topCand?.fusedScore ?? 0,
      cosine: topCand?.bestCosine ?? 0,
      threshold: topCand?.threshold ?? 0.42,
      confidence: topCand?.confidence ?? 0,
      coverSampleId: topCand?.coverSampleId ?? null,
    },
    runnerUp: topCand
      ? {
          personId: topCand.personId,
          name: topCand.name,
          fusedScore: topCand.fusedScore,
        }
      : null,
    decisionMargin: topCand ? topCand.marginOverThreshold : null,
    candidates: candidates.slice(0, 10),
    groupCandidates: groupCandidates.slice(0, 5),
  };
}

export async function recordModelSnapshot(
  clientOrNull: PoolClient | null,
  metrics: SnapshotMetricsInput
): Promise<void> {
  const sql = `
    INSERT INTO face_model_snapshots (
      sync_version, trigger_event, people_count, unidentified_group_count,
      active_sample_count, verified_sample_count, negative_count, false_positive_count,
      avg_threshold, avg_intra_cosine, avg_inter_cosine, min_inter_margin, loocv_accuracy
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
  `;
  const params = [
    metrics.syncVersion,
    metrics.triggerEvent,
    metrics.peopleCount,
    metrics.unidentifiedGroupCount,
    metrics.activeSampleCount,
    metrics.verifiedSampleCount,
    metrics.negativeCount,
    metrics.falsePositiveCount,
    metrics.avgThreshold,
    metrics.avgIntraCosine,
    metrics.avgInterCosine,
    metrics.minInterMargin,
    metrics.loocvAccuracy,
  ];
  if (clientOrNull) {
    await clientOrNull.query(sql, params);
  } else {
    await query(sql, params);
  }
}

export function buildSnapshotInput(
  state: LiveFaceModelState,
  analytics: ModelAnalyticsResult,
  triggerEvent: string
): SnapshotMetricsInput {
  const verifiedSampleCount = state.activeSamples.filter((s) => s.adminVerified).length;
  return {
    syncVersion: state.syncVersion,
    triggerEvent,
    peopleCount: state.people.length,
    unidentifiedGroupCount: state.unidentifiedGroups.length,
    activeSampleCount: state.activeSamples.length,
    verifiedSampleCount,
    negativeCount: state.totalNegativeCount,
    falsePositiveCount: state.falsePositives.length,
    avgThreshold: analytics.aggregates.avgThreshold,
    avgIntraCosine: analytics.aggregates.avgIntraCosine,
    avgInterCosine: analytics.aggregates.avgInterCosine,
    minInterMargin: analytics.aggregates.minInterMargin,
    loocvAccuracy: analytics.aggregates.loocvAccuracy,
  };
}
