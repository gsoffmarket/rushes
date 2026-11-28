# Architecture

Rushes turns a documentary outline and a Box folder of recordings into source-linked selects, clips, a stringout and an editorial timeline, delivered to Box. Its agent runs on Fly.io Sprites and keeps working, across worker failures, without anyone watching.

## Bird's-eye view

```
browser ──HTTPS──▶ web (Next.js on a Fly Machine) ──▶ Postgres (control database)
                       ▲                                   ▲
       /internal/v1    │ signed worker token               │ lease + fencing
                       │                                   │
             worker Sprite ◀──── Sprites API ──── supervisor (Fly Machine)
                 │
                 └──▶ Sprites connector gateway ──▶ Box · AssemblyAI · Claude
```

- **Web** serves the owner's desk and the worker protocol. It never calls providers.
- **Supervisor** is the only holder of the Sprites token. It starts, replaces and deletes worker Sprites.
- **Worker** runs as a Sprite service. It is the only process that touches media or calls providers, always through the connector gateway, so no provider key exists anywhere in Rushes.
- **Postgres** is the single authority for jobs, tasks, leases, generations and every committed result. Box holds the media and the delivered files.

## Codemap

| Path                   | What it owns                                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/media`       | Timecode maths, FFprobe/FFmpeg, transcription chunking and merge, delivery file formats (CSV, Markdown, SRT, OTIO). Pure or local-process only. |
| `packages/control`     | Control-plane schema access: jobs, tasks, leases, fencing, exactly-once commits, events, migrations.                                            |
| `packages/pipeline`    | Operation types, their inputs and outputs, and content-derived operation keys.                                                                  |
| `packages/productions` | Owner commands with their preconditions: create, brief, consent, start a run.                                                                   |
| `packages/connectors`  | Typed calls to Box, AssemblyAI and Claude through the Sprites gateway.                                                                          |
| `apps/web`             | Owner UI, sign-in, the `/internal/v1` worker protocol, and projections of results into editorial tables.                                        |
| `apps/worker`          | The Sprite service: claims tasks, runs operation handlers, commits outputs.                                                                     |
| `apps/supervisor`      | Worker lifecycle, replacement, watch scheduling, Sprite cleanup.                                                                                |
| `db/migrations`        | Forward-only SQL migrations.                                                                                                                    |

## How a run proceeds

A run is a job of tasks with dependencies. The plan starts as `SCAN → TRANSCRIPTS_READY → MATCH_SCENE (one per scene) → BUILD_DELIVERY`. Committed results unlock more work: a scan adds one `INGEST` per recording, an ingest adds `TRANSCRIBE_CHUNK` tasks and a `MERGE_TRANSCRIPT`, and a match adds a `RENDER_SELECT` per select. The control plane, not the worker, decides that follow-on work, inside the same transaction that commits the result.

## Invariants

- **One writer per production.** `productions.worker_generation` names the only generation allowed to write. Fencing increments it under `FOR UPDATE`; every worker write holds the row `FOR SHARE` and checks it. A replaced worker's writes are refused, even if it is still running.
- **Exactly-once commitment.** Execution is at-least-once, but `operations` has one row per (production, operation key). A repeat attempt adopts an identical result or is refused.
- **Keys are content.** An operation key hashes exactly the inputs that change its result, so unchanged footage is never transcribed twice, and a new Box version is always processed.
- **No invented quotes.** The model returns citations by word number. The control plane checks each against the stored, current transcript and rebuilds the quote from stored words; anything else is discarded.
- **Paid requests are never blindly repeated.** A transcription request is recorded before it is sent and again with its ID. A later attempt polls that ID; a request whose answer was lost blocks the job for the owner.
- **Originals are read-only.** Rushes writes only under `<delivery root>/Rushes/<production>/`, uploads never overwrite, and the manifest lists the canonical files.
- **Things that never happen:** the web app never calls a provider; a worker never holds the Sprites token or a provider key; the model never chooses files, URLs, commands or spend; `packages/media` never touches the network.

## Key decisions

- **Postgres coordinates workers, not the Sprite filesystem.** Two workers can be alive at once after a network partition; only a shared authority can fence one. Rejected: Box receipts plus local SQLite, which cannot prevent a stale worker's commit.
- **Workers report over public HTTPS with short-lived signed tokens.** Rejected for now: Fly6PN private networking from Sprites, whose setup currently depends on a personal installer script and 30-minute WireGuard tokens.
- **Re-encoded cuts.** Cuts use `trim`/`atrim` after a pre-roll seek, so in points are frame-exact; a stream copy would start on the previous keyframe.
- **OTIO written directly.** The worker serialises OTIO JSON itself and CI validates it with the official `opentimelineio` package, keeping Python off the Sprite.
- **720p stringout.** The stringout is a viewing reference, and the timeline relinks to camera originals; 720p keeps parts under Box's upload limit.

## Defaults applied

- IDs: UUIDv7 primary keys (the spec asks for UUID keys).
- Time: `timestamptz`, UTC, RFC 3339; media time as integer microseconds, half-open ranges.
- Money: `numeric(18,6)` USD with decimal strings at the API.
- Strings: `text` with `CHECK` limits.
- Worker API errors: RFC 9457 `application/problem+json` with a stable `code`.
- Sessions: server-side, opaque `__Host-` cookie, 2 h idle and 12 h absolute.
- Config: environment variables, validated at startup; processes refuse to start on bad config.
- Logging: JSON lines to stdout with identifiers and counts only.
- Migrations: plain SQL, forward-only, applied under an advisory lock (no ORM).
- UI: plain CSS with the spec's design tokens; server components and server actions (no client data library).

## Not planned

Multi-tenant SaaS, a full NLE, generated footage or narration, automatic publishing, team collaboration, payments.
