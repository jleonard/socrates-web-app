import type { MapLocation, OperatingInfo } from "~/types";

export type LocationPaneProps = {
  location: MapLocation;
  /** Undefined while loading; null when it couldn't be loaded. */
  info: OperatingInfo | null | undefined;
  onStart: () => void;
  onClose: () => void;
};
