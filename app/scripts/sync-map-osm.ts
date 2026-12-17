/**
 * sync-map-osm.ts
 * ---------------
 * Copies operating info (opening hours, phone, website, address) from
 * OpenStreetMap onto `map_locations.osm`, for the venue card on /map.
 *
 * Venues are matched on the Wikidata id: OSM elements carry a `wikidata` tag.
 * Several elements can share one (a museum node and its building, say); only
 * those within MAX_DISTANCE_M of our pin count, venue-type elements first, and
 * each field comes from the first of them that has it.
 *
 * Writes only `osm`, `osm_synced_at` and, when empty, `timezone` (from
 * lat/lng). The hand-edited columns (`address`, `phone`, `website`,
 * `opening_hours`) are never touched and win over `osm` on the card.
 *
 * Schema: run app/scripts/map-operating-info.sql once first.
 *
 * Usage:
 *   npm run map:osm            # dry run: report only
 *   npm run map:osm -- --apply # write to Supabase, batch by batch
 *   npm run map:osm -- --apply --resume # skip rows synced in the last day
 *
 * Every run writes a JSON report to .tmp/ (matches, misses, hours OSM has
 * that don't parse).
 *
 * Data © OpenStreetMap contributors, ODbL: the card credits it.
 */

import tzlookup from "@photostructure/tz-lookup";
import { createClient } from "@supabase/supabase-js";
import "dotenv/config";
import { mkdirSync, writeFileSync } from "fs";
import OpeningHours from "opening_hours";
import { parseArgs } from "util";
import type { OsmInfo } from "../utils/map/osm.info";

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SECRET_KEY!,
);

// Public Overpass server; often at capacity, hence the backoff below. (The
// mirrors at overpass.private.coffee and overpass.kumi.systems returned
// errors instead of data when tried in Dec 2026.)
const OVERPASS = ["https://overpass-api.de/api/interpreter"];
const USER_AGENT = "WonderwayMapBuilder/1.0 (https://app.wonderway.ai)";
const BATCH = 50;
const PAUSE_MS = 3000; // between Overpass calls: it's a shared public server
const MAX_DISTANCE_M = 2000;

// Elements with one of these keys are the venue itself, not e.g. its building.
const VENUE_KEYS = ["tourism", "amenity", "historic", "leisure", "building"];

type Row = {
  id: number;
  name: string;
  wikidata_qid: string;
  lat: number;
  lng: number;
  country: string | null;
  timezone: string | null;
};

// For `PH` (public holiday) rules in opening hours when OSM has no
// addr:country. Add a country when a region in it is added to the map.
const COUNTRY_CODES: Record<string, string> = {
  "United States": "us",
  "United Kingdom": "gb",
  France: "fr",
  Spain: "es",
  Italy: "it",
  Germany: "de",
  Mexico: "mx",
  Canada: "ca",
};

type OsmElement = {
  type: "node" | "way" | "relation";
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags: Record<string, string>;
};

const { values: args } = parseArgs({
  options: {
    apply: { type: "boolean", default: false },
    resume: { type: "boolean", default: false },
  },
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function meters(aLat: number, aLng: number, bLat: number, bLng: number) {
  const rad = Math.PI / 180;
  const x = (bLng - aLng) * rad * Math.cos(((aLat + bLat) / 2) * rad);
  const y = (bLat - aLat) * rad;
  return Math.hypot(x, y) * 6_371_000;
}

function venueRank(tags: Record<string, string>) {
  const i = VENUE_KEYS.findIndex((k) => tags[k]);
  return i === -1 ? VENUE_KEYS.length : i;
}

async function overpass(qids: string[]): Promise<OsmElement[]> {
  const query = `[out:json][timeout:90];nwr["wikidata"~"^(${qids.join("|")})$"];out tags center;`;
  const MAX_ATTEMPTS = 6;
  for (let attempt = 1; ; attempt++) {
    const url = OVERPASS[(attempt - 1) % OVERPASS.length];
    let status = 0;
    let detail = "";
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "User-Agent": USER_AGENT,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "data=" + encodeURIComponent(query),
      });
      if (res.ok) {
        return ((await res.json()) as { elements: OsmElement[] }).elements;
      }
      status = res.status;
      detail = (await res.text()).slice(0, 300);
    } catch (e) {
      detail = String(e); // network error: worth a retry
    }
    const retryable = status === 0 || status === 429 || status >= 500;
    if (!retryable || attempt >= MAX_ATTEMPTS) {
      throw new Error(`Overpass ${status} (${url}): ${detail}`);
    }
    // Exponential backoff: 10 s, 20 s, 40 s, …
    const wait = 10_000 * 2 ** (attempt - 1);
    console.log(
      `  ${url} busy (${status || "network"}), retry in ${wait / 1000} s`,
    );
    await sleep(wait);
  }
}

