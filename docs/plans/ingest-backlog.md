# Ingest that never chokes: a backlog instead of one big run

Status: built and replay-tested (2026-12-15), not deployed. Code: `app/server/ingest/`, replay: `app/scripts/ingest/replay.ts`.

## The problem

`api.dropbox.ingest.ts` does a whole Dropbox sync in one request: list every
change since the cursor, download every changed `metadata.json`,
`libraries.json` and room settings file, write everything, and only then
advance the cursor. On Vercel the request has 60 seconds.

Publishing The Met Cloisters (2026-12-15) was one sync of 5,856 files,
including 2,282 `metadata.json` (one per object folder and one per `vision/`
folder). Measured from the stored cursor:

| Step | Time |
|---|---|
| Listing the changes (33 pages, 16,294 entries) | 11 s |
| Downloading 2,282 `metadata.json`, 8 at a time (78 ms each, effective) | ~180 s |

So every hourly run is killed before it writes anything, the cursor never
moves, and the next run retries the same sync. While that lasts, **no Dropbox
change for any venue gets through**. (The same thing happened in November with
388 metadata files, before downloads ran 8 at a time; concurrency only moved
the ceiling.)

The cause is structural. The cursor only moves once *all* the work for *all*
the changes is done, so the work per run grows with the size of the drop.
Any limit (time, Dropbox rate limits, one bad file) stalls everything.

## The idea

Split "what changed" from "doing the work", like push-changes already does
for embedding:

1. **Record** (cheap, cursor moves page by page). List one page of Dropbox
   changes (~500 entries), write one row per changed file in a single bulk
   upsert, save that page's cursor, and repeat until the run's time budget is
   used up. No downloads. A page costs well under a second, so the cursor
   always moves, however big the drop.
2. **Apply** (bounded, resumable). Work through the recorded config files
   (`metadata.json`, `libraries.json`, room settings files) and deletions in a
   fixed order, as many as fit in the remaining budget. Each one is marked done
   as it finishes. What's left waits for the next run.
3. **Release**. Content files are recorded as held, not as `process`. They're
   released to push-changes only when no config file above them is still
   pending, so a chunk is never embedded with incomplete metadata.

Every run does a bounded amount of work and leaves the rest recorded, so a big
drop takes several runs instead of stalling the ingest. Nothing blocks the
cursor any more: a bad file is marked `error` and skipped, and a Dropbox rate
limit just ends the run early.

## Details

**Rows and statuses** (`dropbox_assets.status`, no new table):

| Status | Meaning | Set by |
|---|---|---|
| `config` | a `metadata.json` / `libraries.json` / room file to download and apply | record |
| `delete` | the file was deleted in Dropbox; vectors and rows still to remove | record |
| `held` | content waiting for its folder's config to be applied | record |
| `process` | content ready to embed (unchanged meaning) | release |
| `ignore` / `success` / `error` | unchanged | apply / push-changes |

A deleted file that was never recorded is simply ignored. A file that changes
again while it's pending just updates its row (upsert on `dropbox_file_id`).

**Apply order** (within the time budget, with the remaining work left for later):

1. `metadata.json`, **shallowest path first**. A place's metadata is stored
   before its rooms', so "room outside a place" can't happen because of
   ordering. Downloads stay 8 at a time. Each one does today's per-file work:
   store the metadata, and mark existing files in its folder for re-embedding.
2. Rooms defined by the metadata applied in this run: `syncRooms`, then their
   settings files (prompt, card, credit…). This is today's code, called per
   batch.
3. `libraries.json`.
4. Deletions, in batches of 50 paths: today's deletion code (rooms, clips,
   Pinecone, `content_locations`, rows).

**Release**: after apply, flip `held` → `process` for rows whose folder has no
`config` row at or above it. Cheaper and good enough: flip all `held` rows once
no `config` rows are left at all. A big drop is then embedded only after all of
its config is applied, which is a few runs.

**Budget**: about 40 s of work per run (`INGEST_SAFE_LIMIT_MS`, like
push-changes' `SAFE_LIMIT_MS`): about 10 s for record, the rest for apply,
checked before each download batch.

**Rate limits**: a Dropbox 429 ends the apply phase for this run (respecting
`Retry-After`). It doesn't count as an error.

**Schedule**: the hourly n8n call stays. To drain a big drop faster, the route
returns `{ more: true }` while there is pending work, and n8n either re-calls it
immediately (a loop with a cap) or a second schedule calls it every 10 minutes.
A no-op run is one cheap listing call.

**Visibility**: one status call (or a line in the tower) showing the counts by
status (`config`, `delete`, `held`, `process`, `error`) and the cursor's age.
That's how you know a drop is still going in, without reading logs.

## Estimate for the Cloisters drop

- Record: 33 pages, about 15 s → done in the first run.
- Apply: 2,282 metadata × ~78 ms ≈ 180 s of downloads, plus 19 rooms' settings
  → about 5 runs at ~35 s of apply each.
- Release, then push-changes embeds as today.

So about 5 hours on the hourly schedule, or under an hour with the 10-minute
re-call. Today it never finishes.

## Also worth doing (smaller, separate)

- **Fewer metadata files per object.** The Met puller writes a
  `vision/metadata.json` per object only to carry the image license and
  `object_type`. Folding those keys into the object's own `metadata.json`
  (they inherit down) halves the config files for Met venues. Puller only.
- **push-changes throughput** is the next bottleneck for set-and-forget: 2
  vision files per 20-minute run means ~2,100 images take about two weeks.
  Running it more often, or allowing more heavy files when the queue is long,
  is a separate decision about OpenAI spend.

## Rollout

1. Build behind the same route. Migrating the existing rows is not needed:
   existing `process` rows keep working, and the new statuses only appear for
   new changes.
2. Test against a throwaway Dropbox subtree (a `_`-free test place with a few
   hundred generated folders) before deploying. There is no test suite, so a
   scripted replay is the check.
3. Deploy at a quiet time (not the night before a demo). The stuck Cloisters
   sync then drains on its own: nothing to rename or re-upload.

## Replay result (2026-12-15)

The stuck Cloisters sync (5,856 files, 2,282 metadata.json, 33 pages), replayed
against real Dropbox with in-memory copies of the production tables and 40 ms
per database request:

| Run | Time | Done |
|---|---|---|
| 1 | 44.7 s | all 33 pages recorded, 320 metadata applied |
| 2–5 | 41–44 s | ~480–520 metadata each; settings and libraries start |
| 6 | 9.3 s | last settings and libraries; 3,478 files released to push-changes |

(Budget 45 s in that replay; the default is now 40 s.) End state: 19 rooms, 76
settings files applied (4 per room), 20 libraries.json, every metadata.json
stored, no pre-existing row changed. A scripted edge-case run (settings file
deleted, room metadata deleted, invalid JSON, room id changed, embedded file
deleted, file moved, `prompt.md` outside a room, staging path) passed all 16
checks.
