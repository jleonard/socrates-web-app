/**
 * Dropbox ingest as a backlog (plan: docs/plans/ingest-backlog.md).
 *
 * The old ingest did a whole Dropbox sync in one request and advanced the
 * cursor only when everything had succeeded, so a big drop (The Met
 * Cloisters: 5,856 files, 2,282 metadata.json) could never finish inside
 * Vercel's 60 s and blocked every later change. Here each run does a bounded
 * amount of work and leaves the rest recorded in dropbox_assets:
 *
 * 1. RECORD: list Dropbox changes one page at a time, write one row per
 *    changed file, save that page's cursor. No downloads, so the cursor always
 *    moves. Config files (metadata.json, libraries.json, possible room
 *    settings files) become `config`; deleted files `delete`; content `held`.
 * 2. APPLY (only once the listing has caught up): metadata.json first,
 *    shallowest path first (a place before its rooms), then room settings
 *    files and libraries.json, then deletions, as many as fit in the budget.
 *    Each row leaves `config` / `delete` as it is done.
 * 3. RELEASE: when no `config` or `delete` row is left, `held` content
 *    becomes `process` and push-changes embeds it, so nothing is embedded
 *    with half-applied metadata.
 *
 * Nothing ties the cursor to the work any more: a bad file is marked
 * `ignore`/`error` and skipped, a Dropbox rate limit ends the run early, and
 * an infrastructure error leaves the row pending for the next run.
 *
 * Everything external comes in through `IngestDeps`, so the same code runs in
 * the route and in a replay against real Dropbox data with recorded side
 * effects (app/scripts/ingest/replay.ts).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Json } from "~/types/supabase";
import { isClipPath } from "~/utils/ragIngest/clip";
import { isIgnoredPath } from "~/utils/ragIngest/ignored.path";
import { LIBRARIES_FILE, parseLibrariesFile } from "~/utils/ragIngest/library";
import {
  InvalidRoomFile,
  type RoomFileKind,
  roomFileKind,
  roomIdFromMetadata,
} from "~/utils/ragIngest/room";
import type { RoomDefinition } from "~/utils/ragIngest/room.server";

// ─── statuses (dropbox_assets.status) ──────────────────────────────────────

export const STATUS = {
  /** config file recorded, not applied yet */
  config: "config",
  /** deleted in Dropbox; vectors, rooms and the row still to remove */
  delete: "delete",
  /** content waiting until no config/delete is pending */
  held: "held",
  /** content ready for push-changes */
  process: "process",
  /** config or settings applied (never embedded) */
  ignore: "ignore",
  error: "error",
} as const;

// ─── dependencies ──────────────────────────────────────────────────────────

type ListResult = {
  result: {
    entries: DropboxEntry[];
    cursor: string;
    has_more: boolean;
  };
};
export type DropboxEntry = {
  ".tag": "file" | "folder" | "deleted";
  name: string;
  path_lower?: string;
  id?: string;
};

export type IngestDeps = {
  supabase: SupabaseClient;
  dropbox: {
    listFolder(arg: { path: string; recursive: boolean; include_deleted: boolean }): Promise<ListResult>;
    listFolderContinue(arg: { cursor: string }): Promise<ListResult>;
    download(path: string): Promise<Buffer>;
  };
  rooms: {
    syncRooms(
      supabase: SupabaseClient,
      rooms: RoomDefinition[],
    ): Promise<{ owned: Set<string>; created: string[]; strapi: string[] }>;
    removeRooms(supabase: SupabaseClient, ids: string[]): Promise<string[]>;
    dropboxOwned(supabase: SupabaseClient, ids: string[]): Promise<Set<string>>;
    applyRoomFile(
      supabase: SupabaseClient,
      file: { kind: RoomFileKind; exhibitionId: string; placeId: string; path: string; content: Buffer },
    ): Promise<string | null>;
    clearRoomFile(supabase: SupabaseClient, kind: RoomFileKind, exhibitionId: string): Promise<void>;
  };
  bumpContentVersions(ids: (string | null | undefined)[]): Promise<void>;
  deleteVectors(ids: string[]): Promise<void>;
  deleteClipsByPath(supabase: SupabaseClient, paths: string[]): Promise<string[]>;
  /** A note worth seeing in Sentry (bad file skipped and so on). */
  warn(message: string): void;
  log(message: string): void;
  now(): number;
};

