import OpeningHours from "opening_hours";
import { data, type LoaderFunctionArgs } from "react-router";
import type { OperatingInfo } from "~/types";
import { formatOsmAddress, type OsmInfo } from "~/utils/map/osm.info";
import { getSupabaseServerClient } from "~/utils/supabase.server";

type Row = {
  lat: number;
  lng: number;
  city: string | null;
  timezone: string | null;
  osm: OsmInfo | null;
  // Hand edits: each wins over its OSM value.
  address: string | null;
  phone: string | null;
  website: string | null;
  opening_hours: string | null;
};

/**
 * GET /api/map/location/:id — operating info for the venue card on /map:
 * address, phone, website and today's hours, evaluated in the venue's own
 * time zone. Hand-edited columns win over `osm` (app/scripts/sync-map-osm.ts).
 */
export async function handleOperatingInfo({
  request,
  params,
}: LoaderFunctionArgs) {
  const id = Number(params.id);
  if (!Number.isInteger(id)) {
    return data({ error: "bad id" }, { status: 400 });
  }

  const { supabase, headers } = getSupabaseServerClient(request);
  const { data: row, error } = await supabase
    .from("map_locations")
    .select("lat,lng,city,timezone,osm,address,phone,website,opening_hours")
    .eq("id", id)
    .returns<Row[]>()
    .maybeSingle();

  if (error) {
    console.error("operating info: map_locations query failed", error);
    return data({ error: "lookup failed" }, { status: 500, headers });
  }
  if (!row) return data({ error: "not found" }, { status: 404, headers });

  const osm = row.osm;
  const hoursText = row.opening_hours || osm?.opening_hours || null;
  const info: OperatingInfo = {
    address: row.address || formatOsmAddress(osm),
    city: row.city || osm?.city || null,
    phone: row.phone || osm?.phone || null,
    website: normalizeWebsite(row.website || osm?.website),
    hours: hoursText
      ? todaysHours(
          hoursText,
          { lat: row.lat, lng: row.lng, country_code: osm?.country_code },
          venueNow(row.timezone),
        )
      : null,
    osm_credit: Boolean(
      (!row.address && osm?.street) ||
        (!row.phone && osm?.phone) ||
        (!row.website && osm?.website) ||
        (!row.opening_hours && osm?.opening_hours),
    ),
  };

  headers.set("Cache-Control", "private, max-age=300");
  return data(info, { headers });
}

function normalizeWebsite(url: string | null | undefined): string | null {
  if (!url) return null;
  const withScheme = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  try {
    return new URL(withScheme).toString();
  } catch {
    return null;
  }
}

/**
 * The venue's wall-clock time as a Date in this process's zone. Opening
 * hours are wall-clock rules, so evaluating them against this gives the
 * venue's answer wherever the server runs.
 */
function venueNow(timeZone: string | null): Date {
  try {
    return wallClock(timeZone || "UTC");
  } catch {
    return wallClock("UTC"); // unknown zone name
  }
}

function wallClock(timeZone: string): Date {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    })
      .formatToParts(new Date())
      .map((p) => [p.type, Number(p.value)]),
  );
  return new Date(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
  );
}

const DAY_MS = 24 * 3600_000;

const hhmm = (d: Date) =>
  `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/**
 * Today's hours from an OSM `opening_hours` value, for `now` given as the
 * venue's wall-clock time. Ranges are the ones that start today, so a
 * late-night range from yesterday isn't repeated and one running past
 * midnight shows its real closing time. Null when the value doesn't parse.
 */
export function todaysHours(
  text: string,
  place: { lat: number; lng: number; country_code?: string },
  now: Date,
): OperatingInfo["hours"] {
  let oh: OpeningHours;
  try {
    oh = new OpeningHours(text, {
      lat: String(place.lat),
      lon: String(place.lng),
      address: { country_code: place.country_code ?? "", state: "" },
    });
  } catch (e) {
    console.warn("operating info: unparseable opening_hours", text, e);
    return null;
  }

  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dayEnd = new Date(dayStart.getTime() + DAY_MS);
  // A day either side, so ranges crossing midnight come back whole.
  const intervals = oh.getOpenIntervals(
    new Date(dayStart.getTime() - DAY_MS),
    new Date(dayEnd.getTime() + DAY_MS),
  );
  const known = intervals.filter(([, , unknown]) => !unknown);
  const all_day = known.some(([from, to]) => from <= dayStart && to >= dayEnd);
  const today = all_day
    ? []
    : known
        .filter(([from]) => from >= dayStart && from < dayEnd)
        .map(([from, to]) => ({
          from: hhmm(from),
          // Closing exactly at midnight: "24:00", shown as 12:00 AM.
          to: to.getTime() === dayEnd.getTime() ? "24:00" : hhmm(to),
        }));

  // Free-text parts: "by appointment", "temporarily closed", …
  const unknownToday = intervals.find(
    ([from, to, unknown]) => unknown && from < dayEnd && to > dayStart,
  );
  const note = oh.getComment(now) ?? unknownToday?.[3] ?? null;

  return {
    today,
    all_day,
    open_now: oh.getUnknown(now) ? null : oh.getState(now),
    note: note || null,
  };
}
