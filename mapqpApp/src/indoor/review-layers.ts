import type { BuildingPackage, Floor, IndoorNode, LatLng } from "./building-types";
import type { IndoorRoute } from "./indoor-routing";
import type { PositionEstimate, PositionGraph, PositionState } from "./indoor-positioning";

export const REVIEW_LAYERS = [
  ["rooms", "Room numbers"], ["nodes", "Navigation nodes"], ["edges", "Walkable edges"],
  ["doors", "Doorways"], ["connectors", "Stairs and elevators"], ["entrances", "Entrance connections"],
] as const;

export type ReviewLayer = (typeof REVIEW_LAYERS)[number][0];
type RouteMarker = "start" | "confirmed" | "destination" | "connector";
export type ReviewFeature =
  | { type: "point"; point: LatLng; label?: string; unresolved?: boolean; routeMarker?: RouteMarker; estimate?: boolean }
  | { type: "line"; points: [LatLng, LatLng, ...LatLng[]]; scoped?: boolean; completed?: boolean; heading?: boolean; edgeIndexes?: number[] };
export type IndoorReviewLayers = Partial<Record<ReviewLayer | "route" | "positioning", ReviewFeature[]>>;

const position = ({ lat, lng }: LatLng): LatLng => ({ lat, lng });

export function positioningFeatures(floorId: string, estimate?: PositionEstimate, doors: IndoorNode[] = []): ReviewFeature[] {
  const features: ReviewFeature[] = doors.flatMap((door, index) =>
    door.floor === floorId ? [{ type: "point", point: position(door), label: `Doorway ${index + 1}` }] : []);
  if (estimate?.floorId === floorId) {
    for (const points of estimate.spans) features.push({ type: "line", points });
    if (estimate.headingLine) features.push({ type: "line", points: estimate.headingLine, heading: true });
    features.push({ type: "point", point: estimate.point, label: "Estimated location", estimate: true });
  }
  return features;
}

// Development display only: competing positioning candidates when no single estimate is shown. Text labels identify
// them (not colour alone). These features are drawn on the map and never returned to any estimator.
export function candidateFeatures(graph: PositionGraph | undefined, state: PositionState | undefined, floorId: string): ReviewFeature[] {
  if (!graph || !state || graph.floorId !== floorId || state.estimate || state.candidates.length < 2) return [];
  return state.candidates.flatMap((candidate, index) => {
    const arc = graph.arcs.get(candidate.arcId);
    if (!arc) return [];
    const t = Math.min(1, Math.max(0, candidate.offset / arc.meters));
    return [{ type: "point" as const, label: `Possible location ${index + 1} of ${state.candidates.length}`,
      point: { lat: arc.from.lat + t * (arc.to.lat - arc.from.lat), lng: arc.from.lng + t * (arc.to.lng - arc.from.lng) } }];
  });
}

// Development display only: the next field-test checkpoint, at its mapped node or recorded reference position.
// A checkpoint is a test annotation. It is never positioning, floor or arrival evidence.
export function checkpointFeatures(pkg: BuildingPackage, floorId: string,
  checkpoint?: { label: string; floor?: string; node?: string; truth?: LatLng }): ReviewFeature[] {
  if (!checkpoint) return [];
  const node = checkpoint.node ? pkg.nodes.find(entry => entry.id === checkpoint.node) : undefined;
  const point = node ?? checkpoint.truth;
  const floor = node?.floor ?? checkpoint.floor;
  if (!point || floor !== floorId) return [];
  return [{ type: "point", point: position(point), label: `Next checkpoint: ${checkpoint.label}`, routeMarker: "destination" }];
}