export type IngestOptions = {
  /** Stop starting new work after this many ms (Vercel allows 60 s). */
  budgetMs?: number;
  /** Stop listing new pages after this many ms, to leave time to apply. */
  recordBudgetMs?: number;
  root?: string;
};

export type IngestReport = {
  pages: number;
  recorded: number;
  marked_deleted: number;
  caught_up: boolean;
  metadata_applied: number;
  room_files_applied: number;
  libraries_applied: number;
  deleted: number;
  released: number;
  rate_limited: boolean;
  errors: string[];
  backlog: Record<string, number>;
  /** More work is waiting: call again. */
  more: boolean;
  ms: number;
};

// ─── tuning ────────────────────────────────────────────────────────────────

const DEFAULT_BUDGET_MS = Number(process.env.INGEST_SAFE_LIMIT_MS ?? 40_000);
const DEFAULT_RECORD_BUDGET_MS = 15_000;
const ROOT = "/wonderway rag";

/** PostgREST filters travel in the URL: keep `in` lists short. */
const PATH_BATCH = 50;
const FOLDER_BATCH = 25;
/** Rows per bulk upsert. */
const UPSERT_BATCH = 500;
/** Rows per select page (PostgREST's default max is 1,000). */
const SELECT_PAGE = 1000;
/** Parallel Dropbox downloads; low enough to stay clear of rate limits. */
const DOWNLOAD_CONCURRENCY = 8;
/** metadata.json files applied per step (then the budget is checked again). */
const METADATA_STEP = 40;
/** Room settings / libraries.json files applied per step. */
const SETTINGS_STEP = 16;
/** Time kept back for the steps after apply (counts, release). */
const RESERVE_MS = 4_000;

const CONFIG_NAMES = new Set(["metadata.json", LIBRARIES_FILE]);

class RateLimited extends Error {}

// ─── run ───────────────────────────────────────────────────────────────────

export async function runIngest(deps: IngestDeps, options: IngestOptions = {}): Promise<IngestReport> {
  const start = deps.now();
  const budget = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const recordBudget = Math.min(options.recordBudgetMs ?? DEFAULT_RECORD_BUDGET_MS, budget);
  const elapsed = () => deps.now() - start;
  const timeLeft = () => budget - elapsed() > RESERVE_MS;

  const report: IngestReport = {
    pages: 0,
    recorded: 0,
    marked_deleted: 0,
    caught_up: false,
    metadata_applied: 0,
    room_files_applied: 0,
    libraries_applied: 0,
    deleted: 0,
    released: 0,
    rate_limited: false,
    errors: [],
    backlog: {},
    more: false,
    ms: 0,
  };
  const ctx: Ctx = { deps, report, timeLeft };

  report.caught_up = await record(ctx, options.root ?? ROOT, () => elapsed() < recordBudget);

  // Applying before the listing has caught up could apply a room's metadata
  // before its place's is even recorded.
  if (report.caught_up) {
    try {
      const metadataDone = await applyMetadata(ctx);
      if (metadataDone && timeLeft()) await applySettings(ctx);
      if (timeLeft()) await applyDeletions(ctx);
    } catch (error) {
      if (error instanceof RateLimited) report.rate_limited = true;
      else report.errors.push(`apply: ${describe(error)}`);
    }
    try {
      await release(ctx);
    } catch (error) {
      report.errors.push(`release: ${describe(error)}`);
    }
  }

  report.backlog = await backlog(deps.supabase).catch((error) => {
    report.errors.push(`backlog: ${describe(error)}`);
    return {};
  });
  report.more =
    !report.caught_up ||
    (report.backlog[STATUS.config] ?? 0) > 0 ||
    (report.backlog[STATUS.delete] ?? 0) > 0 ||
    (report.backlog[STATUS.held] ?? 0) > 0;
  report.ms = elapsed();
  deps.log(`[ingest] ${JSON.stringify({ ...report, errors: report.errors.slice(0, 5) })}`);
  return report;
}

type Ctx = { deps: IngestDeps; report: IngestReport; timeLeft: () => boolean };

// ─── 1. record ─────────────────────────────────────────────────────────────

