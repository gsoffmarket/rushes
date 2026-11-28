// AssemblyAI pre-recorded transcription through the Sprites gateway, which
// forwards POST /v2/upload, POST and GET /v2/transcript and DELETE
// /v2/transcript/:id. Direct uploads above 8,000,000 bytes return 413, so
// audio is sent as small speech-proxy chunks. Polling is limited to 60
// requests per minute per transcript.
//
// A transcript submission costs money, so its ID is persisted before the
// worker waits on it. A replacement worker resumes polling that ID instead of
// submitting again.

import { z } from "zod";
import { ConnectorError, gatewayRequest, joinUrl } from "./gateway.ts";

export const UPLOAD_BYTES_MAX = 7_500_000;
export const SPEECH_MODEL = "assemblyai-stt-3-7";
const TIMEOUT_MS = 60_000;

export interface AssemblyAiGateway {
  readonly apiBase: string; // gateway URL that maps to https://api.assemblyai.com
}

export async function uploadAudio(gateway: AssemblyAiGateway, bytes: Buffer): Promise<string> {
  if (bytes.length > UPLOAD_BYTES_MAX)
    throw new Error(`audio chunk is ${bytes.length} bytes; the cap is ${UPLOAD_BYTES_MAX}`);
  const response = await gatewayRequest({
    provider: "assemblyai",
    operation: "upload",
    method: "POST",
    url: joinUrl(gateway.apiBase, "v2/upload"),
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(bytes),
    timeoutMs: 5 * 60_000,
  });
  return z.object({ upload_url: z.string().url() }).parse(await response.json()).upload_url;
}

export interface TranscriptRequest {
  readonly audioUrl: string;
  readonly languageCode: string | null; // null asks the provider to detect it
  readonly speakerLabels: boolean;
}

export async function submitTranscript(
  gateway: AssemblyAiGateway,
  request: TranscriptRequest,
): Promise<string> {
  const body: Record<string, unknown> = {
    audio_url: request.audioUrl,
    speech_models: [SPEECH_MODEL],
    speaker_labels: request.speakerLabels,
    // Keep "um", "uh" and false starts: a documentary quote must be the
    // words as spoken, and the editor decides what to trim.
    disfluencies: true,
  };
  if (request.languageCode) body.language_code = request.languageCode;
  else body.language_detection = true;
  const response = await gatewayRequest({
    provider: "assemblyai",
    operation: "submit transcript",
    method: "POST",
    url: joinUrl(gateway.apiBase, "v2/transcript"),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    timeoutMs: TIMEOUT_MS,
  });
  return z.object({ id: z.string().min(1) }).parse(await response.json()).id;
}

const word = z.object({
  text: z.string(),
  start: z.number().int().nonnegative(), // milliseconds from the start of the uploaded audio
  end: z.number().int().nonnegative(),
  confidence: z.number().min(0).max(1).nullish(),
  speaker: z.string().nullish(),
});

const transcript = z.object({
  id: z.string(),
  status: z.enum(["queued", "processing", "completed", "error"]),
  error: z.string().nullish(),
  language_code: z.string().nullish(),
  words: z.array(word).nullish(),
});

export type TranscriptState =
  | { readonly status: "queued" | "processing" }
  | { readonly status: "error"; readonly error: string }
  | {
      readonly status: "completed";
      readonly languageCode: string | null;
      readonly words: readonly {
        text: string;
        startUs: number;
        endUs: number;
        confidence: number | null;
        speaker: string | null;
      }[];
    };

export async function getTranscript(
  gateway: AssemblyAiGateway,
  transcriptId: string,
): Promise<TranscriptState> {
  const response = await gatewayRequest({
    provider: "assemblyai",
    operation: "get transcript",
    url: joinUrl(gateway.apiBase, `v2/transcript/${encodeURIComponent(transcriptId)}`),
    timeoutMs: TIMEOUT_MS,
  });
  const parsed = transcript.parse(await response.json());
  if (parsed.id !== transcriptId)
    throw new Error(`asked for transcript ${transcriptId}, got ${parsed.id}`);
  if (parsed.status === "error")
    return { status: "error", error: (parsed.error ?? "unknown").slice(0, 300) };
  if (parsed.status !== "completed") return { status: parsed.status };
  // An empty word list is a real outcome (no speech), never an error.
  return {
    status: "completed",
    languageCode: parsed.language_code ?? null,
    words: (parsed.words ?? []).map((w) => ({
      text: w.text,
      startUs: w.start * 1000,
      endUs: Math.max(w.start, w.end) * 1000,
      confidence: w.confidence ?? null,
      speaker: w.speaker ?? null,
    })),
  };
}

// deleteTranscript asks the provider to delete transcript text and audio it
// holds. A 404 means it is already gone.
export async function deleteTranscript(
  gateway: AssemblyAiGateway,
  transcriptId: string,
): Promise<void> {
  try {
    await gatewayRequest({
      provider: "assemblyai",
      operation: "delete transcript",
      method: "DELETE",
      url: joinUrl(gateway.apiBase, `v2/transcript/${encodeURIComponent(transcriptId)}`),
      timeoutMs: TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof ConnectorError && error.code === "NOT_FOUND") return;
    throw error;
  }
}

// pollDelayMs backs off 5 s, 10 s, 20 s, then holds at 30 s, with ±20%
// jitter: at most 12 polls a minute, well under the provider's 60.
export function pollDelayMs(pollNumber: number, random: () => number): number {
  const base = Math.min(30_000, 5_000 * 2 ** Math.max(0, pollNumber));
  return Math.round(base * (0.8 + 0.4 * random()));
}
