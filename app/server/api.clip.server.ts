import type { ActionFunction, LoaderFunction } from "react-router";
import { appendChatNote } from "./guide/chat.history.server";
import {
  clipIn,
  freshPending,
  getClip,
  getClipState,
  saveClipState,
} from "./guide/clips.server";

/**
 * The client side of recorded clips (docs/plans/recorded-clips.md):
 *
 * GET /api/clip/offer?conversation_id=…  (play_clip)
 *   Takes the offer the guide's last reply made in this conversation and
 *   returns what to play: { offer: { clip_id, kind, title, url,
 *   duration_s, language } }, or { offer: null }.
 *
 * POST /api/clip/played  { conversation_id, clip_id, result, listened_s }
 *   The clip ended. Recorded so the guide uses its text for follow-ups and
 *   never offers it again, and noted in the visitor's chat history.
 *
 * Both only act on a clip the guide offered in that conversation.
 */

const JSON_HEADERS = { "Content-Type": "application/json" };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

export const handleClipOffer: LoaderFunction = async ({ request }) => {
  const conversationId = new URL(request.url).searchParams.get(
    "conversation_id",
  );
  if (!conversationId) return json({ error: "Missing conversation_id" }, 400);

  const state = await getClipState(conversationId);
  const pending = freshPending(state);
  if (!pending) return json({ offer: null });

  // taken: the guide won't also tell it, and a second call gets nothing
  state.pending = null;
  await saveClipState(conversationId, state);

  const clip = await getClip(pending.clip_id);
  const entry =
    clip?.languages[pending.language] ??
    (clip && clip.languages[clip.source_language]);
  if (!clip || !entry) return json({ offer: null });
  return json({
    offer: {
      clip_id: clip.clip_id,
      kind: clip.kind,
      title: entry.title ?? clip.title ?? clip.clip_id,
      url: entry.url,
      duration_s: entry.duration_s,
      language: clip.languages[pending.language]
        ? pending.language
        : clip.source_language,
    },
  });
};

export const handleClipPlayed: ActionFunction = async ({ request }) => {
  if (request.method !== "POST")
    return json({ error: "Method not allowed" }, 405);
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }
  const conversationId =
    typeof body.conversation_id === "string" ? body.conversation_id : null;
  const clipId = typeof body.clip_id === "string" ? body.clip_id : null;
  const result =
    body.result === "finished" || body.result === "stopped"
      ? body.result
      : null;
  if (!conversationId || !clipId || !result) {
    return json({ error: "Expected conversation_id, clip_id, result" }, 400);
  }
  const listenedS = Math.max(0, Math.round(Number(body.listened_s) || 0));

  const state = await getClipState(conversationId);
  if (!state.offered.includes(clipId)) {
    return json({ error: "Clip wasn't offered in this conversation" }, 404);
  }
  const clip = await getClip(clipId);
  const language =
    typeof body.language === "string" ? body.language : clip?.source_language;

  if (!state.played.some((p) => p.clip_id === clipId)) {
    state.played.push({
      clip_id: clipId,
      language: language ?? "en",
      result,
      listened_s: listenedS,
      at: Date.now(),
    });
    await saveClipState(conversationId, state);
  }

  if (clip) {
    const { title } = clipIn(clip, language ?? null);
    const kind = clip.kind === "story" ? "story" : "recording";
    await appendChatNote(
      state.user_id ?? undefined,
      result === "finished"
        ? `(Played the recorded ${kind} "${title}" for the visitor.)`
        : `(Played the recorded ${kind} "${title}"; the visitor stopped it after ${listenedS} seconds.)`,
    ).catch((err) => console.error("[clips] chat note failed", err));
  }
  return json({ ok: true });
};
