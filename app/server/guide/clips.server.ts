import type { AgentChatMessage } from "~/types";
import { getRedis } from "~/utils/redis.server";
import {
  clipCacheKey,
  type ClipLanguageEntry,
} from "~/utils/ragIngest/clip.server";
import { getSupabaseServiceRoleClient } from "~/utils/supabase.server";
import { followUpAllowed } from "./followup.server";
import type { RetrievedChunk } from "./retrieval.server";

/**
 * Recorded clips in the guide (docs/plans/recorded-clips.md, phase 2). Only
 * the clips webhook (`{ clips: true }`) uses this; the split is temporary.
 *
 * Per conversation, in Redis (`clip_state:<conversation_id>`):
 * - offered: clips already offered (never offered twice)
 * - played: clips the visitor heard (their text becomes a source when the
 *   question matches them again)
 * - pending: the offer the last reply made, for the client's `play_clip`
 *   (GET /api/clip/offer takes it) or, if the agent sent the visitor's "yes"
 *   to the guide instead, for the guide to tell the story itself
 *
 * The agent never sees a clip id: the offer lives here, keyed by our own
 * conversation_id, which the resumed session keeps.
 */

const STATE_TTL_SECONDS = 6 * 60 * 60;

/**
 * A clip matching at least this well (rerank score) is offered even when
 * one of the last two replies ended with a question: the visitor asked
 * about the clip's own subject (du Barry questions score 0.88–1.0; "what's
 * in this room?" 0.71). The rhythm rule is per visitor, across
 * conversations, so without this an offer or follow-up from an earlier
 * session blocks the clip. Override with the CLIP_STRONG env var.
 */
const CLIP_STRONG = Number(process.env.CLIP_STRONG ?? 0.8);

/** How long an offer can be taken up. */
const PENDING_MS = 10 * 60 * 1000;

/** Clip rows cached for the hot path; ingest clears the key on change. */
const CLIP_CACHE_SECONDS = 60 * 60;

export type PendingOffer = { clip_id: string; language: string; at: number };

export type PlayedClip = {
  clip_id: string;
  language: string;
  result: "finished" | "stopped";
  listened_s: number;
  at: number;
};

export type ClipState = {
  /** Whose conversation it is, from the offering turn. */
  user_id: string | null;
  offered: string[];
  played: PlayedClip[];
  pending: PendingOffer | null;
};

const stateKey = (conversationId: string) => `clip_state:${conversationId}`;

const emptyState = (): ClipState => ({
  user_id: null,
  offered: [],
  played: [],
  pending: null,
});

/** Never throws: an unreadable state is an empty one. */
export async function getClipState(conversationId: string): Promise<ClipState> {
  try {
    const raw = await (await getRedis()).get(stateKey(conversationId));
    return raw ? { ...emptyState(), ...JSON.parse(raw) } : emptyState();
  } catch (err) {
    console.error("[clips] reading state failed", { conversationId, err });
    return emptyState();
  }
}

export async function saveClipState(
  conversationId: string,
  state: ClipState,
): Promise<void> {
  await (
    await getRedis()
  ).set(stateKey(conversationId), JSON.stringify(state), {
    EX: STATE_TTL_SECONDS,
  });
}

/** The pending offer, if it's still fresh. */
export function freshPending(state: ClipState): PendingOffer | null {
  const p = state.pending;
  return p && Date.now() - p.at < PENDING_MS ? p : null;
}

export type ClipRecord = {
  clip_id: string;
  kind: string;
  status: string;
  title: string | null;
  teaser: string | null;
  text: string;
  source_language: string;
  languages: Record<string, ClipLanguageEntry>;
};

/** A clip's registry row (Redis cache, then Supabase); null if missing. */
export async function getClip(clipId: string): Promise<ClipRecord | null> {
  try {
    const redis = await getRedis();
    const cached = await redis.get(clipCacheKey(clipId));
    if (cached) return JSON.parse(cached);

    const { supabase } = getSupabaseServiceRoleClient();
    const { data, error } = await supabase
      .from("clips")
      .select(
        "clip_id, kind, status, title, teaser, text, source_language, languages",
      )
      .eq("clip_id", clipId)
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    const clip = data as unknown as ClipRecord;
    await redis.set(clipCacheKey(clipId), JSON.stringify(clip), {
      EX: CLIP_CACHE_SECONDS,
    });
    return clip;
  } catch (err) {
    console.error("[clips] reading clip failed", { clipId, err });
    return null;
  }
}

/** The clip's title, teaser and text in `language`, else as written. */
export function clipIn(clip: ClipRecord, language: string | null) {
  const entry = language ? clip.languages[language] : undefined;
  return {
    title: entry?.title ?? clip.title ?? clip.clip_id,
    teaser: entry?.teaser ?? clip.teaser ?? null,
    text: entry?.text ?? clip.text,
  };
}

/** A clip's text as a source for the answer. */
export type ClipSource = { clip_id: string; title: string; text: string };

/** The clip the answer should offer. */
export type ClipOffer = {
  clip_id: string;
  kind: string;
  /** In the answer's language. */
  title: string;
  teaser: string;
  minutes: number;
  language: string;
  /** Offered despite a recent question, on a CLIP_STRONG match. */
  strong?: boolean;
};