/** Lists and records changes page by page. True when the listing caught up. */
async function record(ctx: Ctx, root: string, mayContinue: () => boolean): Promise<boolean> {
  const { deps, report } = ctx;
  const { supabase } = deps;

  const { data: cursorRow, error: cursorError } = await supabase
    .from("dropbox_sync_cursor")
    .select("cursor")
    .eq("id", 1)
    .single();
  if (cursorError) throw new Error(`cursor: ${describe(cursorError)}`);

  let cursor: string | null = (cursorRow as { cursor: string | null } | null)?.cursor ?? null;
  for (;;) {
    let page: ListResult;
    try {
      page = cursor
        ? await deps.dropbox.listFolderContinue({ cursor })
        : await deps.dropbox.listFolder({ path: root, recursive: true, include_deleted: true });
    } catch (error) {
      if (cursor && dropboxErrorTag(error) === "reset") {
        // Dropbox invalidated the cursor: start over with a full scan.
        // Everything is recorded again; unchanged config re-applies.
        deps.warn("Dropbox cursor was reset: full scan");
        cursor = null;
        continue;
      }
      if (isRateLimit(error)) {
        report.rate_limited = true;
        return false;
      }
      throw error;
    }

    await recordEntries(ctx, page.result.entries);
    report.pages++;

    const { error } = await supabase
      .from("dropbox_sync_cursor")
      .update({ cursor: page.result.cursor, updated_at: new Date(deps.now()).toISOString() })
      .eq("id", 1);
    if (error) throw new Error(`cursor update: ${describe(error)}`);
    cursor = page.result.cursor;

    if (!page.result.has_more) return true;
    if (!mayContinue()) return false;
  }
}

async function recordEntries(ctx: Ctx, entries: DropboxEntry[]) {
  const { deps, report } = ctx;
  const { supabase } = deps;
  const stamp = new Date(deps.now()).toISOString();

  // The last entry for a path wins (a file deleted and re-added in one page).
  const last = new Map<string, DropboxEntry>();
  for (const entry of entries) {
    if (entry[".tag"] === "folder" || !entry.path_lower) continue;
    // a deleted folder: its files are reported one by one when they matter
    if (entry[".tag"] === "deleted" && !entry.name.includes(".")) continue;
    if (isIgnoredPath(entry.path_lower)) continue;
    last.set(entry.path_lower, entry);
  }

  const deleted: string[] = [];
  const rows: Record<string, unknown>[] = [];
  for (const [path, entry] of last) {
    if (entry[".tag"] === "deleted") {
      deleted.push(path);
      continue;
    }
    if (!entry.id) continue;
    rows.push({
      name: entry.name,
      dropbox_file_id: entry.id,
      dropbox_path: path,
      dropbox_folder: folderOf(path),
      modified_time: stamp,
      status: isConfigName(entry.name) ? STATUS.config : STATUS.held,
    });
  }

  for (const batch of batches(deleted, PATH_BATCH)) {
    const { error } = await supabase
      .from("dropbox_assets")
      .update({ status: STATUS.delete })
      .in("dropbox_path", batch);
    if (error) throw new Error(`mark deleted: ${describe(error)}`);
  }
  report.marked_deleted += deleted.length;

  for (const batch of batches(rows, UPSERT_BATCH)) {
    const { error } = await supabase
      .from("dropbox_assets")
      .upsert(batch, { onConflict: "dropbox_file_id" });
    if (error) throw new Error(`record files: ${describe(error)}`);
  }
  report.recorded += rows.length;
}

/** metadata.json, libraries.json and anything that could be a room settings file. */
function isConfigName(name: string) {
  return CONFIG_NAMES.has(name) || !!roomFileKind(name);
}

// ─── 2a. apply metadata.json ───────────────────────────────────────────────

type AssetRow = {
  id: number;
  name: string | null;
  dropbox_file_id: string | null;
  dropbox_path: string | null;
  dropbox_folder: string | null;
  metadata: Json | null;
  pinecone_ids: string[] | null;
  status: string | null;
};

