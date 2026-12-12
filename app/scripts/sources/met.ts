/**
 * The Metropolitan Museum of Art collection API (Open Access: object data
 * is CC0; images of public-domain works are CC0).
 *
 * - Objects are listed per department with /v1/objects?departmentIds=…
 *   (the v1.1 search ignores departmentId when q=*, so it can't enumerate a
 *   department), then fetched one by one at about 1 request/s (bursts get
 *   blocked). Records are cached per week (keyed by its Monday, see
 *   metWeek), so re-runs that week are free and a later week picks up
 *   gallery moves.
 * - On view = a non-empty GalleryNumber (the record has no isOnView field).
 * - Images: the Met serves "original" (often 4000px, ~5 MB) and "web-large"
 *   (~600px). Originals are downscaled to IMAGE_MAX px with macOS `sips`
 *   and only the downscaled file is cached; elsewhere web-large is used.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { politeGetBinary, politeJson } from "./http";

const API = "https://collectionapi.metmuseum.org/public/collection/v1";
export const IMAGE_MAX = 1280;
const IMAGE_CACHE = join(process.cwd(), ".tmp", "source-cache", "met-images");

export type MetConstituent = {
  constituentID: number;
  role: string;
  name: string;
  constituentWikidata_URL?: string;
};

export type MetObject = {
  objectID: number;
  isHighlight: boolean;
  accessionNumber: string;
  isPublicDomain: boolean;
  primaryImage: string;
  additionalImages: string[];
  constituents: MetConstituent[] | null;
  department: string;
  objectName: string;
  title: string;
  culture: string;
  period: string;
  artistPrefix: string;
  artistDisplayName: string;
  artistDisplayBio: string;
  objectDate: string;
  medium: string;
  dimensions: string;
  creditLine: string;
  geographyType: string;
  city: string;
  state: string;
  country: string;
  region: string;
  classification: string;
  objectURL: string;
  objectWikidata_URL: string;
  tags: { term: string }[] | null;
  GalleryNumber: string;
};

/** Every object id in these departments (on view or not). */
export async function listDepartmentObjects(departmentIds: number[], week: string): Promise<number[]> {
  const res = await politeJson<{ total: number; objectIDs: number[] | null }>(
    `${API}/objects?departmentIds=${departmentIds.join("|")}`,
    { cacheKey: `met:objects:${departmentIds.join("|")}:${week}` },
  );
  return res.objectIDs ?? [];
}

/** The Monday (YYYY-MM-DD, UTC) of the week containing `day`: the Met cache period. */
export function metWeek(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

/** One object record, or null when the Met no longer has it (404). */
export async function fetchMetObject(id: number, week: string): Promise<MetObject | null> {
  try {
    return await politeJson<MetObject>(`${API}/objects/${id}`, { cacheKey: `met:object:${id}:${week}` });
  } catch (err) {
    if (/HTTP 404/.test(String(err))) return null;
    throw err;
  }
}

/** "019" and "19" are the same gallery. */
export const normalizeGallery = (g: string) => g.trim().replace(/^0+(?=\d)/, "");

/** Wikidata id from the record's objectWikidata_URL, or null. */
export const metWikidataId = (url?: string) => (url ? /Q\d+$/.exec(url)?.[0] ?? null : null);

/** Primary image first, then additional views, up to `max`. Public-domain works only. */
export function metImageUrls(o: MetObject, max: number): string[] {
  if (!o.isPublicDomain || !o.primaryImage) return [];
  return [o.primaryImage, ...(o.additionalImages ?? [])].filter(Boolean).slice(0, max);
}

const canResize = () => {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync("which", ["sips"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
let resizeOk: boolean | null = null;

/**
 * A JPEG of the image at most IMAGE_MAX px on its long side. Cached under
 * .tmp/source-cache/met-images/ (only the small file is kept).
 */
export async function downloadMetImage(originalUrl: string): Promise<Buffer> {
  const file = join(IMAGE_CACHE, `${createHash("sha1").update(originalUrl).digest("hex")}.jpg`);
  if (existsSync(file)) return readFileSync(file);
  mkdirSync(IMAGE_CACHE, { recursive: true });
  resizeOk ??= canResize();
  if (!resizeOk) {
    const bytes = await politeGetBinary(originalUrl.replace("/original/", "/web-large/"), { cache: false });
    writeFileSync(file, bytes);
    return bytes;
  }
  const tmp = `${file}.orig`;
  writeFileSync(tmp, await politeGetBinary(originalUrl, { cache: false }));
  try {
    execFileSync("sips", ["-s", "format", "jpeg", "-Z", String(IMAGE_MAX), tmp, "--out", file], { stdio: "ignore" });
  } finally {
    rmSync(tmp, { force: true });
  }
  return readFileSync(file);
}

/** Who made it, as the Met credits it ("Workshop of Robert Campin"). */
export function metMaker(o: MetObject): string | null {
  if (!o.artistDisplayName) return null;
  return [o.artistPrefix, o.artistDisplayName].filter(Boolean).join(" ");
}

/** Where it was made: "Tournai, South Netherlands". */
export function metPlace(o: MetObject): string | null {
  const parts = [o.city, o.state, o.region, o.country].map((s) => s?.trim()).filter(Boolean);
  return parts.length ? [...new Set(parts)].join(", ") : null;
}

/** CC0 facts about an object, as one chunk. */
export function metSentence(o: MetObject, placeName: string): string {
  const what = o.objectName ? o.objectName.toLowerCase() : "work";
  const maker = metMaker(o);
  const by = maker ? ` by ${maker}${o.artistDisplayBio ? ` (${o.artistDisplayBio})` : ""}` : "";
  const where = metPlace(o);
  const made = where ? `, ${(o.geographyType || "made in").toLowerCase()} ${where}` : "";
  const when = o.objectDate ? `, dated ${o.objectDate}` : "";
  const parts = [`${o.title || o.objectName} is a ${what}${by}${made}${when}.`];
  if (o.culture) parts.push(`Culture: ${o.culture}.`);
  if (o.period) parts.push(`Period: ${o.period}.`);
  if (o.medium) parts.push(`Medium: ${o.medium}.`);
  if (o.dimensions) parts.push(`Dimensions: ${o.dimensions.replace(/\s*\r?\n\s*/g, "; ")}.`);
  const tags = (o.tags ?? []).map((t) => t.term).filter(Boolean);
  if (tags.length) parts.push(`Subjects (Met keywords): ${tags.join(", ")}.`);
  parts.push(
    `It is in ${placeName}${o.GalleryNumber ? `, gallery ${normalizeGallery(o.GalleryNumber)}` : ""}` +
      `${o.accessionNumber ? `, accession number ${o.accessionNumber}` : ""}.`,
  );
  if (o.creditLine) parts.push(`Credit line: ${o.creditLine}.`);
  if (o.isHighlight) parts.push("The Met lists it as a highlight of its collection.");
  return parts.join(" ").replace(/\.\./g, ".");
}
