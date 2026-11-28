// Provider APIs are a boundary Rushes does not control, so these tests run the
// adapters over real HTTP against a local server that answers the way the
// providers' documentation says they do, including the ways they fail.
// Live calls through the real gateway are a separate suite run on a Sprite.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { getTranscript, pollDelayMs, submitTranscript } from "./assemblyai.ts";
import { type BoxGateway, downloadRange, ensureFolder, listFolder, uploadNew } from "./box.ts";
import { ConnectorError, retryAfterMs } from "./gateway.ts";

type Handler = (request: IncomingMessage, response: ServerResponse, body: Buffer) => void;
let handler: Handler = () => {};
let base: string;
const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => handler(request, response, Buffer.concat(chunks)));
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const box = (): BoxGateway => ({ apiBase: `${base}/box`, uploadBase: `${base}/upload` });
const json = (
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) => {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};
const file = { id: "42", size: 100 };
const content = Buffer.from(Array.from({ length: 100 }, (_, index) => index));

describe("box downloadRange", () => {
  test("accepts an exact 206 range", async () => {
    handler = (request, response) => {
      expect(request.headers.range).toBe("bytes=10-19");
      response.writeHead(206, { "Content-Range": "bytes 10-19/100" });
      response.end(content.subarray(10, 20));
    };
    expect([...(await downloadRange(box(), file, 10, 19))]).toEqual([
      10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
    ]);
  });

  test("rejects a 206 for a different range", async () => {
    handler = (_request, response) => {
      response.writeHead(206, { "Content-Range": "bytes 0-9/100" });
      response.end(content.subarray(0, 10));
    };
    await expect(downloadRange(box(), file, 10, 19)).rejects.toThrow(/expected bytes 10-19\/100/);
  });

  test("rejects a truncated body", async () => {
    handler = (_request, response) => {
      response.writeHead(206, { "Content-Range": "bytes 10-19/100" });
      response.end(content.subarray(10, 15));
    };
    await expect(downloadRange(box(), file, 10, 19)).rejects.toThrow(/with 5 bytes/);
  });

  test("rejects a server that ignores Range for a partial request", async () => {
    handler = (_request, response) => {
      response.writeHead(200);
      response.end(content);
    };
    await expect(downloadRange(box(), file, 10, 19)).rejects.toThrow(/ignored the Range/);
    expect((await downloadRange(box(), file, 0, 99)).length).toBe(100);
  });

  test("refuses ranges outside the file before calling Box", async () => {
    await expect(downloadRange(box(), file, 90, 100)).rejects.toThrow(/outside/);
  });
});

describe("box folders and uploads", () => {
  test("lists a page and returns the next marker", async () => {
    handler = (request, response) => {
      expect(request.url).toContain("/box/2.0/folders/7/items?");
      expect(request.url).toContain("usemarker=true");
      json(response, 200, {
        entries: [
          { type: "folder", id: "8", name: "day 2" },
          { type: "file", id: "9", name: "a.mov", size: 5, file_version: { id: "v9" } },
        ],
        next_marker: "m2",
      });
    };
    const page = await listFolder(box(), "7", null);
    expect(page.nextMarker).toBe("m2");
    expect(page.entries.map((entry) => entry.type)).toEqual(["folder", "file"]);
  });

  test("ensureFolder returns the existing folder on a name conflict", async () => {
    handler = (_request, response) =>
      json(response, 409, {
        type: "error",
        code: "item_name_in_use",
        context_info: { conflicts: [{ id: "55", type: "folder" }] },
      });
    expect(await ensureFolder(box(), "1", "Rushes")).toBe("55");
  });

  test("upload sends attributes, the file and its SHA-1, and reports a conflict instead of overwriting", async () => {
    handler = (request, response, body) => {
      expect(request.url).toContain("/upload/2.0/files/content");
      expect(request.headers["content-md5"]).toBe("abc123");
      expect(body.toString()).toContain('"name":"selects.csv"');
      json(response, 409, { context_info: { conflicts: [{ id: "77", type: "file" }] } });
    };
    expect(await uploadNew(box(), "1", "selects.csv", Buffer.from("a,b\n"), "abc123")).toEqual({
      conflictFileId: "77",
    });
  });
});

describe("gateway errors", () => {
  test.each([
    [401, "AUTH_REVOKED", false],
    [403, "AUTH_REVOKED", false],
    [404, "NOT_FOUND", false],
    [413, "TOO_LARGE", false],
    [429, "RATE_LIMITED", true],
    [503, "UNAVAILABLE", true],
    [400, "REJECTED", false],
  ])("HTTP %i is %s (retryable %s)", async (status, code, retryable) => {
    handler = (_request, response) =>
      json(response, status, { message: "nope" }, { "Retry-After": "7" });
    const error = await listFolder(box(), "1", null).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConnectorError);
    expect((error as ConnectorError).code).toBe(code);
    expect((error as ConnectorError).isRetryable).toBe(retryable);
    expect((error as ConnectorError).retryAfterMs).toBe(7000);
  });

  test("Retry-After accepts an HTTP date", () => {
    expect(retryAfterMs("Sat, 28 Nov 2026 18:00:30 GMT", Date.parse("2026-11-28T18:00:00Z"))).toBe(
      30_000,
    );
    expect(retryAfterMs("soon")).toBeNull();
  });
});

describe("assemblyai", () => {
  const gateway = () => ({ apiBase: `${base}/aai` });

  test("submits with the pinned model and keeps disfluencies", async () => {
    handler = (_request, response, body) => {
      expect(JSON.parse(body.toString())).toEqual({
        audio_url: "https://cdn.example/u1",
        speech_models: ["assemblyai-stt-3-7"],
        speaker_labels: true,
        disfluencies: true,
        language_code: "en",
      });
      json(response, 200, { id: "tr_1", status: "queued" });
    };
    expect(
      await submitTranscript(gateway(), {
        audioUrl: "https://cdn.example/u1",
        languageCode: "en",
        speakerLabels: true,
      }),
    ).toBe("tr_1");
  });

  test("converts word times from milliseconds to microseconds", async () => {
    handler = (_request, response) =>
      json(response, 200, {
        id: "tr_1",
        status: "completed",
        language_code: "en",
        words: [{ text: "Hello", start: 120, end: 480, confidence: 0.97, speaker: "A" }],
      });
    expect(await getTranscript(gateway(), "tr_1")).toEqual({
      status: "completed",
      languageCode: "en",
      words: [{ text: "Hello", startUs: 120_000, endUs: 480_000, confidence: 0.97, speaker: "A" }],
    });
  });

  test("a completed transcript with no words means no speech, not an error", async () => {
    handler = (_request, response) =>
      json(response, 200, { id: "tr_2", status: "completed", words: [] });
    expect(await getTranscript(gateway(), "tr_2")).toMatchObject({
      status: "completed",
      words: [],
    });
  });

  test("rejects a response for a different transcript", async () => {
    handler = (_request, response) => json(response, 200, { id: "tr_other", status: "queued" });
    await expect(getTranscript(gateway(), "tr_3")).rejects.toThrow(/got tr_other/);
  });

  test("poll delay stays under the provider's 60 polls a minute", () => {
    const delays = Array.from({ length: 10 }, (_, poll) => pollDelayMs(poll, () => 0));
    expect(delays.slice(0, 4)).toEqual([4000, 8000, 16000, 24000]);
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(1000);
  });
});
