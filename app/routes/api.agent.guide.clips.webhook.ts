import { handleGuideClipsWebhook } from "~/server/api.agent.guide.webhook.server";

// Temporary: the guide with recorded clips on, for the preview agent
// (docs/plans/recorded-clips.md). Goes away once the main route has clips.
export const action = handleGuideClipsWebhook;
