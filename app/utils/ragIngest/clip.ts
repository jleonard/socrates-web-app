/**
 * Recorded clips (docs/plans/recorded-clips.md): a text file in a `clips/`
 * folder is a script the guide can offer as audio. One file = one clip =
 * one Pinecone chunk (`chunk_type: clip`), plus an mp3 per TTS language and
 * a row in the Supabase `clips` table (clip.server.ts).
 *
 *   places/frick/exhibitions/fragonard-room/clips/du-barry-sent-them-back.md
 *   ---
 *   title: The paintings Madame du Barry sent back
 *   kind: story
 *   teaser: why Madame du Barry sent these paintings back
 *   ---
 *   Imagine being one of the most celebrated painters in Paris...
 *
 * The folder sits at the level the clip is about (venue, room or object) and
 * inherits that folder's metadata.json ids like any other file.
 */

/** Kinds of recording. Only `story` is offered for now. */
export const CLIP_KINDS = ["story", "interview", "answer"] as const;
export type ClipKind = (typeof CLIP_KINDS)[number];

/** Front matter keys a clip file may set on top of the usual source keys. */
export const CLIP_FRONT_MATTER_KEYS = ["kind", "teaser"] as const;

/** Text formats a clip may be written in (front matter needs plain text). */
const CLIP_EXTENSIONS = new Set(["md", "markdown", "txt"]);

/** True for a text file directly inside a `clips/` folder. */
export function isClipPath(path: string | null | undefined): boolean {
  const parts = (path ?? "").toLowerCase().split("/").filter(Boolean);
  if (parts.length < 2 || parts[parts.length - 2] !== "clips") return false;
  const ext = parts[parts.length - 1].split(".").pop() ?? "";
  return CLIP_EXTENSIONS.has(ext);
}

/**
 * The clip's id: its file name without the extension, lowercased, with
 * anything but letters, digits and dashes turned into dashes. Renaming the
 * file makes a new clip.
 */
export function clipIdFromPath(path: string): string {
  const name = path.split("/").pop() ?? "";
  const id = name
    .replace(/\.[^.]+$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!id) throw new Error(`Clip file name gives no clip id: ${path}`);
  return id;
}

/** Validates the front matter `kind`; unset is `story`. */
export function clipKind(value: unknown, path: string): ClipKind {
  if (value == null || value === "") return "story";
  if ((CLIP_KINDS as readonly unknown[]).includes(value)) {
    return value as ClipKind;
  }
  throw new Error(
    `Unknown clip kind "${String(value)}" in ${path} (allowed: ${CLIP_KINDS.join(", ")})`,
  );
}
