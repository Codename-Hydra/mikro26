import { NextResponse } from "next/server";
import { z } from "zod";
import { getTelemetryIngestToken } from "@/lib/config";
import { timingSafeEqualString } from "@/lib/crypto";
import { withTransaction } from "@/lib/db";

const EnvEventSchema = z.object({
  type: z.literal("env"),
  recorded_at: z.string().datetime({ offset: true }).optional(),
  ts_ms: z.number().int().nonnegative().optional(),
  source: z.string().min(1).max(64).optional(),
  dht: z
    .object({
      ok: z.boolean().optional(),
      temp_c: z.number().finite().nullable().optional(),
      humidity_pct: z.number().finite().nullable().optional(),
      status: z.string().max(64).nullable().optional(),
    })
    .optional(),
  ldr: z
    .object({
      ok: z.boolean().optional(),
      raw: z.number().int().nullable().optional(),
      voltage: z.number().finite().nullable().optional(),
      light_pct: z.number().finite().nullable().optional(),
    })
    .optional(),
});

const PirEventSchema = z.object({
  type: z.literal("pir"),
  recorded_at: z.string().datetime({ offset: true }).optional(),
  ts_ms: z.number().int().nonnegative().optional(),
  source: z.string().min(1).max(64).optional(),
  motion: z.boolean(),
  raw: z.number().int().min(0).max(1),
});

const EventSchema = z.discriminatedUnion("type", [EnvEventSchema, PirEventSchema]);

const BodySchema = z.union([
  z.object({
    events: z.array(EventSchema).min(1).max(200),
  }),
  EventSchema,
]);

export async function POST(req: Request) {
  let expectedToken: string;
  try {
    expectedToken = getTelemetryIngestToken();
  } catch (err) {
    console.error("Telemetry ingest misconfigured:", err);
    return NextResponse.json({ error: "Telemetry ingest unavailable." }, { status: 500 });
  }

  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";

  if (!token || !timingSafeEqualString(token, expectedToken)) {
    return NextResponse.json({ error: "Unauthorized telemetry source." }, { status: 401 });
  }

  const json = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid telemetry payload." }, { status: 400 });
  }

  const events = "events" in parsed.data ? parsed.data.events : [parsed.data];

  try {
    const counts = await withTransaction(async (client) => {
      let insertedEnv = 0;
      let insertedPir = 0;

      for (const ev of events) {
        const recordedAt = ev.recorded_at ? new Date(ev.recorded_at) : new Date();
        const safeRecordedAt = Number.isNaN(recordedAt.getTime()) ? new Date() : recordedAt;
        const source = ev.source || "opencr";

        if (ev.type === "env") {
          await client.query(
            `INSERT INTO env_readings (
               recorded_at, device_ts_ms, source,
               dht_ok, temp_c, humidity_pct, dht_status,
               ldr_ok, ldr_raw, ldr_voltage, light_pct
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              safeRecordedAt.toISOString(),
              ev.ts_ms ?? null,
              source,
              ev.dht?.ok ?? true,
              ev.dht?.temp_c ?? null,
              ev.dht?.humidity_pct ?? null,
              ev.dht?.status ?? null,
              ev.ldr?.ok ?? true,
              ev.ldr?.raw ?? null,
              ev.ldr?.voltage ?? null,
              ev.ldr?.light_pct ?? null,
            ]
          );
          insertedEnv += 1;
        } else {
          await client.query(
            `INSERT INTO pir_events (recorded_at, device_ts_ms, source, motion, raw)
             VALUES ($1, $2, $3, $4, $5)`,
            [
              safeRecordedAt.toISOString(),
              ev.ts_ms ?? null,
              source,
              ev.motion,
              ev.raw,
            ]
          );
          insertedPir += 1;
        }
      }

      return { insertedEnv, insertedPir };
    });

    return NextResponse.json({ ok: true, ...counts });
  } catch (err) {
    console.error("Telemetry insert error:", err);
    return NextResponse.json({ error: "Failed to persist telemetry events." }, { status: 500 });
  }
}