/** Applies pending metadata.json, shallowest first. True when none is left. */
async function applyMetadata(ctx: Ctx): Promise<boolean> {
  const { deps, report } = ctx;
  const { supabase } = deps;
  const pending = (await selectAll(supabase, (q) =>
    q.eq("status", STATUS.config).eq("name", "metadata.json"),
  )).sort((a, b) => depth(a.dropbox_folder) - depth(b.dropbox_folder) || a.id - b.id);

  for (let i = 0; i < pending.length; i += METADATA_STEP) {
    if (!ctx.timeLeft()) return false;
    const step = pending.slice(i, i + METADATA_STEP);

    type Applied = { row: AssetRow; metadata: Json | null; previousRoomId: string | null };
    const applied: Applied[] = [];
    const settled: { row: AssetRow; status: string }[] = [];
    let rateLimited = false;

    await forEachConcurrently(step, DOWNLOAD_CONCURRENCY, async (row) => {
      if (rateLimited) return;
      try {
        const text = (await deps.dropbox.download(row.dropbox_path!)).toString("utf-8");
        let metadata: Json | null;
        try {
          metadata = text.trim() ? (JSON.parse(text) as Json) : {};
        } catch {
          // keep the metadata stored before; fixing the file is a new change
          deps.warn(`Invalid metadata.json skipped: ${row.dropbox_path}`);
          metadata = null;
        }
        applied.push({ row, metadata, previousRoomId: roomIdFromMetadata(row.metadata) });
      } catch (error) {
        if (isRateLimit(error)) rateLimited = true;
        else if (isNotFound(error)) settled.push({ row, status: STATUS.ignore }); // gone: its delete follows
        else if (isPathError(error)) {
          // can't be fixed by retrying; a new change to the file brings it back
          deps.warn(`metadata.json skipped (${describe(error)}): ${row.dropbox_path}`);
          settled.push({ row, status: STATUS.error });
        } else report.errors.push(`metadata ${row.dropbox_path}: ${describe(error)}`); // retried next run
      }
    });

    // Content already embedded under these folders is re-embedded once all
    // config is applied (held now, released later).
    const changedFolders = applied.filter((a) => a.metadata !== null).map((a) => a.row.dropbox_folder!);
    await holdFolders(supabase, changedFolders);

    await forEachConcurrently(applied, DOWNLOAD_CONCURRENCY, (a) =>
      updateRow(
        supabase,
        a.row.id,
        a.metadata === null ? { status: STATUS.ignore } : { status: STATUS.ignore, metadata: a.metadata },
      ),
    );
    await setStatus(supabase, settled);
    report.metadata_applied += applied.length;

    await applyRooms(ctx, applied.filter((a) => a.metadata !== null).map((a) => ({
      folder: a.row.dropbox_folder!,
      path: a.row.dropbox_path!,
      metadata: a.metadata,
      previousRoomId: a.previousRoomId,
    })));

    if (rateLimited) throw new RateLimited();
  }
  return (await countStatus(supabase, STATUS.config, "metadata.json")) === 0;
}

/**
 * Rooms defined (or no longer defined) by the metadata.json just applied:
 * their location_relationships rows; for a room created now, its settings
 * files already in the folder are queued to be applied.
 */
async function applyRooms(
  ctx: Ctx,
  applied: { folder: string; path: string; metadata: Json | null; previousRoomId: string | null }[],
) {
  const { deps } = ctx;
  const { supabase } = deps;
  const defs: (RoomDefinition & { folder: string })[] = [];
  const retired: string[] = [];

  for (const a of applied) {
    const id = roomIdFromMetadata(a.metadata);
    if (a.previousRoomId && a.previousRoomId !== id) retired.push(a.previousRoomId);
    if (!id) continue;
    const placeId = stringOrNull((await mergedMetadataForFolder(supabase, a.folder)).place_id);
    if (!placeId) {
      deps.warn(`Room outside a place skipped: ${a.path}`);
      continue;
    }
    defs.push({
      exhibitionId: id,
      placeId,
      name: stringOrNull((a.metadata as Record<string, unknown> | null)?.exhibition_name),
      folder: a.folder,
    });
  }
  if (defs.length === 0 && retired.length === 0) return;

  const defined = new Set(defs.map((d) => d.exhibitionId));
  const stillDefined = await roomsDefinedByLiveMetadata(supabase, retired);
  const removed = await deps.rooms.removeRooms(
    supabase,
    retired.filter((id) => !defined.has(id) && !stillDefined.has(id)),
  );
  const synced = await deps.rooms.syncRooms(supabase, defs);
  if (synced.strapi.length) deps.log(`[ingest] rooms managed in Strapi, left alone: ${synced.strapi.join(", ")}`);

  const createdFolders = defs.filter((d) => synced.created.includes(d.exhibitionId)).map((d) => d.folder);
  if (createdFolders.length) {
    for (const id of synced.created) {
      for (const kind of ["prompt", "greeting", "mispronunciations"] as const) {
        await deps.rooms.clearRoomFile(supabase, kind, id);
      }
    }
    // Settings files already in a new room's folder (a renamed staging
    // folder, or a room Strapi used to own) are applied as settings, and any
    // vectors they had as content go.
    const stale: string[] = [];
    const requeue: number[] = [];
    for (const batch of batches(createdFolders, FOLDER_BATCH)) {
      const { data, error } = await supabase
        .from("dropbox_assets")
        .select("id, name, status, pinecone_ids")
        .in("dropbox_folder", batch);
      if (error) throw new Error(`room files lookup: ${describe(error)}`);
      for (const row of (data ?? []) as AssetRow[]) {
        if (!roomFileKind(row.name) || row.status === STATUS.delete) continue;
        stale.push(...(row.pinecone_ids ?? []));
        if (row.status !== STATUS.config) requeue.push(row.id);
      }
    }
    if (stale.length) await deps.deleteVectors(stale);
    for (const batch of batches(requeue, PATH_BATCH)) {
      const { error } = await supabase
        .from("dropbox_assets")
        .update({ status: STATUS.config, pinecone_ids: [] })
        .in("id", batch);
      if (error) throw new Error(`requeue room files: ${describe(error)}`);
    }
  }
  await deps.bumpContentVersions([...synced.owned, ...removed]);
}

