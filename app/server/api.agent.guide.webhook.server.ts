import * as Sentry from "@sentry/react-router";
import type { ActionFunction } from "react-router";
import { handleLegacyWebhook } from "./api.agent.webhook.legacy.server";
import { streamAnswer } from "./guide/answer.server";
import {
  GUIDE_CACHE_MODE,
  lookupGuideCache,
  maybeStoreGuideCache,
} from "./guide/cache.server";
import { prepareClipTurn, recordOffer } from "./guide/clips.server";
import { endsWithQuestion, followUpAllowed } from "./guide/followup.server";
import {
  loadOfferSources,
  saveOfferSources,
} from "./guide/offer.sources.server";
import { saveTurn } from "./guide/save.turn.server";
import { getChatHistory } from "./guide/chat.history.server";
import { chooseAnswerLanguage } from "./guide/visitor.language";
import { getLocationLibraries } from "./guide/library.server";
import { resolveLocation } from "./guide/location.server";
import { buildAnswerPrompt, type AnswerPrompt } from "./guide/prompt.server";
import { GENERAL_PLACE } from "~/utils/places";
import { correctPronunciations } from "./guide/pronunciation.server";
import { retrieveChunks } from "./guide/retrieval.server";
import { buildSearchQuery } from "./guide/search.query.server";
import { getVenueContext } from "./guide/venue.context.server";
import { getContentLanguage } from "./guide/venue.language.server";

/**
 * Places still served by the legacy webhook. Only `mit`, reached through
 * `?agent=legacyMIT`; `wonderway` (the no-venue default) runs on the guide.
 */
const LEGACY_PLACES = new Set(["mit"]);

const TEXT_HEADERS = {
  "Content-Type": "text/plain; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
};

/**
 * `clips`: offer recorded clips (docs/plans/recorded-clips.md). Only the
 * clips webhook (/api/agent/guide/clips/webhook, used by the preview agent)
 * turns it on, while clips are being set up; the end state is this route
 * with clips on for everyone.
 */
export const handleGuideWebhook: ActionFunction = (args) =>
  guideWebhook(args, { clips: false });

export const handleGuideClipsWebhook: ActionFunction = (args) =>
  guideWebhook(args, { clips: true });

