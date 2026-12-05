# Plan: recorded stories inside the voice conversation

Status: draft, Dec 2026. Branch: `feature/cache-audio`.

## Goal

The visit stays a conversation with the voice agent, but when a visitor asks
about something that has a **recorded story**, the guide offers it ("There's a
two-minute story about how it was stolen in 1911. Want to hear it?"). If they
say yes, the app **ends the ElevenLabs session**, plays a pre-generated mp3 in
the venue's voice and the visitor's language, then **starts a new session**
that picks the conversation back up.

Why:

- **Cost.** No ElevenLabs call minutes, no ElevenLabs LLM tokens and no guide
  (OpenAI) calls while a story plays. The mp3 is voiced once per language at
  ingest; playback is only CloudFront bandwidth (~1 MB per minute).
- **Concurrency.** A closed session frees its slot in the plan's concurrent
  call limit, so long stories don't push a busy venue into burst pricing or a
  bigger plan.
- **Quality.** Curated, reviewed stories for the best moments of a visit,
  with a better voice performance than turn-by-turn TTS.

Out of scope for now: recording common Q&A answers (phase 6), playing stories
outside a conversation (story cards on exhibition pages; easy to add later
from the same mp3s).

## How a turn works

```
visitor: "tell me about the Mona Lisa"
  agent  -> guide webhook (query, language, conversation_id, ...)
  guide  -> retrieval finds a `chunk_type: story` chunk for that object
         -> mp3 exists for this turn's language, offer allowed
         -> answer model told: "a recorded story '<title>' (<n> min) exists;
            end with a short offer to play it"
         -> writes pending offer: story_offer:<conversation_id>
              = { story_id, language } (TTL 10 min)
  agent  speaks the answer + offer

visitor: "yes please"
  agent  says a few words ("Here it is.") and calls client tool play_story
         (no arguments, non-blocking)
client   GET /api/story/offer?conversation_id=...
           -> { story_id, title, url, duration_s, language }
         waits for the agent to stop speaking (isSpeaking false, max ~3 s)
         starts the mp3, THEN endSession()          <- ElevenLabs session closed
         story UI: title, progress, stop button     <- no minutes, no slot, mic off
         clip ends / visitor taps stop
         POST /api/story/played (writes chat history + event_log)
         startSession(same agent, same conversation_id, voice,
                      language = offer's language,
                      firstMessage = "Any questions about that story?" in that language)
         sendContextualUpdate("The visitor just listened to the recorded
                               story '<title>' about <object>.")
agent    conversation continues; follow-ups go to the guide as usual
```

Design choices:

- **The agent never handles story ids.** The webhook's reply is spoken
  as-is, so it can't carry hidden data. The webhook records the pending offer
  in Redis per conversation, and the client tool looks it up. `play_story`
  takes no arguments, which also stops the agent from inventing ids.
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
  `sendContextualUpdate` gives it the one fact it needs (a story just
  played). The agent mostly relays questions to the guide, so that's enough.
- **The guide decides when to offer, not the agent**, with the same rules as
  follow-up suggestions (`followup.server.ts`): grounded answers only, and an
  offer counts as a reply ending in a question. Plus: never offer the same
  story twice in a conversation, and never offer one the visitor has already
  played.
- **Fallback:** if the agent sends "yes" to the guide instead of calling the
  tool, the story text is in the sources and history, so the guide simply
  tells it. Worse, but not broken.

### Restart: automatic or on tap

- **Automatic** (default for the pilot): the new session starts as the clip
  ends, so it feels like one conversation. Costs a session per story even
  when the visitor walks on.
- **On tap**: after the clip the screen shows "Ask about it" (or the normal
  main button). Visitors who move on cost nothing, and the tap is the user
  gesture iOS wants for mic + audio. Less seamless.

Build automatic with a flag for on-tap, and decide from the pilot data: how
often visitors speak in a resumed session (`resumed_after_story` sessions with
at least one user turn).

## Phases

### Phase 0: Spike (do first; 1–2 days)

Prove the stop/play/restart mechanics with one hard-coded mp3 before building
anything else. Use a test agent, not the production one.

- Add a non-blocking client tool `play_story` to a test agent in ElevenLabs,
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

### Phase 1: Writing and storing stories

- **Where:** a `stories/` folder anywhere under a place or room in Dropbox
  (`places/frick/rooms/west-gallery/stories/vermeer-officer.md`). Files
  inherit `place_id` / `exhibition_id` from folder metadata like any content.
  `_`-prefixed staging works as usual (`stories/_draft-x.md` is not ingested).
  Unlike room settings files (`greeting.txt`, `card.txt`), stories are both
  embedded and turned into audio.
- **Format:** `.md` with front matter. Uses the existing front-matter parser,
  extended with story keys:
  ```
  ---
  title: The theft of the Mona Lisa
  story_id: mona-lisa-theft      # optional; defaults to the file name
  object_id: obj-mona-lisa       # optional; ties the offer to an object
  ---
  On the morning of 21 August 1911...
  ```
  Written in the venue's content language, like greetings. Written to be
  heard: short sentences, no lists, ~150 words per minute, 1–4 minutes.
- **Ingest** (`api.dropbox.push-changes.ts`): story files are embedded as
  normal content with `chunk_type: story` and `story_id`, so retrieval finds
  them and follow-ups have the facts. Additionally, a new
  `utils/ragIngest/story.server.ts` generates the audio.
- **Audio** (`story.server.ts`, generalised from `processGreeting`):
  - For each TTS language: translate with the LLM if needed, TTS with the
    venue's voice (`voiceForPlace`) or the language's voice (`ttsLanguages`),
    upload to `stories/<story_id>-<lang>-<hash>.mp3` on S3, served via
    `CLOUDFRONT_URL`. The hash in the name avoids stale CDN copies after edits.
  - Fingerprint (text + language + voice) in Redis, so unchanged stories
    aren't regenerated.
  - Long text: split into paragraphs, TTS each with `previous_text` /
    `next_text` for continuity, then concatenate (or one long-form request if
    the length allows).
  - Store `story:<story_id>` in Redis: title per language, object_id,
    place/exhibition, duration per language, mp3 URL per language.
  - Deleting the file deletes the chunks, the Redis record and the S3 files.
  - Bumps the location's `cache_version` (already happens for any content
    change).
