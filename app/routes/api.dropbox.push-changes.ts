/*
 *  This route pushes changes made in Dropbox into the RAG
 *  It is the second half of the flow that starts with the /api/dropbox.ingest route, which gathers changes from Dropbox and stores them in the database.
 *  The flow:
 *    - n8n workflow "WW Prod - Check for changed Dropbox files" runs on a schedule and calls /api/dropbox.ingest
 *    - /api/dropbox.ingest gathers changes from Dropbox and stores them in the database
 *    - /api/dropbox.push-changes is called to process those changes and push them into the RAG
 */
import { Pinecone } from "@pinecone-database/pinecone";
import type { SupabaseClient } from "@supabase/supabase-js";
import { Dropbox } from "dropbox";
import exifr from "exifr";
import mammoth from "mammoth";
import OpenAI from "openai";
import { ActionFunctionArgs } from "react-router";
import type { Database } from "~/types/supabase";
import { bumpContentVersions } from "~/utils/cache/content.version.server";
import {
  DEFAULT_INGEST_INDEX,
  deleteFromIngestIndexes,
  INGEST_INDEXES,
} from "~/utils/pinecone";
import { clipIdFromPath, clipKind, isClipPath } from "~/utils/ragIngest/clip";
import { processClip } from "~/utils/ragIngest/clip.server";
import { describeImage, ocrImage } from "~/utils/ragIngest/vision.server";
import { isIgnoredPath } from "~/utils/ragIngest/ignored.path";
import { runLane } from "~/utils/ragIngest/lanes";
import {
  enforceLibraryRules,
  isLibraryPath,
  LIBRARIES_FILE,
  splitFrontMatter,
} from "~/utils/ragIngest/library";
import { getSupabaseServiceRoleClient } from "~/utils/supabase.server";

const pinecone = new Pinecone({ apiKey: process.env.PINECONE_API_KEY! });

/*
 * Indexes a folder's metadata.json may route to with `"index": "..."`
 * (merged root → leaf like every other key). Unset = "wonderway", the venue
 * content the guide reads; "wonderway-about" is product content (how the app
 * works, privacy) read by the about agent, which queries namespace
 * "__default__". Anything else is rejected so a typo fails the file instead
 * of writing somewhere nothing reads.
 */
function indexFor(file: {
  metadata?: Record<string, unknown> | null;
  dropbox_path?: string | null;
}): string {
  const name = file.metadata?.index ?? DEFAULT_INGEST_INDEX;
  if (
    typeof name !== "string" ||
    !(INGEST_INDEXES as readonly string[]).includes(name)
  ) {
    throw new Error(
      `Unknown Pinecone index "${name}" in metadata.json for ${file.dropbox_path} (allowed: ${INGEST_INDEXES.join(", ")})`,
    );
  }
  return name;
}

const openai = new OpenAI({ apiKey: process.env.OPEN_AI_KEY });

const TEXT_EXTENSIONS = new Set(["txt", "md", "markdown", "docx"]);

const IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "webp"]);

