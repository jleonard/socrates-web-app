# Plan: recorded clips inside the voice conversation

Status: draft, Dec 2026. Branch: `feature/cache-audio`.

## Goal

The visit stays a conversation with the voice agent, but when a visitor asks
about something that has a **recorded clip**, the guide offers it ("There's a
two-minute story about how it was stolen in 1911. Want to hear it?"). If they
say yes, the app **ends the ElevenLabs session**, plays a pre-generated mp3 in
the venue's voice and the visitor's language, then **starts a new session**
that picks the conversation back up.

Why:

- **Cost.** No ElevenLabs call minutes, no ElevenLabs LLM tokens and no guide
  (OpenAI) calls while a clip plays. The mp3 is voiced once per language at
  ingest; playback is only CloudFront bandwidth (~1 MB per minute).
- **Concurrency.** A closed session frees its slot in the plan's concurrent
  call limit, so long clips don't push a busy venue into burst pricing or a
  bigger plan.
- **Quality.** Curated, reviewed clips for the best moments of a visit,
  with a better voice performance than turn-by-turn TTS.

**Pilot venue: the Frick Collection** (`frick-nyc`). Its content language is
English, and its 35 rooms are defined in Dropbox
(`/wonderway rag/places/frick/exhibitions/<room>/`), so clips go in `clips/`
folders inside the room and object folders. There's no venue
voice in `PLACE_VOICES`, so the clips use the `ttsLanguages` voices (Angela for
English, Sofia for Spanish), the same voices the agent uses there. The phase 0
test clip should be a Frick clip, so the spike also shows what a real one
sounds like.

**"Clip", not "story".** A clip is any pre-recorded mp3 the guide can offer: a
story first, later interviews, cached answers and other kinds. Names in code,
keys and tools say `clip` (`play_clip`, `clip_id`, `clip_played`), and each
clip has a `kind` (`story` for now) that the offer wording and the logs can
use. Spoken lines can still say "story" when the clip is one.

Out of scope for now: `answer` clips (recorded answers to common questions,
phase 6), library clips shared between venues (phase 6), playing clips
outside a conversation (clip cards on exhibition pages; easy to add later
from the same mp3s).

## How a turn works

```
visitor: "tell me about the Mona Lisa"
  agent  -> guide webhook (query, language, conversation_id, ...)
  guide  -> normal retrieval answers the question (clips are NOT in it)
         -> a separate clip search finds a clip for that object or room
         -> mp3 exists for this turn's language, offer allowed
         -> answer model told: "a recorded clip '<teaser>' (<n> min) exists;
            end with a short offer to play it"
         -> writes pending offer: clip_offer:<conversation_id>
              = { clip_id, language } (TTL 10 min)
  agent  speaks the answer + offer

visitor: "yes please"
  agent  says a few words ("Here it is.") and calls client tool play_clip
         (only argument: `language`; non-blocking)
client   GET /api/clip/offer?conversation_id=...
           -> { clip_id, title, url, duration_s, language }
         waits for the agent to stop speaking (isSpeaking false, max ~3 s)
         starts the mp3, THEN endSession()          <- ElevenLabs session closed
         clip UI: title, progress, stop button     <- no minutes, no slot, mic off
         clip ends / visitor taps stop
         POST /api/clip/played (writes chat history + event_log; from now on
                                the clip's text is a source in this conversation)
         startSession(same agent, same conversation_id, voice,
                      language = offer's language,
                      firstMessage = "Any questions about that story?" in that language)
         sendContextualUpdate("The visitor just listened to the recorded
                               clip '<title>' about <object>.")
agent    conversation continues; follow-ups go to the guide as usual
```

Design choices:

- **The agent never handles clip ids.** The webhook's reply is spoken
  as-is, so it can't carry hidden data. The webhook records the pending offer
  in Redis per conversation, and the client tool looks it up. `play_clip`
  takes only the visitor's `language`, never an id, so the agent can't invent
  one.
- **The tool is non-blocking** ("Wait for response" off). Nothing waits on
  it: the session is about to end. This sidesteps the undocumented tool
  timeout and the agent's silence/idle timeouts entirely.
- **Start the mp3 before ending the session.** Browsers (iOS Safari
  especially) may refuse to play audio that isn't started by a tap; starting
  playback while the WebRTC session is still live, or on an audio element
  unlocked by the visitor's first tap of the main button, avoids that.
- **Continuity lives on our side.** `conversation_id` is our own dynamic
  variable and the guide's memory is `chat:<user_id>`, so both survive the
  restart. The new ElevenLabs session starts with an empty LLM context;
  `sendContextualUpdate` gives it the one fact it needs (a clip just
  played). The agent mostly relays questions to the guide, so that's enough.
- **The guide decides when to offer, not the agent**, with the same rules as
  follow-up suggestions (`followup.server.ts`): grounded answers only, and an
  offer counts as a reply ending in a question. Plus: never offer the same
  clip twice in a conversation, and never offer one the visitor has already
  played. The spike confirmed this: the agents' base prompt forbids them
  from adding offers, and that rule beat a prompt line telling the agent to
  offer the clip.
- **Clips don't spoil themselves.** Their text is kept out of the answer's
  sources until the visitor has heard the clip (see phase 2), so the guide
  doesn't retell a story and then offer to play it.
- **Fallback:** if the agent sends "yes" to the guide instead of calling the
  tool, the guide sees the pending offer, adds that clip's text to the
  sources and tells it. Worse, but not broken.

### Restart: automatic or on tap

- **Automatic** (default for the pilot): the new session starts as the clip
  ends, so it feels like one conversation. Costs a session per clip even
  when the visitor walks on.
- **On tap**: after the clip the screen shows "Ask about it" (or the normal
  main button). Visitors who move on cost nothing, and the tap is the user
  gesture iOS wants for mic + audio. Less seamless.

Build automatic with a flag for on-tap, and decide from the pilot data: how
often visitors speak in a resumed session (`resumed_after_clip` sessions with
at least one user turn).

## Phases

### Phase 0: Spike (do first; 1–2 days)

Prove the stop/play/restart mechanics with one hard-coded mp3 before building
anything else. Use a test agent, not the production one.

- Add a non-blocking client tool `play_clip` to a test agent in ElevenLabs,
  and a handler in `useConversation` (`clientTools`) in
  `app/routes/app/view.tsx` that plays a fixed S3 mp3, ends the session, and
  restarts it when the clip ends.
- Find out:
  1. **iOS Safari and Android Chrome.** Does the mp3 keep playing after
     `endSession()`? Does `startSession()` with no tap get the mic and play
     the agent's voice? Audio routing (speaker vs earpiece) before and after.
  2. **Reconnect time.** Measure the gap from clip end to the agent's first
     word. Compare with `connect_ms` already logged on "conversation
     connected" events for normal starts.
  3. **The agent's last words.** After a non-blocking tool call the agent
     may keep talking ("Enjoy!"). Does waiting for `isSpeaking` to go false
     catch it, or does `endSession()` cut it off mid-word?
  4. **Resumed context.** With `firstMessage` + `sendContextualUpdate`, does
     the agent handle "who stole it?" and "tell me more" naturally, in both
     English and Spanish?
  5. **Billing.** Check the two ElevenLabs conversations in its history: is
     there a minimum charge per session (e.g. rounded up to a minute)? Ask
     ElevenLabs support if the history doesn't show it.
- Exit: a short write-up of the answers. If restart without a tap fails on
  iOS, make on-tap restart the default there.
- **Status (Dec 5–6):** built on `/preview` (`?place=frick-nyc&agent=preview`,
  agent "wonderway - preview", `ELEVENLABS_AGENT_PREVIEW`); one hard-coded
  Frick clip in `app/routes/preview/clip.spike.ts`, script in
  `docs/plans/spike-clip-fragonard.md`. Desktop works: ~1 s from tool call to
  playback, the agent's "Here it is" not cut off, resumed in 1.6 s
  (`resume_connect_ms`). The offer only came once the agent's prompt
  explicitly made it an exception to its no-offers rule. Phones still to
  test.

### Phase 1: Writing and storing clips

- **Where: a `clips/` folder at the level the clip is about.** Folder
  `metadata.json` already merges root → leaf, so a clip inherits `place_id`,
  `exhibition_id` and (inside an object folder) `object_id` without typing
  them:
  ```
  places/frick/
    clips/                                  <- venue-level (the Frick, the house)
    exhibitions/fragonard-room/             <- exhibition_id: frick-fragonard-room
      clips/
        du-barry-sent-them-back.md          <- room-level (the whole series)
      the-progress-of-love-the-meeting-1915-1-46/
        clips/
          ...md                             <- object-level
  ```
  `_` staging works as usual (`clips/_draft-x.md` or a `_clips/` folder is
  not ingested; renaming publishes). Unlike room settings files
  (`greeting.txt`, `card.txt`), clips are both embedded and turned into
  audio. The spike's Fragonard story is about the whole series, so it
  belongs in `fragonard-room/clips/`, not on one object.
- **One file = one clip = one chunk.** `.md` with front matter, using the
  existing front-matter parser extended with clip keys:
  ```
  ---
  title: The paintings Madame du Barry sent back
  kind: story          # story (default) | interview | answer (later)
  teaser: why Madame du Barry sent these paintings back   # optional
  ---
  Imagine being one of the most celebrated painters in Paris...
  ```

  - `clip_id` is the file name (`du-barry-sent-them-back`); renaming makes a
    new clip, which is fine for analytics.
  - `teaser` is what the guide's offer says ("There's a two-minute story about
    _why Madame du Barry sent these paintings back_"). Missing → the LLM
    writes one at ingest.
  - Not split: at 1–4 minutes (150–600 words) a clip fits in one chunk, so a
    retrieval hit is the whole clip.
  - Interviews reuse the existing `source_type: interview` / `interviewee`
    keys alongside `kind: interview`.
  - Written in the venue's content language, like greetings. Written to be
    heard: short sentences, no lists, ~150 words per minute.
- **Ingest** (`api.dropbox.push-changes.ts`): a clip file becomes one
  Pinecone chunk with `chunk_type: clip`, `clip_id`, `clip_kind` and the
  inherited location ids. Its `scope` is `object` when it has an `object_id`,
  else `venue`. Then `utils/ragIngest/clip.server.ts` generates the audio and
  writes the registry row.
- **Registry: a `clips` table in Supabase** (not only a Redis key). One row
  per clip: `clip_id`, `kind`, `place_id`, `exhibition_id`, `object_id`,
  `title`, `teaser` and `text` per language, mp3 URL and duration per
  language, content hash, `status` (`ready` / `generating` / `error`),
  Dropbox path. Why a table:
  - tower can list clips and show which languages are missing an mp3;
  - it joins with `clip_played` events for analytics (offered → accepted →
    finished, by kind and by clip);
  - the same rows can later drive clip cards on `/exhibitions/<id>`.
    The guide reads it through a short Redis cache (`clip:<clip_id>`) on the
    hot path.
- **Audio** (`clip.server.ts`, generalised from `processGreeting`):
  - For each TTS language: translate with the LLM if needed, TTS with the
    venue's voice (`voiceForPlace`) or the language's voice (`ttsLanguages`),
    upload to `clips/<clip_id>-<lang>-<hash>.mp3` on S3, served via
    `CLOUDFRONT_URL`. The hash in the name avoids stale CDN copies after edits.
  - Fingerprint (text + language + voice) in Redis, so unchanged clips
    aren't regenerated.
  - Long text: split into paragraphs, TTS each with `previous_text` /
    `next_text` for continuity, then concatenate (or one long-form request if
    the length allows).
  - Store the translated title, teaser and text with each language's mp3 in
    the registry row, so follow-ups and history can use the visitor's
    language.
  - Deleting the file deletes the chunk, the registry row, the Redis cache
    and the S3 files.
  - Bumps the location's `cache_version` (already happens for any content
    change).
