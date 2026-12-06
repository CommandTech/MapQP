import type { IndoorNode } from "./building-types";
import type { IndoorInstruction } from "./indoor-instructions";
import type { ConfirmedIndoorOrigin, IndoorEndpoint, IndoorRoute, IndoorRouteFailure, IndoorRouteOptions } from "./indoor-routing";
import type { AutomaticAction } from "./indoor-automation";
import type { PositionAnchor } from "./indoor-positioning";

export type ManualJourney = {
  generation: number;
  route: IndoorRoute;
  instructions: readonly IndoorInstruction[];
  next: number;
  confirmed: IndoorNode;
  completedTraversals: number;
  viewedFloor: string;
  reviewing?: number;
  arrived: boolean;
  originLabel?: string;
  inferredStart?: PositionAnchor;
  inferredOrigin?: boolean;
  lastManual?: IndoorNode;
  lastAutomatic?: AutomaticAction;
  // Positioning anchor identity. It changes for a new route, a confirmed floor change or an explicit re-anchor at the
  // last confirmed waypoint, never for a routine instruction confirmation.
  anchorEpoch?: number;
  anchorTraversal?: number;
  anchorNode?: IndoorNode;
};

export type IndoorProgress = {
  destination: IndoorEndpoint;
  generation: number;
  journey?: ManualJourney;
  correcting: boolean;
  failure?: IndoorRouteFailure;
  acceptedPolicy?: IndoorRouteOptions;
  recovery?: IndoorRecovery;
  automaticConflict?: boolean;
};

export type IndoorCorrection = { endpoint: ConfirmedIndoorOrigin; node: IndoorNode; label: string };
export type IndoorRecovery = {
  generation: number; scope: string; revision: string; location: IndoorCorrection; policy: IndoorRouteOptions; pending: boolean;
  inferred?: { anchor: PositionAnchor; action: AutomaticAction; lastManual?: IndoorNode };
};

type Action =
  | { type: "route"; route: IndoorRoute; instructions: readonly IndoorInstruction[]; inferredStart?: PositionAnchor; inferredOrigin?: boolean;
      lastManual?: IndoorNode; automatic?: AutomaticAction }
  | { type: "failure"; failure: IndoorRouteFailure }
  | { type: "recalculate"; scope: string; revision: string; location: IndoorCorrection; policy: IndoorRouteOptions }
  | { type: "recalculated"; request: IndoorRecovery; outcome:
      { route: IndoorRoute; instructions: readonly IndoorInstruction[] } | { failure: IndoorRouteFailure } }
  | { type: "correct" | "back-from-correction" | "recenter" | "end" | "clear-failure" }
  | { type: "confirm"; generation: number; instructionId: number; nodeId: string }
  | { type: "reanchor"; generation: number; nodeId: string }
  | { type: "automatic"; generation: number; evidence: AutomaticAction; landing?: PositionAnchor }
  | { type: "automatic-recalculate"; generation: number; revision: string; location: IndoorCorrection;
      anchor: PositionAnchor; evidence: AutomaticAction }
  | { type: "automatic-conflict"; generation: number; instructionId: number }
  | { type: "review"; index?: number }
  | { type: "floor"; floor: string };

export function initialIndoorProgress(destination: IndoorEndpoint): IndoorProgress {
  return { destination, generation: 0, correcting: false };
}