export async function action({ request }: ActionFunctionArgs) {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  if (request.headers.get("x-api-key") !== "wonderway-2026") {
    return new Response("Unauthorized", { status: 401 });
  }

  const runStart = Date.now();

  try {
    const { supabase } = getSupabaseServiceRoleClient();
    // Photos (vision/OCR) and everything else are fetched separately, so a
    // long photo queue never hides the text behind it.
    const base = () =>
      supabase
        .from("dropbox_assets")
        .select("*")
        .eq("status", "process")
        .neq("name", "metadata.json")
        .not("dropbox_file_id", "is", null)
        .not("name", "is", null);
    const [visual, other] = await Promise.all([
      base()
        .or("dropbox_folder.like.*vision*,dropbox_folder.like.*ocr*")
        .order("id", { ascending: true })
        .limit(MAX_HEAVY),
      base()
        .not("dropbox_folder", "like", "%vision%")
        .not("dropbox_folder", "like", "%ocr%")
        .order("id", { ascending: true })
        .limit(MAX_LIGHT),
    ]);
    if (visual.error) throw visual.error;
    if (other.error) throw other.error;

    const seen = new Set<number>();
    const queued = [...(visual.data ?? []), ...(other.data ?? [])].filter(
      (r) => !seen.has(r.id) && !!seen.add(r.id),
    );

    if (queued.length === 0) {
      return new Response("No files to process", { status: 200 });
    }

    // Each group stays in queue (id) order.
    const clips = queued.filter((r) => fileCost(r) === "clip").slice(0, MAX_CLIPS);
    const heavy = queued.filter((r) => fileCost(r) === "heavy");
    const light = queued.filter((r) => fileCost(r) === "light");

    const ctx: ProcessingContext = {
      supabase,
      dbx: new Dropbox({
        clientId: process.env.DROPBOX_APP_KEY,
        clientSecret: process.env.DROPBOX_APP_SECRET,
        refreshToken: process.env.DROPBOX_REFRESH_TOKEN,
      }),
      metadataCache: new Map<string, any>(),
      touchedLocations: new Set<string>(),
    };

    const run = async (row: (typeof queued)[number]) => {
      const fileStart = Date.now();
      let status: string;

      // One file's failure must not stop the run or stay at the head of
      // the queue: mark it "error" and move on. It is re-queued when the
      // file changes in Dropbox, or by resetting its status.
      try {
        status = await processFile(row, ctx);
      } catch (error) {
        console.error(
          `[push-changes] failed ${row.dropbox_path}:`,
          error instanceof Error ? error.message : error,
        );
        status = "error";
      }

      try {
        await updateProcessingStatus(status, row.dropbox_file_id!, supabase);
      } catch (error) {
        console.error(`[push-changes] status update failed:`, error);
      }

      return { name: row.name, status, ms: Date.now() - fileStart };
    };

    // Lanes run side by side; each only starts a file while its worst case
    // still fits the budget (Vercel kills the function at its max duration,
    // and a killed run can't record a status).
    const lane = (rows: typeof queued, concurrency: number, worstMs: number) =>
      runLane(rows, { concurrency, worstMs, budgetMs: SAFE_LIMIT_MS, runStart }, run);
    const lanes = await Promise.all([
      lane(clips, 1, CLIP_WORST_MS),
      lane(heavy, HEAVY_CONCURRENCY, HEAVY_WORST_MS),
      lane(light, LIGHT_CONCURRENCY, LIGHT_WORST_MS),
    ]);
    const results = lanes.flatMap((l) => l.done);
    const deferred = lanes.reduce((n, l) => n + l.deferred, 0);

    // Content changed for these locations: retire their cached guide answers.
    await bumpContentVersions([...ctx.touchedLocations]);

    console.log("[push-changes] run", {
      ms: Date.now() - runStart,
      queued: queued.length,
      deferred,
      results,
    });

    return new Response(
      JSON.stringify({ processed: results.length, deferred, results }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    console.error("Error pushing changes to RAG:", error);
    return new Response("Internal Server Error", { status: 500 });
  }
}

// ─── batching ────────────────────────────────────────────────────────────────

/** Max clip files (translation + TTS per language) per run. */
const MAX_CLIPS = 3;

/** Max vision/OCR files fetched per run (the budget usually stops sooner). */
const MAX_HEAVY = 150;

/** Max text/location/clip files fetched per run. */
const MAX_LIGHT = 300;

/** Vision/OCR calls in flight at once: the time is spent waiting on OpenAI. */
const HEAVY_CONCURRENCY = 6;

/** Text files in flight at once (download + embed + Pinecone writes). */
const LIGHT_CONCURRENCY = 3;

/**
 * Stop starting new files once elapsed + a file's worst case would pass this.
 * Keep it ~30s under the Vercel function max duration (300s, set in the
 * project's Settings → Functions). If that limit is ever lowered, lower this
 * too with PUSH_CHANGES_SAFE_LIMIT_MS, or runs are killed mid-file.
 */
const SAFE_LIMIT_MS = Number(process.env.PUSH_CHANGES_SAFE_LIMIT_MS ?? 270_000);

/** Vision/OCR worst case: the OpenAI call timeout (vision.server.ts) + embed + writes. */
const HEAVY_WORST_MS = 30_000;

/**
 * Clip worst case: translation, then TTS of a few minutes of audio (the
 * languages run in parallel) + upload + embed + writes.
 */
const CLIP_WORST_MS = 40_000;

/** Text/location worst case: download + embed + writes. */
const LIGHT_WORST_MS = 5_000;

function fileExtension(name: string | null) {
  return name?.split(".").pop()?.toLowerCase() ?? "";
}

/**
 * Clip = a recorded-clip script (TTS). Heavy = an OpenAI vision call
 * (vision/OCR folders). Everything else is light.
 */
function fileCost(row: {
  name: string | null;
  dropbox_folder: string | null;
  dropbox_path: string | null;
}) {
  if (isClipPath(row.dropbox_path)) return "clip";
  const folder = row.dropbox_folder ?? "";
  const isImage = IMAGE_EXTENSIONS.has(fileExtension(row.name));
  return isImage && (folder.includes("vision") || folder.includes("ocr"))
    ? "heavy"
    : "light";
}

type DropboxAssetRow = Database["public"]["Tables"]["dropbox_assets"]["Row"];

/** Merged folder metadata; null when the folder has no metadata.json. */
type FolderMetadata = Record<string, unknown> | null;

type ProcessingFile = Omit<DropboxAssetRow, "metadata"> & {
  metadata: Record<string, unknown>;
  extension: string;
  doc_source: string;
  binary?: Buffer;
  download_link?: string;
};

type ProcessingContext = {
  supabase: SupabaseClient;
  dbx: Dropbox;
  metadataCache: Map<string, FolderMetadata>;
  /** Place/exhibition ids whose content this run changed. */
  touchedLocations: Set<string>;
};

/**
 * Processes one queued file and returns its new status. Throws on failure;
 * the caller records "error".
 */
async function processFile(
  row: DropboxAssetRow,
  ctx: ProcessingContext,
): Promise<string> {
  const { supabase, dbx, metadataCache } = ctx;

  const folder = row.dropbox_folder;
  if (!folder) return "skipped";

  // Staging/review folders (any "_" segment) are filtered out at ingest;
  // this only guards rows recorded before that rule existed.
  if (isIgnoredPath(row.dropbox_path)) return "ignore";

  // Config files are read by the ingest route, never embedded. Only rows
  // recorded before that rule existed reach here.
  if (row.name === LIBRARIES_FILE) return "ignore";

  // Room settings files (prompt.md, greeting.txt, card.jpg… in a room
  // folder) are applied by the ingest route, never embedded.
  if ((row.metadata as { room_file?: unknown } | null)?.room_file) return "ignore";

  // Get the metadata for this file's folder
  let metadata = metadataCache.get(folder);
  if (metadata === undefined) {
    metadata = await getMetadataForFolder(folder, supabase);
    metadataCache.set(folder, metadata);
  }
  if (metadata === null) return "skipped";

  const file: ProcessingFile = {
    ...row,
    // Copy: processing sets per-file fields (e.g. chunk_type) on metadata,
    // and the cached object is shared by every file in the folder this run.
    metadata: { ...metadata },
    extension: fileExtension(row.name),
    doc_source: "dropbox",
  };

  // Library files need a library_id and no venue ids; venue files no
  // library_id. Throws, so the file is marked "error".
  enforceLibraryRules(row.dropbox_path ?? folder, file.metadata);

  for (const key of ["place_id", "exhibition_id", "library_id"]) {
    const id = file.metadata[key];
    if (typeof id === "string" && id) ctx.touchedLocations.add(id);
  }

  if (isClipPath(file.dropbox_path)) {
    const response = await dbx.filesDownload({ path: file.dropbox_path! });
    file.binary = (
      response.result as unknown as { fileBinary: Buffer }
    ).fileBinary;
    return (await processClipFile(file, supabase)) ? "success" : "process";
  }

  if (TEXT_EXTENSIONS.has(file.extension)) {
    // Text files need the binary
    const response = await dbx.filesDownload({ path: file.dropbox_path! });
    file.binary = (
      response.result as unknown as { fileBinary: Buffer }
    ).fileBinary;

    return (await processTextFile(file, supabase)) ? "success" : "process";
  }

  if (!IMAGE_EXTENSIONS.has(file.extension)) return "skipped";

  if (folder.includes("location")) {
    // Location images need the binary for EXIF/GPS
    const response = await dbx.filesDownload({ path: file.dropbox_path! });
    file.binary = (
      response.result as unknown as { fileBinary: Buffer }
    ).fileBinary;

    return await processLocationImage(file, supabase);
  }

  if (folder.includes("vision") || folder.includes("ocr")) {
    // Vision/OCR only need a URL.
    // Don't download the image into the Vercel function.
    const downloadLink = await dbx.filesGetTemporaryLink({
      path: file.dropbox_path!,
    });
    file.download_link = downloadLink.result.link;

    const processed = folder.includes("vision")
      ? await processImageDescription(file, supabase)
      : await processImageOcr(file, supabase);

    return processed ? "success" : "process";
  }

  return "skipped";
}

async function updateProcessingStatus(
  status: string,
  dropbox_file_id: string,
  supabase: SupabaseClient,
) {
  const { error } = await supabase
    .from("dropbox_assets")
    .upsert(
      { status, dropbox_file_id, processed_at: new Date().toISOString() },
      { onConflict: "dropbox_file_id" },
    );
  if (error) {
    throw new Error(
      `Failed to upsert status for ${dropbox_file_id}: ${error.message}`,
    );
  }
}

async function processTextFile(file: any, supabase: SupabaseClient) {
  const text = await getTextFromFile(file);
  // Per-file source details (title, url, license…) from optional front
  // matter, merged over the folder metadata. Stripped before chunking, so
  // its `---` lines are never read as chunk separators.
  const { body, data } =
    file.extension === "docx"
      ? { body: text, data: {} }
      : splitFrontMatter(text, file.dropbox_path);
  Object.assign(file.metadata, data);
  return await pushTextToPinecone(file, body, supabase);
}

/**
 * A recorded clip (utils/ragIngest/clip.ts): voiced and registered first,
 * then embedded as ONE chunk (`chunk_type: clip`), never split on `---`.
 * The guide keeps clip chunks out of its answers and offers them instead.
 */
async function processClipFile(
  file: ProcessingFile,
  supabase: SupabaseClient,
) {
  const path = file.dropbox_path ?? "";
  const dropboxFileId = file.dropbox_file_id;
  if (!dropboxFileId) throw new Error(`Clip without a Dropbox file id: ${path}`);
  if (isLibraryPath(path)) {
    throw new Error(`Library clips aren't supported yet: ${path}`);
  }
  const { body, data } = splitFrontMatter(await getTextFromFile(file), path, {
    clip: true,
  });
  const text = body.trim();
  if (!text) {
    await clearFileVectors(file, supabase);
    return true;
  }

  const { kind, teaser, ...sourceKeys } = data;
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  // its own title, not one inherited from the folder's metadata.json
  const title = str(sourceKeys.title);
  if (!title) throw new Error(`Clip without a front matter title: ${path}`);
  Object.assign(file.metadata, sourceKeys);
  const md = file.metadata;
  const clipId = clipIdFromPath(path);
  const clip_kind = clipKind(kind, path);

  const voiced = await processClip(supabase, {
    clipId,
    kind: clip_kind,
    title,
    teaser: str(teaser),
    text,
    sourceLanguage: str(md.language) ?? "en",
    placeId: str(md.place_id),
    exhibitionId: str(md.exhibition_id),
    objectId: str(md.object_id),
    dropboxFileId,
    dropboxPath: path,
  });

  md.chunk_type = "clip";
  md.clip_id = clipId;
  md.clip_kind = clip_kind;
  if (voiced.teaser) md.clip_teaser = voiced.teaser;
  md.scope ??= md.object_id ? "object" : "venue";
  return await pushTextToPinecone(file, text, supabase, { single: true });
}

async function processLocationImage(
  file: any,
  supabase: SupabaseClient,
): Promise<"success" | "skipped"> {
  const gps = await exifr.gps(file.binary);

  // No GPS won't fix itself on retry; "process" would block the queue.
  if (gps?.latitude == null || gps?.longitude == null) {
    console.warn(`[push-changes] no GPS in ${file.dropbox_path}, skipping`);
    return "skipped";
  }

  const object_id = file.metadata["object_id"] ?? file.dropbox_file_id;

  const baseRecord = {
    object_id,
    latitude: gps.latitude,
    longitude: gps.longitude,
    dropbox_file_id: file.dropbox_file_id,
    dropbox_path: file.dropbox_path,
    geom: `SRID=4326;POINT(${gps.longitude} ${gps.latitude})`,
    modified_at: new Date().toISOString(),
  };

  const groupIds = [
    file.metadata["exhibition_id"],
    file.metadata["place_id"],
  ].filter(Boolean);

  for (const group_id of groupIds) {
    const { error } = await supabase
      .from("content_locations")
      .upsert(
        { ...baseRecord, group_id },
        { onConflict: "group_id,object_id" },
      );
    if (error) {
      throw new Error(
        `Failed to upsert content_location for group ${group_id}, object ${object_id}: ${error.message}`,
      );
    }
  }
  return "success";
}

async function processImageDescription(file: any, supabase: SupabaseClient) {
  if (file?.download_link) {
    const type = file.metadata?.object_type
      ? file.metadata?.object_type
      : "artifact";
    const text = await describeImage(file.download_link, type, file.metadata);
    file.metadata.chunk_type = "visual_description";
    return await pushTextToPinecone(file, text, supabase);
  } else {
    return false;
  }
}

async function processImageOcr(file: any, supabase: SupabaseClient) {
  if (file?.download_link) {
    const text = await ocrImage(file.download_link);
    console.log("OCR : ", text);
    if (text === "NO_TEXT_FOUND") {
      // Nothing to index, but not a failure — don't retry forever. Clear
      // any chunks from an earlier run that did find text, so they don't
      // linger with stale metadata.
      await clearFileVectors(file, supabase);
      return true;
    }
    file.metadata.chunk_type = "ocr";
    return await pushTextToPinecone(file, text, supabase);
  } else {
    return false;
  }
}

async function getMetadataForFolder(folder: string, supabase: SupabaseClient) {
  const folderPaths = getFolderHierarchy(folder);

  const { data: metadataRecords, error: metadataError } = await supabase
    .from("dropbox_assets")
    .select("dropbox_folder, metadata")
    .eq("name", "metadata.json")
    .in("dropbox_folder", folderPaths);

  if (metadataError) {
    throw metadataError;
  }

  if (!metadataRecords || metadataRecords.length === 0) {
    return null;
  }

  metadataRecords.sort(
    (a, b) => a.dropbox_folder.length - b.dropbox_folder.length,
  );

  const merged = {};

  for (const record of metadataRecords) {
    Object.assign(merged, record.metadata ?? {});
  }
  return merged;
}

function getFolderHierarchy(folder: string): string[] {
  const parts = folder.split("/").filter(Boolean);

  return parts.map((_, index) => {
    return "/" + parts.slice(0, index + 1).join("/");
  });
}

/* takes a file with a binary and returns the text string */
async function getTextFromFile(file: any): Promise<string> {
  const extension = file.extension;

  if (extension === "docx") {
    const result = await mammoth.extractRawText({ buffer: file.binary });
    return result.value;
  }

  // txt, md, markdown are all plain text — just decode the buffer
  return file.binary.toString("utf-8");
}

const MAX_CHARS = 6000; // ~1500 tokens, safety margin under OpenAI + Pinecone limits

function splitOversized(text: string): string[] {
  if (text.length <= MAX_CHARS) return [text];

  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  const pieces: string[] = [];
  let current = "";

  for (const para of paragraphs) {
    if ((current + "\n\n" + para).length > MAX_CHARS && current.length > 0) {
      pieces.push(current.trim());
      current = para;
    } else {
      current = current ? current + "\n\n" + para : para;
    }
  }
  if (current.trim().length > 0) pieces.push(current.trim());

  return pieces;
}

async function getEmbeddings(chunks: string[]): Promise<number[][]> {
  const response = await openai.embeddings.create({
    model: "text-embedding-3-large",
    input: chunks,
  });
  return response.data.map((d) => d.embedding);
}

/*
 * Removes every vector previously written for this file and clears its
 * stored pinecone_ids. Used when a re-run produces nothing to index.
 */
async function clearFileVectors(file: any, supabase: SupabaseClient) {
  if (!file.pinecone_ids || file.pinecone_ids.length === 0) return;

  await deleteFromIngestIndexes(file.pinecone_ids);

  const { error } = await supabase
    .from("dropbox_assets")
    .upsert(
      { dropbox_file_id: file.dropbox_file_id, pinecone_ids: [] },
      { onConflict: "dropbox_file_id" },
    );

  if (error) {
    throw new Error(
      `Failed to clear pinecone_ids for ${file.dropbox_file_id}: ${error.message}`,
    );
  }
}

/*
 * shared by image visual description processing and generic text file splitting
 */
async function pushTextToPinecone(
  file: any,
  text: string,
  supabase: SupabaseClient,
  // one chunk, as is (clips: the whole script is the hit)
  opts: { single?: boolean } = {},
) {
  const chunks = opts.single
    ? [text.trim()].filter(Boolean)
    : text
        .split("---")
        .map((c) => c.trim())
        .filter(Boolean)
        .flatMap(splitOversized);
  if (chunks.length === 0) {
    // Empty file: nothing to index, but not a failure. Returning false here
    // left the file in "process" (retried every run) with its old vectors
    // still live, so clear them and mark it done.
    await clearFileVectors(file, supabase);
    return true;
  }
  // if this file's already been processed before, clean up its old
  // vectors first so a shrinking/changed chunk count doesn't leave
  // orphaned records behind under stale ids
  // Resolve before deleting anything: a bad index leaves old vectors alone
  const indexName = indexFor(file);
  if (file.pinecone_ids && file.pinecone_ids.length > 0) {
    await deleteFromIngestIndexes(file.pinecone_ids);
  }
  const embeddings = await getEmbeddings(chunks);

  const vectors = chunks.map((chunkText, i) => ({
    id: `${file.dropbox_file_id}_chunk_${i}`,
    values: embeddings[i],
    metadata: {
      ...file.metadata,
      // ISO 639-1 language of the text; set `language` in a folder's
      // metadata.json for non-English content (e.g. "es")
      language: file.metadata?.language ?? "en",
      text: chunkText,
      chunk_index: i,
      chunk_count: chunks.length,
      dropbox_file_id: file.dropbox_file_id,
      dropbox_path: file.dropbox_path,
      source_name: file.name,
    },
  }));

  const namespace = file.metadata?.namespace ? file.metadata.namespace : "global";

  await pinecone.index(indexName).namespace(namespace).upsert(vectors);

  const pineconeIds = vectors.map((v) => v.id);

  const { error } = await supabase
    .from("dropbox_assets")
    .upsert(
      { dropbox_file_id: file.dropbox_file_id, pinecone_ids: pineconeIds },
      { onConflict: "dropbox_file_id" },
    );

  if (error) {
    throw new Error(
      `Failed to save pinecone_ids for ${file.dropbox_file_id}: ${error.message}`,
    );
  }

  return true;
}
