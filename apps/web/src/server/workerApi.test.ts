// Drives a whole PREPARE job through the worker protocol against a real
// Postgres: the same HTTP handler a Sprite calls, with outputs shaped the way
// the worker reports them. Provider work is not run here (that is the live
// suite); this proves the control plane plans, validates and projects it.

import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { provisionWorker } from "@rushes/control/control";
import { migrate } from "@rushes/control/migrate";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const serverUrl =
  process.env.CONTROL_DATABASE_URL ?? "postgres://rushes:rushes-local-only@127.0.0.1:54391/rushes";
const databaseName = `rushes_web_${randomBytes(4).toString("hex")}`;
const databaseUrl = (() => {
  const url = new URL(serverUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
})();

Object.assign(process.env, {
  APP_BASE_URL: "http://127.0.0.1:3000",
  APP_MODE: "demo",
  DATABASE_URL: databaseUrl,
  WORKER_SIGNING_KEY: randomBytes(32).toString("base64url"),
  SUPERVISOR_SERVICE_TOKEN: randomBytes(32).toString("base64url"),
});

const { handleWorkerRequest } = await import("./workerApi.ts");
const { db } = await import("./db.ts");
const { createProduction, grantConsent, saveBrief, startPreparation } = await import(
  "@rushes/productions/productions"
);

let admin: pg.Pool;
beforeAll(async () => {
  admin = new pg.Pool({ connectionString: serverUrl, max: 1 });
  await admin.query(`CREATE DATABASE ${databaseName}`);
  await migrate(db(), resolve(import.meta.dirname, "../../../../db/migrations"));
});
afterAll(async () => {
  await db().end();
  await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
  await admin.end();
});

async function call(
  path: string,
  token: string | null,
  body?: unknown,
  query = "",
): Promise<{ status: number; json: Record<string, unknown> }> {
  const request = new Request(`http://127.0.0.1:3000/internal/v1/${path}${query}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const response = await handleWorkerRequest(request, path);
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

interface Claimed {
  taskId: string;
  leaseToken: string;
  operationType: string;
  input: Record<string, unknown>;
}

async function claim(token: string, operationTypes: string[]): Promise<Claimed[]> {
  const { status, json } = await call("tasks/claim", token, { operationTypes, limit: 4 });
  expect(status, JSON.stringify(json)).toBe(200);
  return json.tasks as Claimed[];
}

async function commit(
  token: string,
  task: Claimed,
  output: unknown,
  receipt: string | null = null,
) {
  return call("tasks/commit", token, {
    taskId: task.taskId,
    leaseToken: task.leaseToken,
    operationType: task.operationType,
    output,
    receiptBoxItemId: receipt,
    receiptSha256: null,
  });
}

const hash = (label: string) => Buffer.from(label.padEnd(32, "x")).toString("hex").slice(0, 64);
const words = (texts: string[], startMs: number, stepMs: number) =>
  texts.map((text, index) => ({
    text,
    startUs: (startMs + index * stepMs) * 1000,
    endUs: (startMs + index * stepMs + stepMs - 50) * 1000,
    speaker: "A",
    confidence: 0.9,
  }));

describe("a prepare job through the worker protocol", () => {
  let productionId: string;
  let jobId: string;
  let token: string;

  test("refuses to start without consent, then queues a job with a delivery", async () => {
    const { rows } = await db().query<{ id: string }>(
      "INSERT INTO installations (mode) VALUES ('demo') RETURNING id",
    );
    productionId = await createProduction(db(), rows[0]?.id ?? "", {
      title: "The Flood",
      sourceRootId: "100",
      outputRootId: "200",
      language: "en",
    });
    await saveBrief(db(), productionId, {
      rawText: "# The Flood\n1. The night the water came.\n2. An empty street.",
      scenes: [
        {
          title: "The night the water came",
          objective: "A survivor describes the water arriving at night.",
          targetDurationSeconds: 30,
          excludedTopics: [],
        },
        {
          title: "Insurance claims",
          objective: "Someone explains the insurance dispute.",
          targetDurationSeconds: 20,
          excludedTopics: [],
        },
      ],
    });
    await expect(
      startPreparation(db(), productionId, { budgetLimitUsd: "2.00", mode: "draft" }, "3.00"),
    ).rejects.toThrow(/permission/);
    await grantConsent(db(), productionId);
    await expect(
      startPreparation(db(), productionId, { budgetLimitUsd: "9.00", mode: "draft" }, "3.00"),
    ).rejects.toThrow(/at most/);
    jobId = await startPreparation(
      db(),
      productionId,
      { budgetLimitUsd: "2.00", mode: "draft" },
      "3.00",
    );
    const { rows: delivery } = await db().query(
      "SELECT version_number, mode, status FROM deliveries WHERE job_id = $1",
      [jobId],
    );
    expect(delivery).toEqual([{ version_number: 1, mode: "draft", status: "building" }]);
  });

  test("a worker bootstraps once and an unsigned caller is refused", async () => {
    const provisioned = await provisionWorker(db(), {
      productionId,
      spriteName: "rushes-flood-1",
      bundleDigest: "c".repeat(64),
    });
    const boot = await call("workers/bootstrap", null, { nonce: provisioned.bootstrapNonce });
    expect(boot.status).toBe(200);
    token = boot.json.token as string;
    expect(
      (await call("workers/bootstrap", null, { nonce: provisioned.bootstrapNonce })).status,
    ).toBe(409);
    expect(
      (await call("tasks/claim", "forged.token", { operationTypes: ["SCAN"], limit: 1 })).status,
    ).toBe(401);
  });

  test("scan discovers sources and fans out ingestion", async () => {
    const [scan] = await claim(token, ["SCAN", "TRANSCRIPTS_READY", "MATCH_SCENE"]);
    expect(scan?.operationType).toBe("SCAN");
    const result = await commit(token, scan as Claimed, {
      files: [
        {
          boxItemId: "301",
          boxVersionId: "v1",
          name: "interview-ada.mov",
          sizeBytes: 1_000_000,
          path: "day1",
        },
        {
          boxItemId: "302",
          boxVersionId: "v7",
          name: "street.mp4",
          sizeBytes: 2_000_000,
          path: "day1",
        },
      ],
      skipped: [{ name: "notes.pdf", reason: "not audio or video" }],
      truncated: false,
    });
    expect(result.status, JSON.stringify(result.json)).toBe(200);
    const ingests = await claim(token, ["INGEST", "TRANSCRIPTS_READY"]);
    expect(ingests.map((task) => task.operationType)).toEqual(["INGEST", "INGEST"]);

    const ada = ingests.find((task) => task.input.boxItemId === "301") as Claimed;
    const street = ingests.find((task) => task.input.boxItemId === "302") as Claimed;
    const probe = {
      formatName: "mov",
      sizeBytes: 1_000_000,
      startTimeUs: 0,
      embeddedTimecode: null,
      video: {
        codec: "h264",
        width: 1920,
        height: 1080,
        rotationDegrees: 0,
        frameRate: { num: 25, den: 1 },
        isVariableFrameRate: false,
      },
      audio: [{ index: 1, codec: "aac", sampleRate: 48000, channels: 2, language: "eng" }],
    };
    expect(
      (
        await commit(token, ada, {
          sha256: hash("ada"),
          durationUs: 60_000_000,
          probe,
          audioStreamIndex: 1,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await commit(token, street, {
          sha256: hash("street"),
          durationUs: 30_000_000,
          probe: { ...probe, audio: [] },
          audioStreamIndex: null,
        })
      ).status,
    ).toBe(200);
  });

  test("the scene barrier waits for every transcript, then matching runs", async () => {
    const chunks = await claim(token, ["TRANSCRIBE_CHUNK", "TRANSCRIPTS_READY", "MATCH_SCENE"]);
    expect(chunks.map((task) => task.operationType)).toEqual(["TRANSCRIBE_CHUNK"]);
    const spoken = words(
      "The water came at night and we climbed onto the roof with the children while the street disappeared".split(
        " ",
      ),
      1000,
      400,
    );
    expect(
      (
        await commit(token, chunks[0] as Claimed, {
          transcriptId: "tr_1",
          languageCode: "en",
          words: spoken,
        })
      ).status,
    ).toBe(200);

    const [merge] = await claim(token, ["MERGE_TRANSCRIPT", "TRANSCRIPTS_READY"]);
    expect(merge?.operationType).toBe("MERGE_TRANSCRIPT");
    const merged = spoken.map((word, ordinal) => ({
      ...word,
      ordinal,
      chunkOrdinal: 0,
      speaker: `0:${word.speaker}`,
    }));
    expect(
      (
        await commit(token, merge as Claimed, {
          languageCode: "en",
          speechModel: "assemblyai-stt-3-7",
          uncertainBoundariesUs: [],
          words: merged,
          receiptBoxItemId: "900",
        })
      ).status,
    ).toBe(200);

    const [ready] = await claim(token, ["TRANSCRIPTS_READY", "MATCH_SCENE"]);
    expect(ready?.operationType).toBe("TRANSCRIPTS_READY");
    expect((await commit(token, ready as Claimed, {})).status).toBe(200);
  });

  test("a valid citation becomes a select with a quote rebuilt from stored words; invented ones are discarded", async () => {
    const matches = await claim(token, ["MATCH_SCENE"]);
    expect(matches).toHaveLength(2);
    const [night, insurance] = matches as [Claimed, Claimed];
    const context = await call(
      "context/match",
      token,
      undefined,
      `?sceneId=${night.input.sceneId}`,
    );
    const transcript = (
      context.json.transcripts as {
        sourceVersionId: string;
        transcriptRevisionId: string;
        words: unknown[];
      }[]
    )[0];
    expect(transcript?.words).toHaveLength(18);
    const cite = (first: number, last: number) => ({
      sourceVersionId: transcript?.sourceVersionId,
      transcriptRevisionId: transcript?.transcriptRevisionId,
      firstWord: first,
      lastWord: last,
      rationale: "Describes the water arriving",
      relevance: "strong",
      contextWarning: null,
    });
    const committed = await commit(token, night, {
      searchedSourceCount: 1,
      candidates: [cite(0, 10), cite(5, 400), cite(0, 1)],
      gapReason: null,
      modelId: "claude-opus-5-5",
    });
    expect(committed.status, JSON.stringify(committed.json)).toBe(200);
    const { rows } = await db().query(
      "SELECT quote_snapshot, in_us, out_us, review_status FROM selection_revisions ORDER BY created_at",
    );
    // cite(5, 400) runs past the transcript and cite(0, 1) is under one second: both discarded.
    expect(rows).toEqual([
      {
        quote_snapshot: "The water came at night and we climbed onto the roof",
        in_us: 1_000_000,
        out_us: 5_350_000,
        review_status: "proposed",
      },
    ]);

    expect(
      (
        await commit(token, insurance, {
          searchedSourceCount: 1,
          candidates: [],
          gapReason: "Nobody discusses insurance.",
          modelId: "claude-opus-5-5",
        })
      ).status,
    ).toBe(200);
    const { rows: gaps } = await db().query(
      "SELECT reason, searched_source_count FROM gaps WHERE job_id = $1",
      [jobId],
    );
    expect(gaps).toEqual([{ reason: "Nobody discusses insurance.", searched_source_count: 1 }]);
  });

  test("renders and the delivery commit the job, and a fenced worker can no longer write", async () => {
    const [render] = await claim(token, ["RENDER_SELECT", "BUILD_DELIVERY"]);
    expect(render?.operationType).toBe("RENDER_SELECT");
    const clip = {
      kind: "clip",
      relativePath: "clips/01_select_part01.mp4",
      boxItemId: "950",
      sha256: hash("clip"),
      sizeBytes: 12345,
      mimeType: "video/mp4",
    };
    expect(
      (
        await commit(token, render as Claimed, {
          artifacts: [clip],
          actualInUs: 1_000_000,
          actualOutUs: 5_360_000,
        })
      ).status,
    ).toBe(200);

    const [build] = await claim(token, ["BUILD_DELIVERY"]);
    const deliveryContext = await call(
      "context/delivery",
      token,
      undefined,
      `?deliveryId=${build?.input.deliveryId}`,
    );
    expect(deliveryContext.status, JSON.stringify(deliveryContext.json)).toBe(200);
    expect((deliveryContext.json.selects as unknown[]).length).toBe(1);
    expect((deliveryContext.json.gaps as unknown[]).length).toBe(1);

    await provisionWorker(db(), {
      productionId,
      spriteName: "rushes-flood-2",
      bundleDigest: "c".repeat(64),
      replacingFault: "induced",
    });
    const stale = await commit(token, build as Claimed, {
      boxFolderId: "960",
      partial: false,
      artifacts: [
        { ...clip, kind: "manifest", relativePath: "manifest.json", mimeType: "application/json" },
      ],
      manifest: {},
    });
    expect(stale.status).toBe(409);
    expect(stale.json.code).toBe("STALE_WORKER");
    const { rows } = await db().query("SELECT status FROM deliveries WHERE job_id = $1", [jobId]);
    expect(rows).toEqual([{ status: "building" }]);
  });
});
