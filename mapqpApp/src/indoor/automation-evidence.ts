import type { BuildingPackage } from "./building-types";
import type { InferredEntry } from "./entrance-detection";
import type { ManualJourney } from "./indoor-progress";
import { anchorDirections, headingDelta, type PositionAnchor, type PositionGraph, type PositionState } from "./indoor-positioning";
import { distanceMeters } from "./plan-alignment";
import type { ConfirmedIndoorOrigin } from "./indoor-routing";
import { AUTOMATION, type AutomationInput } from "./indoor-automation";

export function entryAnchor(entry: InferredEntry, graph: PositionGraph, nodeId: string, handoffAllowance = 0): PositionAnchor | undefined {
  const bearing = Math.atan2(entry.inward.x, entry.inward.y) * 180 / Math.PI;
  const directions = anchorDirections(graph, { nodeId }).filter(arc => Math.abs(headingDelta(bearing, arc.bearing)) < AUTOMATION.entryHeadingDegrees);
  const possible = graph.observable.get(nodeId)?.filter(arc => Math.abs(headingDelta(bearing, arc.bearing)) < AUTOMATION.entryHeadingDegrees) ?? [];
  if (directions.length !== 1 || possible.length !== 1) return;
  const [arc] = directions;
  const offset = entry.inside.along;
  // Reuse the latest crossing reading. The cumulative outdoor steps support direction and crossing.
  // They cannot be integrated again when a fresh indoor counter starts.
  const uncertainty = Math.hypot(entry.inside.accuracy, entry.inside.across) +
    entry.stepsSinceReading * AUTOMATION.entryStepAllowanceMeters + handoffAllowance;
  if (offset <= 0 || offset + uncertainty >= arc.meters) return;
  return { nodeId, directionId: arc.id, offsetMeters: offset, uncertaintyMeters: uncertainty };
}

export function automationRoute(pkg: BuildingPackage, graph: PositionGraph, journey: ManualJourney): {
  start: number; legs: AutomationInput["legs"]; arrival?: AutomationInput["arrival"];
} {
  const start = journey.anchorTraversal ?? 0;
  const legs: AutomationInput["legs"] = [];
  for (const traversal of journey.route.legs.flatMap(leg => leg.traversals).slice(start)) {
    const arcId = `${traversal.edgeIndex}:${traversal.reversed ? "r" : "f"}`;
    const arc = graph.arcs.get(arcId);
    if (!arc || traversal.from.floor !== graph.floorId || traversal.to.floor !== graph.floorId) break;
    const from = traversal.partial
      ? traversal.reversed ? arc.meters - traversal.partial.fromMeters : traversal.partial.fromMeters
      : legs.length === 0 && journey.inferredStart?.directionId === arcId ? journey.inferredStart.offsetMeters ?? 0 : 0;
    legs.push({ arcId, from, to: arc.meters });
  }
  const final = legs.at(-1);
  const door = journey.route.destination.node;
  const arc = final && graph.arcs.get(final.arcId);
  const competitors = pkg.nodes.some(node => node.floor === door.floor && node.id !== door.id &&
    (node.kind === "door" || node.kind === "entrance") && distanceMeters(door, node) <= AUTOMATION.arrivalCompetingDoorMeters);
  return { start, legs, arrival: arc?.to.id === door.id && door.kind === "door" && final ? {
    doorway: door.id, finalArc: final.arcId, isolated: !competitors && graph.incoming.get(door.id)?.length === 1,
  } : undefined };
}

export function inferredRecovery(pkg: BuildingPackage, graph: PositionGraph, position: PositionState) {
  const candidate = position.candidates.length === 1 ? position.candidates[0] : undefined;
  const arc = candidate && graph.arcs.get(candidate.arcId);
  if (!candidate || !arc || arc.rooms?.length || !position.estimate || position.status !== "estimated" || position.needsAnchor) return;
  const [index, direction] = candidate.arcId.split(":");
  const edgeIndex = Number(index);
  const edge = pkg.edges[edgeIndex];
  if (!edge || (edge.kind !== "walk" && edge.kind !== "ramp")) return;
  // Heading describes how the user arrived, not which way they may leave. Let the route planner choose
  // either permitted direction (including turning around) while still enforcing one-way edges.
  const node = candidate.offset <= .05 ? arc.from : candidate.offset >= arc.meters - .05 ? arc.to : undefined;
  const endpoint: ConfirmedIndoorOrigin = node
    ? { kind: "node", buildingId: pkg.buildingId, revision: pkg.revision, floorId: graph.floorId, nodeId: node.id,
        uncertaintyMeters: position.uncertaintyMeters }
    : { kind: "edge", buildingId: pkg.buildingId, revision: pkg.revision,
        floorId: graph.floorId, edgeIndex, offsetMeters: direction === "r" ? arc.meters - candidate.offset : candidate.offset,
        uncertaintyMeters: position.uncertaintyMeters };
  if (node) return { endpoint, anchor: { nodeId: node.id, uncertaintyMeters: position.uncertaintyMeters } };
  const anchor: PositionAnchor = { nodeId: edge.from, edge: { edgeIndex,
      offsetMeters: direction === "r" ? arc.meters - candidate.offset : candidate.offset },
    uncertaintyMeters: position.uncertaintyMeters };
  return { endpoint, anchor };
}
