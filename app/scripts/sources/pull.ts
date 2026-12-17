/**
 * pull.ts — stages a venue's open content for review
 * --------------------------------------------------
 * Reads manifests/<venue>/manifest.json (rooms, libraries, decisions) and
 * manifests/<venue>/pull.json (which articles and items feed what), fetches
 * the sources politely (http.ts: one request at a time per host, backoff on
 * 429/503/maxlag, on-disk cache), and writes a Dropbox-shaped tree under
 * .tmp/staging/:
 *
 *   wonderway rag/places/_<venue>/        place + rooms + venue content
 *   wonderway rag/places/_<venue>/<room folder>/<object>/   placed objects
 *   wonderway rag/places/_<venue>/objects/<object>/         on view, not in a room
 *   wonderway rag/places/_<venue>/_unassigned-objects/      objects without a room
 *
 * Room settings come from manifests/<venue>/strapi-copy.json (optional):
 * each room folder gets prompt.md, card.txt (the blurb), card.<ext> (a copy
 * of the chosen object's image), card-credit.txt (its credit and source link)
 * and, when pull.json sets
 * room_greetings, greeting.txt. The ingest applies them (utils/ragIngest/
 * room.ts) instead of embedding them.
 *
 * Room placement comes from manifests/<venue>/placements.json (optional):
 * { objects: { "<object_id>": { exhibition_id: "<id>" | "place", … } } }.
 *
 * Objects come from Wikidata (pull.json wikidata_collection or
 * wikidata_located_in) or, for Met venues, from the Met collection API
 * (pull.json "met": { department_ids, … }; see met.ts). In Met mode each
 * object's GalleryNumber places it in the room whose manifest entry lists
 * that gallery in met_galleries (placements.json still wins), its facts go
 * in met.md (CC0) and up to images_per_object Met CC0 photos go in vision/.
 * Or, for a loan exhibition, from a hand-made checklist (pull.json
 * "checklist": { file, source_publisher, license }): each entry's catalogue
 * facts go in catalogue.md. Archive items and library books can take an
 * "excerpt": { from, to } to keep one essay out of a magazine issue.
 *   wonderway rag/_library/<topic>/       shared libraries
 *   wonderway rag/_library/artists/<artist>/   one folder per artist (additive:
 *                                         other venues' artists are kept)
 *
 * Every folder starts with "_", so nothing is ingested until it's renamed
 * in Dropbox. Upload with upload.ts. Re-running is cheap: unchanged
 * Wikipedia revisions and archive items come from the cache.
 *
 * Usage:
 *   npx tsx app/scripts/sources/pull.ts frick
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chunkParagraphs, fetchArchiveText } from "./archive";
import { type CommonsImage, downloadImage, fetchCommonsInfo } from "./commons";
import { politeJson, stats, USER_AGENT } from "./http";
import {
  downloadMetImage,
  fetchMetObject,
  listDepartmentObjects,
  type MetObject,
  metImageUrls,
  metWeek,
  metMaker,
  metSentence,
  metWikidataId,
  normalizeGallery,
} from "./met";
import { loadMomaDataset, type MomaArtwork, momaSentence, momaWeek, parseOnView } from "./moma";
import { type Article, fetchArticle, resolveArticles } from "./wikipedia";

const venue = process.argv[2];
if (!venue) {
  console.error("usage: npx tsx app/scripts/sources/pull.ts <venue>");
  process.exit(1);
}

const MANIFEST_DIR = join(process.cwd(), "manifests", venue);
const STAGE = join(process.cwd(), ".tmp", "staging");
const ROOT = "wonderway rag";
const PLACE_DIR = `${ROOT}/places/_${venue}`;
const LIBRARY_DIR = `${ROOT}/_library`;
const TODAY = new Date().toISOString().slice(0, 10);
/** Chunks per file: keeps each file's embedding call small and fast. */
const CHUNKS_PER_FILE = 20;

type Manifest = {
  place: { name: string; place_id: string };
  place_libraries?: string[];
  exhibitions: {
    id: string;
    name: string;
    room?: number | null;
    floor?: string;
    /** outdoor venues: an area instead of a floor, and coordinates */
    area?: string;
    lat?: number | null;
    lng?: number | null;
    /** the site's own Wikidata item: excluded from objects, its image goes in the room */
    wikidata?: string | null;
    /** Met venues: the Met gallery numbers in this room ("019", "17"…). */
    met_galleries?: string[];
    /** MoMA venues: the galleries in this room ("500-523", "Floor 5", "Sculpture Garden"). */
    moma_galleries?: string[];
    /** "strapi": the room is a Strapi exhibition, so no room settings files are written. */
    owner?: string;
    folder: string;
    libraries: string[];
  }[];
  libraries: { id: string; name: string; covers: string }[];
  sources: { id: string; decision: string | null }[];
};
/**
 * Part of an archive item: from the first occurrence of `from` (in the
 * cleaned OCR text) up to, not including, the next `to` after it. For one
 * essay in a magazine issue.
 */
type Excerpt = { from: string; to?: string };

type ChecklistEntry = {
  /** Object id without the venue prefix, e.g. the museum's own work id. */
  id: string;
  title: string;
  /** As the museum writes it: "1910-12", "version I, 1913 (after a marble of 1912)". */
  date?: string;
  artist: string;
  artist_wikidata?: string;
  /** Short type for metadata: sculpture, photograph, drawing, film… */
  type?: string;
  medium?: string;
  dimensions?: string;
  credit?: string;
  accession?: string;
  /** A loan (not the venue's own); owner names the lender when known. */
  loan?: boolean;
  owner?: string;
  url?: string;
  wikidata?: string;
  enwiki?: string;
  /** Anything else worth one sentence (an audio stop, a related work). */
  note?: string;
};

type PullPlan = {
  /** Objects = items in this Wikidata collection (P195), e.g. a museum. */
  wikidata_collection?: string;
  /** Or items located in this Wikidata item (P131/P276/P361), e.g. a park. */
  wikidata_located_in?: string;
  /** Drop located-in items whose type label contains one of these (events, streets…). */
  object_types_exclude?: string[];
  /** Drop these Wikidata items outright (e.g. the zoo, a separate venue). */
  object_exclude?: string[];
  /**
   * Or objects from a hand-made checklist (manifests/<venue>/<file>): for a
   * loan exhibition that no open collection covers. Each entry's facts
   * (title, date, medium, credit line…) go in catalogue.md.
   */
  checklist?: {
    file: string;
    /** Who the facts come from, e.g. "The Museum of Modern Art". */
    source_publisher: string;
    license: string;
  };
  /**
   * Or works on view from MoMA's CC0 dataset (moma.ts), placed by gallery
   * through the rooms' moma_galleries; works in galleries no room lists
   * (temporary exhibition spaces) are dropped. A checklist, when also set,
   * adds loans and replaces dataset works with the same id.
   */
  moma?: Record<string, never>;
  /** Or objects from the Met collection API (instead of Wikidata). */
  met?: {
    department_ids: number[];
    /** Only objects with a GalleryNumber (default true). */
    on_view_only?: boolean;
    /**
     * The venue's galleries ("1-25", "099"): a department can span buildings
     * (Cloisters-department objects also hang in Fifth Avenue's 300s), so
     * objects in other galleries are dropped and only counted in the report.
     * Unset = keep every gallery (to survey them while drafting the manifest).
     */
    galleries?: string[];
    /** Met CC0 photos per object in vision/ (default 3: the primary + 2 views). */
    images_per_object?: number;
    /** Stop after this many object records (trial runs). */
    max_objects?: number;
  };
  object_id_prefix: string;
  /** First paragraph of the overview chunk (what the venue is known for). */
  overview_intro?: string;
  /** "Artists represented include" by default; e.g. "Sculptors represented include". */
  overview_creators_label?: string;
  /** Wikipedia articles written into a room's own folder, by exhibition id. */
  room_articles?: Record<string, string[]>;
  about: {
    history_articles: string[];
    archive_items: { id: string; folder: string; title: string; source_year: number; excerpt?: Excerpt }[];
  };
  libraries: Record<string, string[]>;
  /** Public-domain books (Internet Archive) per library, in <library>/books/<folder ?? id>/. */
  library_archive?: Record<
    string,
    { id: string; title: string; author: string; source_year: number; excerpt?: Excerpt; folder?: string }[]
  >;
  /** Library that gets a biography for every artist in the collection. */
  artists_library?: string;
  /** Write greeting.txt in each room (an mp3 per language at go-live). */
  room_greetings?: boolean;
  /**
   * More depth for chosen artists (by Wikidata id): extra Wikipedia
   * articles and public-domain books, written to artists/<artist>/_more/
   * so they stay out of the live library until reviewed and renamed.
   */
  artist_deep?: Record<
    string,
    {
      name: string;
      wikipedia?: string[];
      archive?: { id: string; title: string; author: string; source_year: number }[];
    }
  >;
};

