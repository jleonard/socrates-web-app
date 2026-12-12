/**
 * Pulls a venue's live QA data from Supabase (read-only) into
 * .tmp/qa/<exhibition>.json, for the live QA tracker artifact.
 *
 *   npx tsx app/scripts/qa/pull.ts koko-125 koko-london [--since 2026-11-25]
 *
 * Args: exhibition id, then its place id (place-level turns and funnel
 * events with that place are included too).
 *
 * Output: { pulled_at, turns[], sessions[], visitors[] }
 * - turns: guide answers from agent_history (details.location)
 * - sessions: funnel "conversation connected" + "conversation disconnected"
 * - visitors: per user_id, from funnel events, turns and promo redemptions
 *
 * Refreshing the koko-125 tracker (artifact d569ddeb-4d1c-47f3-a7dd-07c7cf0feaa5,
 * collections turns / sessions / visitors / bugs, doc meta/sync): write only
 * NEW turns and sessions with `set` (existing turn docs hold the team's
 * verdict/note), and `merge` changed visitors and meta/sync with ifVersion
 * (visitor docs may carry a `name` set from the page).
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const [exhibition, place] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const sinceArg = process.argv.indexOf("--since");
const since = sinceArg > 0 ? process.argv[sinceArg + 1] : "2026-11-20";
if (!exhibition || !place) {
  console.error("usage: pull.ts <exhibition_id> <place_id> [--since YYYY-MM-DD]");
  process.exit(1);
}

/** Internal testers (see memory: user-test-account, talk-ui-change-effect). */
const TESTERS: Record<string, string> = {
  "d4adc1af-828a-4692-802b-04ef2af8e9d9": "John (test)",
  "131e321e-2752-4459-9749-cbedaddaaa96": "internal tester",
};
/** Promo codes that belong to this exhibition. */
const PROMOS: Record<string, string[]> = { "koko-125": ["koko125"] };

const s = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!);

async function all<T>(q: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>) {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await q(from, from + 999);
    if (error) throw error;
    out.push(...(data ?? []));
    if (!data || data.length < 1000) return out;
  }
}

const places = [exhibition, place];

const history = await all<any>((a, b) =>
  s
    .from("agent_history")
    .select("id,created_at,user_id,conversation_id,query,response,response_time,query_classification,details")
    .gte("created_at", since)
    .or(`details->location->>exhibitionId.eq.${exhibition},details->location->>placeId.eq.${place}`)
    .order("created_at")
    .range(a, b),
);

const funnel = await all<any>((a, b) =>
  s
    .from("event_log")
    .select("created_at,user_id,conversation_id,event_message,event_details")
    .eq("event_type", "funnel")
    .gte("created_at", since)
    .in("event_details->>place", places)
    .order("created_at")
    .range(a, b),
);

const promoRows = PROMOS[exhibition]?.length
  ? await all<any>((a, b) =>
      s.from("access").select("created_at,user_id,promo_code").in("promo_code", PROMOS[exhibition]).range(a, b),
    )
  : [];

const short = (u: string | null) => (u ? u.slice(0, 8) : "anon");
const city = (c: any) => {
  if (!c?.lat) return null;
  if (Math.abs(c.lat - 51.51) < 0.4 && Math.abs(c.long + 0.12) < 0.5) return "London";
  if (Math.abs(c.lat - 40.75) < 0.4 && Math.abs(c.long + 73.97) < 0.4) return "New York";
  if (Math.abs(c.lat - 53.48) < 0.3 && Math.abs(c.long + 2.24) < 0.3) return "Manchester";
  return `${c.lat.toFixed(2)},${c.long.toFixed(2)}`;
};

