/* eslint-disable @typescript-eslint/no-explicit-any -- untyped jsonb details */
/**
 * Recorded-clips QA (docs/plans/recorded-clips.md): prints each conversation
 * as a timeline of guide turns (details.clips), clip funnel steps and
 * clip_played events, then a funnel summary. Read-only.
 *
 *   npx tsx app/scripts/qa/clips.ts [--since 2026-12-12T15:00] [--user <uuid>] [--place frick-fragonard-room]
 *
 * Without --user, all users; without --place, every conversation that had a
 * clip candidate, offer or clip event.
 */
import "dotenv/config";
import { createClient } from "@supabase/supabase-js";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const since = arg("since") ?? new Date(Date.now() - 24 * 3600e3).toISOString();
const user = arg("user");
const place = arg("place");

const s = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!);

let turnsQ = s
  .from("agent_history")
  .select("created_at,user_id,conversation_id,query,response,details")
  .gte("created_at", since)
  .order("created_at");
if (user) turnsQ = turnsQ.eq("user_id", user);
if (place) turnsQ = turnsQ.or(`details->location->>exhibitionId.eq.${place},details->location->>placeId.eq.${place}`);

let eventsQ = s
  .from("event_log")
  .select("created_at,user_id,conversation_id,event_type,event_message,event_details")
  .gte("created_at", since)
  .or(
    "event_type.in.(clip_played,user_spoke,agent_spoke),event_message.like.clip %,event_message.like.conversation %",
  )
  .order("created_at");
if (user) eventsQ = eventsQ.eq("user_id", user);

const [turns, events] = await Promise.all([turnsQ, eventsQ]);
if (turns.error) throw turns.error;
if (events.error) throw events.error;

/**
 * conv: our conversation id (agent_history, clip_played, funnel events'
 * app_conversation_id), or null for rows that don't carry it (older funnel
 * events, user_spoke / agent_spoke): those join the same user's latest
 * conversation if it's under 15 minutes old.
 */
type Row = { at: string; conv: string | null; line: string; user: string | null; clip: boolean };
const rows: Row[] = [];
const short = (t: unknown, n = 90) => String(t ?? "").replace(/\s+/g, " ").slice(0, n);

for (const t of turns.data ?? []) {
  const c = (t.details as any)?.clips;
  if (!c && !place) continue;
  const cand = (c?.candidates ?? [])
    .map((x: any) => `${x.clip_id}@${Number(x.rerank ?? 0).toFixed(2)}`)
    .join(",");
  const bits = [
    c?.offer ? `OFFER ${c.offer.clip_id}/${c.offer.language}${c.offer_made === false ? " (not made)" : ""}` : null,
    c?.skipped ? `skip:${c.skipped}` : null,
    c?.heard?.length ? `heard:${c.heard.join(",")}` : null,
    c?.pending ? `pending:${c.pending}` : null,
    cand ? `cand:${cand}` : null,
    `lang:${(t.details as any)?.language_used ?? "?"}`,
    `clips_ms:${(t.details as any)?.timing?.clips_ms ?? "-"}`,
  ].filter(Boolean);
  rows.push({
    at: t.created_at,
    conv: t.conversation_id,
    user: t.user_id,
    clip: Boolean(c?.candidates?.length || c?.offer || c?.heard?.length),
    line: `TURN  Q: ${short(t.query, 70)}\n        A: ${short(t.response, 200)}\n        ${bits.join("  ")}`,
  });
}

const keep = ["clip_id", "result", "listened_s", "duration_s", "language", "language_arg", "gain", "mic_hold", "wait_timed_out", "disconnect_to_play_ms", "resume_connect_ms", "connect_ms", "reason", "for_clip", "stage", "error", "source", "resumed_after_clip", "place"];
for (const e of events.data ?? []) {
  const d = (e.event_details ?? {}) as any;
  const conv =
    d.app_conversation_id ?? (e.event_type === "clip_played" ? e.conversation_id : null);
  const name = e.event_type === "funnel" ? e.event_message : e.event_type;
  const text = e.event_type.endsWith("_spoke") ? ` "${short(e.event_message, 120)}"` : "";
  const info = keep
    .filter((k) => d[k] !== undefined && d[k] !== null)
    .map((k) => `${k}=${typeof d[k] === "object" ? JSON.stringify(d[k]) : d[k]}`);
  rows.push({
    at: e.created_at,
    conv,
    user: e.user_id,
    clip: /clip/.test(name),
    line: `${e.event_type.endsWith("_spoke") ? "  say" : "EVENT"} ${name}${text}  ${info.join(" ")}`,
  });
}

rows.sort((a, b) => a.at.localeCompare(b.at));
const latest = new Map<string, { conv: string; at: number }>();
for (const r of rows) {
  const key = r.user ?? "?";
  const t = Date.parse(r.at);
  if (r.conv) latest.set(key, { conv: r.conv, at: t });
  else {
    const l = latest.get(key);
    r.conv = l && t - l.at < 15 * 60e3 ? l.conv : `${key.slice(0, 8)}@${r.at.slice(0, 16)}`;
    if (l && r.conv === l.conv) l.at = t;
  }
}
const byConv = new Map<string, Row[]>();
for (const r of rows) byConv.set(r.conv!, [...(byConv.get(r.conv!) ?? []), r]);
// only conversations with some clip activity
for (const [k, list] of byConv) if (!list.some((r) => r.clip)) byConv.delete(k);

const funnel = { offered: 0, requested: 0, started: 0, finished: 0, stopped: 0, failed: 0, resumed: 0, resume_failed: 0 };
for (const [conv, list] of byConv) {
  console.log(`\n=== conversation ${conv}  user ${list[0].user ?? "?"}`);
  for (const r of list) {
    console.log(`${r.at.slice(11, 19)}  ${r.line}`);
    if (/OFFER (?!.*not made)/.test(r.line)) funnel.offered++;
    if (/EVENT clip requested/.test(r.line)) funnel.requested++;
    if (/EVENT clip started/.test(r.line)) funnel.started++;
    if (/EVENT clip_played .*result=finished/.test(r.line)) funnel.finished++;
    if (/EVENT clip_played .*result=stopped/.test(r.line)) funnel.stopped++;
    if (/EVENT clip play failed/.test(r.line)) funnel.failed++;
    if (/EVENT clip resumed/.test(r.line)) funnel.resumed++;
    if (/EVENT clip resume failed/.test(r.line)) funnel.resume_failed++;
  }
}
console.log(`\nsince ${since}: ${byConv.size} conversations`, funnel);