const manifest = JSON.parse(
  readFileSync(join(MANIFEST_DIR, "manifest.json"), "utf8"),
) as Manifest;
const plan = JSON.parse(
  readFileSync(join(MANIFEST_DIR, "pull.json"), "utf8"),
) as PullPlan;
const COPY_FILE = join(MANIFEST_DIR, "strapi-copy.json");
const roomCopy = existsSync(COPY_FILE)
  ? (JSON.parse(readFileSync(COPY_FILE, "utf8")) as {
      exhibitions: Record<
        string,
        {
          prompt?: string;
          greeting?: string;
          card?: { blurb: string; image_object_id?: string };
          /** Written as the room's mispronunciations.json ([{ entry, aliases }]). */
          mispronunciations?: { entry: string; aliases: string }[];
        }
      >;
    }).exhibitions
  : {};
const PLACEMENTS_FILE = join(MANIFEST_DIR, "placements.json");
const placements = existsSync(PLACEMENTS_FILE)
  ? (JSON.parse(readFileSync(PLACEMENTS_FILE, "utf8")) as {
      objects: Record<string, { exhibition_id: string }>;
    }).objects
  : {};

const rejected = new Set(
  manifest.sources.filter((s) => s.decision === "rejected").map((s) => s.id),
);
const report = {
  venue,
  pulled_at: new Date().toISOString(),
  user_agent: USER_AGENT,
  files: 0,
  chunks: 0,
  wikipedia_missing: [] as string[],
  images: 0,
  images_skipped: [] as string[],
  errors: [] as string[],
  skipped_rejected: [...rejected],
};

// ─── writing ────────────────────────────────────────────────────────────────