// ─── 2b. apply room settings files and libraries.json ──────────────────────

async function applySettings(ctx: Ctx) {
  const { deps, report } = ctx;
  const { supabase } = deps;
  const pending = await selectAll(supabase, (q) =>
    q.eq("status", STATUS.config).neq("name", "metadata.json"),
  );

  for (let i = 0; i < pending.length; i += SETTINGS_STEP) {
    if (!ctx.timeLeft()) return;
    const step = pending.slice(i, i + SETTINGS_STEP);
    const rooms = await roomsForFolders(
      supabase,
      step.filter((r) => roomFileKind(r.name)).map((r) => r.dropbox_folder!),
    );
    const owned = await deps.rooms.dropboxOwned(
      supabase,
      [...rooms.values()].map((r) => r.exhibitionId),
    );
    const touched: string[] = [];
    let rateLimited = false;

    await forEachConcurrently(step, DOWNLOAD_CONCURRENCY, async (row) => {
      if (rateLimited) return;
      const path = row.dropbox_path!;
      try {
        if (row.name === LIBRARIES_FILE) {
          const update = await libraryRow(ctx, row);
          await updateRow(supabase, row.id, update.fields);
          if (update.location) touched.push(update.location);
          report.libraries_applied++;
          return;
        }

        const kind = roomFileKind(row.name)!;
        const room = rooms.get(row.dropbox_folder!);
        if (!room) {
          // not in a room folder: an ordinary content file after all
          await updateRow(supabase, row.id, { status: STATUS.held });
          return;
        }
        const ownedHere = owned.has(room.exhibitionId);
        if (ownedHere) {
          const content = await deps.dropbox.download(path);
          try {
            const note = await deps.rooms.applyRoomFile(supabase, { kind, path, content, ...room });
            if (note) deps.warn(note);
          } catch (error) {
            if (!(error instanceof InvalidRoomFile)) throw error;
            deps.warn(`Invalid room file skipped: ${path}`);
          }
          touched.push(room.exhibitionId);
        }
        await updateRow(supabase, row.id, {
          status: STATUS.ignore,
          pinecone_ids: [],
          metadata: {
            room_file: kind,
            exhibition_id: room.exhibitionId,
            ...(ownedHere ? {} : { skipped: "strapi" }),
          },
        });
        report.room_files_applied++;
      } catch (error) {
        if (isRateLimit(error)) rateLimited = true;
        else if (isNotFound(error)) await updateRow(supabase, row.id, { status: STATUS.ignore });
        else if (isPathError(error)) {
          deps.warn(`Settings file skipped (${describe(error)}): ${path}`);
          await updateRow(supabase, row.id, { status: STATUS.error });
        } else report.errors.push(`settings ${path}: ${describe(error)}`); // retried next run
      }
    });

    await deps.bumpContentVersions(touched);
    if (rateLimited) throw new RateLimited();
  }
}

