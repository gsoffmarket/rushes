# Rushes

**A personal documentary assistant editor: give it your outline and a Box folder of recordings, and an agent on Fly.io Sprites prepares timecoded selects, source clips, a draft stringout and an editorial timeline while you're away.**

[![CI](https://github.com/gsoffmarket/rushes/actions/workflows/ci.yml/badge.svg)](https://github.com/gsoffmarket/rushes/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 24](https://img.shields.io/badge/node-24-339933)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)

Rushes is built for independent documentary makers and solo editors. You describe the scenes your film needs; Rushes reads your authorised recordings from Box, transcribes them with word-level timestamps, finds passages that serve each scene, and delivers a selects sheet, a paper edit, captions, playable clips with handles, a stringout and an OpenTimelineIO timeline back to your Box folder. Every quote links to the exact words and timecodes in the original recording. You review and approve before the cut.

## What it is

- **Web desk** (Next.js) where the owner writes the brief, starts a run, watches progress live, reviews selects and opens deliveries.
- **Worker agent** that runs as a service on a Fly.io Sprite and does all media and provider work through the Sprites connector gateway (Box, AssemblyAI, Claude).
- **Supervisor** that starts, replaces and retires worker Sprites so a run survives a lost worker.
- **Control database** (PostgreSQL) that records every confirmed result exactly once and decides which worker may write.

## The problem it solves

1. Hours of interviews have to be logged and searched before a single scene can be cut.
2. A transcript is not an edit: editors need source-linked selections with exact in and out points and playable media.
3. Long processing jobs fail part-way, and starting over wastes time and paid transcription.
4. New footage arrives after the first pass, and re-processing everything is slow and expensive.

Rushes runs the assistant editor's job unattended, keeps every select tied to the original recording, resumes from confirmed work after a failure, and processes only what changed.

## How it works

```mermaid
flowchart LR
  B[Box source folder] --> S[SCAN]
  S --> I[INGEST: copy + probe]
  I --> T[TRANSCRIBE chunks: AssemblyAI]
  T --> M[MERGE transcript]
  M --> R{all transcripts ready}
  R --> X[MATCH each scene: Claude]
  X --> C[RENDER clips: FFmpeg]
  C --> D[BUILD delivery]
  D --> O[Box delivery folder]
```

1. You create a production with a source folder and a separate delivery folder in Box, write the brief as ordered scenes, and confirm you have the rights to process the recordings.
2. The supervisor starts a worker Sprite with a pinned, hash-verified worker bundle. The worker claims tasks from the control plane.
3. Each recording is copied in verified byte ranges, probed, and transcribed in overlapping chunks. Words are merged back onto the source timeline in microseconds.
4. For each scene, Claude is shown every transcript and cites passages by word number. The control plane checks each citation against the stored words and rebuilds the quote from them; anything it cannot verify is discarded, and a scene with no match is reported as a gap.
5. Clips are cut frame-accurately with two-second handles, the stringout is assembled in scene order, and the delivery is uploaded with a manifest listing each file's Box ID and SHA-256.
6. If the worker stops responding, the supervisor fences it in the database and starts a replacement Sprite, which continues from the last confirmed task. A watched folder repeats the run as footage arrives, reusing every unchanged transcript.

## Key features

| Area             | Capability                                                                                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source grounding | Quotes rebuilt from stored transcript words; citations outside the transcript or the 1–180 s range are discarded                                                        |
| Timecode         | Integer-microsecond media time, rational frame rates (exact NTSC), SMPTE drop-frame labels, frame-snapped clip ranges on CFR sources                                    |
| Media            | Re-encoded `trim`/`atrim` cuts (no keyframe drift), audio-only sources, rotated and mixed-format footage onto one stringout canvas                                      |
| Deliverables     | `selects.csv`, `paper-edit.md`, source and stringout SRT, `timeline.otio`, `source-log.csv`, `gaps.json`, `README-delivery.md`, `manifest.json`, clips, stringout parts |
| Continuity       | Generation fencing, exactly-once commits, paid requests recorded before sending and resumed by ID, crash restart with a saved token, bounded replacements               |
| Incremental runs | Content-keyed operations: unchanged sources are never re-transcribed; new Box versions are processed once                                                               |
| Safety           | Originals are never modified; uploads never overwrite; no provider key or Sprites token on a worker; model output is schema-checked data, never commands                |
| Desk             | Live activity over server-sent events, scene-by-scene review with approve and reject, delivery files with checksums and Box links                                       |

## Verified results

Measured by the automated suite on every pull request (`pnpm test`):

- Frame-accurate cuts: a 2 s cut starting mid-GOP at 25 fps yields exactly 50 frames, and a 30000/1001 cut yields exactly 60, using the real FFmpeg binary.
- OTIO and CSV outputs load in the official `opentimelineio` 0.18.1 package and Python's `csv` module, including an OTIO round-trip.
- A whole preparation run passes through the worker protocol on PostgreSQL 18: an invented citation is discarded, a scene with no match becomes a gap, and a replaced worker's delivery commit is refused with `STALE_WORKER`.
- Concurrent task claims never hand out the same task twice, and an identical repeated result is adopted rather than duplicated.

Live measurements on Fly.io Sprites (recovery time, reused operations, provider latency) will be published here once recorded.

## How it is built

- One writer per production, enforced by Postgres row locks rather than worker clocks.
- Execution at least once, commitment exactly once.
- Functional core (`packages/media`, `packages/pipeline`) with thin adapters for Postgres, providers and Sprites.
- Every limit is explicit: file count, file size, duration, chunk size, upload size, retries, replacements, spend.
- Integration tests against real dependencies: real FFmpeg, real Postgres, the official OTIO library.

| Milestone                                            | State                                |
| ---------------------------------------------------- | ------------------------------------ |
| Media engine, timecode model, deliverable formats    | Built                                |
| Control plane: leases, fencing, exactly-once commits | Built                                |
| Worker protocol, projections, owner desk             | Built                                |
| Sprite worker and supervisor                         | Built, live verification in progress |
| Deployment on Fly.io and public demo                 | Next                                 |
| Clip preview player and transcript-linked seeking    | Planned                              |

## Quick start

Prerequisites: Node 24, pnpm 9, Docker, FFmpeg, Python 3.12.

```bash
git clone https://github.com/gsoffmarket/rushes.git && cd rushes
```
```bash
corepack enable && pnpm install --frozen-lockfile
```
```bash
docker-compose up -d --wait
```
```bash
python3 -m venv .venv && .venv/bin/pip install opentimelineio==0.18.1
```
```bash
pnpm test
```

Run the desk locally in demo mode:

```bash
cp .env.example apps/web/.env.local
```
```bash
DATABASE_URL=postgres://rushes:rushes-local-only@127.0.0.1:54391/rushes_dev pnpm db:migrate
```
```bash
pnpm --filter @rushes/web dev -p 3410
```

The local database `rushes_dev` must exist first (`createdb -h 127.0.0.1 -p 54391 -U rushes rushes_dev`). Processing footage needs a Fly.io account with Sprites and the Box, AssemblyAI and Anthropic connectors, because provider calls only work from inside a Sprite.

## Reproduce the results

1. Start Postgres: `docker-compose up -d --wait` (listens on 127.0.0.1:54391).
2. Install the OTIO verifier: `python3 -m venv .venv && .venv/bin/pip install opentimelineio==0.18.1`.
3. Run the suite: `pnpm test`. Media tests generate their fixtures with FFmpeg in a temporary directory; control-plane tests create and drop their own databases.
4. Type-check and build: `pnpm typecheck && pnpm --filter @rushes/web build`.

## Run it anywhere

| Environment | How                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------ |
| Laptop      | Postgres from `compose.yaml`, `pnpm --filter @rushes/web dev`; workers still run on Sprites                        |
| Fly.io      | `fly deploy --config fly.web.toml` and `fly deploy --config fly.supervisor.toml`, with secrets from `.env.example` |
| Docker      | `docker build -f Dockerfile.web .` and `docker build -f Dockerfile.supervisor .`                                   |

## Command reference

| Command                                   | Does                                                  |
| ----------------------------------------- | ----------------------------------------------------- |
| `pnpm test`                               | Unit and integration tests (FFmpeg, Postgres, OTIO)   |
| `pnpm typecheck`                          | Strict TypeScript across all packages and the web app |
| `pnpm lint`                               | Biome lint and format check                           |
| `pnpm db:migrate`                         | Apply pending migrations to `DATABASE_URL`            |
| `pnpm --filter @rushes/worker bundle`     | Build the single-file worker bundle                   |
| `pnpm --filter @rushes/supervisor bundle` | Build the supervisor bundle                           |

## Project structure

```text
apps/
  web/           Next.js desk, owner sign-in, /internal/v1 worker protocol, projections
  worker/        Sprite service: scan, ingest, transcribe, match, render, deliver
  supervisor/    Worker Sprite lifecycle, replacement, watches, cleanup
packages/
  media/         Timecode, FFmpeg, transcript chunking, deliverable formats
  control/       Jobs, tasks, leases, fencing, commits, migrations runner
  pipeline/      Operation types, inputs, outputs and keys
  productions/   Owner commands and their preconditions
  connectors/    Box, AssemblyAI and Claude via the Sprites gateway
db/migrations/   Forward-only SQL
docs/            Architecture
```

## Documentation

- [Architecture](docs/architecture.md): components, invariants, key decisions and defaults.
- [.env.example](.env.example): every setting, which process reads it, and where its value comes from.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

Rushes prepares draft editorial material; review each select against its original recording before use.

## License

[MIT](LICENSE)