function write(path: string, content: string) {
  const full = join(STAGE, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  report.files++;
}

function writeBinary(path: string, content: Buffer) {
  const full = join(STAGE, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  report.files++;
}

const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

function yamlValue(v: string | number) {
  return typeof v === "number" ? String(v) : JSON.stringify(v);
}

/** A text file: front matter (source details) + chunks split by "---". */
function writeText(
  path: string,
  front: Record<string, string | number>,
  chunks: string[],
) {
  const head = Object.entries(front)
    .map(([k, v]) => `${k}: ${yamlValue(v)}`)
    .join("\n");
  write(path, `---\n${head}\n---\n${chunks.join("\n\n---\n\n")}\n`);
  report.chunks += chunks.length;
}

const slugify = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);

const WIKIPEDIA_FOLDER_META = {
  source_publisher: "Wikipedia",
  license: "CC BY-SA 4.0",
  source_type: "encyclopedia",
};

/**
 * Target chunk size. The reranker reads the first 2,500 characters of a
 * chunk (RERANK_MAX_CHARS in retrieval.server.ts), so pieces stay under it,
 * each repeating its "Article — Section" heading for context.
 */
const CHUNK_CHARS = 2200;

function writeArticle(folder: string, a: Article) {
  const chunks = a.sections.flatMap((s) => {
    const head = s.heading === "Overview" ? a.title : `${a.title} — ${s.heading}`;
    return chunkParagraphs(s.text, CHUNK_CHARS).map((piece) => `${head}\n\n${piece}`);
  });
  if (chunks.length === 0) return;
  writeText(
    `${folder}/${slugify(a.title)}.md`,
    {
      title: a.title,
      // repeated per file: object folders mix Wikidata and Wikipedia files
      ...WIKIPEDIA_FOLDER_META,
      source_title: `${a.title} (Wikipedia)`,
      source_url: a.permalink,
      attribution: `"${a.title}", Wikipedia contributors, CC BY-SA 4.0`,
      retrieved_at: TODAY,
      wikipedia_revision: a.revid,
    },
    chunks,
  );
}

// ─── wikipedia (one resolve pass for everything, then fetch by revision) ────

const articleCache = new Map<string, Article | null>();

async function loadArticles(titles: string[]) {
  const todo = [...new Set(titles)].filter((t) => !articleCache.has(t));
  if (todo.length === 0) return;
  const { found, missing } = await resolveArticles(todo);
  for (const t of missing) {
    articleCache.set(t, null);
    report.wikipedia_missing.push(t);
  }
  for (const ref of found) {
    try {
      articleCache.set(ref.requested, await fetchArticle(ref));
    } catch (err) {
      articleCache.set(ref.requested, null);
      report.errors.push(`wikipedia ${ref.title}: ${String(err)}`);
    }
  }
}

// ─── wikidata objects ───────────────────────────────────────────────────────

type ObjectRow = {
  qid: string;
  label: string;
  description: string | null;
  creators: string[];
  types: string[];
  materials: string[];
  inception: string | null;
  inventory: string | null;
  heightCm: number | null;
  widthCm: number | null;
  enwiki: string | null;
  /** Commons file name (Wikidata P18), without "File:". */
  image: string | null;
  /** Wikidata ids of the creators (P170). */
  creatorIds: string[];
  lat: number | null;
  lng: number | null;
  /** Met mode: the full Met record. */
  met?: MetObject;
  /** Checklist mode: the hand-made entry. */
  checklist?: ChecklistEntry;
  /** MoMA mode: the dataset record and its gallery ("501", "Floor 5"). */
  moma?: MomaArtwork;
  gallery?: string;
};

async function loadObjects(source: { collection?: string; locatedIn?: string }): Promise<ObjectRow[]> {
  const { collection, locatedIn } = source;
  if (!collection && !locatedIn) throw new Error("pull.json needs wikidata_collection or wikidata_located_in");
  const where = collection
    ? `?i p:P195 ?st . ?st ps:P195 wd:${collection} .
  FILTER NOT EXISTS { ?st pq:P582 ?end }`
    : `{ ?i wdt:P131 wd:${locatedIn} } UNION { ?i wdt:P276 wd:${locatedIn} } UNION { ?i wdt:P361 wd:${locatedIn} }`;
  const query = `
SELECT ?i ?label ?desc
  (GROUP_CONCAT(DISTINCT ?creatorL; separator="|") AS ?creators)
  (GROUP_CONCAT(DISTINCT ?c; separator="|") AS ?creatorIds)
  (SAMPLE(?coord) AS ?coordinates)
  (GROUP_CONCAT(DISTINCT ?typeL; separator="|") AS ?types)
  (GROUP_CONCAT(DISTINCT ?matL; separator="|") AS ?materials)
  (SAMPLE(?t) AS ?time) (SAMPLE(?prec) AS ?precision)
  (SAMPLE(?inv) AS ?inventory)
  (SAMPLE(?h) AS ?height) (SAMPLE(?hu) AS ?heightUnit)
  (SAMPLE(?w) AS ?width) (SAMPLE(?wu) AS ?widthUnit)
  (SAMPLE(?article) AS ?enwiki) (SAMPLE(?img) AS ?image)
WHERE {
  ${where}
  ?i rdfs:label ?label FILTER(lang(?label) = "en")
  OPTIONAL { ?i schema:description ?desc FILTER(lang(?desc) = "en") }
  OPTIONAL { ?i wdt:P170 ?c . ?c rdfs:label ?creatorL FILTER(lang(?creatorL) = "en") }
  OPTIONAL { ?i wdt:P31 ?ty . ?ty rdfs:label ?typeL FILTER(lang(?typeL) = "en") }
  OPTIONAL { ?i wdt:P186 ?m . ?m rdfs:label ?matL FILTER(lang(?matL) = "en") }
  OPTIONAL { ?i p:P571/psv:P571 [ wikibase:timeValue ?t ; wikibase:timePrecision ?prec ] }
  ${collection ? `OPTIONAL { ?i p:P217 ?invSt . ?invSt ps:P217 ?inv . ?invSt pq:P195 wd:${collection} }` : ""}
  OPTIONAL { ?i wdt:P625 ?coord }
  OPTIONAL { ?i p:P2048/psv:P2048 [ wikibase:quantityAmount ?h ; wikibase:quantityUnit ?hu ] }
  OPTIONAL { ?i p:P2049/psv:P2049 [ wikibase:quantityAmount ?w ; wikibase:quantityUnit ?wu ] }
  OPTIONAL { ?article schema:about ?i ; schema:isPartOf <https://en.wikipedia.org/> }
  OPTIONAL { ?i wdt:P18 ?img }
}
GROUP BY ?i ?label ?desc`;
  const url = `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(query)}`;
  type B = Record<string, { value: string } | undefined>;
  const res = await politeJson<{ results: { bindings: B[] } }>(url, {
    // re-query at most once a day
    cacheKey: `wikidata:v3:${collection ?? `in-${locatedIn}`}:${TODAY}`,
    accept: "application/sparql-results+json",
  });
  const CM = "http://www.wikidata.org/entity/Q174728";
  const split = (v?: { value: string }) => (v?.value ? v.value.split("|").filter(Boolean) : []);
  return res.results.bindings.map((b) => ({
    qid: b.i!.value.split("/").pop()!,
    label: b.label!.value,
    description: b.desc?.value ?? null,
    creators: split(b.creators),
    types: split(b.types),
    materials: split(b.materials),
    inception: formatTime(b.time?.value, Number(b.precision?.value)),
    inventory: b.inventory?.value ?? null,
    heightCm: b.heightUnit?.value === CM ? Number(b.height!.value) : null,
    widthCm: b.widthUnit?.value === CM ? Number(b.width!.value) : null,
    enwiki: b.enwiki?.value
      ? decodeURIComponent(b.enwiki.value.split("/wiki/")[1]).replace(/_/g, " ")
      : null,
    image: b.image?.value
      ? decodeURIComponent(b.image.value.split("/Special:FilePath/")[1] ?? "").replace(/_/g, " ") || null
      : null,
    creatorIds: split(b.creatorIds).map((u) => u.split("/").pop()!),
    ...parsePoint(b.coordinates?.value),
  }));
}

// ─── met objects ────────────────────────────────────────────────────────────

const metReport = {
  listed: 0,
  fetched: 0,
  missing: 0,
  on_view: 0,
  galleries: {} as Record<string, number>,
  /** on view outside pull.json met.galleries (dropped) */
  other_galleries: 0,
  unmapped_galleries: [] as string[],
};

/** "1-25" ranges and single numbers; galleries are compared without leading zeros. */
function galleryMatcher(specs: string[]): (gallery: string) => boolean {
  const singles = new Set<string>();
  const ranges: [number, number][] = [];
  for (const spec of specs) {
    const m = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(spec);
    if (m) ranges.push([Number(m[1]), Number(m[2])]);
    else singles.add(normalizeGallery(spec));
  }
  return (g) => singles.has(g) || (/^\d+$/.test(g) && ranges.some(([a, b]) => Number(g) >= a && Number(g) <= b));
}

async function loadMetObjects(met: NonNullable<PullPlan["met"]>): Promise<ObjectRow[]> {
  const week = metWeek(TODAY);
  const ids = await listDepartmentObjects(met.department_ids, week);
  metReport.listed = ids.length;
  const todo = met.max_objects ? ids.slice(0, met.max_objects) : ids;
  console.log(`[pull] met: ${ids.length} objects in department ${met.department_ids.join(", ")}; fetching ${todo.length} (about 1/s, cached for the week of ${week})`);
  const records: MetObject[] = [];
  for (const [i, id] of todo.entries()) {
    const o = await fetchMetObject(id, week);
    if (!o) {
      metReport.missing++;
      continue;
    }
    metReport.fetched++;
    if (met.on_view_only !== false && !o.GalleryNumber?.trim()) continue;
    records.push(o);
    if ((i + 1) % 100 === 0) console.log(`[pull] met: ${i + 1}/${todo.length}`);
  }
  metReport.on_view = records.filter((o) => o.GalleryNumber?.trim()).length;
  for (const o of records) {
    const g = o.GalleryNumber?.trim() ? normalizeGallery(o.GalleryNumber) : "(not on view)";
    metReport.galleries[g] = (metReport.galleries[g] ?? 0) + 1;
  }
  if (met.galleries?.length) {
    const inVenue = galleryMatcher(met.galleries);
    const kept = records.filter((o) => !o.GalleryNumber?.trim() || inVenue(normalizeGallery(o.GalleryNumber)));
    metReport.other_galleries = records.length - kept.length;
    records.splice(0, records.length, ...kept);
  }

  // English Wikipedia titles for objects that have a Wikidata item
  const qids = [...new Set(records.map((o) => metWikidataId(o.objectWikidata_URL)).filter((q): q is string => !!q))].sort();
  const enwiki = new Map<string, string>();
  type B = Record<string, { value: string } | undefined>;
  for (let i = 0; i < qids.length; i += 200) {
    const batch = qids.slice(i, i + 200);
    const res = await politeJson<{ results: { bindings: B[] } }>(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(
        `SELECT ?i ?article WHERE { VALUES ?i { ${batch.map((q) => `wd:${q}`).join(" ")} } ?article schema:about ?i ; schema:isPartOf <https://en.wikipedia.org/> }`,
      )}`,
      { cacheKey: `wikidata:enwiki:${batch.join(",")}:${TODAY}`, accept: "application/sparql-results+json" },
    );
    for (const b of res.results.bindings) {
      enwiki.set(
        b.i!.value.split("/").pop()!,
        decodeURIComponent(b.article!.value.split("/wiki/")[1]).replace(/_/g, " "),
      );
    }
  }

  return records.map((o) => {
    const qid = metWikidataId(o.objectWikidata_URL);
    const artists = (o.constituents ?? []).filter((c) => /artist|maker|author/i.test(c.role));
    const maker = metMaker(o);
    return {
      qid: qid ?? "",
      label: o.title || o.objectName || `Object ${o.objectID}`,
      description: null,
      creators: artists.length ? [...new Set(artists.map((c) => c.name))] : maker ? [maker] : [],
      types: [o.objectName, o.classification].filter(Boolean),
      materials: [],
      inception: o.objectDate || null,
      inventory: o.accessionNumber || null,
      heightCm: null,
      widthCm: null,
      enwiki: qid ? enwiki.get(qid) ?? null : null,
      image: null,
      creatorIds: artists.map((c) => metWikidataId(c.constituentWikidata_URL)).filter((q): q is string => !!q),
      lat: null,
      lng: null,
      met: o,
    };
  });
}

// ─── moma objects ───────────────────────────────────────────────────────────

const momaReport = { on_view: 0, kept: 0, galleries: {} as Record<string, number>, dropped_galleries: {} as Record<string, number> };

async function loadMomaObjects(): Promise<ObjectRow[]> {
  const { artworks, artists } = await loadMomaDataset(momaWeek(TODAY));
  const roomGalleries = galleryMatcher(manifest.exhibitions.flatMap((e) => e.moma_galleries ?? []));
  const rows: { a: MomaArtwork; gallery: string }[] = [];
  for (const a of artworks) {
    const where = parseOnView(a.OnView);
    if (!where) continue;
    momaReport.on_view++;
    const g = normalizeGallery(where.gallery);
    if (!roomGalleries(g)) {
      momaReport.dropped_galleries[where.gallery] = (momaReport.dropped_galleries[where.gallery] ?? 0) + 1;
      continue;
    }
    momaReport.galleries[where.gallery] = (momaReport.galleries[where.gallery] ?? 0) + 1;
    rows.push({ a, gallery: g });
  }
  momaReport.kept = rows.length;

  // Wikidata items with a MoMA artwork ID (P2014): Wikipedia article and image
  type B = Record<string, { value: string } | undefined>;
  const byWork = new Map<string, { qid: string; enwiki: string | null; image: string | null }>();
  const ids = rows.map((r) => String(r.a.ObjectID)).sort();
  for (let i = 0; i < ids.length; i += 200) {
    const batch = ids.slice(i, i + 200);
    const res = await politeJson<{ results: { bindings: B[] } }>(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(
        `SELECT ?id ?i (SAMPLE(?article) AS ?enwiki) (SAMPLE(?img) AS ?image) WHERE {
  VALUES ?id { ${batch.map((id) => `"${id}"`).join(" ")} }
  ?i wdt:P2014 ?id .
  OPTIONAL { ?article schema:about ?i ; schema:isPartOf <https://en.wikipedia.org/> }
  OPTIONAL { ?i wdt:P18 ?img }
} GROUP BY ?id ?i`,
      )}`,
      { cacheKey: `wikidata:moma-works:${batch.join(",")}:${TODAY}`, accept: "application/sparql-results+json" },
    );
    for (const b of res.results.bindings) {
      byWork.set(b.id!.value, {
        qid: b.i!.value.split("/").pop()!,
        enwiki: b.enwiki?.value ? decodeURIComponent(b.enwiki.value.split("/wiki/")[1]).replace(/_/g, " ") : null,
        image: b.image?.value
          ? decodeURIComponent(b.image.value.split("/Special:FilePath/")[1] ?? "").replace(/_/g, " ") || null
          : null,
      });
    }
  }

  return rows.map(({ a, gallery }) => {
    const wd = byWork.get(String(a.ObjectID));
    return {
      qid: wd?.qid ?? "",
      label: a.Title?.trim() || "Untitled",
      description: null,
      creators: a.Artist ?? [],
      types: a.Classification ? [a.Classification.toLowerCase()] : [],
      materials: [],
      inception: a.Date,
      inventory: a.AccessionNumber,
      heightCm: null,
      widthCm: null,
      enwiki: wd?.enwiki ?? null,
      image: wd?.image ?? null,
      creatorIds: (a.ConstituentID ?? [])
        .map((id) => artists.get(id)?.["Wiki QID"])
        .filter((q): q is string => !!q),
      lat: null,
      lng: null,
      moma: a,
      gallery,
    };
  });
}

/** Checklist entries replace dataset works with the same id; the rest are added. */
function mergeChecklist(objects: ObjectRow[], checklist: ObjectRow[]): ObjectRow[] {
  const byId = new Map(checklist.map((o) => [o.checklist!.id, o]));
  const merged = objects.map((o) => {
    const c = o.moma ? byId.get(String(o.moma.ObjectID)) : undefined;
    if (!c) return o;
    byId.delete(c.checklist!.id);
    return c;
  });
  return [...merged, ...byId.values()];
}

// ─── checklist objects ───────────────────────────────────────────────────────

function loadChecklist(file: string): ObjectRow[] {
  const entries = (JSON.parse(readFileSync(join(MANIFEST_DIR, file), "utf8")) as { objects: ChecklistEntry[] }).objects;
  const seen = new Set<string>();
  return entries.flatMap((e) => {
    if (seen.has(e.id)) {
      report.errors.push(`${file}: duplicate id ${e.id}`);
      return [];
    }
    seen.add(e.id);
    return [{
      qid: e.wikidata ?? "",
      label: e.title,
      description: null,
      creators: [e.artist],
      types: e.type ? [e.type] : [],
      materials: [],
      inception: e.date ?? null,
      inventory: e.accession ?? null,
      heightCm: null,
      widthCm: null,
      enwiki: e.enwiki ?? null,
      image: null,
      creatorIds: e.artist_wikidata ? [e.artist_wikidata] : [],
      lat: null,
      lng: null,
      checklist: e,
    }];
  });
}

/** Catalogue facts as one chunk; the date is kept as the museum writes it. */
function checklistSentence(e: ChecklistEntry, placeName: string): string {
  const parts = [`${e.title}${e.date ? ` (${e.date})` : ""} is a ${e.type ?? "work"} by ${e.artist}.`];
  if (e.medium) parts.push(`Medium: ${e.medium}.`);
  if (e.dimensions) parts.push(`Dimensions: ${e.dimensions}.`);
  parts.push(
    e.owner
      ? `It is on loan to ${placeName} from ${e.owner}.`
      : e.loan
        ? `It is lent to ${placeName} for this exhibition.`
        : `It is in the collection of ${placeName}${e.accession ? `, object number ${e.accession}` : ""}${e.credit ? ` (${e.credit})` : ""}.`,
  );
  if (e.owner && e.credit) parts.push(`Credit: ${e.credit}.`);
  if (e.note) parts.push(e.note);
  return parts.join(" ");
}

/** The excerpt's text, or the whole text when none is set; null when a marker is missing. */
function applyExcerpt(text: string, excerpt?: Excerpt): string | null {
  if (!excerpt) return text;
  const start = text.indexOf(excerpt.from);
  if (start < 0) return null;
  const end = excerpt.to ? text.indexOf(excerpt.to, start + excerpt.from.length) : -1;
  if (excerpt.to && end < 0) return null;
  return text.slice(start, end < 0 ? undefined : end).trim();
}

/** "Point(lng lat)" → { lat, lng }; nulls when absent. */
function parsePoint(value?: string): { lat: number | null; lng: number | null } {
  const m = value ? /Point\(([-\d.]+) ([-\d.]+)\)/.exec(value) : null;
  return m ? { lat: Number(m[2]), lng: Number(m[1]) } : { lat: null, lng: null };
}

/** Located-in items that aren't things to visit: events, streets, the excluded. */
function keepObject(o: ObjectRow): boolean {
  if (o.qid && plan.object_exclude?.includes(o.qid)) return false;
  // a site that is itself a room isn't also an object inside it
  if (o.qid && manifest.exhibitions.some((e) => e.wikidata === o.qid)) return false;
  const drop = (plan.object_types_exclude ?? []).map((t) => t.toLowerCase());
  return !o.types.some((t) => drop.some((d) => t.toLowerCase().includes(d)));
}

function formatTime(value: string | undefined, precision: number): string | null {
  const year = value ? Number(/^[+-]?(\d+)/.exec(value)?.[1]) : NaN;
  if (!Number.isFinite(year)) return null;
  if (precision >= 9) return String(year);
  if (precision === 8) return `the ${Math.floor(year / 10) * 10}s`;
  if (precision === 7) {
    const c = Math.floor((year - 1) / 100) + 1;
    return `the ${c}${c % 10 === 1 && c !== 11 ? "st" : c % 10 === 2 && c !== 12 ? "nd" : c % 10 === 3 && c !== 13 ? "rd" : "th"} century`;
  }
  return null;
}

// ─── artists (creators of the collection's objects) ─────────────────────────

type ArtistRow = {
  qid: string;
  label: string;
  description: string | null;
  born: number | null;
  died: number | null;
  citizenship: string[];
  occupations: string[];
  ulan: string | null;
  enwiki: string | null;
};

/** People (Q5) credited as creator of an object in the collection. */
async function loadArtists(creatorIds: string[]): Promise<ArtistRow[]> {
  type B = Record<string, { value: string } | undefined>;
  const sparql = (query: string, cacheKey: string) =>
    politeJson<{ results: { bindings: B[] } }>(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(query)}`,
      { cacheKey, accept: "application/sparql-results+json" },
    );
  // the objects' creators; the details query below keeps only people (Q5)
  const qids = [...new Set(creatorIds)].sort();

  // 2. details, 50 people per query
  const split = (v?: { value: string }) => (v?.value ? v.value.split("|").filter(Boolean) : []);
  const year = (v?: { value: string }) => (v?.value ? Number(v.value) : null);
  const rows: ArtistRow[] = [];
  for (let i = 0; i < qids.length; i += 50) {
    const batch = qids.slice(i, i + 50);
    const res = await sparql(`
SELECT ?c ?label ?desc (SAMPLE(?b) AS ?born) (SAMPLE(?d) AS ?died)
  (SAMPLE(?u) AS ?ulan) (SAMPLE(?article) AS ?enwiki)
  (GROUP_CONCAT(DISTINCT ?citL; separator="|") AS ?citizenship)
  (GROUP_CONCAT(DISTINCT ?occL; separator="|") AS ?occupations)
WHERE {
  VALUES ?c { ${batch.map((q) => `wd:${q}`).join(" ")} }
  ?c wdt:P31 wd:Q5 .
  ?c rdfs:label ?label FILTER(lang(?label) = "en")
  OPTIONAL { ?c schema:description ?desc FILTER(lang(?desc) = "en") }
  OPTIONAL { ?c wdt:P569 ?bt BIND(YEAR(?bt) AS ?b) }
  OPTIONAL { ?c wdt:P570 ?dt BIND(YEAR(?dt) AS ?d) }
  OPTIONAL { ?c wdt:P245 ?u }
  OPTIONAL { ?c wdt:P27 ?cit . ?cit rdfs:label ?citL FILTER(lang(?citL) = "en") }
  OPTIONAL { ?c wdt:P106 ?occ . ?occ rdfs:label ?occL FILTER(lang(?occL) = "en") }
  OPTIONAL { ?article schema:about ?c ; schema:isPartOf <https://en.wikipedia.org/> }
}
GROUP BY ?c ?label ?desc`, `wikidata:artists:${batch.join(",")}:${TODAY}`);
    for (const b of res.results.bindings) {
      rows.push({
        qid: b.c!.value.split("/").pop()!,
        label: b.label!.value,
        description: b.desc?.value ?? null,
        born: year(b.born),
        died: year(b.died),
        citizenship: split(b.citizenship),
        occupations: split(b.occupations),
        ulan: b.ulan?.value ?? null,
        enwiki: b.enwiki?.value
          ? decodeURIComponent(b.enwiki.value.split("/wiki/")[1]).replace(/_/g, " ")
          : null,
      });
    }
  }
  return rows;
}

function lifeYears(a: ArtistRow): string {
  if (a.born && a.died) return ` (${a.born}–${a.died})`;
  if (a.born) return ` (born ${a.born})`;
  if (a.died) return ` (died ${a.died})`;
  return "";
}

/** CC0 facts about an artist, as one short chunk. */
function artistSentence(a: ArtistRow): string {
  const parts = [`${a.label}${lifeYears(a)}${a.description ? `: ${a.description}` : ""}.`];
  if (a.occupations.length) parts.push(`Occupations: ${a.occupations.slice(0, 5).join(", ")}.`);
  if (a.citizenship.length) parts.push(`Citizenship: ${a.citizenship.join(", ")}.`);
  return parts.join(" ");
}

type UlanBio = { bio: string | null; note: string | null };

/** Getty ULAN short biographies (ODC-By), 25 artists per query. */
async function loadUlan(ids: string[]): Promise<Map<string, UlanBio>> {
  const out = new Map<string, UlanBio>();
  for (let i = 0; i < ids.length; i += 25) {
    const batch = ids.slice(i, i + 25);
    const query = `
PREFIX gvp: <http://vocab.getty.edu/ontology#>
PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
PREFIX foaf: <http://xmlns.com/foaf/0.1/>
PREFIX schema: <http://schema.org/>
SELECT ?s (SAMPLE(?bio) AS ?bio) (SAMPLE(?note) AS ?note) WHERE {
  VALUES ?s { ${batch.map((id) => `<http://vocab.getty.edu/ulan/${id}>`).join(" ")} }
  OPTIONAL { ?s foaf:focus/gvp:biographyPreferred/schema:description ?bio }
  OPTIONAL { ?s skos:scopeNote ?n . ?n rdf:value ?note FILTER(lang(?note) = "en") }
}
GROUP BY ?s`;
    type B = Record<string, { value: string } | undefined>;
    const res = await politeJson<{ results: { bindings: B[] } }>(
      `https://vocab.getty.edu/sparql.json?query=${encodeURIComponent(query)}`,
      { cacheKey: `ulan:${batch.join(",")}`, accept: "application/sparql-results+json" },
    );
    for (const b of res.results.bindings) {
      out.set(b.s!.value.split("/").pop()!, { bio: b.bio?.value ?? null, note: b.note?.value ?? null });
    }
  }
  return out;
}