- Factor the shared parts (translate → TTS → S3 → fingerprint) out of
  `processGreeting` so greetings and stories use one helper.

### Phase 2: The guide offers stories

In `app/server/api.agent.guide.webhook.server.ts` and `app/server/guide/`:

- New `story.offer.server.ts`:
  - `pickStory(chunks, history, language, conversationId)`: from the
    retrieved chunks, the best-ranked `chunk_type: story` chunk whose story
    has an mp3 in this turn's language and hasn't been offered or played in
    this conversation (`story_offered:<conversation_id>` set in Redis).
  - Only when `followUpAllowed()` is true; an offer replaces a normal
    follow-up suggestion that turn.
  - On offer: write `story_offer:<conversation_id>` (TTL 10 min) with the
    story id and the turn's language, and add the story to
    `story_offered:<conversation_id>`.
- `prompt.server.ts`: a `STORY_OFFER_INSTRUCTION` like
  `FOLLOWUP_INSTRUCTION`, given the title (in the answer language) and length:
  answer the question briefly, then end with a one-sentence offer, without
  retelling the story.
- Should retrieval also pull a story into the pool when the question names its
  object but the story chunk didn't rank? Start without; check in QA.
- Replies with an offer are not cached (same as follow-ups).
- Venue switch: offers only on venues where it's enabled
  (`STORY_OFFER_PLACES` env list), so production venues are unaffected until
  ready.

### Phase 3: Client: stop, play, restart

In `app/routes/app/view.tsx`:

- **`clientTools.play_story`:**
  1. `GET /api/story/offer?conversation_id=…` (new thin route →
     `app/server/story.offer.server.ts`); it returns the pending offer and
     clears it. No offer → return right away and do nothing (the agent
     carries on in the same session).
  2. Wait for `isSpeaking` to go false (max ~3 s), start the mp3, then
     `endSession()`.
- **Story state:** a `storyRef` / store entry (`{ story_id, title, language,
  startedAt }`) that the session handlers check:
  - `onDisconnect` during a story: no "off" sound, no "disconnected" UI,
    log the disconnect with `reason: "story"`.
  - `onConnect` after a story: no "on" sound, `conversation_started` logged
    with `resumed_after_story: <story_id>`.
