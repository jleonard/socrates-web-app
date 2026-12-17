/**
 * Links from the venue card to the device's maps app: Apple Maps on iOS and
 * iPadOS, Google Maps elsewhere (its URLs open the app when installed).
 */
type Venue = {
  name: string;
  lat: number;
  lng: number;
  address?: string | null;
};

function isApple(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  // iPadOS reports itself as a Mac; touch points give it away
  return (
    /iPhone|iPad|iPod/.test(ua) ||
    (/Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1)
  );
}

const label = (v: Venue) => (v.address ? `${v.name}, ${v.address}` : v.name);

/** The venue on a map (the address link). */
export function mapsUrl(v: Venue): string {
  if (isApple()) {
    return `https://maps.apple.com/?q=${encodeURIComponent(v.name)}&ll=${v.lat},${v.lng}`;
  }
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(label(v))}`;
}

/** Directions from the visitor's position to the venue. */
export function directionsUrl(v: Venue): string {
  if (isApple()) {
    return `https://maps.apple.com/?daddr=${v.lat},${v.lng}&q=${encodeURIComponent(v.name)}`;
  }
  // The name + address lands on the venue's listing; bare coordinates don't.
  const destination = v.address ? label(v) : `${v.lat},${v.lng}`;
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destination)}`;
}