function pick(row: Row, elements: OsmElement[]): OsmInfo | null {
  const near = elements
    .map((el) => {
      const lat = el.center?.lat ?? el.lat;
      const lon = el.center?.lon ?? el.lon;
      const d =
        lat === undefined || lon === undefined
          ? Infinity
          : meters(row.lat, row.lng, lat, lon);
      return { el, d };
    })
    .filter(({ d }) => d <= MAX_DISTANCE_M)
    .sort((a, b) => venueRank(a.el.tags) - venueRank(b.el.tags) || a.d - b.d)
    .map(({ el }) => el);
  if (!near.length) return null;

  const first = (...keys: string[]) => {
    for (const el of near) {
      for (const k of keys) {
        const v = el.tags[k]?.trim();
        if (v) return v;
      }
    }
    return undefined;
  };

  // Address parts come together from one element, so they never mix.
  const addressEl = near.find((el) => el.tags["addr:street"]);
  const info: OsmInfo = {
    element: `${near[0].type}/${near[0].id}`,
    opening_hours: first("opening_hours"),
    phone: first("phone", "contact:phone"),
    website: first("website", "contact:website", "url"),
    housenumber: addressEl?.tags["addr:housenumber"],
    street: addressEl?.tags["addr:street"],
    city: addressEl?.tags["addr:city"],
    state: addressEl?.tags["addr:state"],
    postcode: addressEl?.tags["addr:postcode"],
    country_code:
      first("addr:country")?.toLowerCase() ??
      (row.country ? COUNTRY_CODES[row.country] : undefined),
  };
  // Drop empty keys so the jsonb stays small.
  return Object.fromEntries(
    Object.entries(info).filter(([, v]) => v !== undefined),
  ) as OsmInfo;
}

function hoursError(osm: OsmInfo, row: Row): string | null {
  try {
    new OpeningHours(osm.opening_hours!, {
      lat: String(row.lat),
      lon: String(row.lng),
      address: { country_code: osm.country_code ?? "", state: "" },
    });
    return null;
  } catch (e) {
    return String(e).split("\n")[0];
  }
}

async function main() {
  let query = supabase
    .from("map_locations")
    .select("id,name,wikidata_qid,lat,lng,country,timezone")
    .not("wikidata_qid", "is", null);
  if (args.resume) {
    // Skip rows synced in the last day: picks up after a run that stopped.
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    query = query.or(`osm_synced_at.is.null,osm_synced_at.lt.${since}`);
  }
  const { data: rows, error } = await query
    .order("id")
    .limit(10_000)
    .returns<Row[]>();
  if (error) throw error;

  const report = {
    total: rows.length,
    matched: [] as { id: number; name: string; osm: OsmInfo }[],
    missing: [] as { id: number; name: string; qid: string }[],
    bad_hours: [] as {
      id: number;
      name: string;
      hours: string;
      error: string;
    }[],
  };
  let updated = 0;
  const now = new Date().toISOString();

  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    console.log(`Overpass ${i + 1}-${i + batch.length} of ${rows.length}`);
    const elements = await overpass(batch.map((r) => r.wikidata_qid));
    const updates: { id: number; patch: Record<string, unknown> }[] = [];
    const byQid = new Map<string, OsmElement[]>();
    for (const el of elements) {
      const qid = el.tags.wikidata;
      byQid.set(qid, [...(byQid.get(qid) ?? []), el]);
    }

    for (const row of batch) {
      const osm = pick(row, byQid.get(row.wikidata_qid) ?? []);
      const patch: Record<string, unknown> = { osm, osm_synced_at: now };
      if (!row.timezone) patch.timezone = tzlookup(row.lat, row.lng);
      updates.push({ id: row.id, patch });

      if (!osm) {
        report.missing.push({
          id: row.id,
          name: row.name,
          qid: row.wikidata_qid,
        });
        continue;
      }
      report.matched.push({ id: row.id, name: row.name, osm });
      const err = osm.opening_hours && hoursError(osm, row);
      if (err) {
        report.bad_hours.push({
          id: row.id,
          name: row.name,
          hours: osm.opening_hours!,
          error: err,
        });
      }
    }
    // Written per batch, so a run that stops halfway keeps what it got
    // (and --resume skips it).
    if (args.apply) {
      for (const { id, patch } of updates) {
        const { error } = await supabase
          .from("map_locations")
          .update(patch)
          .eq("id", id);
        if (error) throw new Error(`update ${id}: ${error.message}`);
      }
      updated += updates.length;
    }
    if (i + BATCH < rows.length) await sleep(PAUSE_MS);
  }

  const count = (k: keyof OsmInfo) =>
    report.matched.filter((m) => m.osm[k]).length;
  console.log(
    `matched ${report.matched.length}/${rows.length}: hours ${count("opening_hours")}, ` +
      `phone ${count("phone")}, website ${count("website")}, address ${count("street")}; ` +
      `unparseable hours ${report.bad_hours.length}`,
  );

  mkdirSync(".tmp", { recursive: true });
  const file = `.tmp/map-osm-${now.slice(0, 19).replace(/:/g, "")}.json`;
  writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(`report: ${file}`);

  if (!args.apply) {
    console.log("dry run: nothing written (pass --apply)");
    return;
  }
  console.log(`updated ${updated} rows`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
