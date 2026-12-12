import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import OpenAI from "openai";
import { getRedis } from "~/utils/redis.server";
import { deleteObjects, publicUrl } from "../s3/s3";
import type { ClipKind } from "./clip";
import {
  inLocale,
  TTS_LOCALES,
  voiceFor,
  voiceToS3,
} from "./voiced.audio.server";

const openai = new OpenAI({ apiKey: process.env.OPEN_AI_KEY });

/**
 * Audio and registry for recorded clips (clip.ts, docs/plans/recorded-clips.md).
 *
 * For every TTS language: the script as written (content language) or an
 * LLM translation, voiced with the venue's voice (English, when the venue
 * has one in PLACE_VOICES) or the language's `ttsLanguages` voice, uploaded
 * to `clips/<clip_id>-<lang>-<hash>.mp3` and served via CLOUDFRONT_URL. The
 * hash changes with the text, language and voice, so an edited clip gets a
 * new URL (no stale CDN copies) and an unchanged language isn't voiced
 * again. The `clips` row (docs/plans/recorded-clips.sql) records it all.
 *
 * A clip with no `teaser` in its front matter gets one written by an LLM
 * (writeTeaser), stored in the row like a written one. It's rewritten only
 * when the clip's text or title changes.
 */

const S3_FOLDER = "clips";

/**
 * Longest script accepted, in characters (~1000 words, ~6–7 minutes): one
 * ElevenLabs request and one embedding chunk (push-changes' MAX_CHARS).
 */
export const CLIP_MAX_CHARS = 6000;

/** ElevenLabs' default output (mp3_44100_128): bytes → seconds. */
const MP3_BYTES_PER_SECOND = 128_000 / 8;

export type ClipLanguageEntry = {
  title: string | null;
  teaser: string | null;
  text: string;
  url: string;
  s3_key: string;
  duration_s: number;
  voice_id: string;
  hash: string;
};

type ClipRow = {
  clip_id: string;
  dropbox_file_id: string | null;
  dropbox_path: string | null;
  content_hash: string;
  teaser: string | null;
  languages: Record<string, ClipLanguageEntry> | null;
};

/** Redis cache of a clip row the guide reads on the hot path (phase 2). */
export const clipCacheKey = (clipId: string) => `clip:${clipId}`;

const hash = (...parts: string[]) =>
  createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 10);

export type ClipInput = {
  clipId: string;
  kind: ClipKind;
  title: string | null;
  teaser: string | null;
  text: string;
  /** Content language of the script (ISO 639-1). */
  sourceLanguage: string;
  placeId: string | null;
  exhibitionId: string | null;
  objectId: string | null;
  dropboxFileId: string;
  dropboxPath: string;
};

/**
 * Voices the clip in every TTS language that changed and writes its row
 * (`status: ready`). Throws on failure, after recording `status: error`, so
 * push-changes marks the file `error`.
 */
export async function processClip(
  supabase: SupabaseClient,
  clip: ClipInput,
): Promise<{
  generated: string[];
  kept: string[];
  /** As written, or written by the LLM when the file has none. */
  teaser: string | null;
  teaserWritten: boolean;
}> {
  if (clip.text.length > CLIP_MAX_CHARS) {
    throw new Error(
      `Clip ${clip.clipId} is ${clip.text.length} characters (max ${CLIP_MAX_CHARS}): ${clip.dropboxPath}`,
    );
  }

  const { data: existing, error: readError } = await supabase
    .from("clips")
    .select(
      "clip_id, dropbox_file_id, dropbox_path, content_hash, teaser, languages",
    )
    .eq("clip_id", clip.clipId)
    .maybeSingle<ClipRow>();
  if (readError) throw new Error(`clips read failed: ${readError.message}`);
  if (
    existing &&
    existing.dropbox_file_id &&
    existing.dropbox_file_id !== clip.dropboxFileId
  ) {
    throw new Error(
      `Clip id "${clip.clipId}" is already used by ${existing.dropbox_path}; rename ${clip.dropboxPath}`,
    );
  }

  // of the file as written (a missing teaser counts as empty), so an
  // unchanged file reuses the teaser the LLM wrote last time
  const contentHash = hash(
    clip.sourceLanguage,
    clip.title ?? "",
    clip.teaser ?? "",
    clip.text,
  );
  const teaserWritten = !clip.teaser;
  const teaser =
    clip.teaser ??
    (existing?.content_hash === contentHash && existing.teaser
      ? existing.teaser
      : await writeTeaser(clip));
  const base = {
    clip_id: clip.clipId,
    kind: clip.kind,
    place_id: clip.placeId,
    exhibition_id: clip.exhibitionId,
    object_id: clip.objectId,
    source_language: clip.sourceLanguage,
    title: clip.title,
    teaser,
    text: clip.text,
    content_hash: contentHash,
    dropbox_file_id: clip.dropboxFileId,
    dropbox_path: clip.dropboxPath,
    updated_at: new Date().toISOString(),
  };

  const previous = existing?.languages ?? {};
  const generated: string[] = [];
  const kept: string[] = [];

  try {
    const entries = await Promise.all(
      TTS_LOCALES.map(async (locale): Promise<[string, ClipLanguageEntry]> => {
        const voice = voiceFor(locale, clip.placeId);
        const h = hash(contentHash, teaser ?? "", locale, voice);
        const old = previous[locale];
        if (old?.hash === h) {
          kept.push(locale);
          return [locale, old];
        }

        const from = clip.sourceLanguage;
        // Title and teaser are too short to translate alone (Madame du Barry
        // came out as "un favorito real"): the story's opening gives the
        // translator who and what they're about.
        const context = ` (the story, for context only: "${[clip.title, clip.text.slice(0, 600)].filter(Boolean).join(". ")}…")`;
        const [title, teaserIn, text] = await Promise.all([
          inLocale(
            clip.title,
            from,
            locale,
            `the title of a recorded audio story${context}`,
          ),
          inLocale(
            teaser,
            from,
            locale,
            `a short phrase saying what a recorded audio story is about${context}`,
          ),
          inLocale(clip.text, from, locale, "a recorded audio story"),
        ]);

        const s3Key = `${S3_FOLDER}/${clip.clipId}-${locale}-${h}.mp3`;
        const bytes = await voiceToS3(text, voice, s3Key);
        const url = publicUrl(s3Key);
        if (!url) throw new Error("CLOUDFRONT_URL is not set");
        generated.push(locale);
        return [
          locale,
          {
            title,
            teaser: teaserIn,
            text,
            url,
            s3_key: s3Key,
            duration_s: Math.round(bytes / MP3_BYTES_PER_SECOND),
            voice_id: voice,
            hash: h,
          },
        ];
      }),
    );
    const languages = Object.fromEntries(entries);

    const { error } = await supabase.from("clips").upsert({
      ...base,
      languages,
      status: "ready",
      error: null,
    });
    if (error) throw new Error(`clips upsert failed: ${error.message}`);

    // mp3s no language points at any more (edited text, removed language)
    const live = new Set(entries.map(([, e]) => e.s3_key));
    await deleteObjects(
      Object.values(previous)
        .map((e) => e.s3_key)
        .filter((key) => key && !live.has(key)),
    ).catch((err) => console.error("[clip] old mp3 cleanup failed", err));
    await clearClipCache([clip.clipId]);

    return { generated, kept, teaser, teaserWritten };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // keep the languages that were ready, so the guide can't offer a
    // half-made clip but nothing good is thrown away
    await supabase
      .from("clips")
      .upsert({
        ...base,
        languages: previous,
        status: "error",
        error: message,
      })
      .then(({ error }) => {
        if (error) console.error("[clip] recording the error failed", error);
      });
    throw err;
  }
}

