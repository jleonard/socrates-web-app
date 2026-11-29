import { resolveLocation } from "~/server/guide/location.server";

/**
 * Optional per-venue voice overrides, keyed by place_id (rooms inherit their
 * place's voice). A venue listed here gets this voice for:
 *   - the live agent (`overrides.tts.voiceId` on startSession; only for
 *     agents in VOICE_OVERRIDE_AGENTS, see agents.server.ts)
 *   - its English greeting mp3 (greeting.server.ts); other locales keep
 *     their ttsLanguages voice
 * Venues not listed keep the agent's own voices and the default greeting
 * voices.
 */
const PLACE_VOICES: Record<string, string> = {
  "koko-london": "u2wkVgwUc370otuP3Znh", // British English
};

/** The voice override for a place id, if it has one. */
export function voiceForPlace(
  placeId: string | null | undefined,
): string | undefined {
  return placeId ? PLACE_VOICES[placeId] : undefined;
}

/**
 * Same lookup from the raw `place` the app has (an exhibition or a place
 * id), for the /app loader. Never throws: a lookup error means no override.
 */
export async function getPlaceVoice(
  place: string | null | undefined,
): Promise<string | undefined> {
  if (!place) return undefined;
  if (PLACE_VOICES[place]) return PLACE_VOICES[place];
  try {
    const { placeId } = await resolveLocation(place);
    return voiceForPlace(placeId);
  } catch (err) {
    console.error("[voices] resolving the place voice failed", { place, err });
    return undefined;
  }
}
