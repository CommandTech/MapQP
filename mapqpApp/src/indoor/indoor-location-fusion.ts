import { atOffset, positionSpans, settle, type PositionEvent, type PositionGraph, type PositionState,
  type PositioningConfig } from "./indoor-positioning";
import { distanceMeters, toLocal } from "./plan-alignment";

// GPS indoors is often biased and successive fixes can be strongly correlated. A fix can only nudge an already
// unambiguous, recently walking position along its existing corridor. It cannot choose a corridor or manufacture
// movement, and its adjustment expands the previous possible range instead of adding unearned confidence.
export const INDOOR_LOCATION_FUSION = {
  maxAccuracyMeters: 8, maxMovementAgeMs: 3500, minCorrectionIntervalMs: 10000,
  maxCorrectionMeters: 1, minimumCorrectionMeters: .05,
} as const;

export function fuseIndoorLocation(graph: PositionGraph, state: PositionState,
  event: Extract<PositionEvent, { type: "location" }>, config: PositioningConfig): PositionState {
  const { point, accuracyMeters, at } = event;
  const limits = INDOOR_LOCATION_FUSION;
  if (!Number.isFinite(at) || !Number.isFinite(point.lat) || !Number.isFinite(point.lng) ||
      Math.abs(point.lat) > 90 || Math.abs(point.lng) > 180 || !Number.isFinite(accuracyMeters) ||
      accuracyMeters <= 0 || accuracyMeters > limits.maxAccuracyMeters || state.status !== "estimated" ||
      state.needsAnchor || !state.estimate || state.estimate.floorId !== graph.floorId || state.pending ||
      state.candidates.length !== 1 || state.lastMoveAt === undefined || at < state.lastMoveAt ||
      at - state.lastMoveAt > limits.maxMovementAgeMs ||
      (state.lastLocationCorrection && at - state.lastLocationCorrection.at < limits.minCorrectionIntervalMs)) return state;

  const candidate = state.candidates[0];
  const arc = graph.arcs.get(candidate.arcId);
  if (!arc || !Number.isFinite(candidate.offset) || candidate.offset < 0 || candidate.offset > arc.meters ||
      !Number.isFinite(state.uncertaintyMeters) || state.uncertaintyMeters < 0 ||
      !Number.isFinite(candidate.ahead ?? 0) || !Number.isFinite(candidate.behind ?? 0)) return state;
  const end = toLocal({ lat0: arc.from.lat, lng0: arc.from.lng }, arc.to);
  const fix = toLocal({ lat0: arc.from.lat, lng0: arc.from.lng }, point);
  const length2 = end.x * end.x + end.y * end.y;
  if (!(length2 > 0)) return state;
  const fraction = Math.max(0, Math.min(1, (fix.x * end.x + fix.y * end.y) / length2));
  const projection = fraction * arc.meters;
  const projectedPoint = atOffset(arc, projection);
  const accuracy = Math.max(2, accuracyMeters);
  // A reading that disagrees with the corridor or the current range is not a correction opportunity.
  if (distanceMeters(point, projectedPoint) > accuracy * 1.5 ||
      distanceMeters(point, state.estimate.point) > state.uncertaintyMeters + 2 * accuracy) return state;
  const wanted = (projection - candidate.offset) * Math.min(.25, 1 / accuracy);
  const delta = Math.max(-limits.maxCorrectionMeters, Math.min(limits.maxCorrectionMeters, wanted));
  const offset = Math.max(0, Math.min(arc.meters, candidate.offset + delta));
  const shift = offset - candidate.offset;
  if (Math.abs(shift) < limits.minimumCorrectionMeters) return state;
  // Expand both sides by the entire shift, preserving every position previously considered possible.
  const adjusted = { ...candidate, offset, behind: (candidate.behind ?? 0) + Math.abs(shift),
    ahead: (candidate.ahead ?? 0) + Math.abs(shift) };
  const next = settle({ ...state, candidates: [adjusted] });
  if (next.uncertaintyMeters > config.maxUncertaintyMeters) return state;
  const adjustedPoint = atOffset(arc, offset);
  const headingLine = offset + .3 < arc.meters ? [adjustedPoint, atOffset(arc, offset + 1.3)] as const : undefined;
  return { ...next,
    lastLocationCorrection: { sequence: (state.lastLocationCorrection?.sequence ?? 0) + 1,
      arcId: arc.id, from: candidate.offset, to: offset, at },
    estimate: { floorId: graph.floorId, point: adjustedPoint,
      spans: positionSpans(graph, arc, adjusted, next.uncertaintyMeters), heading: headingLine ? arc.bearing : undefined,
      headingLine: headingLine ? [headingLine[0], headingLine[1]] : undefined } };
}
