export type ModelRangeKey = "24h" | "7d" | "30d" | "all";
export type ModelSubTab = "progression" | "test" | "train" | "architecture" | "diagnostics";

export interface ModelSummary {
  syncVersion: number;
  engineOnline: boolean;
  lastHeartbeatAt: string | null;
  jetsonInferAvailable: boolean;
  jetsonDetectorProvider: string | null;
  jetsonEmbedderProvider: string | null;
  peopleCount: number;
  unidentifiedGroupCount: number;
  activeSampleCount: number;
  verifiedSampleCount: number;
  unverifiedSampleCount: number;
  cameraSampleCount: number;
  uploadedSampleCount: number;
  negativeCount: number;
  falsePositiveCount: number;
  sightingsInRange: number;
  namedSightingsInRange: number;
  liveRecognitionRate: number | null;
  avgLiveMatchConfidence: number | null;
  avgLiveDetScore: number | null;
  loocvTop1Accuracy: number | null;
  avgIntraCosine: number | null;
  avgInterCosine: number | null;
  minInterMargin: number | null;
  avgMatchThreshold: number | null;
}

export interface RecognitionBucket {
  timestamp: string;
  namedSightings: number;
  unidentifiedSightings: number;
  totalFrames: number;
  recognitionRate: number | null;
  avgMatchConfidence: number | null;
  peakMatchConfidence: number | null;
  avgMatchCosine: number | null;
  avgDetScore: number | null;
}

export interface GrowthBucket {
  timestamp: string;
  peopleCount: number;
  activeSamplesCount: number;
  verifiedSamplesCount: number;
  uploadedSamplesCount: number;
  learnEvents: number;
}

export interface ModelSnapshotItem {
  id: string;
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
  createdAt: string;
}

export interface LearningAuditEvent {
  id: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown>;
  actorEmail: string | null;
  actorName: string | null;
  createdAt: string;
}

export interface PersonHealthItem {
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

export interface HardestSampleItem {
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

export interface ModelAnalyticsPayload {
  personHealth: PersonHealthItem[];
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
    hardestSamples: HardestSampleItem[];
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
}

export interface OnnxLayerSpec {
  index: number;
  name: string;
  opType: string;
  stage: string;
  weightShape: number[] | null;
  paramCount: number;
  summary: string;
}

export interface OnnxModelDescriptor {
  id: string;
  filename: string;
  displayName: string;
  role: string;
  fileSizeBytes: number;
  irVersion: number;
  opsetVersion: number;
  nodeCount: number;
  initializerCount: number;
  parameterCount: number;
  opCounts: Record<string, number>;
  paramByOp: Record<string, number>;
  executionProvider?: string;
  inputs: Array<{ name: string; shape: string[]; type: string }>;
  outputs: Array<{ name: string; shape: string[]; type: string }>;
  layers: OnnxLayerSpec[];
}

export interface ModelOverviewResponse {
  range: ModelRangeKey;
  serverTime: string;
  summary: ModelSummary;
  progression: {
    recognitionTimeline: RecognitionBucket[];
    growthTimeline: GrowthBucket[];
    snapshots: ModelSnapshotItem[];
    recentLearningEvents: LearningAuditEvent[];
  };
  analytics: ModelAnalyticsPayload;
  architecture: {
    ok: boolean;
    liveInspected: boolean;
    source?: "jetson_live" | "jetson_cached" | "fallback";
    models: OnnxModelDescriptor[];
  };
}

export interface TestedCandidate {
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

export interface TestedFaceResult {
  index: number;
  inputMode?: "image" | "embedding";
  sourceLabel?: string;
  embeddingMeta?: {
    model?: string | null;
    capturedAt?: string | null;
    biometricScore?: number | null;
    grade?: string | null;
    rawNorm?: number | null;
  };
  detScore: number;
  bboxPx: [number, number, number, number];
  bboxNorm: [number, number, number, number];
  landmarksPx: Array<[number, number]>;
  landmarksNorm: Array<[number, number]>;
  faceWidthPx: number;
  faceHeightPx: number;
  eyeDistRatio: number;
  poseOk: boolean;
  laplacianVar: number;
  qualityScore: number;
  passedLiveDetGate: boolean;
  passedLiveQualityGate: boolean;
  qualityIssues: string[];
  cropBase64: string;
  alignedBase64: string;
  embedding: number[];
  embeddingStats: {
    min: number;
    max: number;
    mean: number;
    std: number;
    norm: number;
    bins64: number[];
  };
  pcaPoint: { x: number; y: number };
  classification: {
    verdict:
      | "matched_person"
      | "matched_group"
      | "unidentified_new"
      | "false_positive_suppressed";
    suppressedByFalsePositive: { similarity: number; iou: number | null } | null;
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
    candidates: TestedCandidate[];
    groupCandidates: Array<{
      groupId: string;
      label: string;
      coverSampleId: string | null;
      fusedScore: number;
      bestCosine: number;
      threshold: number;
      confidence: number;
      passedThreshold: boolean;
      blockedByNegative: boolean;
    }>;
  };
}

export interface TestInferenceResponse {
  inputMode?: "image" | "embedding";
  syncVersion: number;
  imageWidth: number;
  imageHeight: number;
  timingMs: {
    decode: number;
    detect: number;
    alignEmbed: number;
    total: number;
  };
  detThresh: number;
  faces: TestedFaceResult[];
}

export interface ExtractedTrainFace {
  key: string;
  sourceFileName: string;
  index: number;
  detScore: number;
  bboxPx: [number, number, number, number];
  bboxNorm: [number, number, number, number];
  faceWidthPx: number;
  faceHeightPx: number;
  eyeDistRatio: number;
  poseOk: boolean;
  laplacianVar: number;
  qualityScore: number;
  passedLiveDetGate: boolean;
  passedLiveQualityGate: boolean;
  qualityIssues: string[];
  cropBase64: string;
  alignedBase64: string;
  embedding: number[];
  currentPrediction?: {
    verdict: string;
    name: string;
    fusedScore: number;
    confidence: number;
  };
}
