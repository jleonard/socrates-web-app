/**
 * Dropbox sync endpoint, called by n8n ("WW Prod - Check for changed Dropbox
 * files"). Each call records Dropbox changes and applies as much config
 * (metadata.json, rooms, libraries.json, deletions) as fits in its time
 * budget; the rest waits in dropbox_assets for the next call. Content goes
 * to push-changes once no config is pending. See app/server/ingest/ and
 * docs/plans/ingest-backlog.md.
 *
 * Responds 200 with the run's report; `more: true` means work is waiting
 * and calling again soon drains it faster.
 */
import * as Sentry from "@sentry/react-router";
import { ActionFunctionArgs, data } from "react-router";
import { productionIngestDeps } from "~/server/ingest/deps.server";
import { runIngest } from "~/server/ingest/ingest.server";

export async function action({ request }: ActionFunctionArgs) {
  if (request.method !== "POST") {
    return data({ error: "Method not allowed" }, { status: 405 });
  }

  if (request.headers.get("x-api-key") !== "wonderway-2026") {
    return data({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const report = await runIngest(productionIngestDeps());
    if (report.errors.length) {
      Sentry.captureMessage(`Dropbox ingest: ${report.errors.length} errors (retried next run)`, {
        level: "warning",
        extra: { errors: report.errors.slice(0, 20) },
      });
    }
    return data({ success: true, ...report });
  } catch (error) {
    Sentry.captureException(error);
    console.error("Dropbox sync failed:", error);
    return data({ error: "Internal server error" }, { status: 500 });
  }
}