- Factor the shared parts (translate → TTS → S3 → fingerprint) out of
  `processGreeting` so greetings and clips use one helper.

### Phase 2: The guide offers clips

In `app/server/api.agent.guide.webhook.server.ts` and `app/server/guide/`:

- **Clips get their own retrieval pool**, like "elsewhere" and "library"
  (`retrieval.server.ts`):
  - The "here" pool excludes `chunk_type: clip`, so clip text never feeds a
    normal answer (no spoiling the story, then offering it) and clips don't
    take object slots ("one chunk per object first").
  - A separate search with `chunk_type = clip` and the same location filter
    (this exhibition + place-level clips), on the same search query and
    embedding, run in parallel with the other searches. Reranked; the best
    one above a threshold (`CLIP_MIN`) is the offer candidate.
  - Clips the visitor has played in this conversation are the exception:
    their text joins the sources (from the registry, in the answer language,
    labelled as the clip they heard), so "why did she send them back?" is
    answered from the script itself.
- New `clip.offer.server.ts`:
  - `pickClip(candidates, history, language, conversationId)`: the best
    candidate whose clip has an mp3 in this turn's language and hasn't been
    offered or played in this conversation (`clip_offered:<conversation_id>`
    set in Redis).
  - Only when `followUpAllowed()` is true; an offer replaces a normal
    follow-up suggestion that turn.
  - On offer: write `clip_offer:<conversation_id>` (TTL 10 min) with the
    clip id and the turn's language, and add the clip to
    `clip_offered:<conversation_id>`.
