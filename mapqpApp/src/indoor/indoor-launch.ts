import type { Destination } from "./destination-search";

type Launch = { destination: Extract<Destination, { kind: "room" }>; mode: "standard" | "accessibility" };
let pending: Launch | undefined;

export function prepareIndoorLaunch(launch: Launch, outdoorDestination: string, development: boolean): boolean {
  if (!development || outdoorDestination || !launch.destination.doorwayIds.length) return false;
  pending = launch;
  return true;
}

export function readIndoorLaunch(development: boolean) {
  return development ? pending : undefined;
}

export function clearIndoorLaunch(launch: Launch) {
  if (pending === launch) pending = undefined;
}