export function floorReviewLayers(pkg: BuildingPackage, floor: Floor): Record<ReviewLayer, ReviewFeature[]> {
  const layers: Record<ReviewLayer, ReviewFeature[]> = {
    rooms: [], nodes: [], edges: [], doors: [], connectors: [], entrances: [],
  };
  const verticalStops = new Set((pkg.edges ?? []).filter(({ kind }) => kind === "stairs" || kind === "elevator")
    .flatMap(({ from, to }) => [from, to]));
  const nodes = new Map<string, IndoorNode>();
  for (const node of pkg.nodes ?? []) {
    if (node.floor !== floor.id) continue;
    nodes.set(node.id, node);
    const marker = { type: "point" as const, point: position(node) };
    layers.nodes.push(marker);
    if (node.kind === "door") layers.doors.push({ ...marker, label: node.name });
    if (node.kind === "stairs" || node.kind === "elevator") {
      const unresolved = !verticalStops.has(node.id);
      const name = node.name ?? node.kind;
      const label = unresolved ? `${name} · connection unresolved`
        : node.connector?.stepFreeLanding ? `${name} · step-free landing confirmed, full accessibility unknown` : name;
      layers.connectors.push({ ...marker, label, unresolved });
    }
    if (node.kind === "entrance") layers.entrances.push({ ...marker, label: node.name ?? "Entrance" });
  }
  for (const edge of pkg.edges ?? []) {
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (!from || !to) continue;
    const line: ReviewFeature = { type: "line", points: [position(from), position(to)], scoped: !!edge.destinationRooms };
    layers.edges.push(line);
    if (edge.kind === "door") layers.doors.push(line);
    if (edge.entranceConnection || from.kind === "entrance" || to.kind === "entrance") layers.entrances.push(line);
  }
  for (const room of pkg.rooms ?? []) {
    if (room.floor !== floor.id || !room.labelPosition) continue;
    layers.rooms.push({ type: "point", point: position(room.labelPosition), label: room.planLabel ?? room.number,
      unresolved: !room.doors.length });
  }
  return layers;
}

export function floorRouteFeatures(route: IndoorRoute, floorId: string,
  progress?: { confirmed?: IndoorNode; completedTraversals: number }): ReviewFeature[] {
  const features: ReviewFeature[] = [];
  const markers = new Map<string, { point: LatLng; labels: Set<string>; routeMarker: RouteMarker }>();
  const mark = (node: IndoorNode, label: string, routeMarker: RouteMarker) => {
    if (node.floor !== floorId) return;
    const marker = markers.get(node.id) ?? { point: position(node), labels: new Set<string>(), routeMarker };
    marker.labels.add(label);
    markers.set(node.id, marker);
  };
  if (progress?.confirmed) mark(progress.confirmed, "Last manually confirmed location", "confirmed");
  mark(route.destination.node, "Route destination", "destination");
  let offset = 0;
  for (const leg of route.legs) {
    const completed = Math.max(0, Math.min(leg.traversals.length, (progress?.completedTraversals ?? 0) - offset));
    offset += leg.traversals.length;
    if (leg.kind === "floor") {
      if (leg.floorId === floorId) {
        for (const [done, steps] of [[true, leg.traversals.slice(0, completed)],
          [false, leg.traversals.slice(completed)]] as const) {
          const [first, ...rest] = steps;
          if (first) features.push({ type: "line", ...(done ? { completed: true } : {}),
            edgeIndexes: steps.map(({ edgeIndex }) => edgeIndex),
            points: [position(first.from), position(first.to), ...rest.map(({ to }) => position(to))] });
        }
      }
      continue;
    }
    const first = leg.traversals[0];
    const last = leg.traversals[leg.traversals.length - 1];
    const name = first.from.name ?? (leg.connectorKind === "elevator" ? "Elevator" : "Stairs");
    mark(first.from, `Take ${name}`, "connector");
    mark(last.to, `Leave ${name}`, "connector");
    for (const step of leg.traversals.slice(0, -1)) mark(step.to, `Continue in ${name}`, "connector");
  }
  for (const { point, labels, routeMarker } of markers.values()) {
    features.push({ type: "point", point, label: [...labels].join(". "), routeMarker });
  }
  return features;
}
