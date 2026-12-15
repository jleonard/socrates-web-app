# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Product

Wonderway: a voice-first museum/place guide. Visitors talk to an ElevenLabs conversational agent in the browser; the agent calls back into this app's webhooks, which answer using RAG over museum content (Pinecone) and OpenAI.

## Commands

Node >= 22 (see `.nvmrc`).

```bash
npm run dev         # React Router dev server (Vite, http://localhost:5173), loads Sentry via instrument.server.mjs
npm run build       # production build -> build/server, build/client
npm start           # serve the production build
npm run lint        # eslint
npm run typecheck   # react-router typegen && tsc (run after adding/renaming routes)
npm run gen:types   # regenerate app/types/supabase.ts from the Supabase project
```

There is no test suite. `app/routes/api.eval-rag.ts` is a temporary retrieval eval harness (hit it in the browser while `npm run dev` is running; see the header comment for params).

## Stack

React Router v7 in framework mode (migrated from Remix, `ssr: true`, `v8_middleware` enabled), Tailwind + tailwind-variants, Zustand, react-aria-components, Supabase (auth + Postgres), Redis, Pinecone, OpenAI, ElevenLabs, Stripe, Sentry, i18next.

## Layout and conventions

- **Routing** is file-based via `flatRoutes()` (`app/routes.ts`). Larger routes are folders split into `route.ts` (re-exports + `meta`), `loader.ts`, `action.ts`, `view.tsx`. `tower*` routes are the internal admin area.
- **API routes are thin**: `app/routes/api.*.ts` just re-export a handler from `app/server/*.server.ts` (e.g. `api.agent.webhook.ts` -> `handleWebhook`). Put logic in `app/server/`.
- **Import aliases**: `~/*` -> `app/*`. Shared UI lives in the repo-root `components/` folder and is imported as `components/Foo/Foo` (each component has its own folder, often with a `.types.ts`).
- **Supabase clients** (`app/utils/supabase.server.ts`): `getSupabaseServerClient(request)` for the logged-in user, `getSupabaseServiceRoleClient()` for privileged server work. DB types come from `app/types/supabase.ts` (generated — don't hand-edit); app types are in `app/types/index.ts`.
- **i18n**: locales `en`/`es` in `app/utils/i18n/` (`config.ts`, `locales/<lng>/*.json`, also ElevenLabs voice per language). Server detection runs as root middleware (`app/middleware/i18next.server.ts`, `lng` cookie).
- Env vars are read directly from `process.env` (`.env` at repo root).

## Agent webhooks

The ElevenLabs agent calls a webhook as a tool (plain-text response; the agent's own LLM speaks it). Which agent the app starts comes from `utils/elevenlabs/agents.server.ts`: a name → agent id dictionary, chosen with `/app?agent=<name>` (kept in the session; `default` = `ELEVENLABS_AGENT`).

### Guide webhook (current) — `/api/agent/guide/webhook`

`app/server/api.agent.guide.webhook.server.ts`, with all its helpers in `app/server/guide/`. It must not import from `app/server/agent/` (that folder is being retired). Per request:

1. Parse args (`query`, `visitor_words`, `language`, `user_id`, `place`, `conversation_id`, coords). Only `mit` is forwarded to the legacy handler. `wonderway` (`GENERAL_PLACE`, the client's default when no venue was scanned) has no content: after step 3 it skips steps 4–6 and answers from general knowledge with `OPEN_SYSTEM_PROMPT` (mode `open`, never cached).
2. `location.server.ts`: `place` → `{ locationId, placeId, exhibitionId }` via `location_relationships`.
3. `pronunciation.server.ts`: fix speech-to-text mishearings from Strapi dictionaries (`mispronunciations:<id>` in Redis).
4. `search.query.server.ts`: one LLM call → standalone search query in the venue's content language (`venue.language.server.ts`), whatever language the visitor spoke (follow-ups resolved from history, answer instructions and asserted claims removed). Used for retrieval and as the cache key only; the answer model gets the visitor's words. No query types — deliberately.
5. `cache.server.ts`: semantic cache on the search query (own Redis index `guide_cache_v2`), scoped to location + answer language + content version; turns without a valid `language` skip it. The lookup runs in parallel with retrieval (it only gates the response on a served hit). `GUIDE_CACHE_MODE` = `off` | `shadow` (default: log would-be hits, don't serve) | `serve`.
6. `retrieval.server.ts`: "here" pool = this exhibition + place-level content, both namespaces; a general search and a `chunk_type=visual_description` search, reranked together; gate on `RERANK_MIN` / `DENSE_FLOOR` (Wonderway interview chunks, `interviewed_by: "wonderway"`, also pass at `INTERVIEW_MIN` into `INTERVIEW_N` extra slots: their long Q&A chunks rerank far below panels); one chunk per object first, then fill by score. Plus "elsewhere" (other halls of the venue) and "library" (shared topic libraries, `library_id $in` the location's list from `library.server.ts`), each with its own slots (`ELSEWHERE_N`, `LIBRARY_N`). Library chunks always go in the prompt's BACKGROUND section, labelled with their `source_publisher`.
7. `prompt.server.ts`: system rules (venue facts only from sources; general knowledge allowed with guardrails and framing; species facts never stated as specimen facts; identification one/several/none; attribute interviews) + SOURCES grouped by `scope`. Answers in the visitor's language (the agent's `language` arg; else the language of the question), and the voice agent speaks the reply as-is, without translating. `venue.context.server.ts` adds the CMS prompt (`prompt:<id>`) as a source. Only first-person source types (`interview`, `oral_history`, `essay`, `lecture`, named by `interviewee`/`author` = "Name, role") get their own speaker section plus a last-position attribution instruction naming them (logged as `details.answer.speakers`). Folder metadata `interviewed_by: "wonderway"` marks our own interviews: placed first in SOURCES, used first, credited "when we spoke with… / according to…"; other recordings are credited neutrally; reference types (`encyclopedia`, `historical`, …) go to BACKGROUND labelled with `source_title` (old `…/wiki/wiki.md` files with no source keys: "<name> (Wikipedia)"); "the exhibition" may only be credited with ABOUT THIS EXHIBITION / OBJECT content. Follow-up suggestions are the guide's, not the agent's: `followup.server.ts` allows one only on grounded answers and when neither of the last two replies ended with a question; such replies aren't cached. A reply that ends with one keeps its chunks in Redis (`guide_offer:<user_id>`, `offer.sources.server.ts`); while that reply is still the last in the history, the next turn's retrieval reranks them with its own candidates (`carried`, past the recall floor, same `RERANK_MIN` gate), so an accepted offer can use them and an unrelated question drops them.
8. `answer.server.ts` streams the reply; `save.turn.server.ts` writes chat history (`chat:<user_id>`, shared with the history agent), `agent_history` (full record in `details`, `v: 1`) and a slim `event_log` event linked by `details.request_id`, before the stream closes.

### Old and legacy webhooks (being phased out)

`api.agent.webhook.server.ts` + `app/server/agent/` (query types, `QUERY_TYPE_CONFIG`) and `api.agent.webhook.legacy.server.ts`. Wonderway moved to the guide in Nov 2026. MIT moved to the guide in Nov 2026: `?place=mit` is mapped to `ex-ai-mind-the-gap-mit` (`app/utils/places.ts`), which uses the default agent; the legacy `mit` path is only reached with `?agent=legacyMIT`.

### Languages

- **Visitor language** is per turn: the ElevenLabs agent has several languages enabled with its `language_detection` tool on (it switches mid-conversation), speech-to-text isn't pinned to a language, and the agent's LLM fills the tool's `language` arg (ISO 639-1) from what the visitor actually said. It can be wrong, so the guide's search-query call also returns `visitor_language` judged from the visitor's words, and `visitor.language.ts` uses that instead on a clear mismatch (3+ words). Both are logged (`details.language_detected`, `details.language_used`). Voices per language are set on the agent (language presets), not by the app.
- **UI language** (`lng` cookie, `en`/`es`) only drives UI strings and the greeting mp3. It is not sent to ElevenLabs and can differ from the spoken language.
- **Content language** is per venue: the Strapi Place `language` field (exhibitions and other models inherit their place's; unset = `en`). The Strapi webhook stores it as `language:<place_id>` in Redis and tags chunks with it; the guide writes its search query in it so retrieval matches the content. Every Pinecone chunk has `language` (Dropbox: from `metadata.json`, default `en`).
- **Greetings** are written in the place's language; other locales' mp3s are LLM-translated (`utils/ragIngest/greeting.server.ts`).
- **Venue voices** (optional): `PLACE_VOICES` in `utils/elevenlabs/voices.server.ts` (place_id → voice id; rooms inherit) sets the live agent's voice (`overrides.tts.voiceId`, only for agents in `VOICE_OVERRIDE_AGENTS`, which need Security > Overrides > Voice on) and the venue's English greeting mp3. Unlisted venues keep the agent's voices and `ttsLanguages`. The voice is part of the greeting fingerprint, so re-save a greeting after adding one.

## Content, metadata and ingest

- Pinecone index `wonderway`, namespaces `contextual` and `global`. The namespace split is NOT general vs specific; filter by metadata instead.
- Key chunk metadata: `place_id`, `exhibition_id`, `object_id`, `chunk_type` (`visual_description`, `ocr`, …), `scope` (`venue` | `object` | `universal`), optional `share` and `source_type` (e.g. `interview`, with `interviewee`). Untagged `scope` is inferred, defaulting to the narrowest.
- Strapi → `api.strapi.webhook.ts` (deletes by id prefix and stable `strapi_id`; exhibitions also write their `location_relationships` row, `source: "strapi"`). Dropbox → `api.dropbox.ingest.ts` (records changes; `metadata.json` rows are `status: ignore`; n8n calls it once an hour, around :59) then `api.dropbox.push-changes.ts` (n8n calls it every 20 min; up to 10 text and 2 vision/OCR files per run within a time budget, so a new venue takes hours to embed). Folder `metadata.json` files merge root → leaf onto every chunk below.
- Any content change bumps `cache_version:<id>` (`utils/cache/content.version.server.ts`), retiring cached guide answers for that location. Library ids are versioned the same way, and the guide's cache key includes the location's library ids.
- **Staging**: any Dropbox path with a segment starting with `_` (e.g. `places/_frick`, `.../_review/`, `_library`) is never ingested (`utils/ragIngest/ignored.path.ts`). Renaming publishes; renaming a live folder to `_name` unpublishes (old paths arrive as deletions).
- **Shared library** (`utils/ragIngest/library.ts`): `/wonderway rag/library/<topic>/metadata.json` sets `library_id` (`lib-…`); library files get `scope: universal` and must not carry `place_id`/`exhibition_id`/`object_id` (push-changes marks violations `error`). A place or exhibition subscribes with a `libraries.json` (`{"libraries": ["lib-…"]}`): stored by the ingest route with the place/exhibition ids it inherits, never queued, never merged into chunks, and editing it re-embeds nothing (it bumps that location's cache version). In an exhibition the guide uses the place's list plus that exhibition's; at the place level, every list in the venue.
- **Recorded clips** (`utils/ragIngest/clip.ts`, `clip.server.ts`; plan in `docs/plans/recorded-clips.md`): a `.md`/`.txt` file directly in a `clips/` folder is a script (front matter `title` required, optional `kind`, `teaser`; a missing teaser is LLM-written). Push-changes voices it per TTS language (`voiced.audio.server.ts`, shared with greetings) (`clips/<clip_id>-<lang>-<hash>.mp3` on S3), writes a row in the Supabase `clips` table and embeds it as one chunk with `chunk_type: clip`, `clip_id`, `clip_kind`. The guide's retrieval excludes clip chunks from every pool. Deleting the file removes the row, mp3s and chunk. **Offers** (temporary split: only `/api/agent/guide/clips/webhook`, the preview agent's guide tool, runs the guide with `{ clips: true }`): `guide/clips.server.ts` picks a matching clip (`CLIP_MIN`; at `CLIP_STRONG` it skips the follow-up rhythm rule) and the reply ends with an offer; per-conversation state in Redis `clip_state:<conversation_id>`; the client's `play_clip` takes it from `/api/clip/offer` and reports `/api/clip/played`. `/preview` only.
- **Dropbox rooms** (`utils/ragIngest/room.ts`, `room.server.ts`): a folder whose own `metadata.json` sets `exhibition_id` is a room. The ingest writes its `location_relationships` row (place inherited from above, `source: "dropbox"`) and applies these reserved files in that folder instead of embedding them: `prompt.md` (`prompt:<id>`), `greeting.txt` (mp3s via `processGreeting`), `mispronunciations.json` (`mispronunciations:<id>`), `card.txt` (row `description`) and `card.jpg|png|webp` (uploaded to S3 as `cards/<id>-<hash>.<ext>`, row `large_image` via `CLOUDFRONT_URL`) and `card-credit.txt` (photo credit on line 1, source link on line 2; row `image_credit`, `image_credit_url`, shown under the card on `/exhibitions/<id>`). Deleting the metadata.json or a settings file undoes it; a newly created room re-applies the settings already in its folder. Rows with `source: "strapi"` (the default) belong to the Strapi webhook: Dropbox leaves those rooms and their settings files alone. Settings rows are `status: ignore` with `metadata.room_file`.
- **Front matter**: `.md`/`.txt` files may open with a `---` block of per-file source keys (`title`, `source_title`, `source_url`, `source_publisher`, `source_type`, `source_year`, `license`, `attribution`, `retrieved_at`, `wikipedia_revision`, `wikidata`), merged over folder metadata and stripped before splitting on `---`. Blocks with no allowed keys are treated as content; mixed blocks fail the file.
- **Source manifests and puller**: `manifests/<venue>/manifest.json` (sources, licenses, rooms, libraries, decisions) → `node manifests/build-report.mjs <venue>` builds the readable report (including `strapi-copy.json`, draft prompt and greeting text for each Strapi entry, when present). `manifests/<venue>/pull.json` lists what to fetch; `npx tsx app/scripts/sources/pull.ts <venue>` writes a Dropbox-shaped tree to `.tmp/staging/` (place, rooms, `_unassigned-objects/`, topic libraries, and `_library/artists/<artist>/` for every artist credited on a collection object when `pull.json` sets `artists_library`, and each object's Wikimedia Commons image (Wikidata P18, free licenses only, 1280px) in `<object>/vision/` with its license in `metadata.json`; artist folders are only added, never removed, since every venue shares them; `pull.json` `artist_deep` adds chosen artists' public-domain books and extra Wikipedia articles under `artists/<artist>/_more/`, published by renaming `_more` to `more`) (rate-limited per host, `ResearchBot/0.1` User-Agent, cache in `.tmp/source-cache/`, resumable), and `app/scripts/sources/upload.ts` copies it to Dropbox, refusing any path outside a `_` folder. The app's Dropbox key has no `files.content.write` scope, so in practice copy the staged `_` folders into the local synced folder `~/Dropbox/Wonderway RAG/` (= `/wonderway rag` in the API). Objects come from a Wikidata collection (`wikidata_collection`, museums) or from items located in a place (`wikidata_located_in`, parks; sites that are rooms are excluded and their own image goes in the room's `vision/`), or for Met venues from the Met collection API (`pull.json` `met`: `department_ids`, `galleries` = the venue's gallery numbers or ranges, since a department spans buildings, `images_per_object`, `max_objects` for trials; `app/scripts/sources/met.ts`): on view = non-empty `GalleryNumber`, facts in `met.md` (CC0), Met CC0 photos downscaled to 1280px with macOS `sips` in `vision/`, object ids `<prefix><Met objectID>`, and a room's `met_galleries` in the manifest places objects (placements.json still wins), and `room_articles` puts each site's Wikipedia article in its room folder. Room placement comes from `manifests/<venue>/placements.json` (object_id → exhibition_id, or `place` for spaces outside any room, with the evidence); placed objects go in their room folder, the rest wait in `_unassigned-objects/`.

## Logging

`agent_history` and `event_log` keep only filtered/searched/human-written fields as columns (`user_id`, `conversation_id`, `app_version`, `query`, `response`, `qa`, …); everything else goes in the jsonb details. The older `tool_*` / `rag_*` / `text_*` columns on `agent_history` are deprecated (not written by the guide). `app_version` is `package.json`'s version, injected as `__APP_VERSION__` (`utils/app.version.ts`).

Guide turns log per-step latency in `details.timing` (ms): `location_ms`, `libraries_ms`, `pronunciation_ms`, `history_ms`, `search_query_ms`, `cache_ms`, `embed_ms`, `search_ms`, `rerank_ms`, `retrieval_wall_ms` (what cache + retrieval cost on the critical path), `answer_ttft_ms`, `first_token_ms` and `total_ms` (both from request start).

## Running ad-hoc checks

Use the project's Node via nvm (`source ~/.nvm/nvm.sh && nvm use`); the Supabase client fails on Node 20. Server modules can be loaded in a script with Vite's `ssrLoadModule` (alias `~` → `app`). These hit production Pinecone/Redis/Supabase: keep checks read-only unless asked, and use a fake UUID `user_id` for anything that writes, then clean it up.

## Session-driven flows (from README)

- **Promo codes** and **places** are only captured on the `/app` route: a `promo` or `place` query param is saved to the session cookie by the `app/` loader. After login, `/app` reads it back. Promo creates an access log; place goes to the front end and is stored in `stores/placeStore`.
- **Access**: the `app/` loader asks `server/access.manager.server.ts` whether the user can access the view and passes `access` to the front end. When a conversation starts without an expiration, one is set from the access record's `hours`. Guest access (`server/guest.manager.server.ts`) has been on since July 1 2026.
- **Payments**: Stripe checkout for day/week passes (`PRODUCT_DAY` / `PRODUCT_WEEK`); fulfilment happens in `api.stripe.webhook.tsx`.

`archive/` (old MIT RAG work, history, data exports), `trash/` and `.tmp/` (both gitignored) hold scratch files and data dumps. They aren't part of the app.