const turns = history.map((r) => {
  const d = r.details ?? {};
  return {
    id: String(r.id),
    at: r.created_at,
    user: r.user_id,
    conv: r.conversation_id,
    q: r.query,
    a: r.response,
    mode: (r.query_classification ?? "").replace("guide:", ""),
    lang: d.language_used ?? null,
    lang_detected: d.language_detected ?? null,
    location: d.location?.exhibitionId ?? d.location?.placeId ?? null,
    city: city(d.location?.coords),
    search_query: d.query?.search ?? null,
    said: d.query?.visitor_words_corrected ?? d.query?.visitor_words ?? null,
    sources: d.retrieval?.counts?.final ?? null,
    first_token_ms: d.timing?.first_token_ms ?? null,
    total_ms: d.timing?.total_ms ?? r.response_time ?? null,
    error: d.answer?.error ?? null,
    test: !!(r.user_id && TESTERS[r.user_id]),
  };
});

const sessionMap = new Map<string, any>();
for (const e of funnel) {
  const conv = e.conversation_id ?? e.event_details?.conversation_id;
  if (!conv) continue;
  const x = sessionMap.get(conv) ?? { id: conv, user: e.user_id, place: e.event_details?.place };
  if (e.event_message === "conversation connected") {
    x.at = e.created_at;
    x.connect_ms = e.event_details?.connect_ms ?? null;
  }
  if (e.event_message === "conversation disconnected") {
    const d = e.event_details ?? {};
    x.ended = e.created_at;
    x.at ??= new Date(Date.parse(e.created_at) - (d.duration_ms ?? 0)).toISOString();
    Object.assign(x, {
      duration_ms: d.duration_ms ?? null,
      reason: d.reason ?? null,
      messages: d.messages ?? null,
      user_transcripts: d.user_transcripts ?? null,
      first_speech_ms: d.first_speech_ms ?? null,
    });
  }
  sessionMap.set(conv, x);
}
// the agent's conversation_id arg is LLM-filled and doesn't match ElevenLabs'
// id, so a turn belongs to the user's session whose time window contains it
const sessionList = [...sessionMap.values()];
for (const t of turns as any[]) {
  const ts = Date.parse(t.at);
  const hit = sessionList.find(
    (x) => x.user === t.user && x.at && ts >= Date.parse(x.at) - 5000 && ts <= Date.parse(x.ended ?? x.at) + 60000 * (x.ended ? 0.1 : 30),
  );
  t.session = hit?.id ?? null;
}
const sessions = sessionList.map((x) => ({
  ...x,
  turns: (turns as any[]).filter((t) => t.session === x.id).length,
  test: !!(x.user && TESTERS[x.user]),
}));

const vis = new Map<string, any>();
const v = (u: string | null) => {
  const k = u ?? "anon";
  if (!vis.has(k))
    vis.set(k, { id: k, short: short(u), label: (u && TESTERS[u]) || null, test: !!(u && TESTERS[u]), first: null, last: null, page_shown: 0, start_pressed: 0, mic_denied: 0, sessions: 0, turns: 0, promo_at: null, cities: [] as string[] });
  return vis.get(k);
};
const seen = (x: any, at: string) => {
  if (!x.first || at < x.first) x.first = at;
  if (!x.last || at > x.last) x.last = at;
};
for (const e of funnel) {
  const x = v(e.user_id);
  seen(x, e.created_at);
  if (e.event_message === "page shown") x.page_shown++;
  if (e.event_message === "start pressed") x.start_pressed++;
  if (/mic (denied|blocked)/.test(e.event_message)) x.mic_denied++;
}
for (const t of sessions) v(t.user).sessions++;
for (const t of turns) {
  const x = v(t.user);
  x.turns++;
  seen(x, t.at);
  if (t.city && !x.cities.includes(t.city)) x.cities.push(t.city);
}
for (const p of promoRows) {
  const x = v(p.user_id);
  x.promo_at = p.created_at;
  seen(x, p.created_at);
}
const visitors = [...vis.values()];

mkdirSync(".tmp/qa", { recursive: true });
const out = { pulled_at: new Date().toISOString(), exhibition, place, since, turns, sessions, visitors };
writeFileSync(`.tmp/qa/${exhibition}.json`, JSON.stringify(out, null, 1));
console.log(
  `${exhibition}: ${turns.length} turns, ${sessions.length} sessions, ${visitors.length} visitors (${visitors.filter((x) => !x.test).length} non-test) -> .tmp/qa/${exhibition}.json`,
);
