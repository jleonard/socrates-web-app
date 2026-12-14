import type { AgentChatMessage } from "~/types";
import { getRedis } from "~/utils/redis.server";
import type { RetrievedChunk } from "./retrieval.server";

/**
 * Keeps a follow-up offer answerable. A suggestion ("Want to know why so
 * much land was exposed?") is written from this turn's SOURCES, but the
 * next turn retrieves afresh, and a short question can miss the very chunk
 * the offer came from: in AMNH QA (Dec 14 2026, turn 5653) the offer came
 * from a long Ross MacPhee interview chunk that the next search didn't even
 * recall, so the guide answered its own suggestion with "That isn't
 * something this hall covers…".
 *
 * So when a reply ends with a suggestion, its chunks are kept here (text
 * included, so no fetch on the next turn), and the next turn's retrieval
 * reranks them with its own candidates (retrieveChunks `carried`): kept if
 * the visitor takes up the offer, gated out if they ask something else.
 * They're used only while that reply is still the last one in the chat
 * history, i.e. on the very next turn.
 *
 * Keyed by user, like the chat history: the agent's conversation_id arg is
 * LLM-filled and unreliable.
 */
const TTL_SECONDS = 60 * 30;

const key = (userId: string) => `guide_offer:${userId}`;

type Stored = { reply: string; chunks: RetrievedChunk[] };

/** Never throws: losing this only loses the carry-over. */
export async function saveOfferSources(
  userId: string | undefined,
  reply: string,
  chunks: RetrievedChunk[],
): Promise<void> {
  if (!userId || !chunks.length) return;
  try {
    const redis = await getRedis();
    const stored: Stored = {
      reply,
      // the chunks as used, minus per-turn scores
      chunks: chunks.map((c) => ({ ...c, rerank: null, pass: null })),
    };
    await redis.set(key(userId), JSON.stringify(stored), { EX: TTL_SECONDS });
  } catch (err) {
    console.error("[guide] saveOfferSources failed", { userId, err });
  }
}

/**
 * The chunks behind the suggestion that ended the last reply, or [] when
 * the last reply isn't the one that made it. Never throws.
 */
export async function loadOfferSources(
  userId: string | undefined,
  history: AgentChatMessage[],
): Promise<RetrievedChunk[]> {
  if (!userId) return [];
  const last = [...history].reverse().find((m) => m.role === "assistant");
  if (!last) return [];
  try {
    const redis = await getRedis();
    const raw = await redis.get(key(userId));
    if (!raw) return [];
    const stored = JSON.parse(raw) as Stored;
    return stored.reply === last.content && Array.isArray(stored.chunks)
      ? stored.chunks
      : [];
  } catch (err) {
    console.error("[guide] loadOfferSources failed", { userId, err });
    return [];
  }
}

