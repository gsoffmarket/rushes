import { describe, expect, test } from "vitest";
import {
  canonicalJson,
  ingestTask,
  operationKey,
  preparePlan,
  transcriptionTasks,
} from "./operations.ts";

const productionId = "0198a1b2-0000-7000-8000-000000000001";
const jobA = "0198a1b2-0000-7000-8000-00000000000a";
const jobB = "0198a1b2-0000-7000-8000-00000000000b";
const sourceId = "0198a1b2-0000-7000-8000-0000000000c1";

describe("canonicalJson", () => {
  test("orders keys recursively and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[2,{"y":2,"z":1}]},"b":1}',
    );
  });

  test("refuses non-integer numbers, which have no single canonical form", () => {
    expect(() => canonicalJson({ seconds: 1.5 })).toThrow(/integers only/);
  });
});

describe("operation keys", () => {
  const ingest = (job: string, version: string) =>
    ingestTask(productionId, job, {
      sourceId,
      boxItemId: "123",
      boxVersionId: version,
      sizeBytes: 10,
      name: "a.mov",
    });

  test("an unchanged source version keeps its key across jobs, so its work is reused", () => {
    expect(ingest(jobA, "v1").operationKey).toBe(ingest(jobB, "v1").operationKey);
  });

  test("a new Box version is new work", () => {
    expect(ingest(jobA, "v1").operationKey).not.toBe(ingest(jobA, "v2").operationKey);
  });

  test("keys are scoped to the production", () => {
    expect(operationKey(productionId, "SCAN", { jobId: jobA })).not.toBe(
      operationKey("0198a1b2-0000-7000-8000-000000000002", "SCAN", { jobId: jobA }),
    );
  });

  test("transcription keys ignore the job but change with the language", () => {
    const plan = (job: string, languageCode: string | null) =>
      transcriptionTasks({
        productionId,
        jobId: job,
        sourceId,
        boxItemId: "123",
        boxVersionId: "v1",
        sizeBytes: 10,
        sourceName: "a.mov",
        audioStreamIndex: 1,
        chunks: [{ ordinal: 0, inUs: 0, outUs: 60_000_000 }],
        languageCode,
        speakerLabels: true,
      }).map((task) => task.operationKey);
    expect(plan(jobA, "en")).toEqual(plan(jobB, "en"));
    expect(plan(jobA, "en")).not.toEqual(plan(jobA, "fr"));
  });
});

test("the prepare plan matches every scene after the barrier and delivers last", () => {
  const plan = preparePlan({
    productionId,
    jobId: jobA,
    deliveryId: "0198a1b2-0000-7000-8000-0000000000d1",
    sourceRootId: "100",
    outputRootId: "200",
    briefRevisionId: "0198a1b2-0000-7000-8000-0000000000e1",
    scenes: [
      {
        sceneId: "0198a1b2-0000-7000-8000-0000000000f1",
        stableSceneId: "0198a1b2-0000-7000-8000-0000000000f2",
      },
      {
        sceneId: "0198a1b2-0000-7000-8000-0000000000f3",
        stableSceneId: "0198a1b2-0000-7000-8000-0000000000f4",
      },
    ],
    excludedItemIds: [],
  });
  expect(plan.map((task) => task.operationType)).toEqual([
    "SCAN",
    "TRANSCRIPTS_READY",
    "MATCH_SCENE",
    "MATCH_SCENE",
    "BUILD_DELIVERY",
  ]);
  const ready = plan[1]?.operationKey;
  expect(
    plan
      .filter((task) => task.operationType === "MATCH_SCENE")
      .every((task) => task.dependsOnKeys.includes(ready ?? "")),
  ).toBe(true);
  expect(plan[4]?.dependsOnKeys).toEqual([plan[2]?.operationKey, plan[3]?.operationKey]);
});