async function guideWebhook(
  args: Parameters<ActionFunction>[0],
  opts: { clips: boolean },
) {
  const { request } = args;
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  // The legacy handler reads the body itself, so keep an unread copy.
  const legacyRequest = request.clone();

  try {
    /*
     * 📦 args posted by the ElevenLabs tool.
     * `query` is filled in by the ElevenLabs agent; the rest come from the
     * dynamic variables set in app/routes/app/view.tsx at session start.
     */
    let body;
    try {
      body = await request.json();
    } catch {
      return new Response("Invalid JSON body", { status: 400 });
    }

    const { query, user_id, place, conversation_id } = body ?? {};
    // set by the ElevenLabs agent on each call; null if missing or malformed
    const language = parseLanguage(body?.language);
    // The visitor's message as heard, if the agent's tool sends it. `query`
    // is the agent's own rewrite, which can smooth a mishearing into a
    // different question before the dictionaries below ever see it.
    const visitorWords =
      typeof body?.visitor_words === "string" && body.visitor_words.trim()
        ? body.visitor_words.trim()
        : null;

    // setup logging
    const startMs = Date.now();
    let loggingDetails: Record<string, any> = {
      // links the event_log row to the full agent_history record
      request_id: crypto.randomUUID(),
      user_id,
      conversation_id,
      language,
      query: {
        original: query,
        visitor_words: visitorWords,
      },
      location: {},
      timing: {
        start: new Date(startMs).toISOString(),
      },
    };

    /*
     * 📦 temp route to the legacy webhook for the legacy MIT agent.
     */
    if (LEGACY_PLACES.has(place)) {
      console.log("[guide] using legacy webhook", { conversation_id, place });
      return await handleLegacyWebhook({ ...args, request: legacyRequest });
    }

    const coords = parseCoords(body?.user_lat, body?.user_long);

    loggingDetails.location.coords = coords;

    if (typeof query !== "string" || !query.trim()) {
      return new Response("Missing query", { status: 400 });
    }
    if (typeof place !== "string" || !place.trim()) {
      return new Response("Missing place", { status: 400 });
    }

    console.log("[guide] args", {
      conversation_id,
      query,
      user_id,
      place,
      coords,
    });

    /*
     * 📍 resolve the posted place into its place and exhibition ids
     */
    const locationContext = await timed(
      loggingDetails.timing,
      "location_ms",
      () => resolveLocation(place),
    );
    // shared libraries this place/exhibition subscribes to (libraries.json)
    locationContext.libraryIds = await timed(
      loggingDetails.timing,
      "libraries_ms",
      () => getLocationLibraries(locationContext),
    );
    loggingDetails.location = {
      ...loggingDetails.location,
      ...locationContext,
    };

    /*
     * ✏️ fix speech-to-text mishearings, in the agent's query and in the
     * visitor's own words. Exhibition entries win over place entries when
     * both define the same alias.
     */
    const dictionaryIds = [
      locationContext.exhibitionId,
      locationContext.placeId,
    ];
    const [correctedQuery, correctedWords] = await timed(
      loggingDetails.timing,
      "pronunciation_ms",
      () =>
        Promise.all([
          correctPronunciations(dictionaryIds, query),
          visitorWords
            ? correctPronunciations(dictionaryIds, visitorWords)
            : null,
        ]),
    );
    const visitorQuery = correctedQuery ?? query;
    const heardWords = correctedWords ?? visitorWords;
    loggingDetails.query.corrected = correctedQuery;
    loggingDetails.query.visitor_words_corrected = correctedWords;

    if (correctedQuery || correctedWords) {
      console.log("[guide] pronunciation corrected", {
        conversation_id,
        original: query,
        corrected: correctedQuery,
        visitor_words: visitorWords,
        visitor_words_corrected: correctedWords,
      });
    }

    /*
     * 🌐 the general place has no content: skip the search query, cache and
     * retrieval, and answer from general knowledge (OPEN_SYSTEM_PROMPT).
     * Such answers are never cached, so there is nothing to look up.
     */
    if (place === GENERAL_PLACE) {
      const chatHistory = await timed(loggingDetails.timing, "history_ms", () =>
        getChatHistory(user_id),
      );
      const answerPrompt = buildAnswerPrompt({
        visitorQuery,
        visitorWords: heardWords,
        language,
        history: chatHistory,
        chunks: [],
        venueContext: [],
        location: locationContext,
        followUp: false,
        open: true,
      });
      loggingDetails.answer = { mode: answerPrompt.mode };
      return streamReply({
        answerPrompt,
        startMs,
        loggingDetails,
        turn: {
          userId: user_id,
          conversationId: conversation_id,
          history: chatHistory,
          visitorQuery,
        },
      });
    }

    /*
     * 🔎 build the search query: in the venue's content language, cleaned
     * up for retrieval, with follow-ups resolved from recent history. Used
     * ONLY for retrieval; the answering model gets `visitorQuery`.
     */
    // venue context isn't needed until the answer, but all are Redis reads
    const [chatHistory, venueContext, contentLanguage] = await timed(
      loggingDetails.timing,
      "history_ms",
      () =>
        Promise.all([
          getChatHistory(user_id),
          getVenueContext(locationContext),
          getContentLanguage(locationContext),
        ]),
    );
    loggingDetails.content_language = contentLanguage;
    // the chunks behind a follow-up the last reply suggested, if any; a
    // Redis read, done while the search query is written
    const carriedPromise = loadOfferSources(user_id, chatHistory);
    const searchStartMs = Date.now();
    const {
      searchQuery,
      fallback: searchQueryFallback,
      visitorLanguage,
    } = await buildSearchQuery(
      visitorQuery,
      chatHistory,
      heardWords,
      contentLanguage,
    );
    loggingDetails.query.search = searchQuery;
    loggingDetails.query.search_fallback = searchQueryFallback;
    loggingDetails.timing.search_query_ms = Date.now() - searchStartMs;

    // the agent's `language` arg can be wrong; trust the visitor's own words
    // when they clearly say otherwise (see visitor.language.ts)
    const { language: answerLanguage, overridden: languageOverridden } =
      chooseAnswerLanguage({
        agent: language,
        detected: visitorLanguage,
        words: heardWords ?? visitorQuery,
      });
    loggingDetails.language_detected = visitorLanguage;
    loggingDetails.language_used = answerLanguage;
    if (languageOverridden) {
      console.log("[guide] language overridden", {
        conversation_id,
        agent: language,
        detected: visitorLanguage,
      });
    }

    console.log("[guide] search query", {
      conversation_id,
      visitor: visitorQuery,
      search: searchQuery,
      fallback: searchQueryFallback,
    });

    /*
     * 🌲 retrieval starts now, alongside the cache lookup: the lookup does
     * its own embedding + Redis search, and in shadow mode (or on a miss)
     * waiting for it first only adds latency. On a served hit the retrieval
     * result is simply dropped.
     */
    const retrievalPromise = retrieveChunks({
      searchQuery,
      location: locationContext,
      clips: opts.clips,
      carried: await carriedPromise,
    });
    // a served cache hit returns without awaiting retrieval; don't let its
    // failure become an unhandled rejection (awaiting below still throws)
    retrievalPromise.catch(() => {});

    /*
     * ⚡ cache, keyed on the search query at this location and
     * content version. In shadow mode we only log what would be served.
     */
    const cache =
      GUIDE_CACHE_MODE !== "off" && !searchQueryFallback
        ? await timed(loggingDetails.timing, "cache_ms", () =>
            lookupGuideCache({
              searchQuery,
              location: locationContext,
              language: answerLanguage,
            }),
          )
        : null;
    loggingDetails.cache = {
      mode: GUIDE_CACHE_MODE,
      version: cache?.version ?? null,
      best_question: cache?.best?.question ?? null,
      best_similarity: cache?.best?.similarity ?? null,
      would_hit: Boolean(cache?.hit),
    };

    if (cache?.hit && GUIDE_CACHE_MODE === "serve") {
      const reply = cache.hit.answer;
      loggingDetails.answer = { mode: "cache", reply };
      loggingDetails.timing.total_ms = Date.now() - startMs;

      // Small writes, so wait for them before responding: on Vercel, work
      // left running after the response may never finish.
      await saveTurn({
        userId: user_id,
        conversationId: conversation_id,
        history: chatHistory,
        visitorQuery,
        reply,
        source: "cache",
        responseTimeMs: Date.now() - startMs,
        loggingDetails,
      });
      return new Response(reply, { headers: TEXT_HEADERS });
    }

    /*
     * 🌲 retrieval (started above): "here" scope (this exhibition +
     * place-level content), general + visual-description searches,
     * reranked together.
     */
    const retrieval = await retrievalPromise;
    const chunks = retrieval.chunks;
    // from the end of the search query to retrieval done, i.e. what the
    // cache lookup and retrieval together cost on the critical path
    loggingDetails.timing.retrieval_wall_ms =
      Date.now() - searchStartMs - loggingDetails.timing.search_query_ms;
    loggingDetails.retrieval = {
      filter: retrieval.filter,
      elsewhere_filter: retrieval.elsewhereFilter,
      library_filter: retrieval.libraryFilter,
      counts: retrieval.counts,
      rerank_failed: retrieval.rerankFailed,
      rerank_error: retrieval.rerankError,
      // every candidate's scores, for RERANK_MIN calibration (text omitted)
      candidates: retrieval.candidates.map((c) => ({
        id: c.id,
        object_id: c.metadata.object_id ?? null,
        chunk_type: c.metadata.chunk_type ?? null,
        pool: c.pool,
        searches: c.searches,
        dense: c.dense,
        rerank: c.rerank,
        selected: retrieval.chunks.includes(c),
        pass: c.pass,
        carried: c.carried ?? false,
      })),
    };
    Object.assign(loggingDetails.timing, retrieval.timings);

    console.log("[guide] retrieval", {
      conversation_id,
      counts: retrieval.counts,
      rerank_failed: retrieval.rerankFailed,
      selected: retrieval.chunks.map((c) => ({
        id: c.id,
        object_id: c.metadata.object_id,
        pool: c.pool,
        searches: c.searches,
        rerank: c.rerank,
        pass: c.pass,
      })),
    });

    /*
     * ✏️ build the answer prompt: system rules, SOURCES (venue context +
     * chunks grouped by exhibition / object / background), or the
     * no-sources instruction, then history and the visitor's own words.
     * Follow-up suggestions are allowed on at most one answer in three
     * (see followup.server.ts); the voice agent no longer adds its own.
     */
    const followUp = followUpAllowed(
      chatHistory,
      chunks.length > 0 ? "grounded" : "general",
    );

    /*
     * 🎧 recorded clips (clips webhook only): offer the best matching clip,
     * or use the text of one the visitor heard or just accepted
     */
    const clipTurn = opts.clips
      ? await timed(loggingDetails.timing, "clips_ms", () =>
          prepareClipTurn({
            conversationId: conversation_id,
            candidates: retrieval.clips,
            history: chatHistory,
            language: answerLanguage,
          }),
        )
      : null;
    if (clipTurn) loggingDetails.clips = clipTurn.log;
    const usedClips = Boolean(
      clipTurn && (clipTurn.offer || clipTurn.offered || clipTurn.heard.length),
    );

    const answerPrompt = buildAnswerPrompt({
      visitorQuery,
      visitorWords: heardWords,
      language: answerLanguage,
      history: chatHistory,
      chunks,
      venueContext,
      location: locationContext,
      followUp,
      clips: clipTurn ?? undefined,
    });
    loggingDetails.answer = {
      mode: answerPrompt.mode,
      followup_allowed: followUp,
      venue_context: venueContext.length,
      sections: answerPrompt.sections,
      speakers: answerPrompt.speakers,
    };

    return streamReply({
      answerPrompt,
      startMs,
      loggingDetails,
      turn: {
        userId: user_id,
        conversationId: conversation_id,
        history: chatHistory,
        visitorQuery,
      },
      // the offer must be recorded before the agent can act on it
      beforeClose: async (reply) => {
        // a follow-up suggestion: keep its chunks for the next turn
        if (followUp && !clipTurn?.offer && endsWithQuestion(reply)) {
          await saveOfferSources(user_id, reply, chunks);
        }
        const offer = clipTurn?.offer;
        if (!offer || !conversation_id) return;
        const made = endsWithQuestion(reply);
        loggingDetails.clips.offer_made = made;
        if (!made) return;
        await recordOffer({
          conversationId: conversation_id,
          userId: user_id,
          state: clipTurn.state,
          offer,
        }).catch((err) => console.error("[guide] recording offer failed", err));
      },
      afterSave: (reply) => {
        // A reply ending in a follow-up suggestion isn't cached: served
        // later, it would ask again out of rhythm.
        if (followUp && endsWithQuestion(reply)) {
          console.log("[guide] cache store skipped: follow-up suggestion");
          return;
        }
        // nor one that offers a clip or uses a clip's script: for another
        // visitor that would retell a story before it's offered
        if (usedClips) {
          console.log("[guide] cache store skipped: recorded clip");
          return;
        }

        // Best effort, after the response: the cache decision model takes a
        // second or two. If the function is frozen first, we only lose a
        // cache entry.
        void maybeStoreGuideCache({
          searchQuery,
          language: answerLanguage,
          answer: reply,
          location: locationContext,
          version: cache?.version ?? null,
          mode: answerPrompt.mode === "grounded" ? "grounded" : "general",
          searchQueryFallback,
          rerankFailed: retrieval.rerankFailed,
        }).then((r) => console.log("[guide] cache store", r));
      },
    });
  } catch (err) {
    console.error("agent webhook error:", err);
    Sentry.captureException(err);
    return new Response("Internal server error", { status: 500 });
  }
}

