import type { BuildingPackage, IndoorNode } from "./building-types";
import type { PositionGraph, PositionState } from "./indoor-positioning";
import type { ConfirmedIndoorOrigin } from "./indoor-routing";
import { distanceMeters } from "./plan-alignment";

// Pressure identifies a floor, not a staircase. Only carry a uniquely localized approach through a short trip.
const APPROACH_MAX_AGE_MS = 10_000;
const TRIP_MAX_AGE_MS = 180_000;
const APPROACH_RADIUS_METERS = 8;
const CONNECTOR_SEPARATION_METERS = 2;
export type ConnectorApproach = {
  scope: string; revision: string; source: string; floor: string; at: number; uncertaintyMeters: number;
};
const validPoint = (point?: { lat: number; lng: number }) => !!point && Number.isFinite(point.lat) && Math.abs(point.lat) <= 90 &&
  Number.isFinite(point.lng) && Math.abs(point.lng) <= 180;

export function captureConnectorApproach(pkg: BuildingPackage, graph: PositionGraph, position: PositionState,
  scope: string, now: number): ConnectorApproach | undefined {
  const estimate = position.estimate;
  const uncertainty = position.uncertaintyMeters;
  if (!Number.isFinite(now) || graph.revision !== pkg.revision || position.status !== "estimated" || position.needsAnchor ||
      position.candidates.length !== 1 || !estimate || estimate.floorId !== graph.floorId ||
      !validPoint(estimate.point) || position.lastMoveAt === undefined || !Number.isFinite(position.lastMoveAt) ||
      now < position.lastMoveAt || now - position.lastMoveAt > APPROACH_MAX_AGE_MS ||
      !Number.isFinite(uncertainty) || uncertainty < 0 || uncertainty > 5) return;
  const candidate = position.candidates[0];
  const arc = graph.arcs.get(candidate.arcId);
  if (!arc || !Number.isFinite(arc.meters) || arc.meters <= 0 || !Number.isFinite(candidate.offset) ||
      candidate.offset < 0 || candidate.offset > arc.meters || !validPoint(arc.from) || !validPoint(arc.to)) return;
  const fraction = candidate.offset / arc.meters;
  const candidatePoint = { lat: arc.from.lat + (arc.to.lat - arc.from.lat) * fraction,
    lng: arc.from.lng + (arc.to.lng - arc.from.lng) * fraction };
  if (distanceMeters(candidatePoint, estimate.point) > .25) return;
  const verticalIds = new Set(pkg.edges.filter(edge => edge.kind === "stairs" || edge.kind === "elevator")
    .flatMap(edge => [edge.from, edge.to]));
  // Count all connectors, including those that cannot reach the chosen target, when checking ambiguity.
  const connectorNodes = pkg.nodes.filter(node => node.floor === graph.floorId && verticalIds.has(node.id));
  // A malformed competing connector prevents us from establishing that the nearest one is unique.
  if (connectorNodes.some(node => !validPoint(node))) return;
  const nearby = connectorNodes.map(node => ({ node, distance: distanceMeters(node, estimate.point) }))
    .sort((a, b) => a.distance - b.distance);
  const first = nearby[0];
  if (!first || nearby.some(item => !Number.isFinite(item.distance)) || first.distance + uncertainty > APPROACH_RADIUS_METERS ||
      (nearby[1] && nearby[1].distance - uncertainty <= first.distance + uncertainty + CONNECTOR_SEPARATION_METERS)) return;
  return { scope, revision: pkg.revision, source: first.node.id, floor: graph.floorId, at: position.lastMoveAt,
    uncertaintyMeters: uncertainty + first.distance };
}

export function landingFromConnectorApproach(pkg: BuildingPackage, approach: ConnectorApproach, scope: string,
  floorId: string, now: number): { endpoint: ConfirmedIndoorOrigin; node: IndoorNode } | undefined {
  if (!Number.isFinite(now) || !Number.isFinite(approach.at) || !Number.isFinite(approach.uncertaintyMeters) ||
      approach.uncertaintyMeters < 0 || approach.scope !== scope || approach.revision !== pkg.revision || now < approach.at ||
      now - approach.at > TRIP_MAX_AGE_MS || floorId === approach.floor) return;
  const source = pkg.nodes.find(node => node.id === approach.source && node.floor === approach.floor);
  if (!source?.connector?.id) return;
  const nodes = new Map(pkg.nodes.filter(node => node.connector?.id === source.connector!.id && node.kind === source.kind)
    .map(node => [node.id, node]));
  const reached = new Set([source.id]);
  const queue = [source.id];
  while (queue.length) {
    const current = queue.shift()!;
    for (const edge of pkg.edges) {
      if (edge.kind !== source.kind) continue;
      const next = edge.from === current ? edge.to : !edge.oneWay && edge.to === current ? edge.from : undefined;
      if (next && nodes.has(next) && !reached.has(next)) { reached.add(next); queue.push(next); }
    }
  }
  const landings = [...reached].map(id => nodes.get(id)!).filter(node => node.floor === floorId);
  if (landings.length !== 1) return;
  const node = landings[0];
  const endpoint: ConfirmedIndoorOrigin = { kind: "node", buildingId: pkg.buildingId, revision: pkg.revision,
    floorId, nodeId: node.id, uncertaintyMeters: approach.uncertaintyMeters + 2 };
  return { endpoint, node };
}
