// Server-sent events for one production. Events are read from Postgres by
// sequence number, so a reconnecting browser resumes after Last-Event-ID and
// misses nothing. Polling every 2 s is enough for a page that refreshes.

import { viewer } from "@/server/auth";
import { db } from "@/server/db";

export const dynamic = "force-dynamic";

const POLL_MS = 2_000;
const HEARTBEAT_MS = 15_000;
const STREAM_MS = 10 * 60_000;

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  const who = await viewer();
  const { rows } = await db().query(
    "SELECT 1 FROM productions WHERE id = $1 AND installation_id = $2",
    [id, who?.installationId ?? null],
  );
  if (!who || rows.length === 0) return new Response("not found", { status: 404 });
  const lastEventId = request.headers.get("last-event-id");
  let after = /^\d+$/.test(lastEventId ?? "") ? String(lastEventId) : null;
  if (after === null) {
    const { rows: latest } = await db().query<{ seq: string | null }>(
      "SELECT max(seq)::text AS seq FROM events WHERE production_id = $1",
      [id],
    );
    after = latest[0]?.seq ?? "0";
  }
  const encoder = new TextEncoder();
  const started = Date.now();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let lastBeat = Date.now();
      while (!request.signal.aborted && Date.now() - started < STREAM_MS) {
        const { rows: events } = await db().query<{ seq: string; type: string }>(
          "SELECT seq::text, type FROM events WHERE production_id = $1 AND seq > $2 ORDER BY seq LIMIT 100",
          [id, after],
        );
        for (const event of events) {
          controller.enqueue(
            encoder.encode(
              `id: ${event.seq}\ndata: ${JSON.stringify({ seq: event.seq, type: event.type })}\n\n`,
            ),
          );
          after = event.seq;
        }
        if (Date.now() - lastBeat > HEARTBEAT_MS) {
          controller.enqueue(encoder.encode(": heartbeat\n\n"));
          lastBeat = Date.now();
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    },
  });
}
