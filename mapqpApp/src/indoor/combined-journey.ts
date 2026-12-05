// Combined outdoor-to-indoor journey state (Phase 7, development builds with private building data).
//
// One journey at a time, shared by Standard and Accessible Navigation and the indoor guidance screen through a small
// external store. Every journey has an ID; actions carrying an older ID are ignored, so stale asynchronous results,
// repeated presses and late callbacks from an unmounted screen cannot change a newer journey.
import type { BuildingPackage } from "./building-types";
import type { InferredEntry } from "./entrance-detection";
import type { IndoorRoute, IndoorRouteRequest, IndoorRoutingResult } from "./indoor-routing";
import type { ConsentRequest, EntranceChoice, JourneyPolicy, RoomEndpoint } from "./entrance-selection";

export type JourneyRoom = RoomEndpoint & { floorId: string; doorwayIds: readonly string[] };
export type JourneyLabels = { room: string; building: string; floor: string };
export type JourneyEntrance = {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  outdoorBuildingId: string;
};
export type JourneyFailure = {
  reason: "no-location" | "no-indoor-data" | "no-permitted-entrance" | "no-indoor-route" | "no-outdoor-route" | "planning-error";
  message: string;
};
export type HandoffFailure = { message: string };

export type JourneyPhase = "idle" | "planning" | "consent" | "outdoor" | "handoff" | "indoor" | "arrived" | "failed";
export type CombinedJourney = {
  id: number;
  phase: JourneyPhase;
  destination?: JourneyRoom;
  labels?: JourneyLabels;
  // Settings when the journey was requested: a later change is detected, never applied silently.
  requested?: JourneyPolicy;
  // The policy the user accepted (after any consent). It stays fixed for the whole journey.
  policy?: JourneyPolicy;
  consent?: ConsentRequest;
  entrance?: JourneyEntrance;
  indoorRoute?: IndoorRoute;
  packageRevision?: string;
  outdoorSeconds?: number;
  totalSeconds?: number;
  // Set when the entrance was replaced during the outdoor leg, for one announcement.
  entranceChanged?: string;
  failure?: JourneyFailure;
  handoffFailure?: HandoffFailure;
  inferredEntry?: InferredEntry;
  // The screen instance currently driving the outdoor leg.
  owner?: string;
  surveyPending: boolean;
};

export type JourneyAction =
  | { type: "start"; destination: JourneyRoom; labels: JourneyLabels; requested: JourneyPolicy; owner: string }
  | { type: "planned"; id: number; choice: EntranceChoice; outdoorBuildingId: string; policy: JourneyPolicy; consent?: ConsentRequest }
  | { type: "consent"; id: number; accepted: boolean }
  | { type: "replan"; id: number }
  | { type: "failed"; id: number; failure: JourneyFailure }
  | { type: "claim"; id: number; owner: string }
  | { type: "handoff"; id: number; indoorRoute: IndoorRoute; packageRevision: string; inferredEntry?: InferredEntry }
  | { type: "handoff-failed"; id: number; failure: HandoffFailure }
  | { type: "indoor-started"; id: number }
  | { type: "arrived"; id: number }
  | { type: "survey-shown"; id: number }
  | { type: "acknowledge-entrance-change"; id: number }
  | { type: "resume-outdoor"; id: number }
  // The user confirmed entering through a different entrance; its indoor route was planned under the accepted policy.
  | { type: "switch-entrance"; id: number; choice: EntranceChoice; outdoorBuildingId: string }
  | { type: "keep-policy"; id: number; requested: JourneyPolicy }
  | { type: "cancel"; id?: number }
  | { type: "clear"; id: number };

export const idleJourney: CombinedJourney = { id: 0, phase: "idle", surveyPending: false };

const entranceOf = (choice: EntranceChoice, outdoorBuildingId: string): JourneyEntrance => ({
  id: choice.entrance.id, name: choice.outdoor.name, latitude: choice.outdoor.latitude, longitude: choice.outdoor.longitude,
  outdoorBuildingId,
});