/** A libraries.json row's new fields, and the location it subscribes. */
async function libraryRow(
  ctx: Ctx,
  row: AssetRow,
): Promise<{ fields: Record<string, unknown>; location: string | null }> {
  const { deps } = ctx;
  const path = row.dropbox_path!;
  const text = (await deps.dropbox.download(path)).toString("utf-8");
  let libraries: string[];
  try {
    libraries = parseLibrariesFile(text.trim() ? JSON.parse(text) : { libraries: [] }, path);
  } catch {
    deps.warn(`Invalid libraries.json skipped: ${path}`);
    return { fields: { status: STATUS.ignore }, location: null };
  }
  const inherited = await mergedMetadataForFolder(deps.supabase, row.dropbox_folder!);
  const placeId = stringOrNull(inherited.place_id);
  const exhibitionId = stringOrNull(inherited.exhibition_id);
  if (!placeId) {
    deps.warn(`libraries.json outside a place skipped: ${path}`);
    return { fields: { status: STATUS.ignore }, location: null };
  }
  return {
    fields: {
      status: STATUS.ignore,
      metadata: { libraries, place_id: placeId, ...(exhibitionId ? { exhibition_id: exhibitionId } : {}) },
    },
    location: exhibitionId ?? placeId,
  };
}

// ─── 2c. apply deletions ───────────────────────────────────────────────────

async function applyDeletions(ctx: Ctx) {
  const { deps, report } = ctx;
  const { supabase } = deps;
  const pending = await selectAll(supabase, (q) => q.eq("status", STATUS.delete));

  for (const step of batches(pending, PATH_BATCH)) {
    if (!ctx.timeLeft()) return;
    const paths = step.map((r) => r.dropbox_path!).filter(Boolean);

    // Rooms: a deleted metadata.json retires its room, unless live metadata
    // still defines it (the folder moved); a deleted settings file undoes
    // what it set, unless a live file of that kind still sets it.
    const roomIds = step
      .filter((r) => r.name === "metadata.json")
      .map((r) => roomIdFromMetadata(r.metadata))
      .filter((id): id is string => !!id);
    const stillDefined = await roomsDefinedByLiveMetadata(supabase, roomIds);
    const removed = await deps.rooms.removeRooms(
      supabase,
      roomIds.filter((id) => !stillDefined.has(id)),
    );

    const settings = step
      .map((r) => (r.metadata ?? {}) as Record<string, unknown>)
      .filter(
        (m) =>
          typeof m.room_file === "string" &&
          typeof m.exhibition_id === "string" &&
          !m.skipped &&
          !removed.includes(m.exhibition_id),
      ) as { room_file: RoomFileKind; exhibition_id: string }[];
    const liveSettings = await liveRoomFiles(supabase, settings.map((m) => m.exhibition_id));
    const owned = await deps.rooms.dropboxOwned(supabase, settings.map((m) => m.exhibition_id));
    const cleared: string[] = [];
    for (const m of settings) {
      if (!owned.has(m.exhibition_id)) continue;
      if (liveSettings.has(`${m.exhibition_id}:${m.room_file}`)) continue;
      await deps.rooms.clearRoomFile(supabase, m.room_file, m.exhibition_id);
      cleared.push(m.exhibition_id);
    }

    const clipLocations = await deps.deleteClipsByPath(supabase, paths.filter(isClipPath));
    const locations = await locationIdsForFolders(supabase, step.map((r) => r.dropbox_folder));
    await deps.bumpContentVersions([...removed, ...cleared, ...clipLocations, ...locations]);

    const vectors = [...new Set(step.flatMap((r) => r.pinecone_ids ?? []))];
    if (vectors.length) await deps.deleteVectors(vectors);

    const { error: locationError } = await supabase
      .from("content_locations")
      .delete()
      .in("dropbox_path", paths);
    if (locationError) throw new Error(`delete content locations: ${describe(locationError)}`);

    const { error } = await supabase
      .from("dropbox_assets")
      .delete()
      .in("id", step.map((r) => r.id));
    if (error) throw new Error(`delete rows: ${describe(error)}`);
    report.deleted += step.length;
  }
}

// ─── 3. release ────────────────────────────────────────────────────────────

/** Held content goes to push-changes once no config or deletion is pending. */
async function release(ctx: Ctx) {
  const { supabase } = ctx.deps;
  if ((await countStatus(supabase, STATUS.config)) > 0) return;
  if ((await countStatus(supabase, STATUS.delete)) > 0) return;
  const held = await countStatus(supabase, STATUS.held);
  if (held === 0) return;
  const { error } = await supabase
    .from("dropbox_assets")
    .update({ status: STATUS.process })
    .eq("status", STATUS.held);
  if (error) throw new Error(describe(error));
  ctx.report.released = held;
}

// ─── queries ───────────────────────────────────────────────────────────────

type Query = ReturnType<ReturnType<SupabaseClient["from"]>["select"]>;

