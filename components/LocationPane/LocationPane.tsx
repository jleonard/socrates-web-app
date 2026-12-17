import { Button } from "components/Button/Button";
import { Clock, Globe, MapPin, Phone, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { OperatingInfo } from "~/types";
import { directionsUrl, mapsUrl } from "~/utils/map/links";
import type { LocationPaneProps } from "./LocationPane.types";

const linkClass = "text-blue-700 underline underline-offset-2";

/**
 * Bottom sheet for a place picked on the map: category, address, today's
 * hours, phone and website, then Explore / Directions. Absolutely positioned,
 * so the parent must be `relative` and end where the ControlBar begins (i.e.
 * fill <main>). Takes at most the lower 60%; the body scrolls inside.
 */
export function LocationPane({
  location,
  info,
  onStart,
  onClose,
}: LocationPaneProps) {
  const { t } = useTranslation();
  const address = info?.address ?? null;
  const venue = { ...location, address };

  const categoryKey = `map.category.${location.category}`;
  const subtitle = [
    location.category && t(categoryKey, { defaultValue: "" }),
    info?.city,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      role="dialog"
      aria-label={location.name}
      className="absolute inset-x-0 bottom-0 z-10 flex max-h-[60%] flex-col rounded-t-2xl bg-neutral-50 px-4 pt-7 pb-3 shadow-[0_-4px_16px_rgba(0,0,0,0.12)]"
    >
      <div className="mx-auto flex min-h-0 w-full max-w-[400px] flex-col gap-4 overflow-y-auto">
        <div className="flex flex-col gap-1">
          <div className="flex items-start gap-3">
            <h2 className="flex-1 text-3xl font-semibold leading-tight">
              {location.name}
            </h2>
            <Button
              unstyled
              aria-label={t("global.close")}
              onPress={onClose}
              className="-mr-1 shrink-0 rounded-full p-1.5 text-neutral-500 hover:bg-neutral-200"
            >
              <X size={20} strokeWidth={1.5} />
            </Button>
          </div>
          {subtitle && <p className="text-neutral-600">{subtitle}</p>}
        </div>

        {info === undefined ? (
          <div aria-hidden className="flex animate-pulse flex-col gap-2.5">
            <div className="h-4 w-3/4 rounded bg-neutral-200" />
            <div className="h-4 w-1/2 rounded bg-neutral-200" />
          </div>
        ) : (
          info && <Details info={info} mapsHref={mapsUrl(venue)} />
        )}

        <div className="flex gap-3">
          <Button
            className="flex-1 py-3.5 normal-case text-base"
            onPress={onStart}
          >
            {t("map.explore")}
          </Button>
          <a
            href={directionsUrl(venue)}
            target="_blank"
            rel="noreferrer"
            className="flex flex-1 items-center justify-center rounded-full border border-neutral-300 bg-white py-3.5 text-base hover:bg-neutral-100"
          >
            {t("map.directions")}
          </a>
        </div>

        {location.description && (
          <p className="text-sm text-neutral-600">{location.description}</p>
        )}

        {info?.osm_credit && (
          <p className="text-xs text-neutral-400">
            {t("map.info_source")}{" "}
            <a
              href="https://www.openstreetmap.org/copyright"
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              © OpenStreetMap
            </a>
          </p>
        )}
      </div>
    </div>
  );
}

function Details({
  info,
  mapsHref,
}: {
  info: OperatingInfo;
  mapsHref: string;
}) {
  if (!info.address && !info.hours && !info.phone && !info.website) {
    return null;
  }

  return (
    <ul className="flex flex-col gap-2 text-neutral-800">
      {info.address && (
        <Row icon={<MapPin size={18} strokeWidth={1.5} />}>
          <a
            href={mapsHref}
            target="_blank"
            rel="noreferrer"
            className={linkClass}
          >
            {info.address}
          </a>
        </Row>
      )}
      {info.hours && (
        <Row icon={<Clock size={18} strokeWidth={1.5} />}>
          <Hours hours={info.hours} />
        </Row>
      )}
      {info.phone && (
        <Row icon={<Phone size={18} strokeWidth={1.5} />}>
          <a
            href={`tel:${info.phone.replace(/[^\d+]/g, "")}`}
            className={linkClass}
          >
            {info.phone}
          </a>
        </Row>
      )}
      {info.website && (
        <Row icon={<Globe size={18} strokeWidth={1.5} />}>
          <a
            href={info.website}
            target="_blank"
            rel="noreferrer"
            className={`${linkClass} break-all`}
          >
            {new URL(info.website).hostname.replace(/^www\./, "")}
          </a>
        </Row>
      )}
    </ul>
  );
}

function Row({
  icon,
  children,
}: {
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <li className="flex items-start gap-2.5">
      <span className="mt-0.5 shrink-0 text-neutral-600">{icon}</span>
      <span className="min-w-0">{children}</span>
    </li>
  );
}

function Hours({ hours }: { hours: NonNullable<OperatingInfo["hours"]> }) {
  const { t, i18n } = useTranslation();
  // "HH:MM" venue wall-clock times, formatted for the UI language.
  const fmt = new Intl.DateTimeFormat(i18n.language, {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  });
  const time = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    return fmt.format(Date.UTC(2000, 0, 1, h, m));
  };
  const ranges = hours.today
    .map((r) => `${time(r.from)}–${time(r.to)}`)
    .join(", ");
  // Ranges or "Open 24 hours" when known; otherwise the venue's own words
  // ("by appointment"), else plain "Closed".
  const today = hours.all_day
    ? t("map.open_24h")
    : ranges ||
      (hours.open_now === null && hours.note) ||
      t("map.closed_today");
  // A note next to known hours ("Temporarily closed until further notice").
  const note = today !== hours.note && hours.note;
  const showStatus = (ranges || hours.all_day) && hours.open_now !== null;

  return (
    <>
      {t("map.today")} · {today}
      {showStatus && (
        <span
          className={hours.open_now ? "text-green-700" : "text-neutral-500"}
        >
          {" · "}
          {hours.open_now ? t("map.open_now") : t("map.closed_now")}
        </span>
      )}
      {note && <span className="block text-sm text-neutral-500">{note}</span>}
    </>
  );
}