- `prompt.server.ts`: a `CLIP_OFFER_INSTRUCTION` like
  `FOLLOWUP_INSTRUCTION`, given the teaser (in the answer language), kind and
  length: answer the question, then end with a one-sentence offer ("There's
  a two-minute recorded story about …. Would you like to hear it?").
- Should a clip on an object also be a candidate when the question is about
  that object but the clip didn't rank (e.g. by `object_id` match on the
  "here" results)? Start without; check in QA.
- Replies with an offer are not cached (same as follow-ups).
- Venue switch: offers only on venues where it's enabled
  (`CLIP_OFFER_PLACES` env list), so production venues are unaffected until
  ready.

### Phase 3: Client: stop, play, restart

In `app/routes/app/view.tsx`:

- **`clientTools.play_clip`:**
  1. `GET /api/clip/offer?conversation_id=…` (new thin route →
     `app/server/clip.offer.server.ts`); it returns the pending offer and
     clears it. No offer → return right away and do nothing (the agent
     carries on in the same session).
  2. Wait for `isSpeaking` to go false (max ~3 s), start the mp3, then
     `endSession()`.
- **Clip state:** a `storyRef` / store entry (`{ clip_id, title, language,
startedAt }`) that the session handlers check:
  - `onDisconnect` during a clip: no "off" sound, no "disconnected" UI,
    log the disconnect with `reason: "clip"`.
  - `onConnect` after a clip: no "on" sound, `conversation_started` logged
    with `resumed_after_clip: <clip_id>`.
