/**
 * The Museum of Modern Art collection dataset (CC0):
 * github.com/MuseumofModernArt/collection, Artworks.json and Artists.json,
 * served through Git LFS. MoMA regenerates it from its database every few
 * days; files are cached per week (keyed by its Monday), so a later week
 * picks up gallery changes.
 *
 * - On view = a non-empty OnView ("MoMA, Floor 5, 501"); parseOnView splits
 *   it into floor and gallery ("501", "Sculpture Garden", or "Floor 5" for
 *   works on a floor with no gallery given).
 * - Artists.json gives each constituent's Wikidata id (and ULAN), used for
 *   the artists library.
 * - No images: MoMA licenses its images through Art Resource and Scala.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { USER_AGENT } from "./http";

const BASE = "https://media.githubusercontent.com/media/MuseumofModernArt/collection/main";
const CACHE = join(process.cwd(), ".tmp", "source-cache", "moma");

export type MomaArtwork = {
  Title: string | null;
  Artist: string[] | null;
  ConstituentID: number[] | null;
  ArtistBio: string[] | null;
  Date: string | null;
  Medium: string | null;
  Dimensions: string | null;
  CreditLine: string | null;
  AccessionNumber: string | null;
  Classification: string | null;
  Department: string | null;
  ObjectID: number;
  URL: string | null;
  OnView: string | null;
};

export type MomaArtist = {
  ConstituentID: number;
  DisplayName: string;
  "Wiki QID"?: string | null;
  ULAN?: string | null;
};

/** The Monday of `day`'s week (YYYY-MM-DD): the cache key for the dataset. */
export function momaWeek(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

async function loadFile<T>(name: string, week: string): Promise<T> {
  const dir = join(CACHE, week);
  const path = join(dir, name);
  if (!existsSync(path)) {
    console.log(`[moma] downloading ${name} (cached for the week of ${week})`);
    const res = await fetch(`${BASE}/${name}`, { headers: { "User-Agent": USER_AGENT } });
    if (!res.ok) throw new Error(`MoMA dataset ${name}: HTTP ${res.status}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, Buffer.from(await res.arrayBuffer()));
  }
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export async function loadMomaDataset(week: string) {
  const [artworks, artists] = await Promise.all([
    loadFile<MomaArtwork[]>("Artworks.json", week),
    loadFile<MomaArtist[]>("Artists.json", week),
  ]);
  return { artworks, artists: new Map(artists.map((a) => [a.ConstituentID, a])) };
}

/** "MoMA, Floor 5, 501" → { floor: "5", gallery: "501" }; null when not at MoMA itself. */
export function parseOnView(onView: string | null): { floor: string; gallery: string } | null {
  // the dataset keeps CSV quoting inside the JSON string: "\"MoMA, Floor 6\""
  const text = (onView ?? "").trim().replace(/^"+|"+$/g, "");
  const m = /^MoMA, Floor (\w+)(?:, (.+))?$/.exec(text);
  if (!m) return null;
  return { floor: m[1], gallery: m[2]?.trim() || `Floor ${m[1]}` };
}

/** CC0 catalogue facts as one chunk (no gallery: MoMA rehangs often). */
export function momaSentence(a: MomaArtwork, placeName: string): string {
  const artists = (a.Artist ?? []).map((name, i) => {
    const bio = a.ArtistBio?.[i]?.trim();
    // "French, born Romania. 1876–1957" (older records wrap it in parentheses)
    return bio ? `${name} (${bio.replace(/^\(|\)$/g, "")})` : name;
  });
  const type = a.Classification?.toLowerCase() ?? "work";
  const parts = [
    `${a.Title ?? "Untitled"}${a.Date ? ` (${a.Date})` : ""} is a ${type}${artists.length ? ` by ${artists.join(" and ")}` : ""}.`,
  ];
  if (a.Medium) parts.push(`Medium: ${a.Medium}.`);
  if (a.Dimensions) parts.push(`Dimensions: ${a.Dimensions}.`);
  parts.push(
    `It is in the collection of ${placeName}${a.Department ? ` (department of ${a.Department})` : ""}${a.AccessionNumber ? `, object number ${a.AccessionNumber}` : ""}${a.CreditLine ? `, ${a.CreditLine}` : ""}.`,
  );
  return parts.join(" ");
}