/** Every matching dropbox_assets row, a page at a time. */
async function selectAll(supabase: SupabaseClient, filter: (q: Query) => Query): Promise<AssetRow[]> {
  const out: AssetRow[] = [];
  for (let from = 0; ; from += SELECT_PAGE) {
    const { data, error } = await filter(
      supabase
        .from("dropbox_assets")
        .select("id, name, dropbox_file_id, dropbox_path, dropbox_folder, metadata, pinecone_ids, status"),
    )
      .order("id", { ascending: true })
      .range(from, from + SELECT_PAGE - 1);
    if (error) throw new Error(`select: ${describe(error)}`);
    out.push(...((data ?? []) as AssetRow[]));
    if (!data || data.length < SELECT_PAGE) return out;
  }
}

async function countStatus(supabase: SupabaseClient, status: string, name?: string): Promise<number> {
  let q = supabase.from("dropbox_assets").select("id", { count: "exact", head: true }).eq("status", status);
  if (name) q = q.eq("name", name);
  const { count, error } = await q;
  if (error) throw new Error(`count ${status}: ${describe(error)}`);
  return count ?? 0;
}

async function backlog(supabase: SupabaseClient): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const status of [STATUS.config, STATUS.delete, STATUS.held, STATUS.process]) {
    out[status] = await countStatus(supabase, status);
  }
  return out;
}

async function updateRow(supabase: SupabaseClient, id: number, fields: Record<string, unknown>) {
  const { error } = await supabase.from("dropbox_assets").update(fields).eq("id", id);
  if (error) throw new Error(`update row ${id}: ${describe(error)}`);
}

async function setStatus(supabase: SupabaseClient, rows: { row: AssetRow; status: string }[]) {
  for (const { row, status } of rows) await updateRow(supabase, row.id, { status });
}

/**
 * Content already processed under these folders (and below) is held for
 * re-embedding with the new metadata. Config rows and room settings files
 * are left alone, and so are rows already pending.
 */
async function holdFolders(supabase: SupabaseClient, folders: string[]) {
  for (const batch of batches(outermostFolders(folders), FOLDER_BATCH)) {
    const filters = batch.flatMap((folder) => [
      `dropbox_folder.eq.${folder}`,
      `dropbox_folder.like.${folder}/*`,
    ]);
    const { error } = await supabase
      .from("dropbox_assets")
      .update({ status: STATUS.held })
      .or(filters.join(","))
      .in("status", [STATUS.process, "success", STATUS.error])
      .not("name", "in", `("metadata.json","${LIBRARIES_FILE}")`)
      .is("metadata->>room_file", null);
    if (error) throw new Error(`hold ${batch.length} folders: ${describe(error)}`);
  }
}

/** Room ids still defined by a metadata.json that isn't being deleted. */
async function roomsDefinedByLiveMetadata(supabase: SupabaseClient, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const batch of batches([...new Set(ids)], PATH_BATCH)) {
    const { data, error } = await supabase
      .from("dropbox_assets")
      .select("metadata, status")
      .eq("name", "metadata.json")
      .in("metadata->>exhibition_id", batch);
    if (error) throw new Error(`room lookup: ${describe(error)}`);
    for (const row of (data ?? []) as AssetRow[]) {
      if (row.status === STATUS.delete) continue;
      const id = roomIdFromMetadata(row.metadata);
      if (id) out.add(id);
    }
  }
  return out;
}

/** `${exhibitionId}:${kind}` for settings files still in place (applied or pending). */
async function liveRoomFiles(supabase: SupabaseClient, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const batch of batches([...new Set(ids)], PATH_BATCH)) {
    const { data, error } = await supabase
      .from("dropbox_assets")
      .select("metadata, status")
      .in("metadata->>exhibition_id", batch)
      .not("metadata->>room_file", "is", null);
    if (error) throw new Error(`room file lookup: ${describe(error)}`);
    for (const row of (data ?? []) as AssetRow[]) {
      if (row.status === STATUS.delete) continue;
      const m = (row.metadata ?? {}) as Record<string, unknown>;
      out.add(`${m.exhibition_id}:${m.room_file}`);
    }
  }
  return out;
}

