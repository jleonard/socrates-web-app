/**
 * The production dependencies of the backlog ingest (ingest.server.ts):
 * the app's Dropbox account, the service-role Supabase client, room
 * handling, Pinecone, the cache-version counters and Sentry.
 */
import * as Sentry from "@sentry/react-router";
import { Dropbox } from "dropbox";
import { bumpContentVersions } from "~/utils/cache/content.version.server";
import { deleteFromIngestIndexes } from "~/utils/pinecone";
import { deleteClipsByPath } from "~/utils/ragIngest/clip.server";
import {
  applyRoomFile,
  clearRoomFile,
  dropboxOwned,
  removeRooms,
  syncRooms,
} from "~/utils/ragIngest/room.server";
import { getSupabaseServiceRoleClient } from "~/utils/supabase.server";
import type { IngestDeps } from "./ingest.server";

export function productionIngestDeps(): IngestDeps {
  const dbx = new Dropbox({
    clientId: process.env.DROPBOX_APP_KEY,
    clientSecret: process.env.DROPBOX_APP_SECRET,
    refreshToken: process.env.DROPBOX_REFRESH_TOKEN,
  });
  const { supabase } = getSupabaseServiceRoleClient();

  return {
    supabase,
    dropbox: {
      listFolder: (arg) => dbx.filesListFolder(arg) as never,
      listFolderContinue: (arg) => dbx.filesListFolderContinue(arg) as never,
      download: async (path) =>
        ((await dbx.filesDownload({ path })).result as unknown as { fileBinary: Buffer }).fileBinary,
    },
    rooms: { syncRooms, removeRooms, dropboxOwned, applyRoomFile, clearRoomFile },
    bumpContentVersions,
    deleteVectors: deleteFromIngestIndexes,
    deleteClipsByPath,
    warn(message) {
      console.error(message);
      Sentry.captureMessage(message, "warning");
    },
    log: (message) => console.log(message),
    now: () => Date.now(),
  };
}