- **Story UI:** a new `buttonMode`/`circleMode` "story": title, progress,
  stop button. Tapping the main button counts as stop.
- **Restart** when the clip ends or is stopped: the same `startSession`
  arguments as the original start (agent, dynamic variables with the same
  `conversation_id`, voice override), with `language` = the offer's language
  and `firstMessage` = a short "Any questions about that story?" in that
  language (from `locales/<lng>`, or have the offer route return it). Then
  `sendContextualUpdate` with the story title and how much was heard.
- Factor the current `startSession` call into one function used by both the
  first start and the restart.
- **Failure handling:** if the restart fails (no concurrency slot, network,
  iOS refusing the mic), show the normal disconnected state with the main
  button, so one tap reconnects. Log `story_resume_failed`.
- If the visitor leaves the page during a story, stop the audio; nothing to
  end on the ElevenLabs side.
- **Agent system prompt** (ElevenLabs dashboard, each agent that uses the
  guide): "When your last reply offered a recorded story and the visitor
  accepts, say a short phrase like 'Here it is' and call `play_story`. Don't
  describe the story yourself." Register the tool on every agent in
  `agents.server.ts` that gets the feature.

### Phase 4: Logging

- Guide turn `details`: `story_offered: { story_id, language }` or
  `story_skipped_reason` (no mp3 in language, already offered, follow-up gap).
- `POST /api/story/played` (client, when the clip ends or is stopped):
  - `event_log` event `story_played`: `story_id`, `language`, `result`
    (finished / stopped / error), `listened_s`, `duration_s`,
    `conversation_id`.
  - Chat history (`chat:<user_id>`): an assistant entry like "[Played the
    recorded story '<title>']" so the guide's follow-up rules and question
    resolution see it.
- Client steps: `story_started`, `story_resume_connect_ms` (clip end → agent
  connected), `story_resume_failed`.
- For the restart decision: count resumed sessions with at least one user
  turn.

### Phase 5: QA and rollout

- Write 3–5 stories for one venue in staging (`_` folders), publish to one
  test venue, enable offers there only.
- Check: offer rate (not every turn), accept rate, finish rate, resume
  success rate and reconnect time, follow-up questions answered correctly,
  Spanish end to end, iOS + Android + desktop.
- Compare ElevenLabs minutes per visit for that venue before and after.
- Then enable for that venue on production, then others.

### Phase 6 (later)

- **Languages beyond `ttsLanguages`:** generate a story's mp3 the first time a
  visitor in a new language accepts it (a few seconds' wait), then keep it.
  Requires a voice per language.
- **Recorded answers to common questions:** use the guide cache's hit counts
  to pick the most-asked questions per venue, review those answers, record
  them, and play them the same way.
- **Stories outside the conversation:** list a room's stories on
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

1. Who writes the stories: the team by hand, or an LLM draft from the
   venue's content, reviewed before publishing?
2. Maximum length (1–4 minutes proposed).
3. Which venue to pilot on.
4. Should a story be offered only in an exhibition (room) context, or also at
   the place level?
5. Languages for phase 1: just `en` and `es`, or add voices for more now?
6. Restart after a story: automatic (proposed for the pilot) or on tap.

## Open questions for ElevenLabs support

- Is there a minimum charge per conversation (e.g. rounded up to a minute)?
- (Only if we revisit the alternative) Are silent periods during a pending
  client tool call billed at the silence rate, and do they count toward the
  concurrency limit?

## Files touched (expected)

- New: `app/utils/ragIngest/story.server.ts`,
  `app/server/guide/story.offer.server.ts`, `app/server/story.offer.server.ts`,
  `app/routes/api.story.offer.ts`, `app/routes/api.story.played.ts`
- Changed: `app/utils/ragIngest/greeting.server.ts` (shared TTS helper),
  front-matter parser (story keys), `app/routes/api.dropbox.push-changes.ts`,
  `app/server/api.agent.guide.webhook.server.ts`,
  `app/server/guide/prompt.server.ts`, `app/server/guide/followup.server.ts`
  (offer counts as a question), `app/routes/app/view.tsx`, locale files
  (resume line), `CLAUDE.md`
- ElevenLabs: non-blocking `play_story` client tool + prompt line on each
  agent.