/**
 * Removes the clips whose files were deleted (or unpublished by renaming to
 * `_…`): their rows, mp3s and cache. Returns the place/exhibition ids they
 * belonged to. Throws on failure.
 */
export async function deleteClipsByPath(
  supabase: SupabaseClient,
  dropboxPaths: string[],
): Promise<string[]> {
  if (dropboxPaths.length === 0) return [];
  const { data, error } = await supabase
    .from("clips")
    .select("clip_id, place_id, exhibition_id, languages")
    .in("dropbox_path", dropboxPaths);
  if (error) throw new Error(`clips lookup failed: ${error.message}`);
  const rows = (data ?? []) as {
    clip_id: string;
    place_id: string | null;
    exhibition_id: string | null;
    languages: Record<string, ClipLanguageEntry> | null;
  }[];
  if (rows.length === 0) return [];

  const ids = rows.map((r) => r.clip_id);
  const { error: deleteError } = await supabase
    .from("clips")
    .delete()
    .in("clip_id", ids);
  if (deleteError) {
    throw new Error(`clips delete failed: ${deleteError.message}`);
  }
  await deleteObjects(
    rows.flatMap((r) => Object.values(r.languages ?? {}).map((e) => e.s3_key)),
  );
  await clearClipCache(ids);

  return rows
    .flatMap((r) => [r.place_id, r.exhibition_id])
    .filter((id): id is string => !!id);
}

async function clearClipCache(clipIds: string[]) {
  if (clipIds.length === 0) return;
  try {
    const redis = await getRedis();
    await redis.del(clipIds.map(clipCacheKey));
  } catch (err) {
    console.error("[clip] clearing the cache failed", err);
  }
}

/**
 * Writes a teaser for a clip that has none: what the guide's offer says
 * it's about ("There's a two-minute story about <teaser>. Want to hear
 * it?"), in the clip's own language. Throws on failure, like the rest of
 * the clip's processing: the file is retried when it changes.
 */
async function writeTeaser(clip: ClipInput): Promise<string> {
  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    temperature: 0.3,
    messages: [
      {
        role: "system",
        content: [
          "A museum audio guide offers visitors a recorded clip with the sentence:",
          '"There\'s a short recorded story about ___. Would you like to hear it?"',
          "Write what goes in the blank for the clip below: a phrase of 4 to 10 words that makes the visitor curious without giving away the ending.",
          `Write it in the clip's language (ISO 639-1: ${clip.sourceLanguage}).`,
          "Start lowercase unless it starts with a name. No quotes, no final punctuation. Reply with only the phrase.",
        ].join("\n"),
      },
      {
        role: "user",
        content: `Title: ${clip.title ?? "(none)"}\n\n${clip.text}`,
      },
    ],
  });
  const teaser = response.choices[0]?.message?.content
    ?.trim()
    .replace(/^["'“”‘’]+|["'“”‘’.]+$/g, "")
    .trim();
  if (!teaser) throw new Error(`No teaser written for clip ${clip.clipId}`);
  return teaser;
}
