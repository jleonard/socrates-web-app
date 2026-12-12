import { textToSpeech } from "../elevenlabs/tts";
import { voiceForPlace } from "../elevenlabs/voices.server";
import {
  DEFAULT_LOCALE,
  type SupportedLocale,
  ttsLanguages,
} from "../i18n/config";
import { translateWithLLM } from "../i18n/llmTranslate";
import { saveAudioBuffer } from "../s3/s3";

/**
 * Shared steps for the mp3s made at ingest, one per TTS language
 * (`ttsLanguages`): greetings (greeting.server.ts) and recorded clips
 * (clip.server.ts). Text is written in the venue's content language;
 * every other language gets an LLM translation, then TTS, then S3.
 */

/** The TTS languages, in `ttsLanguages` order. */
export const TTS_LOCALES = Object.keys(ttsLanguages) as SupportedLocale[];

/**
 * The voice for a language at a venue: the venue's own voice (PLACE_VOICES)
 * for English when it has one, else the language's `ttsLanguages` voice.
 */
export function voiceFor(
  locale: SupportedLocale,
  placeId: string | null | undefined,
): string {
  const venueVoice = voiceForPlace(placeId);
  return locale === DEFAULT_LOCALE && venueVoice
    ? venueVoice
    : ttsLanguages[locale].elevenlabsVoiceId;
}

/**
 * `text` in `locale`: as written when that's its language, else an LLM
 * translation. `what` names the text for the translator ("spoken
 * greetings", "a recorded audio story"…). Empty stays empty.
 */
export async function inLocale<T extends string | null>(
  text: T,
  sourceLanguage: string,
  locale: SupportedLocale,
  what: string,
): Promise<T> {
  if (!text || locale === sourceLanguage) return text;
  return (await translateWithLLM(text, locale, what)) as T;
}

/** Voices `text` and uploads the mp3 to `s3Key`. Returns its size in bytes. */
export async function voiceToS3(
  text: string,
  voice: string,
  s3Key: string,
): Promise<number> {
  const audio = await textToSpeech(text, voice);
  await saveAudioBuffer(audio, s3Key);
  return audio.length;
}