- **Clip UI:** a new `buttonMode`/`circleMode` "clip": title, progress,
  stop button. Tapping the main button counts as stop.
- **Restart** when the clip ends or is stopped: the same `startSession`
  arguments as the original start (agent, dynamic variables with the same
  `conversation_id`, voice override), with `language` = the offer's language
  and `firstMessage` = a short "Any questions about that story?" in that
  language (from `locales/<lng>`, or have the offer route return it). Then
  `sendContextualUpdate` with the clip title and how much was heard.
- Factor the current `startSession` call into one function used by both the
  first start and the restart.
- **Failure handling:** if the restart fails (no concurrency slot, network,
  iOS refusing the mic), show the normal disconnected state with the main
  button, so one tap reconnects. Log `clip_resume_failed`.
- If the visitor leaves the page during a clip, stop the audio; nothing to
  end on the ElevenLabs side.
- **Agent system prompt** (ElevenLabs dashboard, each agent that uses the
  guide): "When your last reply offered a recorded clip and the visitor
  accepts, say a short phrase like 'Here it is' and call `play_clip`. Don't
  describe the clip yourself." Register the tool on every agent in
  `agents.server.ts` that gets the feature.

### Phase 4: Logging

- Guide turn `details`: `clip_offered: { clip_id, language }` or
  `clip_skipped_reason` (no mp3 in language, already offered, follow-up gap).
- `POST /api/clip/played` (client, when the clip ends or is stopped):
  - `event_log` event `clip_played`: `clip_id`, `language`, `result`
    (finished / stopped / error), `listened_s`, `duration_s`,
    `conversation_id`.
  - Chat history (`chat:<user_id>`): an assistant entry like "[Played the
    recorded clip '<title>' (clip_id)]" so the guide's follow-up rules and
    question resolution see it, and retrieval knows to add its text to the
    sources (phase 2).
- Client steps: `clip_started`, `clip_resume_connect_ms` (clip end → agent
  connected), `clip_resume_failed`.
