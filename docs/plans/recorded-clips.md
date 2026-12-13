# Plan: recorded clips inside the voice conversation

Status (Dec 12, 2026): phase 0 done (Dec 6); phase 1 deployed (the
Fragonard Room clip `du-barry-sent-them-back` is live, en + es); phase 2
committed on `feature/cache-audio` (48e8684), not deployed, not yet tried in
a browser. All on `/preview` only.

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
         starts loading the mp3 (fetch + decode, Web Audio)
         waits for the agent to stop speaking (isSpeaking false, max ~4 s)
         opens its own mic hold, THEN endSession()  <- ElevenLabs session closed
         onDisconnect: plays the mp3 (3x gain + limiter)
         clip UI: title, progress, stop button     <- no minutes, no slot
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
- **Play the mp3 after the session ends, through Web Audio.** Audio started
  while the call is live stays on iOS's quiet voice-call route, so the clip
  starts in `onDisconnect`. It plays on an `AudioContext` unlocked by the
  visitor's first tap of the main button (no second tap needed), with a gain
  boost; see the phase 0 results for why.
- **The page holds the mic across the clip.** iOS Safari asks for the mic
  again if capture restarts after being fully off, so the app opens its own
  mic stream before `endSession()` and closes it once the resumed session is
  connected.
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
- **Status: done (Dec 5–6).** Built on `/preview`
  (`?place=frick-nyc&agent=preview`, agent "wonderway - preview",
  `ELEVENLABS_AGENT_PREVIEW`); one hard-coded Frick clip in
  `app/routes/preview/clip.spike.ts`, script in
  `docs/plans/spike-clip-fragonard.md`, mp3s on CloudFront under `stories/`.

#### Phase 0 results

Works on desktop, iOS Safari and Android Chrome: the clip plays to the end
and the agent comes back with no tap and no mic prompt.

| (Dec 6, from `event_log`)  | Desktop | iPhone | Android |
| -------------------------- | ------- | ------ | ------- |
| Session end → clip audible | ~1 s    | 1.3 s  | <0.1 s  |
| Clip end → agent connected | 1.6 s   | 0.9 s  | 5.1 s\* |
| Mic prompt on resume       | none    | none   | none    |

\* That phone takes 5–8 s on ordinary starts too.

Answers to the questions above:

1. **Phones.** Nothing has to be kept alive through `endSession()`;
   `startSession()` after the clip gets the mic with no tap, as long as the
   page still holds a mic stream (below). Speaker routing is fine; volume
   wasn't (below).
2. **Reconnect time** is in line with normal starts (`connect_ms`).
3. **The agent's last words.** Waiting for `isSpeaking` to be false for
   500 ms (max 4 s) didn't cut off "Here it is".
4. **Resumed context.** `firstMessage` ("Any questions about that story?")
   plus `sendContextualUpdate` works in English. Spanish not tested yet.
5. **Billing:** not checked yet.

What it took on iOS, in order:

- **Quiet clip, take 1.** An `<audio>` element started while the WebRTC call
  was live played on the voice-call route, very quietly. Starting it after
  `onDisconnect` helped.
- **Mic prompt after every clip.** Safari asks again when capture restarts
  after being fully off. Fix: the page opens its own `getUserMedia` stream
  while the ElevenLabs session still has the mic (no prompt), keeps it live
  through the clip, and stops it once the resumed session connects.
