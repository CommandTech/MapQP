import type { ManualJourney } from "./indoor-progress";
import type { PositionGraph, PositionState } from "./indoor-positioning";

// Trial thresholds for field replay. They do not express measured accuracy.
export const INDOOR_DEVIATION = {
  minObservations: 3, minDurationMs: 4000, minTravelMeters: 4, maxUncertaintyMeters: 5,
  maxAgeMs: 3500, lookAheadMeters: 12, cooldownMs: 30000,
} as const;
type Config = { [Key in keyof typeof INDOOR_DEVIATION]: number };
export type DeviationObservation = { at: number; traveled: number; uncertainty: number; onRoute: boolean };
export type DeviationState = {
  lastAt?: number; first?: DeviationObservation; count: number; prompt: boolean; dismissed: boolean; promptedAt?: number;
};

export const initialDeviation = (): DeviationState => ({ count: 0, prompt: false, dismissed: false });

export function deviationObservation(graph: PositionGraph, state: PositionState, journey: ManualJourney, now: number,
  config: Config = INDOOR_DEVIATION): DeviationObservation | undefined {
  if (state.status !== "estimated" || !state.estimate || state.lastMoveAt === undefined ||
      now - state.lastMoveAt > config.maxAgeMs || state.uncertaintyMeters > config.maxUncertaintyMeters ||
      state.anchor?.nodeId !== (journey.inferredStart?.nodeId ?? (journey.anchorNode ?? journey.confirmed).id) ||
      graph.revision !== journey.route.revision ||
      graph.floorId !== journey.confirmed.floor || state.estimate.floorId !== journey.confirmed.floor) return;
  if (state.candidates.length !== 1) return;
  const candidate = state.candidates[0];
  const arc = graph.arcs.get(candidate.arcId);
  if (!arc) return;
  const [edge, direction] = candidate.arcId.split(":");
  const reversed = direction === "r";
  const canonicalOffset = reversed ? arc.meters - candidate.offset : candidate.offset;
  const horizon = Math.max(config.lookAheadMeters, state.traveled + state.uncertaintyMeters);
  // The estimate is measured from its anchor, which routine confirmations no longer move. Compare it with the route
  // from that anchor: lagging behind a manual confirmation is not a deviation.
  const remaining = journey.route.legs.flatMap(leg => leg.traversals).slice(journey.anchorTraversal ?? journey.completedTraversals);
  let distance = 0;
  let onRoute = false;
  for (const traversal of remaining) {
    if (traversal.from.floor !== graph.floorId || traversal.to.floor !== graph.floorId || distance > horizon) break;
    if (traversal.edgeIndex === Number(edge) && traversal.reversed === reversed) {
      const from = traversal.partial?.fromMeters ?? (reversed ? arc.meters : 0);
      const projected = (canonicalOffset - from) * (reversed ? -1 : 1);
      // Accept a legitimately repeated edge only if the occurrence is reachable within the movement budget.
      if (projected >= -state.uncertaintyMeters && projected <= traversal.horizontalMeters + state.uncertaintyMeters &&
          distance + Math.max(0, projected) <= horizon) onRoute = true;
    }
    distance += traversal.horizontalMeters;
  }
  return { at: state.lastMoveAt, traveled: state.traveled, uncertainty: state.uncertaintyMeters, onRoute };
}

export function updateDeviation(state: DeviationState, observation?: DeviationObservation,
  config: Config = INDOOR_DEVIATION): DeviationState {
  if (!observation) return state.count || state.prompt ? { ...state, first: undefined, count: 0, prompt: false } : state;
  if (state.lastAt !== undefined && observation.at <= state.lastAt) return state;
  if (observation.onRoute) return { ...state, lastAt: observation.at, first: undefined, count: 0, prompt: false, dismissed: false };
  const first = state.first ?? observation;
  const count = state.count + 1;
  const qualifies = !state.dismissed && count >= config.minObservations && observation.at - first.at >= config.minDurationMs &&
    observation.traveled - first.traveled >= Math.max(config.minTravelMeters, observation.uncertainty) &&
    (state.promptedAt === undefined || observation.at - state.promptedAt >= config.cooldownMs);
  return { ...state, first, count, lastAt: observation.at, prompt: state.prompt || qualifies,
    promptedAt: qualifies && !state.prompt ? observation.at : state.promptedAt };
}
