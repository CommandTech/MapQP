import type { BuildingPackage } from "./building-types";
import type { CombinedJourney } from "./combined-journey";
import { generateIndoorInstructions } from "./indoor-instructions";

// Prepare exactly the route and floor shown by the embedded panel. Only a route from the selected mapped entrance
// can establish a pressure reference; an arbitrary indoor location must not be treated as a known floor.
export function prepareIndoorHandoff(journey: CombinedJourney, pkg: BuildingPackage, roomId: string) {
  const route = journey.indoorRoute;
  if (!route) return;
  const instructions = generateIndoorInstructions(route, pkg.floors);
  const requested = route.destination.requested;
  if (!instructions.length || requested.kind !== "room" || requested.roomId !== roomId || route.buildingId !== pkg.buildingId) return;
  const entrance = pkg.entrances.find(entry => entry.id === journey.entrance?.id);
  const knownFloor = route.origin.requested.kind === "entrance" && entrance && route.origin.entrance?.id === entrance.id &&
    entrance.node === route.origin.node.id && pkg.floors.some(floor => floor.id === route.origin.node.floor)
    ? route.origin.node.floor : undefined;
  return { route, instructions, floor: route.origin.node.floor, knownFloor };
}