export function updateIndoorProgress(state: IndoorProgress, action: Action): IndoorProgress {
  const journey = state.journey;
  switch (action.type) {
    case "route": {
      const destination = action.route.destination.requested;
      if (state.destination.kind !== "room" || destination.kind !== "room" ||
          state.destination.buildingId !== destination.buildingId || state.destination.roomId !== destination.roomId ||
          !action.instructions.length) return state;
      const generation = state.generation + 1;
      const confirmed = action.route.origin.node;
      return { ...state, generation, correcting: false, failure: undefined, recovery: undefined, automaticConflict: undefined,
        acceptedPolicy: action.route.options,
        journey: { generation, route: action.route, instructions: action.instructions, next: 0, confirmed,
          inferredStart: action.inferredStart, inferredOrigin: action.inferredOrigin || !!action.inferredStart,
          lastManual: action.inferredOrigin || action.inferredStart ? action.lastManual : confirmed,
          lastAutomatic: action.automatic, anchorEpoch: 0, anchorTraversal: 0, anchorNode: confirmed,
          originLabel: state.recovery?.location.label,
          viewedFloor: confirmed.floor, completedTraversals: 0, arrived: false } };
    }
    case "failure":
      return { ...state, generation: state.generation + 1, journey: undefined, recovery: undefined, failure: action.failure };
    case "recalculate": {
      if (journey?.arrived || (!state.correcting && !state.recovery)) return state;
      const generation = state.generation + 1;
      return { ...state, generation, correcting: true, journey: undefined, failure: undefined,
        recovery: { generation, scope: action.scope, revision: action.revision, location: action.location,
          policy: action.policy, pending: true } };
    }
    case "automatic-recalculate": {
      if (!journey || state.correcting || journey.arrived || journey.reviewing !== undefined ||
          action.generation !== journey.generation || action.revision !== journey.route.revision ||
          action.evidence.kind !== "reroute" || action.evidence.instruction !== journey.instructions[journey.next]?.id) return state;
      const generation = state.generation + 1;
      return { ...state, generation, journey: undefined, failure: undefined, correcting: true,
        recovery: { generation, scope: action.evidence.scope, revision: action.revision, location: action.location,
          policy: journey.route.options, pending: true,
          inferred: { anchor: action.anchor, action: action.evidence, lastManual: journey.lastManual } } };
    }
    case "automatic-conflict":
      if (!journey || journey.generation !== action.generation ||
          journey.instructions[journey.next]?.id !== action.instructionId || state.correcting || journey.arrived) return state;
      return { ...state, generation: state.generation + 1, journey: undefined, recovery: undefined,
        correcting: true, automaticConflict: true };
    case "recalculated": {
      if (state.recovery !== action.request || !action.request.pending || state.generation !== action.request.generation) return state;
      const outcome = action.outcome;
      if ("failure" in outcome) return { ...state, recovery: { ...action.request, pending: false }, failure: outcome.failure };
      if (outcome.route.revision !== action.request.revision) return state;
      return updateIndoorProgress(state, { type: "route", ...outcome, inferredStart: action.request.inferred?.anchor,
        lastManual: action.request.inferred?.lastManual, automatic: action.request.inferred?.action });
    }
    case "clear-failure": return { ...state, failure: undefined };
    case "correct":
      if (state.recovery?.pending) return { ...state, generation: state.generation + 1,
        recovery: { ...state.recovery, pending: false } };
      return (journey && !journey.arrived) || state.recovery ? { ...state, correcting: true } : state;
    case "back-from-correction":
      // After a failed recalculation, there is no valid old route to resume.
      return journey && state.correcting ? { ...state, generation: state.generation + 1, correcting: false,
        journey: { ...journey, generation: state.generation + 1 } } : state;
    case "confirm": {
      if (!journey || state.correcting || journey.arrived || journey.reviewing !== undefined ||
          action.generation !== journey.generation) return state;
      const step = journey.instructions[journey.next];
      if (!step || step.id !== action.instructionId || step.to.id !== action.nodeId) return state;
      // Confirmation timing is not a location measurement, so only a confirmed floor change re-anchors positioning.
      const floorChange = step.kind === "floor";
      return { ...state, journey: { ...journey, confirmed: step.kind === "board" ? journey.confirmed : step.to,
        // Routine confirmations do not re-anchor the motion estimator. Keep its original anchor identity,
        // including synthetic edge starts, until a floor change actually creates a new anchor.
        inferredStart: floorChange ? undefined : journey.inferredStart,
        inferredOrigin: floorChange ? false : journey.inferredOrigin,
        lastManual: step.kind === "board" ? journey.lastManual : step.to,
        ...(floorChange ? { anchorEpoch: (journey.anchorEpoch ?? 0) + 1, anchorTraversal: step.completedTraversals,
          anchorNode: step.to } : {}),
        completedTraversals: step.completedTraversals, next: journey.next + 1,
        viewedFloor: step.kind === "floor" ? step.to.floor : journey.viewedFloor,
        arrived: step.kind === "arrive" } };
    }
    case "reanchor":
      // The user states that they are at the last confirmed waypoint now.
      if (!journey || state.correcting || journey.arrived || action.generation !== journey.generation ||
          action.nodeId !== journey.confirmed.id) return state;
      return { ...state, journey: { ...journey, inferredStart: undefined, inferredOrigin: false, lastManual: journey.confirmed,
        anchorEpoch: (journey.anchorEpoch ?? 0) + 1,
        anchorTraversal: journey.completedTraversals, anchorNode: journey.confirmed } };
    case "automatic": {
      if (!journey || state.correcting || journey.arrived || journey.reviewing !== undefined ||
          action.generation !== journey.generation || (journey.lastAutomatic?.at ?? -Infinity) >= action.evidence.at) return state;
      const step = journey.instructions[journey.next];
      if (!step || step.id !== action.evidence.instruction) return state;
      const kind = step.kind === "floor" ? "land" : step.kind === "board" || step.kind === "arrive" ? step.kind : "advance";
      if (kind !== action.evidence.kind || (kind === "land" && (!action.landing || action.evidence.floor !== step.to.floor)) ||
          (kind === "arrive" && step.to.id !== action.evidence.doorway)) return state;
      return { ...state, journey: { ...journey, next: journey.next + 1, completedTraversals: step.completedTraversals,
        lastAutomatic: action.evidence, arrived: kind === "arrive",
        ...(kind === "land" ? { confirmed: step.to, inferredStart: action.landing, viewedFloor: step.to.floor,
          anchorEpoch: (journey.anchorEpoch ?? 0) + 1, anchorTraversal: step.completedTraversals, anchorNode: step.to } : {}) } };
    }
    case "review":
      return journey && !state.correcting && (action.index === undefined ||
        (Number.isInteger(action.index) && action.index >= 0 && action.index < journey.instructions.length))
        ? { ...state, journey: { ...journey, reviewing: action.index } } : state;
    case "floor": return journey ? { ...state, journey: { ...journey, viewedFloor: action.floor } } : state;
    case "recenter": return journey?.lastManual ? { ...state, journey: { ...journey, viewedFloor: journey.lastManual.floor } } : state;
    case "end": return { ...state, generation: state.generation + 1, journey: undefined, correcting: false, failure: undefined,
      recovery: undefined, acceptedPolicy: undefined, automaticConflict: undefined };
  }
}

export function remainingIndoorRoute(journey: ManualJourney) {
  const traversals = journey.route.legs.flatMap(leg => leg.traversals).slice(journey.completedTraversals);
  const boarded = journey.instructions[journey.next - 1]?.kind === "board";
  return { meters: traversals.reduce((sum, step) => sum + step.horizontalMeters, 0),
    seconds: traversals.reduce((sum, step, index) => sum + step.travelSeconds + (boarded && index === 0 ? 0 : step.boardingSeconds), 0) };
}
