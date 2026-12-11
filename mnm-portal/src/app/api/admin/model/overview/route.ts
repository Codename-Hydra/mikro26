import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { query } from "@/lib/db";
import { getJetsonInferStatus, inspectOnnxModels } from "@/lib/face-infer";
import {
  buildSnapshotInput,
  evaluateModelAnalytics,
  loadLiveFaceModelState,
  recordModelSnapshot,
} from "@/lib/model-analytics";

export const dynamic = "force-dynamic";

type RangeKey = "24h" | "7d" | "30d" | "all";

function parseRange(raw: string | null): RangeKey {
  if (raw === "24h" || raw === "7d" || raw === "30d" || raw === "all") return raw;
  return "7d";
}

interface SightingBucketRow {
  bucket: Date;
  named_sightings: string;
  unidentified_sightings: string;
  total_frames: string;
  named_frames: string;
  avg_match_conf: number | null;
  peak_match_conf: number | null;
  avg_match_cosine: number | null;
  avg_det_score: number | null;
}

interface SnapshotRow {
  id: string;
  sync_version: string;
  trigger_event: string;
  people_count: number;
  unidentified_group_count: number;
  active_sample_count: number;
  verified_sample_count: number;
  negative_count: number;
  false_positive_count: number;
  avg_threshold: number | null;
  avg_intra_cosine: number | null;
  avg_inter_cosine: number | null;
  min_inter_margin: number | null;
  loocv_accuracy: number | null;
  created_at: Date;
}

interface AuditFeedRow {
  id: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata: Record<string, unknown>;
  created_at: Date;
  actor_email: string | null;
  actor_name: string | null;
}