- **Quiet clip, take 2.** Any live mic held by the page keeps iOS in call
  mode, which attenuates other audio. Didn't help: setting
  `navigator.audioSession.type` to `"playback"`, or disabling the track. Fix: play the clip through Web
  Audio (`AudioBufferSourceNode` → gain 3× (≈ +9.5 dB) → a
  `DynamicsCompressor` limiter so peaks don't distort). `?clipgain=` on
  `/preview` overrides the gain; 3× hasn't been confirmed as the right level.
- **CORS.** Web Audio needs to read the mp3, so CloudFront must send
  `Access-Control-Allow-Origin`. The managed **SimpleCORS** response headers
  policy has no allowed headers, so it leaves the header out whenever the
  request carries a non-basic one, and Chrome and Safari always send
  `Priority` (and `cache: "reload"` adds `Cache-Control`). The managed
  **CORS-With-Preflight** policy works and is now on the distribution's
  default behavior. Custom response headers policies need CloudFront's
  Business plan; the distribution is on Free. The client fetches
  `<mp3>?cors=1` so browsers don't reuse a copy cached before the header was
  added.
- **Clip failed to load:** the resumed agent opens with "Sorry, the
  recording didn't play. Shall I tell you the story myself?" and is told to
  tell it.

Also learned: the agent's base prompt forbids it from adding offers, and that
beat a prompt line telling it to offer the clip until the line was made an
explicit exception. So the guide makes the offers (phase 2). When asked
generically ("do you have any audio?") the agent says no; phase 2's offers
replace that prompt workaround anyway.

### Phase 1: Writing and storing clips

**Status (Dec 12): deployed.** `du-barry-sent-them-back` is in the Frick's
Fragonard Room (`clips` row `ready`: en 95 s, es 111 s; both mp3s send
`Access-Control-Allow-Origin`). Before deploying, a throwaway
clip ran through voicing (en + es in ~15 s), registry, CloudFront (CORS ok)
and delete. `utils/ragIngest/clip.ts`
(paths, ids, kinds), `clip.server.ts` (audio, registry, delete),
`push-changes` (clip files: at most one per run, first, 40 s budget; voiced
and registered, then one chunk), `dropbox.ingest` (deletes), the guide's
retrieval excludes `chunk_type: clip` from every pool. The table is
`docs/plans/recorded-clips.sql` (the repo's `supabase/` folder is
gitignored); run it, then `npm run gen:types`. Differences from the design
below: `title` is required in front matter (a folder's metadata.json can
carry a room's title); a missing `teaser` is written by the LLM in the
clip's language (kept until the text or title changes); title and teaser are
translated with the story's opening as context (alone, "Madame du Barry"
came out masculine in Spanish); greetings and clips share
`voiced.audio.server.ts` (voice choice, translate, TTS, S3); `clip_id` is the slugged file name, and a second file
with the same name anywhere fails with an error; library clips fail
(phase 6); max 6,000 characters (one TTS request, one chunk). Duration is
estimated from the mp3 size (128 kbps).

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

**Status (Dec 12): built and tested locally against the Frick (handlers
called directly), not deployed, not yet tried in a browser or on phones.**
With the minimal phase 3 client on `/preview`. What was built:

- `/api/agent/guide/clips/webhook` (temporary) runs the guide with
  `{ clips: true }`; `/api/agent/guide/webhook` is unchanged (tested: no clip
  search, same answer).
- `retrieval.server.ts`: with `clips`, a clip search over the "here" scope
  (3 per namespace) shares the embedding and rerank call; hits at or above
  `CLIP_MIN` (env, default `RERANK_MIN` 0.3) come back as `clips`, never as
  answer chunks.
- `guide/clips.server.ts`: per-conversation state in Redis
  (`clip_state:<conversation_id>`, 6 h: offered, played, pending offer with a
  10 min window, user id), registry reads through `clip:<clip_id>` (1 h),
  and the turn logic (`prepareClipTurn`): pending offer → the guide tells
  the story if the visitor said yes to it here; matching clips already
  played → their script is a source; else offer the best matching clip not
  offered or played, with audio in the answer language, if neither of the
  last two replies ended with a question, or if it matches at `CLIP_STRONG`
  (env, default 0.8) or above (decided Dec 13: the rhythm rule is per
  visitor, across conversations, so an offer from an earlier session
  blocked a 0.93 du Barry match). A matching clip counts as venue
  content (decided Dec 12), so it's offered even when nothing else matched.
- `prompt.server.ts`: the offer instruction (teaser, length in words, "the
  whole story" when the answer already touched on it) replaces the
  follow-up suggestion; heard and offered clips go in SOURCES as RECORDED
  STORY sections (the turn counts as grounded).
- The offer is recorded only if the reply really ends with a question
  (`details.clips.offer_made`), before the turn is saved. Replies that offer
  or use a clip aren't cached.
- `/api/clip/offer` (takes the pending offer: mp3 URL, title, length) and
  `/api/clip/played` (records the play, adds a chat-history note "(Played
  the recorded story …)"); both act only on a clip offered in that
  conversation. `/preview`'s `play_clip` uses them; the hard-coded spike clip
  is gone.
- Logging: `details.clips` = candidates (clip id, dense, rerank), heard,
  pending, offer, skipped reason, offer_made; timing `clips_ms`.

Test results (fake visitor, cleaned up): du Barry questions score 0.95–1.0
and get the offer in English and Spanish; "what is this room?", "tell me
about The Meeting", "where is the restroom?", "why are these here and not
in France?" don't reach 0.3; after playing, "who did she give the
commission to instead?" is answered from the script; "yes please" sent to
the guide makes it tell the story itself.

#### Browser test (phase 2 + 3 on `/preview`)

Before testing:

1. Deploy `feature/cache-audio`. Until then `/api/agent/guide/clips/webhook`,
   `/api/clip/offer` and `/api/clip/played` don't exist in production.
2. ElevenLabs, "wonderway - preview" only: replace its `guide-agent` tool
   (shared with production, which keeps it) with a copy whose URL is
   `https://app.wonderway.ai/api/agent/guide/clips/webhook`, same name,
   description and parameters. Delete the prompt's "TEMPORARY (test only)"
   paragraph from the spike: the guide makes the offers now.

Script, at `/preview?place=frick-fragonard-room&agent=preview` (desktop, then
iPhone Safari, then Android Chrome):

1. "What is this room?": answered, no offer (doesn't reach `CLIP_MIN`).
2. "Why did Madame du Barry send these paintings back?": answered, ends with
   the offer of a recorded story.
3. "Yes": the agent says a few words, the session ends, the clip plays
   (loud enough?), "Any questions about that story?" comes back with no tap.
4. "Who did she give the commission to instead?": answered from the script.
5. Ask about du Barry again: no second offer.
6. New conversation in Spanish: offer, play (Spanish mp3, Sofia), resume line
   in Spanish, a follow-up in Spanish.
7. Once: decline the offer ("no thanks"), then once: stop the clip halfway.

Desktop, Dec 13, first tries:

- The agent sent "yes" to the guide instead of calling `play_clip`: three
  prompt rules ("a yes to something you suggested → guide-agent") beat the
  one clip line. Fixed in the preview agent's prompt: each of those rules
  now names the `play_clip` exception, and the "Recorded clips" section
  says not to call the guide on a yes and to deliver a story the guide
  returns as-is (before, "don't retell the clip" left the agent silent on
  the guide's fallback). The production agent needs the same edits in
  phase 5.
- "What's in this room?" matched the clip at 0.71 (it got an offer
  instruction; the reply didn't end with the offer). Watch for `CLIP_MIN`.

QA: `npx tsx app/scripts/qa/clips.ts --since <start> [--user <uuid>]` prints
each conversation's guide turns (`details.clips`), what was said, clip funnel
steps and `clip_played`, then a funnel count. Funnel events carry
`app_conversation_id` (our id, kept across the restart) so they join
`agent_history` and `clip_played`.

Original design:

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
    follow-up suggestion that turn. **Decided (Dec 12): a matching clip
    counts as venue content**, so it can be offered even when the answer
    found nothing else (e.g. "why did Madame du Barry send them back?" in
    the Fragonard Room: no other source covers it, and that's when the clip
    helps most). Only the "neither of the last two replies ended with a
    question" part of the follow-up rule applies.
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
- **Gating: a separate webhook URL, no flags. Temporary:** the clips route,
  the preview agent and `/preview` only exist while clips are set up and
  tested. The end state is one guide route and one agent: the main route
  turns clips on, the clips route and preview agent are retired, and
  `/preview`'s clip code moves into `/app` (phase 5).
- **How the separate URL works:** The production guide tool
  (`guide-agent`) is shared by the production and preview agents and stays
  untouched. A new thin route `/api/agent/guide/clips/webhook` calls the same
  guide handler with `{ clips: true }`; the preview agent gets its own copy
  of the guide tool pointing at it. Only that path runs the clip search,
  offers and played-clip sources. No env lists or dynamic variables: a venue
  gets offers by having published clips, and an agent gets them by using the
  clips URL.
- **The "here"-pool exclusion of `chunk_type: clip` runs on every path,**
  and ships before the first clip is ingested, so the production guide never
  sees clip text.

### Phase 3: Client: stop, play, restart

In `app/routes/app/view.tsx` (the spike's version is in
`app/routes/preview/view.tsx` and `clip.spike.ts`; move it over, replacing the
hard-coded clip with the offer):

- **`clientTools.play_clip`:**
  1. `GET /api/clip/offer?conversation_id=…` (new thin route →
     `app/server/clip.offer.server.ts`); it returns the pending offer and
     clears it. No offer → return right away and do nothing (the agent
     carries on in the same session).
  2. Start loading the mp3 (`ClipAudio.load`: fetch + `decodeAudioData`),
     wait for `isSpeaking` to be quiet (max ~4 s), open the mic hold, then
     `endSession()`. `onDisconnect` plays it.
- **Audio unlock:** the main button's tap creates/resumes the clip
  `AudioContext` and plays a one-sample blip, so the clip can start later
  without a tap. If it still can't play, the clip card shows a Play button.
- **Clip state:** a `storyRef` / store entry (`{ clip_id, title, language,
startedAt }`) that the session handlers check:
  - `onDisconnect` during a clip: no "off" sound, no "disconnected" UI,
    log the disconnect with `reason: "clip"`.
  - `onConnect` after a clip: no "on" sound, `conversation_started` logged
    with `resumed_after_clip: <clip_id>`.
- **Clip UI:** a white card (`ClipPlayer`): title, progress, Stop (and Play
  when a tap is needed). Tapping the main button counts as stop.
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
  button, so one tap reconnects, and release the mic hold. Log
  `clip resume failed`. If the mp3 can't load or play, resume with the
  failed-clip line and tell the agent to tell the story itself.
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
- Client funnel steps (already in the spike): `clip requested`,
  `clip started` (`gain`, `mic_hold`, `disconnect_to_play_ms`, `source`
  auto/tap), `clip play failed` (`stage` load/play), `clip stop pressed`,
  `clip ended`, `clip resumed` (`resume_connect_ms`), `clip resume failed`.
- For the restart decision: count resumed sessions with at least one user
  turn.

### Phase 5: QA and rollout

- Write 3–5 Frick clips in staging (`clips/_draft-*.md` in the room
  folders) and publish by renaming. Only the preview agent (clips webhook
  URL) offers them, on `/preview`.
- Check: offer rate (not every turn), accept rate, finish rate, resume
  success rate and reconnect time, follow-up questions answered correctly,
  Spanish end to end, iOS + Android + desktop.
- Settle the clip gain (`?clipgain=`) on iPhone and Android.
- Compare ElevenLabs minutes per visit for that venue before and after.
- **CloudFront plan.** The distribution is on the Free flat-rate plan.
  Before rollout, check its monthly allowance against expected clip traffic
  (~1 MB per minute played); if it won't fit, move to Pro/Business or
  pay-as-you-go. The CORS policy (CORS-With-Preflight) must stay on whatever
  behavior serves `clips/`.
- Then clean up the temporary split: the main guide route turns clips on,
  the clips route and the preview agent are retired, `/preview`'s clip code
  moves into `/app`, and the production agent gets `play_clip`.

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

- New: `app/routes/api.agent.guide.clips.webhook.ts`,
  `app/utils/ragIngest/clip.server.ts`,
  `app/server/guide/clip.offer.server.ts`, `app/server/clip.offer.server.ts`,
  `app/routes/api.clip.offer.ts`, `app/routes/api.clip.played.ts`,
  Supabase migration for the `clips` table (then `npm run gen:types`)
- Changed: `app/utils/ragIngest/greeting.server.ts` (shared TTS helper),
  front-matter parser (clip keys), `app/routes/api.dropbox.push-changes.ts`,
  `app/server/guide/retrieval.server.ts` (clip pool, played clips as
  sources), `app/server/api.agent.guide.webhook.server.ts`,
  `app/server/guide/prompt.server.ts`, `app/server/guide/followup.server.ts`
  (offer counts as a question), `app/routes/app/view.tsx` (from the spike's
  `preview/view.tsx`, `clip.spike.ts`, `ClipPlayer.tsx`), locale files
  (resume line), `CLAUDE.md`
- ElevenLabs: non-blocking `play_clip` client tool + prompt line on each
  agent; a copy of the guide tool pointing at the clips webhook URL.
