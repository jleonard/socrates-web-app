/**
 * Replays the Dropbox ingest (app/server/ingest/ingest.server.ts) against
 * real Dropbox changes without touching production:
 *
 *   npx tsx app/scripts/ingest/replay.ts <snapshot.json> [latencyMs] [budgetMs]
 *
 * The snapshot holds copies of dropbox_assets, location_relationships and
 * dropbox_sync_cursor (read once from production). Dropbox is only listed
 * and downloaded from, which moves nothing: the stored cursor stays where it
 * is. Redis, S3, Pinecone and Sentry calls are recorded, not made. The real
 * syncRooms / dropboxOwned run against the in-memory tables.
 *
 * Runs the ingest call after call until it reports no more work, then
 * prints each run and the final state.
 */
import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { Dropbox } from "dropbox";
import type { SupabaseClient } from "@supabase/supabase-js";
import { dropboxOwned, syncRooms } from "~/utils/ragIngest/room.server";
import { type IngestDeps, type IngestReport, runIngest } from "~/server/ingest/ingest.server";
import { MemorySupabase } from "./memory.supabase";

const [snapshotPath, latency = "40", budget = "45000"] = process.argv.slice(2);
if (!snapshotPath) throw new Error("usage: replay.ts <snapshot.json> [latencyMs] [budgetMs]");

const snap = JSON.parse(readFileSync(snapshotPath, "utf-8"));
const mem = new MemorySupabase(
  {
    dropbox_assets: snap.assets,
    location_relationships: snap.location_relationships,
    dropbox_sync_cursor: snap.dropbox_sync_cursor,
    content_locations: snap.content_locations ?? [],
  },
  Number(latency),
);
const supabase = mem as unknown as SupabaseClient;

const dbx = new Dropbox({
  clientId: process.env.DROPBOX_APP_KEY,
  clientSecret: process.env.DROPBOX_APP_SECRET,
  refreshToken: process.env.DROPBOX_REFRESH_TOKEN,
});

const effects = {
  appliedRoomFiles: [] as { kind: string; exhibitionId: string; placeId: string; path: string; bytes: number }[],
  clearedRoomFiles: [] as string[],
  removedRooms: [] as string[],
  bumped: new Map<string, number>(),
  deletedVectors: 0,
  deletedClipPaths: [] as string[],
  warnings: [] as string[],
  downloads: 0,
};

const deps: IngestDeps = {
  supabase,
  dropbox: {
    listFolder: (arg) => dbx.filesListFolder(arg) as never,
    listFolderContinue: (arg) => dbx.filesListFolderContinue(arg) as never,
    async download(path) {
      effects.downloads++;
      return ((await dbx.filesDownload({ path })).result as unknown as { fileBinary: Buffer }).fileBinary;
    },
  },
  rooms: {
    syncRooms,
    dropboxOwned,
    async removeRooms(sb, ids) {
      const owned = [...(await dropboxOwned(sb, ids))];
      if (owned.length) await sb.from("location_relationships").delete().in("child_id", owned).eq("source", "dropbox");
      effects.removedRooms.push(...owned);
      return owned;
    },
    async applyRoomFile(_sb, file) {
      effects.appliedRoomFiles.push({ ...file, content: undefined, bytes: file.content.length } as never);
      return null;
    },
    async clearRoomFile(_sb, kind, id) {
      effects.clearedRoomFiles.push(`${id}:${kind}`);
    },
  },
  async bumpContentVersions(ids) {
    for (const id of ids) if (id) effects.bumped.set(id, (effects.bumped.get(id) ?? 0) + 1);
  },
  async deleteVectors(ids) {
    effects.deletedVectors += ids.length;
  },
  async deleteClipsByPath(_sb, paths) {
    effects.deletedClipPaths.push(...paths);
    return [];
  },
  warn: (m) => effects.warnings.push(m),
  log: () => {},
  now: () => Date.now(),
};

const runs: IngestReport[] = [];
for (let i = 0; i < 40; i++) {
  const before = mem.requests;
  const report = await runIngest(deps, { budgetMs: Number(budget) });
  runs.push(report);
  console.log(
    `run ${i + 1}: ${report.ms} ms, ${mem.requests - before} db requests, pages ${report.pages}, recorded ${report.recorded}, ` +
      `metadata ${report.metadata_applied}, settings ${report.room_files_applied}, libraries ${report.libraries_applied}, ` +
      `deleted ${report.deleted}, released ${report.released}, rate_limited ${report.rate_limited}, errors ${report.errors.length}, ` +
      `backlog ${JSON.stringify(report.backlog)}`,
  );
  if (report.errors.length) console.log("  errors:", report.errors.slice(0, 5));
  if (!report.more) break;
}

const out = snapshotPath.replace(/\.json$/, "") + ".after.json";
writeFileSync(
  out,
  JSON.stringify({ tables: mem.tables, effects: { ...effects, bumped: Object.fromEntries(effects.bumped) }, runs }),
);
console.log(`final state: ${out}`);
console.log({
  downloads: effects.downloads,
  roomFilesApplied: effects.appliedRoomFiles.length,
  cleared: effects.clearedRoomFiles.length,
  removedRooms: effects.removedRooms,
  bumpedIds: effects.bumped.size,
  deletedVectors: effects.deletedVectors,
  warnings: effects.warnings.slice(0, 10),
});
