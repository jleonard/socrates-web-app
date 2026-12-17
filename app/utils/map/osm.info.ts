/**
 * Shape of `map_locations.osm`: the operating info app/scripts/sync-map-osm.ts
 * copies from OpenStreetMap. Hand-edited columns (`address`, `phone`,
 * `website`, `opening_hours`) win over these (see map/operating.info.server).
 */
export type OsmInfo = {
  /** Element the venue was matched to, e.g. "way/265723107". */
  element: string;
  opening_hours?: string;
  phone?: string;
  website?: string;
  housenumber?: string;
  street?: string;
  city?: string;
  state?: string;
  postcode?: string;
  /** ISO 3166-1 alpha-2, lower case: selects the holidays `PH` means. */
  country_code?: string;
};

/** "200 Central Park West, New York, NY", or null without a street. */
export function formatOsmAddress(osm: OsmInfo | null): string | null {
  if (!osm?.street) return null;
  const street = [osm.housenumber, osm.street].filter(Boolean).join(" ");
  return [street, osm.city, osm.state].filter(Boolean).join(", ");
}