export type ClipTurn = {
  state: ClipState;
  /** Matching clips the visitor has heard: their text is a source. */
  heard: ClipSource[];
  /** Last reply's offer, still pending: told by the guide if accepted. */
  offered: ClipSource | null;
  offer: ClipOffer | null;
  /** For details.clips. */
  log: Record<string, unknown>;
};

/**
 * Works out what this turn does with clips:
 * - an offer pending from the last reply comes back as `offered` (the agent
 *   sent the visitor's answer here instead of calling play_clip, so the
 *   guide tells it if they said yes) and is cleared;
 * - matching clips the visitor already heard come back as `heard`;
 * - otherwise the best matching clip not offered or played yet is offered,
 *   if it has audio in the answer language and neither of the last two
 *   replies ended with a question, or it matches at CLIP_STRONG or above (a
 *   matching clip counts as venue content, so this holds even when
 *   retrieval found nothing else).
 */
export async function prepareClipTurn(opts: {
  conversationId: string | undefined;
  candidates: RetrievedChunk[];
  history: AgentChatMessage[];
  language: string | null;
}): Promise<ClipTurn | null> {
  const { conversationId, language } = opts;
  if (!conversationId) return null;

  const state = await getClipState(conversationId);
  const candidates = opts.candidates.map((c) => ({
    clip_id: String(c.metadata.clip_id ?? ""),
    rerank: c.rerank,
    dense: c.dense,
  }));
  const log: Record<string, unknown> = { candidates };

  const pending = freshPending(state);
  let offered: ClipSource | null = null;
  if (pending) {
    const clip = await getClip(pending.clip_id);
    if (clip) {
      offered = { clip_id: clip.clip_id, ...clipIn(clip, pending.language) };
    }
    state.pending = null;
    await saveClipState(conversationId, state).catch((err) =>
      console.error("[clips] clearing pending failed", err),
    );
    log.pending = pending.clip_id;
  }

  const playedIds = new Set(state.played.map((p) => p.clip_id));
  const heard: ClipSource[] = [];
  for (const { clip_id } of candidates) {
    if (!playedIds.has(clip_id)) continue;
    const clip = await getClip(clip_id);
    if (clip) heard.push({ clip_id, ...clipIn(clip, language) });
  }
  log.heard = heard.map((h) => h.clip_id);

  const offer = await pickOffer({
    state,
    candidates,
    history: opts.history,
    language,
    pending: Boolean(pending),
  });
  log.offer = offer.offer
    ? {
        clip_id: offer.offer.clip_id,
        language: offer.offer.language,
        ...(offer.offer.strong && { strong: true }),
      }
    : null;
  log.skipped = offer.skipped;

  return { state, heard, offered, offer: offer.offer, log };
}

async function pickOffer(opts: {
  state: ClipState;
  candidates: { clip_id: string; rerank: number | null | undefined }[];
  history: AgentChatMessage[];
  language: string | null;
  pending: boolean;
}): Promise<{ offer: ClipOffer | null; skipped: string | null }> {
  const { state, language } = opts;
  if (opts.candidates.length === 0) return { offer: null, skipped: null };
  // the visitor is answering the last offer
  if (opts.pending) return { offer: null, skipped: "offer pending" };
  if (!language) return { offer: null, skipped: "no language" };
  // same rhythm as follow-up suggestions, minus the grounded condition,
  // unless the clip matches strongly (no rerank score = fallback: not strong)
  const rhythmOk = followUpAllowed(opts.history, "grounded");
  const strong = (c: { rerank: number | null | undefined }) =>
    typeof c.rerank === "number" && c.rerank >= CLIP_STRONG;
  if (!rhythmOk && !opts.candidates.some(strong)) {
    return { offer: null, skipped: "recent question" };
  }

  const seen = new Set([
    ...state.offered,
    ...state.played.map((p) => p.clip_id),
  ]);
  const reasons: string[] = [];
  for (const candidate of opts.candidates) {
    const clipId = candidate.clip_id;
    if (!rhythmOk && !strong(candidate)) {
      reasons.push(`${clipId}: recent question`);
      continue;
    }
    if (seen.has(clipId)) {
      reasons.push(`${clipId}: already offered`);
      continue;
    }
    const clip = await getClip(clipId);
    if (!clip || clip.status !== "ready") {
      reasons.push(`${clipId}: not ready`);
      continue;
    }
    const entry = clip.languages[language];
    if (!entry) {
      reasons.push(`${clipId}: no ${language} audio`);
      continue;
    }
    const text = clipIn(clip, language);
    return {
      offer: {
        clip_id: clipId,
        kind: clip.kind,
        title: text.title,
        teaser: text.teaser ?? text.title,
        minutes: Math.max(1, Math.round(entry.duration_s / 60)),
        language,
        ...(!rhythmOk && { strong: true }),
      },
      skipped: null,
    };
  }
  return { offer: null, skipped: reasons.join("; ") };
}

/**
 * Records the offer the reply made: pending for play_clip, and offered so
 * it isn't made again. Call before the reply's stream closes.
 */
export async function recordOffer(opts: {
  conversationId: string;
  userId: string | undefined;
  state: ClipState;
  offer: ClipOffer;
}): Promise<void> {
  const { state, offer } = opts;
  state.user_id = opts.userId ?? state.user_id;
  state.pending = {
    clip_id: offer.clip_id,
    language: offer.language,
    at: Date.now(),
  };
  if (!state.offered.includes(offer.clip_id)) state.offered.push(offer.clip_id);
  await saveClipState(opts.conversationId, state);
}