/**
 * 🤖 streams the answer, then saves the turn before closing the stream (on
 * Vercel, work left running after the response ends may never finish; these
 * writes are small). `afterSave` runs once the turn is saved. Errors inside
 * the stream are logged and end the stream; the HTTP status is already 200
 * by then.
 */
function streamReply(opts: {
  answerPrompt: AnswerPrompt;
  startMs: number;
  loggingDetails: Record<string, any>;
  turn: Pick<
    Parameters<typeof saveTurn>[0],
    "userId" | "conversationId" | "history" | "visitorQuery"
  >;
  /** Awaited before the turn is saved and the stream closes. Must not throw. */
  beforeClose?: (reply: string) => Promise<void>;
  afterSave?: (reply: string) => void;
}): Response {
  const { answerPrompt, startMs, loggingDetails } = opts;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let reply = "";
      const answerStartMs = Date.now();
      try {
        for await (const text of streamAnswer(answerPrompt.messages)) {
          loggingDetails.timing.first_token_ms ??= Date.now() - startMs;
          // the answer model's own time to first token
          loggingDetails.timing.answer_ttft_ms ??= Date.now() - answerStartMs;
          reply += text;
          // Response bodies must be bytes, not strings
          controller.enqueue(encoder.encode(text));
        }
        reply = reply.trim();
        loggingDetails.answer.reply = reply;
        loggingDetails.timing.total_ms = Date.now() - startMs;

        await opts.beforeClose?.(reply);
        await saveTurn({
          ...opts.turn,
          reply,
          source: answerPrompt.mode,
          responseTimeMs: loggingDetails.timing.total_ms,
          loggingDetails,
        });
        controller.close();
      } catch (err) {
        console.error("[guide] answer stream failed", err);
        Sentry.captureException(err);
        loggingDetails.answer.error =
          err instanceof Error ? err.message : String(err);
        controller.error(err);
        return;
      }

      opts.afterSave?.(reply);
    },
  });

  return new Response(stream, { headers: TEXT_HEADERS });
}

/**
 * The visitor's language as a two-letter ISO 639-1 code ("en", "es"…), as
 * set by the ElevenLabs agent. Anything else is treated as unknown (null):
 * the answer then follows the language of the question, and the cache is
 * skipped.
 */
function parseLanguage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.trim().toLowerCase();
  return /^[a-z]{2}$/.test(code) ? code : null;
}

/**
 * Runs `fn` and records its duration as `timing[key]` (ms), even if it
 * throws.
 */
async function timed<T>(
  timing: Record<string, unknown>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  try {
    return await fn();
  } finally {
    timing[key] = Date.now() - start;
  }
}

/**
 * The client sends 0,0 when it has no location (view.tsx falls back to 0),
 * and dynamic variables may arrive as strings. Treat both cases as
 * "no coords" rather than a real position.
 */
function parseCoords(
  lat: unknown,
  long: unknown,
): { lat: number; long: number } | null {
  const la = Number(lat);
  const lo = Number(long);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return null;
  if (la === 0 && lo === 0) return null;
  return { lat: la, long: lo };
}
