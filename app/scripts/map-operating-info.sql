-- Operating info for the map's venue card. Run once in the Supabase SQL editor.
--
-- Two layers:
--   * `osm` + `osm_synced_at`: written only by app/scripts/sync-map-osm.ts
--     (OpenStreetMap, matched on the Wikidata id). Never edit by hand: the
--     next sync overwrites it.
--   * `address`, `phone`, `website`, `opening_hours`: hand edits. Each one,
--     when set, wins over the OSM value. `opening_hours` uses OSM syntax
--     (https://wiki.openstreetmap.org/wiki/Key:opening_hours), e.g.
--     'Tu-Su 10:00-17:00; Mo off; Dec 25 off'.
--   * `timezone`: IANA zone the hours are in. The sync fills it from lat/lng
--     when empty; set it by hand to correct it.
alter table public.map_locations
  add column if not exists osm jsonb,
  add column if not exists osm_synced_at timestamptz,
  add column if not exists timezone text,
  add column if not exists address text,
  add column if not exists phone text,
  add column if not exists website text,
  add column if not exists opening_hours text;
