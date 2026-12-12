import { getRedis } from "~/utils/redis.server";
import { voiceForPlace } from "../elevenlabs/voices.server";
import { DEFAULT_LOCALE } from "../i18n/config";
import {
  inLocale,
  TTS_LOCALES,
  voiceFor,
  voiceToS3,
} from "./voiced.audio.server";

const S3_FOLDER = "greetings";

/**
 * Generates the greeting mp3 for every TTS language
 * (`greetings/<entity_id>-<locale>.mp3`).
 *
 * The greeting is written in `sourceLanguage` (the place's content
 * language, ISO 639-1; English when unset): that locale's mp3 uses the text
 * as written, every other locale gets an LLM translation of it. A source
 * language with no TTS locale (e.g. "fr") is translated into all of them.
 *
 * `placeId` is the venue the entity belongs to (the entity itself for a
 * place): a venue with a voice in PLACE_VOICES gets that voice for its
 * English mp3; other locales keep their ttsLanguages voice.
 */
export async function processGreeting(
  greeting: string,
  entity_id: string,
  sourceLanguage: string = DEFAULT_LOCALE,
  placeId?: string | null,
) {
  const redis = await getRedis();
  const redisKey = `greeting:${entity_id}`;
  const venueVoice = voiceForPlace(placeId);
  // English keeps the bare text, so greetings stored before languages were
  // tracked don't all regenerate; other languages are prefixed, so changing
  // a place's language (with the same text) regenerates its audio. A venue
  // voice is appended only when set, for the same reason: adding or
  // changing it regenerates that venue's audio and no one else's.
  const fingerprint =
    (sourceLanguage === DEFAULT_LOCALE
      ? greeting
      : `${sourceLanguage}:${greeting}`) +
    (venueVoice ? `|voice:${venueVoice}` : "");

  console.log(
    `[processGreeting] Starting for entity ${entity_id} (${sourceLanguage})`,
  );

  try {
    let existingGreeting: string | null;

    try {
      existingGreeting = await redis.get(redisKey);
    } catch (error) {
      throw new Error(
        `Failed to check existing greeting in Redis for entity ${entity_id}`,
        { cause: error },
      );
    }

    if (existingGreeting === fingerprint) {
      return {
        changed: false,
        key: redisKey,
      };
    }

    await Promise.all(
      TTS_LOCALES.map(async (locale) => {
        const text = await inLocale(
          greeting,
          sourceLanguage,
          locale,
          "spoken greetings",
        );
        await voiceToS3(
          text,
          voiceFor(locale, placeId),
          `${S3_FOLDER}/${entity_id}-${locale}.mp3`,
        );
      }),
    );

    // save the new greeting text in redis so we don't reprocess every time
    // strapi changes
    try {
      await redis.set(redisKey, fingerprint);
    } catch (error) {
      throw new Error(
        `Failed to update greeting in Redis for entity ${entity_id}`,
        { cause: error },
      );
    }

    return {
      changed: true,
      key: redisKey,
    };
  } catch (error) {
    throw error;
  }
}
