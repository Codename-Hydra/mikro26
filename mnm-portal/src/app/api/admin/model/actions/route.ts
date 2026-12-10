import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestIp, recordAuditLog, requireAdmin } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import {
  bumpFaceSyncVersion,
  recomputeGroupModel,
  recomputePersonModel,
} from "@/lib/faces";
import {
  buildSnapshotInput,
  evaluateModelAnalytics,
  loadLiveFaceModelState,
  recordModelSnapshot,
} from "@/lib/model-analytics";

export const dynamic = "force-dynamic";

const BodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("set_threshold"),
    personId: z.string().uuid(),
    threshold: z.number().finite().min(0.25).max(0.75).nullable(),
  }),
  z.object({
    action: z.literal("recompute_all"),
  }),
  z.object({
    action: z.literal("snapshot"),
  }),
]);

export async function POST(req: Request) {
  const authRes = await requireAdmin();
  if (authRes.error) return authRes.error;
  const admin = authRes.user;

  const json = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid model action payload." }, { status: 400 });
  }

  try {
    if (parsed.data.action === "set_threshold") {
      const { personId, threshold } = parsed.data;
      const cleanOverride = threshold === null ? null : Number(threshold.toFixed(3));

      const txRes = await withTransaction(async (client) => {
        const pRes = await client.query<{ id: string; name: string }>(
          `SELECT id, name FROM face_people WHERE id = $1 LIMIT 1 FOR UPDATE`,
          [personId]
        );
        const person = pRes.rows[0];
        if (!person) {
          return { status: 404 as const, error: "Person not found." };
        }

        await client.query(
          `UPDATE face_people
           SET threshold_override = $1,
               updated_at = NOW()
           WHERE id = $2`,
          [cleanOverride, personId]
        );

        await recomputePersonModel(client, personId);
        const syncVersion = await bumpFaceSyncVersion(client);

        const updatedRes = await client.query<{ match_threshold: number }>(
          `SELECT match_threshold FROM face_people WHERE id = $1 LIMIT 1`,
          [personId]
        );

        return {
          status: 200 as const,
          personId,
          personName: person.name,
          thresholdOverride: cleanOverride,
          matchThreshold: updatedRes.rows[0]?.match_threshold ?? 0.42,
          syncVersion,
        };
      });

      if ("error" in txRes) {
        return NextResponse.json({ error: txRes.error }, { status: txRes.status });
      }

      const freshState = await loadLiveFaceModelState();
      const freshAnalytics = evaluateModelAnalytics(freshState);
      await recordModelSnapshot(
        null,
        buildSnapshotInput(freshState, freshAnalytics, "threshold_updated")
      );

      const ip = await getRequestIp();
      await recordAuditLog({
        actorUserId: admin.id,
        action: "face_threshold_updated",
        targetType: "face_person",
        targetId: personId,
        metadata: txRes,
        ipAddress: ip,
      }).catch(() => undefined);

      return NextResponse.json({ ok: true, ...txRes });
    }

    if (parsed.data.action === "recompute_all") {
      const txRes = await withTransaction(async (client) => {
        const peopleRes = await client.query<{ id: string }>(
          `SELECT id FROM face_people`
        );
        const groupsRes = await client.query<{ id: string }>(
          `SELECT id FROM face_groups WHERE status = 'unidentified' AND sample_count > 0`
        );

        for (const p of peopleRes.rows) {
          await recomputePersonModel(client, p.id);
        }
        for (const g of groupsRes.rows) {
          await recomputeGroupModel(client, g.id);
        }

        const syncVersion = await bumpFaceSyncVersion(client);
        return {
          peopleRecomputed: peopleRes.rows.length,
          groupsRecomputed: groupsRes.rows.length,
          syncVersion,
        };
      });

      const freshState = await loadLiveFaceModelState();
      const freshAnalytics = evaluateModelAnalytics(freshState);
      await recordModelSnapshot(
        null,
        buildSnapshotInput(freshState, freshAnalytics, "recompute_all")
      );

      const ip = await getRequestIp();
      await recordAuditLog({
        actorUserId: admin.id,
        action: "face_model_recomputed_all",
        targetType: "face_sync_meta",
        targetId: "1",
        metadata: txRes,
        ipAddress: ip,
      }).catch(() => undefined);

      return NextResponse.json({ ok: true, ...txRes });
    }

    // action === "snapshot"
    const state = await loadLiveFaceModelState();
    const analytics = evaluateModelAnalytics(state);
    const snapInput = buildSnapshotInput(state, analytics, "manual_snapshot");
    await recordModelSnapshot(null, snapInput);

    const ip = await getRequestIp();
    await recordAuditLog({
      actorUserId: admin.id,
      action: "face_model_snapshot",
      targetType: "face_model_snapshots",
      targetId: String(state.syncVersion),
      metadata: {
        syncVersion: state.syncVersion,
        loocvAccuracy: snapInput.loocvAccuracy,
        avgIntraCosine: snapInput.avgIntraCosine,
        minInterMargin: snapInput.minInterMargin,
      },
      ipAddress: ip,
    }).catch(() => undefined);

    return NextResponse.json({ ok: true, snapshot: snapInput });
  } catch (err) {
    console.error("Model action error:", err);
    return NextResponse.json(
      { error: "Failed to execute model action." },
      { status: 500 }
    );
  }
}