/** Metadata a file in `folder` inherits: every metadata.json root → leaf, merged. */
async function mergedMetadataForFolder(supabase: SupabaseClient, folder: string): Promise<Record<string, unknown>> {
  const hierarchy = ancestors(folder);
  if (hierarchy.length === 0) return {};
  const { data, error } = await supabase
    .from("dropbox_assets")
    .select("dropbox_folder, metadata")
    .eq("name", "metadata.json")
    .in("dropbox_folder", hierarchy);
  if (error) throw new Error(`metadata lookup for ${folder}: ${describe(error)}`);
  const merged: Record<string, unknown> = {};
  for (const row of ((data ?? []) as AssetRow[]).sort((a, b) => depth(a.dropbox_folder) - depth(b.dropbox_folder))) {
    Object.assign(merged, (row.metadata ?? {}) as Record<string, unknown>);
  }
  return merged;
}

/** Folders that are rooms (own metadata.json sets exhibition_id) → room and place. */
async function roomsForFolders(
  supabase: SupabaseClient,
  folders: string[],
): Promise<Map<string, { exhibitionId: string; placeId: string }>> {
  const out = new Map<string, { exhibitionId: string; placeId: string }>();
  for (const batch of batches([...new Set(folders.filter(Boolean))], PATH_BATCH)) {
    const { data, error } = await supabase
      .from("dropbox_assets")
      .select("dropbox_folder, metadata")
      .eq("name", "metadata.json")
      .in("dropbox_folder", batch);
    if (error) throw new Error(`room folder lookup: ${describe(error)}`);
    for (const row of (data ?? []) as AssetRow[]) {
      const exhibitionId = roomIdFromMetadata(row.metadata);
      if (!exhibitionId || !row.dropbox_folder) continue;
      const placeId = stringOrNull((await mergedMetadataForFolder(supabase, row.dropbox_folder)).place_id);
      if (placeId) out.set(row.dropbox_folder, { exhibitionId, placeId });
    }
  }
  return out;
}

/** Place, exhibition and library ids that apply to these folders. Never throws. */
async function locationIdsForFolders(supabase: SupabaseClient, folders: (string | null)[]): Promise<string[]> {
  const all = new Set<string>();
  for (const folder of folders) for (const a of ancestors(folder ?? "")) all.add(a);
  const ids = new Set<string>();
  for (const batch of batches([...all], PATH_BATCH)) {
    const { data, error } = await supabase
      .from("dropbox_assets")
      .select("metadata")
      .eq("name", "metadata.json")
      .in("dropbox_folder", batch);
    if (error) return [...ids];
    for (const row of (data ?? []) as AssetRow[]) {
      const m = (row.metadata ?? {}) as Record<string, unknown>;
      for (const key of ["place_id", "exhibition_id", "library_id"]) {
        if (typeof m[key] === "string" && m[key]) ids.add(m[key] as string);
      }
    }
  }
  return [...ids];
}

// ─── helpers ───────────────────────────────────────────────────────────────

function folderOf(path: string) {
  return path.split("/").slice(0, -1).join("/");
}

function ancestors(folder: string): string[] {
  const parts = folder.split("/").filter(Boolean);
  return parts.map((_, i) => "/" + parts.slice(0, i + 1).join("/"));
}

function depth(folder: string | null) {
  return (folder ?? "").split("/").length;
}

/** Drops folders inside another folder in the list (the parent's LIKE covers them). */
function outermostFolders(folders: string[]): string[] {
  const kept: string[] = [];
  for (const folder of [...new Set(folders)].sort((a, b) => a.length - b.length)) {
    if (!kept.some((parent) => folder.startsWith(parent + "/"))) kept.push(folder);
  }
  return kept;
}

export function batches<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function forEachConcurrently<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** Supabase errors from an over-long URL have an empty message. */
function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  const e = error as { message?: string; code?: string; error_summary?: string } | null;
  return e?.message || e?.error_summary || e?.code || String(error) || "no message (request may be too long)";
}

function dropboxErrorTag(error: unknown): string | undefined {
  return (error as { error?: { error?: { ".tag"?: string }; ".tag"?: string } })?.error?.error?.[".tag"] ??
    (error as { error?: { ".tag"?: string } })?.error?.[".tag"];
}

function isRateLimit(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  return status === 429 || dropboxErrorTag(error) === "too_many_requests";
}

/** Dropbox 409: a problem with this path (restricted, malformed…), not a passing failure. */
function isPathError(error: unknown): boolean {
  return (error as { status?: number })?.status === 409;
}

function isNotFound(error: unknown): boolean {
  const s = JSON.stringify((error as { error?: unknown })?.error ?? "");
  return (error as { status?: number })?.status === 409 && s.includes("not_found");
}