function objectSentence(o: ObjectRow, placeName: string): string {
  const type = o.types[0] ?? "work";
  const by = o.creators.length ? ` by ${o.creators.join(" and ")}` : "";
  const when = o.inception ? `, dated ${o.inception}` : "";
  const parts = [`${o.label} is a ${type}${by}${when}.`];
  if (o.materials.length) parts.push(`Materials: ${o.materials.join(", ")}.`);
  if (o.heightCm && o.widthCm) parts.push(`Size: ${o.heightCm} × ${o.widthCm} cm (height × width).`);
  parts.push(`It is in ${placeName}${o.inventory ? `, accession number ${o.inventory}` : ""}.`);
  // skip descriptions that only repeat type and artist ("painting by Vermeer")
  const redundant =
    !o.description ||
    /^(\w+\s){0,3}by\s/i.test(o.description) ||
    o.creators.some((c) => o.description!.includes(c));
  if (!redundant) parts.push(`Wikidata describes it as: ${o.description}.`);
  return parts.join(" ");
}

// ─── run ────────────────────────────────────────────────────────────────────

async function main() {
  rmSync(join(STAGE, PLACE_DIR), { recursive: true, force: true });
  const placeName = manifest.place.name;

  // place, review copy, rooms
  write(`${PLACE_DIR}/metadata.json`, json({ place_id: manifest.place.place_id, place_name: placeName }));
  write(`${PLACE_DIR}/libraries.json`, json({ libraries: manifest.place_libraries ?? [] }));
  for (const f of ["manifest.json", "manifest.html", "pull.json", "placements.json", "strapi-copy.json"].filter((f) => existsSync(join(MANIFEST_DIR, f)))) {
    mkdirSync(join(STAGE, PLACE_DIR, "_review"), { recursive: true });
    cpSync(join(MANIFEST_DIR, f), join(STAGE, PLACE_DIR, "_review", f));
    report.files++;
  }
  for (const e of manifest.exhibitions) {
    write(`${PLACE_DIR}/${e.folder}/metadata.json`, json({
      exhibition_id: e.id,
      exhibition_name: e.name,
      ...(e.room ? { room_number: e.room } : {}),
      ...(e.floor ? { floor: e.floor } : {}),
      ...(e.area ? { area: e.area } : {}),
      ...(e.lat != null && e.lng != null ? { lat: e.lat, lng: e.lng } : {}),
    }));
    write(`${PLACE_DIR}/${e.folder}/libraries.json`, json({ libraries: e.libraries }));
  }

  // every Wikipedia title we need, resolved in batches of 50
  const objects = (
    plan.met
      ? await loadMetObjects(plan.met)
      : plan.moma
        ? mergeChecklist(await loadMomaObjects(), plan.checklist ? loadChecklist(plan.checklist.file) : [])
        : plan.checklist
          ? loadChecklist(plan.checklist.file)
          : await loadObjects({ collection: plan.wikidata_collection, locatedIn: plan.wikidata_located_in })
  ).filter(keepObject);
  console.log(`[pull] ${plan.met ? "met" : plan.moma ? "moma" : plan.checklist ? "checklist" : "wikidata"}: ${objects.length} objects`);
  if (plan.moma) console.log(`[pull] moma: ${momaReport.on_view} on view, ${momaReport.kept} in the rooms' galleries; left out: ${JSON.stringify(momaReport.dropped_galleries)}`);
  const artists = plan.artists_library ? await loadArtists(objects.flatMap((o) => o.creatorIds)) : [];
  if (plan.artists_library) console.log(`[pull] wikidata: ${artists.length} artists`);
  const libraryTitles = Object.values(plan.libraries).flat();
  const useWikipedia = !rejected.has("wikipedia-en");
  const objectTitles = useWikipedia ? objects.map((o) => o.enwiki).filter((t): t is string => !!t) : [];
  const artistTitles = useWikipedia ? artists.map((a) => a.enwiki).filter((t): t is string => !!t) : [];
  const roomTitles = useWikipedia ? Object.values(plan.room_articles ?? {}).flat() : [];
  const deepTitles = useWikipedia
    ? Object.values(plan.artist_deep ?? {}).flatMap((a) => a.wikipedia ?? [])
    : [];
  await loadArticles([
    ...plan.about.history_articles,
    ...libraryTitles,
    ...objectTitles,
    ...artistTitles,
    ...deepTitles,
    ...roomTitles,
  ]);
  console.log(`[pull] wikipedia: ${[...articleCache.values()].filter(Boolean).length} articles`);

  // each room's own articles (an outdoor site's Wikipedia page, say)
  const roomFolder0 = new Map(manifest.exhibitions.map((e) => [e.id, e.folder]));
  for (const [exhibitionId, titles] of Object.entries(plan.room_articles ?? {})) {
    const folder = roomFolder0.get(exhibitionId);
    if (!folder) {
      report.errors.push(`room_articles: ${exhibitionId} is not in manifest.json`);
      continue;
    }
    write(`${PLACE_DIR}/${folder}/wikipedia/metadata.json`, json({ ...WIKIPEDIA_FOLDER_META, scope: "venue" }));
    for (const t of titles) {
      const a = articleCache.get(t);
      if (a) writeArticle(`${PLACE_DIR}/${folder}/wikipedia`, a);
    }
  }

  // venue content
  write(`${PLACE_DIR}/about/metadata.json`, json({ scope: "venue" }));
  write(`${PLACE_DIR}/about/history/wikipedia/metadata.json`, json(WIKIPEDIA_FOLDER_META));
  for (const t of plan.about.history_articles) {
    const a = articleCache.get(t);
    if (a) writeArticle(`${PLACE_DIR}/about/history/wikipedia`, a);
  }

  for (const item of plan.about.archive_items) {
    try {
      const doc = await fetchArchiveText(item.id);
      const text = applyExcerpt(doc.text, item.excerpt);
      if (text == null) throw new Error(`excerpt markers not found: ${JSON.stringify(item.excerpt)}`);
      const folder = `${PLACE_DIR}/about/${item.folder}`;
      write(`${folder}/metadata.json`, json({
        source_publisher: "Internet Archive (public domain)",
        license: "Public domain (US)",
        source_type: "historical",
        source_year: item.source_year,
      }));
      const chunks = chunkParagraphs(text, CHUNK_CHARS).map((c) => `${item.title}\n\n${c}`);
      for (let i = 0; i < chunks.length; i += CHUNKS_PER_FILE) {
        const part = String(i / CHUNKS_PER_FILE + 1).padStart(2, "0");
        writeText(`${folder}/part-${part}.md`, {
          title: item.title,
          source_title: item.title,
          source_url: doc.url,
          attribution: `${item.title}, public domain, via Internet Archive`,
          retrieved_at: TODAY,
        }, chunks.slice(i, i + CHUNKS_PER_FILE));
      }
      console.log(`[pull] archive ${item.id}: ${chunks.length} chunks`);
    } catch (err) {
      report.errors.push(`archive ${item.id}: ${String(err)}`);
    }
  }

  // collection overview, written from the open data
  const byArtist = new Map<string, number>();
  for (const o of objects) for (const c of o.creators) byArtist.set(c, (byArtist.get(c) ?? 0) + 1);
  const topArtists = [...byArtist].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([n]) => n);
  const groupOf = (e: Manifest["exhibitions"][number]) => e.floor ?? e.area ?? "Rooms";
  const groups = [...new Set(manifest.exhibitions.map(groupOf))];
  const libName = new Map(manifest.libraries.map((l) => [l.id, l]));
  writeText(`${PLACE_DIR}/about/collection-overview/overview.md`, {
    title: `${placeName}: collection overview`,
    source_title: `${placeName} collection overview`,
    source_publisher: "Wonderway",
    license: "Wonderway (written for this guide from open data)",
    retrieved_at: TODAY,
  }, [
    `${placeName}: what's here\n\n${plan.overview_intro ?? ""}${topArtists.length ? ` ${plan.overview_creators_label ?? "Artists represented include"} ${topArtists.join(", ")}.` : ""}`.trim(),
    ...groups.map((group) => {
      const rooms = manifest.exhibitions.filter((e) => groupOf(e) === group);
      const heading = rooms[0]?.floor ? `rooms on the ${group.toLowerCase()}` : `${group}`;
      return `${placeName}: ${heading}\n\n` + rooms.map((r) => {
        const topics = r.libraries.map((id) => libName.get(id)?.name).filter(Boolean);
        return `${r.name}${topics.length ? `: ${topics.join(", ")}` : ""}.`;
      }).join("\n");
    }),
  ]);

  // Commons images (one per object, Wikidata P18), license checked first
  const images = rejected.has("commons")
    ? new Map<string, CommonsImage>()
    : await fetchCommonsInfo(objects.map((o) => o.image).filter((f): f is string => !!f));

  // objects: in their room folder when placements.json places them (or, in
  // Met mode, when a room lists the object's gallery in met_galleries)
  const roomFolder = new Map(manifest.exhibitions.map((e) => [e.id, e.folder]));
  const galleryRoom = new Map(
    manifest.exhibitions.flatMap((e) => (e.met_galleries ?? []).map((g) => [normalizeGallery(g), e.id] as const)),
  );
  // MoMA rooms list ranges ("500-523"), so match each object's gallery against them
  const momaRoomOf = (g: string) =>
    manifest.exhibitions.find((e) => e.moma_galleries && galleryMatcher(e.moma_galleries)(g))?.id;
  const placed = { room: 0, place: 0, unassigned: 0 };
  const objectFolder = new Map<string, string>();
  for (const o of objects) {
    // Met: the Met's object id (stable, ASCII); accession numbers carry en dashes
    const objectId = `${plan.object_id_prefix}${o.met ? o.met.objectID : o.checklist ? o.checklist.id : o.moma ? o.moma.ObjectID : o.inventory ?? o.qid}`;
    const gallery = o.met?.GalleryNumber?.trim() ? normalizeGallery(o.met.GalleryNumber) : null;
    if (gallery && !galleryRoom.has(gallery) && !metReport.unmapped_galleries.includes(gallery)) {
      metReport.unmapped_galleries.push(gallery);
    }
    const target =
      placements[objectId]?.exhibition_id ??
      (gallery ? galleryRoom.get(gallery) : o.gallery ? momaRoomOf(o.gallery) : undefined);
    const parent =
      target === "place"
        ? `${PLACE_DIR}/objects`
        : target && roomFolder.has(target)
          ? `${PLACE_DIR}/${roomFolder.get(target)}`
          : `${PLACE_DIR}/_unassigned-objects`;
    if (target && target !== "place" && !roomFolder.has(target)) {
      report.errors.push(`placements.json: ${objectId} → unknown exhibition ${target}`);
    }
    placed[target === "place" ? "place" : target && roomFolder.has(target) ? "room" : "unassigned"]++;
    const folder = `${parent}/${slugify(o.label)}-${o.met ? o.met.objectID : o.checklist ? slugify(o.checklist.id) : o.moma ? o.moma.ObjectID : o.inventory ? slugify(o.inventory) : o.qid.toLowerCase()}`;
    objectFolder.set(objectId, folder);
    write(`${folder}/metadata.json`, json({
      object_id: objectId,
      object_name: o.label,
      object_type: o.types[0] ?? "artwork",
      ...(o.creators.length ? { artist: o.creators.join(", ") } : {}),
      ...(o.met
        ? {
            accession_number: o.met.accessionNumber,
            met_object_id: o.met.objectID,
            ...(gallery ? { gallery } : {}),
          }
        : {}),
      ...(o.checklist?.accession ? { accession_number: o.checklist.accession } : {}),
      ...(o.moma
        ? {
            ...(o.moma.AccessionNumber ? { accession_number: o.moma.AccessionNumber } : {}),
            moma_object_id: o.moma.ObjectID,
            ...(o.gallery ? { gallery: o.gallery } : {}),
          }
        : {}),
      ...(o.checklist?.owner ? { owner: o.checklist.owner } : {}),
      ...(o.checklist?.loan ? { loan: true } : {}),
      scope: "object",
    }));
    if (o.moma) {
      writeText(`${folder}/moma.md`, {
        title: o.label,
        source_title: `${o.label} (The Museum of Modern Art${o.moma.AccessionNumber ? `, ${o.moma.AccessionNumber}` : ""})`,
        ...(o.moma.URL ? { source_url: o.moma.URL } : {}),
        source_publisher: "The Museum of Modern Art",
        license: "CC0 (MoMA collection data)",
        retrieved_at: TODAY,
        ...(o.qid ? { wikidata: o.qid } : {}),
      }, [momaSentence(o.moma, placeName)]);
      const a = o.enwiki ? articleCache.get(o.enwiki) : null;
      if (a) writeArticle(folder, a);
      if (o.image) await writeImage(folder, o, images.get(o.image));
      continue;
    }
    if (o.checklist && plan.checklist) {
      writeText(`${folder}/catalogue.md`, {
        title: o.label,
        source_title: `${o.label} (${plan.checklist.source_publisher}${o.checklist.accession ? `, ${o.checklist.accession}` : ""})`,
        ...(o.checklist.url ? { source_url: o.checklist.url } : {}),
        source_publisher: plan.checklist.source_publisher,
        license: plan.checklist.license,
        retrieved_at: TODAY,
        ...(o.qid ? { wikidata: o.qid } : {}),
      }, [checklistSentence(o.checklist, placeName)]);
      const a = o.enwiki ? articleCache.get(o.enwiki) : null;
      if (a) writeArticle(folder, a);
      continue;
    }
    if (o.met) {
      writeText(`${folder}/met.md`, {
        title: o.label,
        source_title: `${o.label} (The Met, ${o.met.accessionNumber})`,
        source_url: o.met.objectURL,
        source_publisher: "The Metropolitan Museum of Art",
        license: "CC0 (Met Open Access)",
        retrieved_at: TODAY,
        ...(o.qid ? { wikidata: o.qid } : {}),
      }, [metSentence(o.met, placeName)]);
      const a = o.enwiki ? articleCache.get(o.enwiki) : null;
      if (a) writeArticle(folder, a);
      if (!rejected.has("met-images")) await writeMetImages(folder, o);
      continue;
    }
    writeText(`${folder}/wikidata.md`, {
      title: o.label,
      source_title: `${o.label} (Wikidata ${o.qid})`,
      source_url: `https://www.wikidata.org/wiki/${o.qid}`,
      source_publisher: "Wikidata",
      license: "CC0",
      retrieved_at: TODAY,
      wikidata: o.qid,
    }, [objectSentence(o, placeName)]);
    const a = o.enwiki ? articleCache.get(o.enwiki) : null;
    if (a) writeArticle(folder, a);
    if (o.image) await writeImage(folder, o, images.get(o.image));
  }
  console.log(`[pull] placed: ${JSON.stringify(placed)}`);
  if (plan.met) {
    Object.assign(report, { met: metReport });
    console.log(`[pull] met galleries: ${JSON.stringify(metReport.galleries)}`);
    if (metReport.unmapped_galleries.length) {
      console.log(`[pull] met galleries in no room's met_galleries: ${metReport.unmapped_galleries.sort().join(", ")}`);
    }
  }

  // each room with its own Wikidata item (an outdoor site) gets that item's
  // Commons image in <room>/vision/, for visual descriptions and its card
  const sites = manifest.exhibitions.filter((e) => e.wikidata);
  if (sites.length && !rejected.has("commons")) {
    type B = Record<string, { value: string } | undefined>;
    const res = await politeJson<{ results: { bindings: B[] } }>(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(
        `SELECT ?i (SAMPLE(?img) AS ?image) WHERE { VALUES ?i { ${sites.map((e) => `wd:${e.wikidata}`).join(" ")} } ?i wdt:P18 ?img } GROUP BY ?i`,
      )}`,
      { cacheKey: `wikidata:site-images:${sites.map((e) => e.wikidata).join(",")}:${TODAY}`, accept: "application/sparql-results+json" },
    );
    const fileOf = new Map(
      res.results.bindings.map((b) => [
        b.i!.value.split("/").pop()!,
        decodeURIComponent(b.image!.value.split("/Special:FilePath/")[1] ?? "").replace(/_/g, " "),
      ]),
    );
    const siteImages = await fetchCommonsInfo([...fileOf.values()].filter(Boolean));
    let siteImageCount = 0;
    for (const e of sites) {
      const file = fileOf.get(e.wikidata!);
      if (!file) continue;
      const before = report.images;
      await writeImage(`${PLACE_DIR}/${e.folder}`, { label: e.name, image: file, types: [] } as unknown as ObjectRow, siteImages.get(file));
      if (report.images > before) siteImageCount++;
    }
    console.log(`[pull] site images: ${siteImageCount} of ${sites.length} sites`);
  }

  // room settings: prompt, optional greeting, card blurb + image
  let cards = 0;
  for (const e of manifest.exhibitions) {
    const copy = e.owner === "strapi" ? undefined : roomCopy[e.id];
    if (copy?.prompt) write(`${PLACE_DIR}/${e.folder}/prompt.md`, `${copy.prompt}\n`);
    if (copy?.mispronunciations?.length) {
      write(`${PLACE_DIR}/${e.folder}/mispronunciations.json`, json(copy.mispronunciations));
    }
    if (plan.room_greetings && copy?.greeting) {
      write(`${PLACE_DIR}/${e.folder}/greeting.txt`, `${copy.greeting}\n`);
    }
    const card = copy?.card;
    if (!card) continue;
    write(`${PLACE_DIR}/${e.folder}/card.txt`, `${card.blurb}\n`);
    cards++;
    if (!card.image_object_id) continue;
    // "site" = the room's own image (outdoor sites), else a placed object's
    const src = card.image_object_id === "site" ? `${PLACE_DIR}/${e.folder}` : objectFolder.get(card.image_object_id);
    const visionDir = src ? join(STAGE, src, "vision") : null;
    const image = visionDir && existsSync(visionDir)
      ? readdirSync(visionDir).find((f) => /\.(jpe?g|png|webp)$/i.test(f))
      : undefined;
    if (!visionDir || !image) {
      report.errors.push(`card ${e.id}: no staged image for ${card.image_object_id}`);
      continue;
    }
    const ext = image.split(".").pop()!.toLowerCase().replace("jpeg", "jpg");
    cpSync(join(visionDir, image), join(STAGE, PLACE_DIR, e.folder, `card.${ext}`));
    report.files++;
    // the credit shown under the card on the landing page (required for CC BY/BY-SA)
    const visionMeta = join(visionDir, "metadata.json");
    if (existsSync(visionMeta)) {
      const vm = JSON.parse(readFileSync(visionMeta, "utf8")) as { attribution?: string; source_url?: string };
      if (vm.attribution) {
        write(`${PLACE_DIR}/${e.folder}/card-credit.txt`, `Photo: ${vm.attribution}\n${vm.source_url ?? ""}\n`);
      }
    }
  }
  if (cards) console.log(`[pull] room settings: ${cards} rooms${plan.room_greetings ? " (with greetings)" : ""}`);
  console.log(`[pull] objects: ${objects.length}; images: ${report.images}, skipped ${report.images_skipped.length}`);

  // shared libraries
  write(`${LIBRARY_DIR}/metadata.json`, json({ namespace: "global" }));
  for (const [libId, titles] of Object.entries(plan.libraries)) {
    const lib = libName.get(libId);
    if (!lib) {
      report.errors.push(`pull.json library ${libId} is not in manifest.json`);
      continue;
    }
    const dir = `${LIBRARY_DIR}/${libId.replace(/^lib-/, "")}`;
    write(`${dir}/metadata.json`, json({ library_id: libId, library_name: lib.name, covers: lib.covers }));
    write(`${dir}/wikipedia/metadata.json`, json(WIKIPEDIA_FOLDER_META));
    for (const t of titles) {
      const a = articleCache.get(t);
      if (a) writeArticle(`${dir}/wikipedia`, a);
    }
  }
  for (const [libId, books] of Object.entries(plan.library_archive ?? {})) {
    if (!plan.libraries[libId]) {
      report.errors.push(`pull.json library_archive ${libId} is not in pull.json libraries`);
      continue;
    }
    const dir = `${LIBRARY_DIR}/${libId.replace(/^lib-/, "")}`;
    for (const book of books) {
      try {
        const doc = await fetchArchiveText(book.id);
        const text = applyExcerpt(doc.text, book.excerpt);
        if (text == null) throw new Error(`excerpt markers not found: ${JSON.stringify(book.excerpt)}`);
        const folder = `${dir}/books/${book.folder ?? book.id}`;
        write(`${folder}/metadata.json`, json({
          source_publisher: "Internet Archive (public domain)",
          license: "Public domain (US)",
          source_type: "historical",
          source_year: book.source_year,
        }));
        const head = `${book.title} (${book.author}, ${book.source_year})`;
        const chunks = chunkParagraphs(text, CHUNK_CHARS).map((c) => `${head}\n\n${c}`);
        for (let i = 0; i < chunks.length; i += CHUNKS_PER_FILE) {
          const part = String(i / CHUNKS_PER_FILE + 1).padStart(2, "0");
          writeText(`${folder}/part-${part}.md`, {
            title: book.title,
            source_title: `${book.title}, ${book.author} (${book.source_year})`,
            source_url: doc.url,
            attribution: `${book.author}, ${book.title} (${book.source_year}), public domain, via Internet Archive`,
            retrieved_at: TODAY,
          }, chunks.slice(i, i + CHUNKS_PER_FILE));
        }
        console.log(`[pull] library book ${book.id}: ${chunks.length} chunks`);
      } catch (err) {
        report.errors.push(`library book ${book.id}: ${String(err)}`);
      }
    }
  }

  if (plan.artists_library) await writeArtists(plan.artists_library, artists, libraryTitles, libName);

  writeFileSync(join(STAGE, `pull-report-${venue}.json`), json({ ...report, http: stats }));
  console.log(`[pull] done: ${report.files} files, ${report.chunks} chunks; http ${JSON.stringify(stats)}`);
  if (report.wikipedia_missing.length) console.log(`[pull] missing on Wikipedia: ${report.wikipedia_missing.join("; ")}`);
  if (report.errors.length) console.log(`[pull] errors:\n  ${report.errors.join("\n  ")}`);
}

/** 2D works get the ingest's "artwork" vision prompt; the rest "artifact". */
const FLAT_TYPES = /painting|drawing|print|pastel|miniature|watercolou?r|etching|engraving|panel|fresco|manuscript|illumination|tapestr|stained/i;

/**
 * Met mode: the object's Met CC0 photos (primary first, then other views)
 * in <object>/vision/, one visual description each at ingest.
 */
async function writeMetImages(folder: string, o: ObjectRow) {
  const m = o.met!;
  const urls = metImageUrls(m, plan.met?.images_per_object ?? 3);
  if (urls.length === 0) {
    report.images_skipped.push(`${o.label}: ${m.isPublicDomain ? "no image" : "not public domain"} (Met ${m.objectID})`);
    return;
  }
  const flat = o.types.some((t) => FLAT_TYPES.test(t));
  let written = 0;
  for (const [i, url] of urls.entries()) {
    try {
      const bytes = await downloadMetImage(url);
      writeBinary(`${folder}/vision/${slugify(o.label)}${i ? `-${i + 1}` : ""}.jpg`, bytes);
      report.images++;
      written++;
    } catch (err) {
      report.errors.push(`met image ${url}: ${String(err)}`);
    }
  }
  if (written) {
    write(`${folder}/vision/metadata.json`, json({
      ...(flat ? { object_type: "artwork" } : {}),
      source_title: `${o.label} (The Met, ${m.accessionNumber})`,
      source_url: m.objectURL,
      source_publisher: "The Metropolitan Museum of Art",
      license: "CC0 (Met Open Access)",
      attribution: "The Metropolitan Museum of Art, Open Access (CC0)",
      retrieved_at: TODAY,
    }));
  }
}

/**
 * The object's Commons image in <object>/vision/, where the ingest writes a
 * visual description of it. Its metadata.json carries the image's license
 * and attribution onto the description chunks.
 */
async function writeImage(
  folder: string,
  o: ObjectRow,
  img: CommonsImage | undefined,
) {
  if (!img) {
    report.images_skipped.push(`${o.label}: File:${o.image} not found on Commons`);
    return;
  }
  if (!img.free) {
    report.images_skipped.push(`${o.label}: File:${img.file} is ${img.licenseShort || img.license || "unlicensed"}`);
    return;
  }
  const ext = /\.(jpe?g|png|webp)$/i.exec(img.imageUrl)?.[1]?.toLowerCase().replace("jpeg", "jpg");
  if (!ext) {
    report.images_skipped.push(`${o.label}: File:${img.file} has no jpg/png/webp rendition`);
    return;
  }
  try {
    const bytes = await downloadImage(img);
    const flat = o.types.some((t) => FLAT_TYPES.test(t));
    write(`${folder}/vision/metadata.json`, json({
      ...(flat ? { object_type: "artwork" } : {}),
      source_title: `File:${img.file}`,
      source_url: img.pageUrl,
      source_publisher: "Wikimedia Commons",
      license: img.licenseShort || img.license,
      attribution: `${img.artist?.replace(/[.\s]+$/, "") || "Unknown author"}, ${img.licenseShort || img.license}, via Wikimedia Commons`,
      retrieved_at: TODAY,
    }));
    writeBinary(`${folder}/vision/${slugify(o.label)}.${ext}`, bytes);
    report.images++;
  } catch (err) {
    report.errors.push(`commons ${img.file}: ${String(err)}`);
  }
}

/**
 * One folder per artist under _library/artists/: Wikidata facts (CC0) for
 * everyone, the English Wikipedia biography unless a topic library already
 * has that article, and the Getty ULAN biography (ODC-By) for artists with
 * no Wikipedia biography or only a stub (under THIN_ARTICLE_CHARS). Folders are only added or overwritten,
 * never removed, because the library is shared by every venue.
 */
async function writeArtists(
  libId: string,
  artists: ArtistRow[],
  libraryTitles: string[],
  libName: Map<string, Manifest["libraries"][number]>,
) {
  const lib = libName.get(libId);
  if (!lib) {
    report.errors.push(`pull.json artists_library ${libId} is not in manifest.json`);
    return;
  }
  const dir = `${LIBRARY_DIR}/${libId.replace(/^lib-/, "")}`;
  write(`${dir}/metadata.json`, json({ library_id: libId, library_name: lib.name, covers: lib.covers }));

  // canonical titles already staged in a topic library (redirects resolved)
  const inTopics = new Set(
    libraryTitles.map((t) => articleCache.get(t)?.title).filter((t): t is string => !!t),
  );
  const THIN_ARTICLE_CHARS = 1500;
  const articleChars = (a: ArtistRow) => {
    const art = a.enwiki ? articleCache.get(a.enwiki) : null;
    return art ? art.sections.reduce((n, s) => n + s.text.length, 0) : 0;
  };
  const needsUlan = artists.filter((a) => articleChars(a) < THIN_ARTICLE_CHARS);
  // Getty's endpoint is sometimes down: go on without ULAN biographies
  const ulan = await loadUlan(
    needsUlan.map((a) => a.ulan).filter((u): u is string => !!u),
  ).catch((err) => {
    report.errors.push(`getty ulan (biographies skipped): ${String(err).slice(0, 200)}`);
    return new Map<string, UlanBio>();
  });

  const counts = { artists: 0, wikipedia: 0, in_topic_library: 0, ulan: 0, facts_only: 0 };
  for (const a of artists) {
    const folder = `${dir}/${slugify(a.label)}-${a.qid.toLowerCase()}`;
    write(`${folder}/metadata.json`, json({ artist: a.label, artist_wikidata: a.qid }));
    writeText(`${folder}/wikidata.md`, {
      title: a.label,
      source_title: `${a.label} (Wikidata ${a.qid})`,
      source_url: `https://www.wikidata.org/wiki/${a.qid}`,
      source_publisher: "Wikidata",
      license: "CC0",
      retrieved_at: TODAY,
      wikidata: a.qid,
    }, [artistSentence(a)]);
    counts.artists++;

    const article = a.enwiki ? articleCache.get(a.enwiki) : null;
    if (article && inTopics.has(article.title)) {
      counts.in_topic_library++;
    } else if (article) {
      writeArticle(folder, article);
      counts.wikipedia++;
    }
    const u = a.ulan && articleChars(a) < THIN_ARTICLE_CHARS ? ulan.get(a.ulan) : undefined;
    // scope notes can be curator scraps ("Comment on works: Religious?")
    const note = u?.note && u.note.length >= 60 ? u.note : null;
    const text = [u?.bio && `${a.label}: ${u.bio}.`, note].filter(Boolean).join("\n\n");
    if (text) {
      writeText(`${folder}/ulan.md`, {
        title: a.label,
        source_title: `${a.label} (Getty ULAN ${a.ulan})`,
        source_url: `http://vocab.getty.edu/page/ulan/${a.ulan}`,
        source_publisher: "Getty Union List of Artist Names",
        license: "ODC-By 1.0",
        attribution: "Getty Union List of Artist Names (ULAN), J. Paul Getty Trust, ODC-By 1.0",
        source_type: "reference",
        retrieved_at: TODAY,
      }, [text]);
      counts.ulan++;
    } else if (!article) {
      counts.facts_only++;
    }
  }
  console.log(`[pull] artists: ${JSON.stringify(counts)}`);
  Object.assign(report, { artists: counts });

  // deeper material for chosen artists, staged in _more/ for review
  const deep = { artists: 0, articles: 0, books: 0, chunks: 0 };
  const chunksBefore = report.chunks;
  for (const [qid, extra] of Object.entries(plan.artist_deep ?? {})) {
    const a = artists.find((x) => x.qid === qid);
    if (!a) {
      report.errors.push(`artist_deep ${qid} (${extra.name}): not an artist in this collection`);
      continue;
    }
    const more = `${dir}/${slugify(a.label)}-${a.qid.toLowerCase()}/_more`;
    deep.artists++;
    if (extra.wikipedia?.length) {
      write(`${more}/wikipedia/metadata.json`, json(WIKIPEDIA_FOLDER_META));
      for (const t of extra.wikipedia) {
        const article = articleCache.get(t);
        if (article) {
          writeArticle(`${more}/wikipedia`, article);
          deep.articles++;
        }
      }
    }
    for (const book of extra.archive ?? []) {
      try {
        const doc = await fetchArchiveText(book.id);
        const folder = `${more}/books/${book.id}`;
        write(`${folder}/metadata.json`, json({
          source_publisher: "Internet Archive (public domain)",
          license: "Public domain (US)",
          source_type: "historical",
          source_year: book.source_year,
        }));
        const head = `${book.title} (${book.author}, ${book.source_year})`;
        const chunks = chunkParagraphs(doc.text, CHUNK_CHARS).map((c) => `${head}\n\n${c}`);
        for (let i = 0; i < chunks.length; i += CHUNKS_PER_FILE) {
          const part = String(i / CHUNKS_PER_FILE + 1).padStart(2, "0");
          writeText(`${folder}/part-${part}.md`, {
            title: book.title,
            source_title: `${book.title}, ${book.author} (${book.source_year})`,
            source_url: doc.url,
            attribution: `${book.author}, ${book.title} (${book.source_year}), public domain, via Internet Archive`,
            retrieved_at: TODAY,
          }, chunks.slice(i, i + CHUNKS_PER_FILE));
        }
        deep.books++;
      } catch (err) {
        report.errors.push(`artist_deep book ${book.id}: ${String(err)}`);
      }
    }
  }
  deep.chunks = report.chunks - chunksBefore;
  if (deep.artists) {
    console.log(`[pull] artist depth: ${JSON.stringify(deep)}`);
    Object.assign(report, { artist_deep: deep });
  }
}

main().catch((err) => {
  console.error("[pull] stopped:", err);
  console.error("Re-run to resume: finished requests are cached.");
  process.exit(1);
});