- For the restart decision: count resumed sessions with at least one user
  turn.

### Phase 5: QA and rollout

- Write 3–5 Frick clips in staging (`clips/_draft-*.md` in the room
  folders), publish by renaming, and enable offers for `frick-nyc` only
  (`CLIP_OFFER_PLACES=frick-nyc`), on `/preview` first.
- Check: offer rate (not every turn), accept rate, finish rate, resume
  success rate and reconnect time, follow-up questions answered correctly,
  Spanish end to end, iOS + Android + desktop.
- Compare ElevenLabs minutes per visit for that venue before and after.
- Then enable for that venue on production, then others.

### Phase 6 (later)

- **Languages beyond `ttsLanguages`:** generate a clip's mp3 the first time a
  visitor in a new language accepts it (a few seconds' wait), then keep it.
  Requires a voice per language.
- **`answer` clips (recorded answers to common questions):** same folders,
  table and playback, but triggered by **which question was asked**, not by
  topic: front matter `question:` plus a few variants, matched against the
  search query the way the semantic cache matches (own index or the cache's
  embedding), instead of the clip search. Pick them from the guide cache's
  hit counts per venue, review, record.
- **Library clips:** a clip in a shared library (`_library/artists/…/clips/`)
  offered at every venue subscribed to it, `scope: universal`. Catch: venue
  voices. Either library clips always use the language voices
  (`ttsLanguages`), or one mp3 per venue voice that uses them.
- **Clips outside the conversation:** list a room's clips on
  `/exhibitions/<id>` as tappable audio; no session needed at all.

## Alternative considered: keep the session open

The agent calls a **blocking** client tool and waits while the browser mutes
the mic and plays the clip, then resumes when the tool returns. Smoother (no
reconnect, the agent keeps its own context), but:

- the session stays open, so it holds a concurrency slot and bills minutes
  (ElevenLabs says silent periods are billed at 5% of the rate, but doesn't
  say whether a pending tool call counts);
- ElevenLabs documents no client-tool timeout, and its silence/idle
  timeouts may fire during a multi-minute clip.

Revisit if the restart proves unreliable on phones, or if ElevenLabs confirms
that a waiting session is billed at the silence rate and the concurrency limit
isn't a concern.

## Decisions needed

1. Who writes the clips: the team by hand, or an LLM draft from the
   venue's content, reviewed before publishing?
2. Maximum length (1–4 minutes proposed).
3. ~~Which venue to pilot on.~~ Decided: the Frick Collection (`frick-nyc`).
4. Should a clip be offered only in an exhibition (room) context, or also at
   the place level?
5. Languages for phase 1: just `en` and `es`, or add voices for more now?
6. Restart after a clip: automatic (proposed for the pilot) or on tap.
7. ~~How clips are organized in the RAG.~~ Decided (Dec 6): `clips/` folders
   at the level the clip is about, one file = one chunk, own retrieval pool
   (text hidden until played), `clips` table in Supabase as the registry,
   `kind` per clip.

## Open questions for ElevenLabs support

- Is there a minimum charge per conversation (e.g. rounded up to a minute)?
- (Only if we revisit the alternative) Are silent periods during a pending
  client tool call billed at the silence rate, and do they count toward the
  concurrency limit?

## Files touched (expected)

- New: `app/utils/ragIngest/clip.server.ts`,
  `app/server/guide/clip.offer.server.ts`, `app/server/clip.offer.server.ts`,
  `app/routes/api.clip.offer.ts`, `app/routes/api.clip.played.ts`,
  Supabase migration for the `clips` table (then `npm run gen:types`)
- Changed: `app/utils/ragIngest/greeting.server.ts` (shared TTS helper),
  front-matter parser (clip keys), `app/routes/api.dropbox.push-changes.ts`,
  `app/server/guide/retrieval.server.ts` (clip pool, played clips as
  sources), `app/server/api.agent.guide.webhook.server.ts`,
  `app/server/guide/prompt.server.ts`, `app/server/guide/followup.server.ts`
  (offer counts as a question), `app/routes/app/view.tsx`, locale files
  (resume line), `CLAUDE.md`
- ElevenLabs: non-blocking `play_clip` client tool + prompt line on each
  agent.