export function updateJourney(state: CombinedJourney, action: JourneyAction): CombinedJourney {
  if (action.type === "start") {
    // A new room always supersedes the previous journey, whatever its phase.
    return { id: state.id + 1, phase: "planning", destination: action.destination, labels: action.labels,
      requested: action.requested, owner: action.owner, surveyPending: false };
  }
  if (action.type === "cancel") {
    return action.id === undefined || action.id === state.id ? { ...idleJourney, id: state.id } : state;
  }
  if (action.id !== state.id || state.phase === "idle") return state;
  switch (action.type) {
    case "planned": {
      if (state.phase !== "planning") return state;
      const changed = state.entrance && state.entrance.id !== action.choice.entrance.id ? action.choice.outdoor.name : undefined;
      return { ...state, phase: action.consent ? "consent" : "outdoor", consent: action.consent, policy: action.policy,
        entrance: entranceOf(action.choice, action.outdoorBuildingId), indoorRoute: action.choice.indoorRoute,
        packageRevision: action.choice.indoorRoute.revision, outdoorSeconds: action.choice.outdoorSeconds,
        totalSeconds: action.choice.totalSeconds, entranceChanged: changed, failure: undefined, handoffFailure: undefined };
    }
    case "consent":
      if (state.phase !== "consent") return state;
      return action.accepted ? { ...state, phase: "outdoor", consent: undefined } : { ...idleJourney, id: state.id };
    case "replan":
      // The selected entrance became unreachable outdoors, or the user asked to recalculate.
      return state.phase === "outdoor" || state.phase === "failed" || state.phase === "consent"
        ? { ...state, phase: "planning", failure: undefined, handoffFailure: undefined } : state;
    case "failed":
      return state.phase === "planning" ? { ...state, phase: "failed", failure: action.failure } : state;
    case "claim":
      return { ...state, owner: action.owner };
    case "handoff":
      // Only once, and only from the outdoor leg: duplicate confirmations are ignored.
      return state.phase === "outdoor" ? { ...state, phase: "handoff", indoorRoute: action.indoorRoute,
        packageRevision: action.packageRevision, inferredEntry: action.inferredEntry, handoffFailure: undefined } : state;
    case "handoff-failed":
      // Recoverable: the user is still at the entrance and can retry, start inside manually, or cancel.
      return state.phase === "handoff" || state.phase === "outdoor"
        ? { ...state, phase: "outdoor", handoffFailure: action.failure } : state;
    case "indoor-started":
      return state.phase === "handoff" ? { ...state, phase: "indoor" } : state;
    case "arrived":
      return state.phase === "indoor" ? { ...state, phase: "arrived", surveyPending: true } : state;
    case "survey-shown":
      return state.phase === "arrived" ? { ...state, surveyPending: false } : state;
    case "acknowledge-entrance-change":
      return { ...state, entranceChanged: undefined };
    case "switch-entrance":
      return state.phase === "outdoor" ? { ...state, entrance: entranceOf(action.choice, action.outdoorBuildingId),
        indoorRoute: action.choice.indoorRoute, packageRevision: action.choice.indoorRoute.revision, entranceChanged: undefined,
        handoffFailure: undefined } : state;
    case "resume-outdoor":
      // After a failed hand-off: clear the failure so outdoor directions to the same entrance can resume.
      return state.phase === "outdoor" ? { ...state, handoffFailure: undefined } : state;
    case "keep-policy":
      // The user chose to keep the accepted policy after changing settings; the accepted policy is unchanged.
      return { ...state, requested: action.requested };
    case "clear":
      return { ...idleJourney, id: state.id };
  }
}

// ---- Store ---------------------------------------------------------------------------------------------------------

type Listener = () => void;
let current: CombinedJourney = idleJourney;
const listeners = new Set<Listener>();

export const journeyStore = {
  get: () => current,
  subscribe(listener: Listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  dispatch(action: JourneyAction) {
    const next = updateJourney(current, action);
    if (next === current) return current;
    current = next;
    for (const listener of [...listeners]) listener();
    return current;
  },
  // Tests only.
  reset() { current = idleJourney; listeners.clear(); },
};

export const journeyActive = (journey: CombinedJourney) => journey.phase !== "idle";

// ---- Helpers -------------------------------------------------------------------------------------------------------

const EARTH_RADIUS_METERS = 6_371_008.8;
export function metersBetween(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) {
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad;
  const dLng = (b.longitude - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(h));
}

// GPS only suggests that the user may be near the entrance; it never confirms entry.
export type EntranceProximity = "unknown" | "far" | "maybe-near";
export const NEAR_ENTRANCE_METERS = 15;
export const POOR_ACCURACY_METERS = 30;
export function entranceProximity(position: { latitude: number; longitude: number; accuracy?: number | null } | null | undefined,
  entrance: { latitude: number; longitude: number } | undefined): { proximity: EntranceProximity; poorAccuracy: boolean } {
  if (!position || !entrance) return { proximity: "unknown", poorAccuracy: false };
  const accuracy = position.accuracy ?? 0;
  const poorAccuracy = !Number.isFinite(accuracy) || accuracy > POOR_ACCURACY_METERS;
  const distance = metersBetween(position, entrance);
  return { proximity: distance <= NEAR_ENTRANCE_METERS + Math.min(accuracy, POOR_ACCURACY_METERS) ? "maybe-near" : "far", poorAccuracy };
}

export function samePolicy(a: JourneyPolicy | undefined, b: JourneyPolicy | undefined) {
  return !!a && !!b && a.outdoor.avoidStairs === b.outdoor.avoidStairs && a.outdoor.avoidIndoorRoutes === b.outdoor.avoidIndoorRoutes &&
    a.outdoor.avoidInaccessibleCrosswalks === b.outdoor.avoidInaccessibleCrosswalks && a.indoor.mode === b.indoor.mode &&
    a.indoor.elevatorWaitSeconds === b.indoor.elevatorWaitSeconds;
}

// Validates the indoor leg just before outdoor guidance ends: the package must still be loaded and the indoor route from
// the selected entrance must still exist under the accepted policy. A changed package revision recalculates the route.
export function prepareHandoff(journey: CombinedJourney, pkg: BuildingPackage | undefined,
  routeIndoor: (pkg: BuildingPackage, request: IndoorRouteRequest) => IndoorRoutingResult):
  { status: "ready"; route: IndoorRoute; revisionChanged: boolean } | { status: "failed"; failure: HandoffFailure } {
  if (!journey.destination || !journey.entrance || !journey.policy) {
    return { status: "failed", failure: { message: "The journey details are incomplete. Start the journey again." } };
  }
  if (!pkg) return { status: "failed", failure: { message: "Indoor building data is not available on this device." } };
  const result = routeIndoor(pkg, { origin: { kind: "entrance", buildingId: pkg.buildingId, entranceIds: [journey.entrance.id] },
    destination: journey.destination, options: journey.policy.indoor });
  if (result.status !== "route") {
    return { status: "failed", failure: { message: `The indoor route from the ${journey.entrance.name} is not available any more.` } };
  }
  return { status: "ready", route: result, revisionChanged: result.revision !== journey.packageRevision };
}