export async function GET(req: Request) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;

  const { searchParams } = new URL(req.url);
  const range = parseRange(searchParams.get("range"));
  const truncUnit = range === "24h" || range === "7d" ? "hour" : "day";

  const now = new Date();
  let startMs: number | null = null;
  if (range === "24h") startMs = now.getTime() - 24 * 3600_000;
  else if (range === "7d") startMs = now.getTime() - 7 * 86400_000;
  else if (range === "30d") startMs = now.getTime() - 30 * 86400_000;
  const startIso = startMs !== null ? new Date(startMs).toISOString() : null;

  try {
    const [
      state,
      architecture,
      jetsonInferStatus,
      sightingBucketsRes,
      snapshotsRes,
      auditEventsRes,
      allAuditTimesRes,
    ] = await Promise.all([
      loadLiveFaceModelState(),
      inspectOnnxModels(),
      getJetsonInferStatus(),
      startIso
        ? query<SightingBucketRow>(
            `SELECT date_trunc('${truncUnit}', first_seen_at) AS bucket,
                    COUNT(*) FILTER (WHERE person_id IS NOT NULL)::text AS named_sightings,
                    COUNT(*) FILTER (WHERE person_id IS NULL)::text AS unidentified_sightings,
                    COALESCE(SUM(frame_count), 0)::text AS total_frames,
                    COALESCE(SUM(frame_count) FILTER (WHERE person_id IS NOT NULL), 0)::text AS named_frames,
                    AVG(match_confidence_avg) FILTER (WHERE person_id IS NOT NULL) AS avg_match_conf,
                    MAX(match_confidence_peak) FILTER (WHERE person_id IS NOT NULL) AS peak_match_conf,
                    AVG(match_cosine_avg) FILTER (WHERE person_id IS NOT NULL) AS avg_match_cosine,
                    AVG(det_score_avg) AS avg_det_score
             FROM face_sightings
             WHERE first_seen_at >= $1
             GROUP BY bucket
             ORDER BY bucket ASC`,
            [startIso]
          )
        : query<SightingBucketRow>(
            `SELECT date_trunc('${truncUnit}', first_seen_at) AS bucket,
                    COUNT(*) FILTER (WHERE person_id IS NOT NULL)::text AS named_sightings,
                    COUNT(*) FILTER (WHERE person_id IS NULL)::text AS unidentified_sightings,
                    COALESCE(SUM(frame_count), 0)::text AS total_frames,
                    COALESCE(SUM(frame_count) FILTER (WHERE person_id IS NOT NULL), 0)::text AS named_frames,
                    AVG(match_confidence_avg) FILTER (WHERE person_id IS NOT NULL) AS avg_match_conf,
                    MAX(match_confidence_peak) FILTER (WHERE person_id IS NOT NULL) AS peak_match_conf,
                    AVG(match_cosine_avg) FILTER (WHERE person_id IS NOT NULL) AS avg_match_cosine,
                    AVG(det_score_avg) AS avg_det_score
             FROM face_sightings
             GROUP BY bucket
             ORDER BY bucket ASC`
          ),
      query<SnapshotRow>(
        `SELECT id::text, sync_version::text, trigger_event, people_count,
                unidentified_group_count, active_sample_count, verified_sample_count,
                negative_count, false_positive_count, avg_threshold,
                avg_intra_cosine, avg_inter_cosine, min_inter_margin,
                loocv_accuracy, created_at
         FROM face_model_snapshots
         ORDER BY created_at ASC
         LIMIT 120`
      ),
      query<AuditFeedRow>(
        `SELECT al.id::text, al.action, al.target_type, al.target_id, al.metadata,
                al.created_at, u.email AS actor_email, u.full_name AS actor_name
         FROM audit_logs al
         LEFT JOIN users u ON u.id = al.actor_user_id
         WHERE al.action LIKE 'face_%'
         ORDER BY al.created_at DESC
         LIMIT 30`
      ),
      query<{ created_at: Date; action: string }>(
        `SELECT created_at, action
         FROM audit_logs
         WHERE action LIKE 'face_%'
         ORDER BY created_at ASC`
      ),
    ]);

    const analytics = evaluateModelAnalytics(state);
    const { pcaBasis: _stripBasis, ...analyticsPublic } = analytics;
    void _stripBasis;

    const snapshotItems = snapshotsRes.rows.map((s) => ({
      id: s.id,
      syncVersion: Number(s.sync_version),
      triggerEvent: s.trigger_event,
      peopleCount: s.people_count,
      unidentifiedGroupCount: s.unidentified_group_count,
      activeSampleCount: s.active_sample_count,
      verifiedSampleCount: s.verified_sample_count,
      negativeCount: s.negative_count,
      falsePositiveCount: s.false_positive_count,
      avgThreshold: s.avg_threshold,
      avgIntraCosine: s.avg_intra_cosine,
      avgInterCosine: s.avg_inter_cosine,
      minInterMargin: s.min_inter_margin,
      loocvAccuracy: s.loocv_accuracy,
      createdAt: s.created_at.toISOString(),
    }));

    const latestSnap = snapshotItems[snapshotItems.length - 1];
    if (!latestSnap || latestSnap.syncVersion < state.syncVersion) {
      const trigger = snapshotItems.length === 0 ? "initial_baseline" : "version_checkpoint";
      const snapInput = buildSnapshotInput(state, analytics, trigger);
      await recordModelSnapshot(null, snapInput);
      snapshotItems.push({
        id: `live-${state.syncVersion}`,
        syncVersion: snapInput.syncVersion,
        triggerEvent: snapInput.triggerEvent,
        peopleCount: snapInput.peopleCount,
        unidentifiedGroupCount: snapInput.unidentifiedGroupCount,
        activeSampleCount: snapInput.activeSampleCount,
        verifiedSampleCount: snapInput.verifiedSampleCount,
        negativeCount: snapInput.negativeCount,
        falsePositiveCount: snapInput.falsePositiveCount,
        avgThreshold: snapInput.avgThreshold,
        avgIntraCosine: snapInput.avgIntraCosine,
        avgInterCosine: snapInput.avgInterCosine,
        minInterMargin: snapInput.minInterMargin,
        loocvAccuracy: snapInput.loocvAccuracy,
        createdAt: now.toISOString(),
      });
    }

    // Aggregate sighting timeline & KPI summary over range
    let totalNamedSightings = 0;
    let totalUnidentifiedSightings = 0;
    let confWeightedSum = 0;
    let confWeight = 0;
    let detWeightedSum = 0;
    let detWeight = 0;

    const recognitionTimeline = sightingBucketsRes.rows.map((row) => {
      const named = Number(row.named_sightings);
      const unid = Number(row.unidentified_sightings);
      const total = named + unid;
      const totalFrames = Number(row.total_frames);
      if (row.avg_match_conf !== null && named > 0) {
        confWeightedSum += row.avg_match_conf * named;
        confWeight += named;
      }
      if (row.avg_det_score !== null && total > 0) {
        detWeightedSum += row.avg_det_score * total;
        detWeight += total;
      }
      totalNamedSightings += named;
      totalUnidentifiedSightings += unid;
      return {
        timestamp: row.bucket.toISOString(),
        namedSightings: named,
        unidentifiedSightings: unid,
        totalFrames,
        recognitionRate: total > 0 ? Number((named / total).toFixed(4)) : null,
        avgMatchConfidence:
          row.avg_match_conf !== null ? Number(row.avg_match_conf.toFixed(4)) : null,
        peakMatchConfidence:
          row.peak_match_conf !== null ? Number(row.peak_match_conf.toFixed(4)) : null,
        avgMatchCosine:
          row.avg_match_cosine !== null ? Number(row.avg_match_cosine.toFixed(4)) : null,
        avgDetScore:
          row.avg_det_score !== null ? Number(row.avg_det_score.toFixed(4)) : null,
      };
    });

    // Cumulative knowledge-base growth timeline bucketed consistently with truncUnit
    const bucketKeyMs = (dt: Date): number => {
      const copy = new Date(dt.getTime());
      if (truncUnit === "hour") {
        copy.setUTCMinutes(0, 0, 0);
      } else {
        copy.setUTCHours(0, 0, 0, 0);
      }
      return copy.getTime();
    };

    const windowStartBucketMs =
      startMs !== null ? bucketKeyMs(new Date(startMs)) : null;

    let basePeople = 0;
    let baseSamples = 0;
    let baseVerified = 0;
    let baseUploaded = 0;

    const bucketIncrements = new Map<
      number,
      { newPeople: number; newSamples: number; newVerified: number; newUploaded: number; learnEvents: number }
    >();
    const ensureBucket = (ms: number) => {
      let b = bucketIncrements.get(ms);
      if (!b) {
        b = { newPeople: 0, newSamples: 0, newVerified: 0, newUploaded: 0, learnEvents: 0 };
        bucketIncrements.set(ms, b);
      }
      return b;
    };

    for (const p of state.people) {
      const ms = bucketKeyMs(new Date(p.createdAt));
      if (windowStartBucketMs !== null && ms < windowStartBucketMs) {
        basePeople += 1;
      } else {
        ensureBucket(ms).newPeople += 1;
      }
    }

    for (const s of state.activeSamples) {
      const ms = bucketKeyMs(new Date(s.capturedAt));
      if (windowStartBucketMs !== null && ms < windowStartBucketMs) {
        baseSamples += 1;
        if (s.adminVerified) baseVerified += 1;
        if (s.source === "admin_upload") baseUploaded += 1;
      } else {
        const b = ensureBucket(ms);
        b.newSamples += 1;
        if (s.adminVerified) b.newVerified += 1;
        if (s.source === "admin_upload") b.newUploaded += 1;
      }
    }

    for (const al of allAuditTimesRes.rows) {
      const ms = bucketKeyMs(al.created_at);
      if (windowStartBucketMs !== null && ms < windowStartBucketMs) continue;
      ensureBucket(ms).learnEvents += 1;
    }

    for (const row of sightingBucketsRes.rows) {
      ensureBucket(row.bucket.getTime());
    }
    if (bucketIncrements.size > 0 || baseSamples > 0 || basePeople > 0) {
      ensureBucket(bucketKeyMs(now));
    }

    const sortedBucketMs = Array.from(bucketIncrements.keys()).sort((a, b) => a - b);
    let cumPeople = basePeople;
    let cumSamples = baseSamples;
    let cumVerified = baseVerified;
    let cumUploaded = baseUploaded;

    const growthTimeline = sortedBucketMs.map((ms) => {
      const inc = bucketIncrements.get(ms)!;
      cumPeople += inc.newPeople;
      cumSamples += inc.newSamples;
      cumVerified += inc.newVerified;
      cumUploaded += inc.newUploaded;
      return {
        timestamp: new Date(ms).toISOString(),
        peopleCount: cumPeople,
        activeSamplesCount: cumSamples,
        verifiedSamplesCount: cumVerified,
        uploadedSamplesCount: cumUploaded,
        learnEvents: inc.learnEvents,
      };
    });

    const verifiedSampleCount = state.activeSamples.filter((s) => s.adminVerified).length;
    const uploadedSampleCount = state.activeSamples.filter((s) => s.source === "admin_upload").length;
    const cameraSampleCount = state.activeSamples.length - uploadedSampleCount;
    const totalSightingsInRange = totalNamedSightings + totalUnidentifiedSightings;

    return NextResponse.json({
      range,
      serverTime: now.toISOString(),
      summary: {
        syncVersion: state.syncVersion,
        engineOnline: state.engineOnline,
        lastHeartbeatAt: state.lastHeartbeatAt,
        jetsonInferAvailable: jetsonInferStatus.available,
        jetsonDetectorProvider: jetsonInferStatus.detectorProvider,
        jetsonEmbedderProvider: jetsonInferStatus.embedderProvider,
        peopleCount: state.people.length,
        unidentifiedGroupCount: state.unidentifiedGroups.length,
        activeSampleCount: state.activeSamples.length,
        verifiedSampleCount,
        unverifiedSampleCount: state.activeSamples.length - verifiedSampleCount,
        cameraSampleCount,
        uploadedSampleCount,
        negativeCount: state.totalNegativeCount,
        falsePositiveCount: state.falsePositives.length,
        sightingsInRange: totalSightingsInRange,
        namedSightingsInRange: totalNamedSightings,
        liveRecognitionRate:
          totalSightingsInRange > 0
            ? Number((totalNamedSightings / totalSightingsInRange).toFixed(4))
            : null,
        avgLiveMatchConfidence:
          confWeight > 0 ? Number((confWeightedSum / confWeight).toFixed(4)) : null,
        avgLiveDetScore:
          detWeight > 0 ? Number((detWeightedSum / detWeight).toFixed(4)) : null,
        loocvTop1Accuracy: analytics.aggregates.loocvAccuracy,
        avgIntraCosine: analytics.aggregates.avgIntraCosine,
        avgInterCosine: analytics.aggregates.avgInterCosine,
        minInterMargin: analytics.aggregates.minInterMargin,
        avgMatchThreshold: analytics.aggregates.avgThreshold,
      },
      progression: {
        recognitionTimeline,
        growthTimeline,
        snapshots: snapshotItems,
        recentLearningEvents: auditEventsRes.rows.map((ev) => ({
          id: ev.id,
          action: ev.action,
          targetType: ev.target_type,
          targetId: ev.target_id,
          metadata: ev.metadata,
          actorEmail: ev.actor_email,
          actorName: ev.actor_name,
          createdAt: ev.created_at.toISOString(),
        })),
      },
      analytics: analyticsPublic,
      architecture,
    });
  } catch (err) {
    console.error("Model overview API error:", err);
    return NextResponse.json(
      { error: "Failed to load AI model details." },
      { status: 500 }
    );
  }
}
