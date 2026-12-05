// Entrance selection for combined outdoor-to-indoor journeys (Phase 7).
//
// Every mapped entrance is scored by the whole journey: outdoor walking time to the entrance plus the indoor route's
// total time (walking, stair/elevator connectors and elevator allowances). An entrance must satisfy both legs' policies.
// Nothing here relaxes a restriction: callers decide whether to ask for consent and run the selection again.
import type { BuildingPackage, Entrance } from "./building-types";
import type { IndoorEndpoint, IndoorRoute, IndoorRouteOptions, IndoorRouteRequest, IndoorRoutingResult } from "./indoor-routing";

export type OutdoorEntrance = { name: string; latitude: number; longitude: number; floor?: number; accessibility?: boolean };
export type OutdoorPreferences = { avoidStairs: boolean; avoidIndoorRoutes: boolean; avoidInaccessibleCrosswalks: boolean };
export type OutdoorLeg = { seconds: number; meters: number };
export type RoomEndpoint = Extract<IndoorEndpoint, { kind: "room" }>;

export type RejectionReason =
  | "no-outdoor-entrance" | "outdoor-entrance-not-accessible" | "no-outdoor-route"
  | Exclude<IndoorRoutingResult["status"], "route">;
export type EntranceEvaluation = {
  entrance: Entrance;
  outdoor?: OutdoorEntrance;
  leg: "outdoor" | "indoor" | "both";
  reason?: RejectionReason;
  outdoorSeconds?: number;
  indoorSeconds?: number;
  totalSeconds?: number;
};
export type EntranceChoice = {
  entrance: Entrance;
  outdoor: OutdoorEntrance;
  indoorRoute: IndoorRoute;
  outdoorSeconds: number;
  outdoorMeters: number;
  totalSeconds: number;
};
export type EntranceSelection =
  | { status: "selected"; choice: EntranceChoice; evaluations: EntranceEvaluation[] }
  | { status: "none"; evaluations: EntranceEvaluation[]; indoorFeasible: boolean; stale?: false }
  | { status: "stale" };

export type SelectionInput = {
  pkg: BuildingPackage;
  outdoorEntrances: readonly OutdoorEntrance[];
  destination: RoomEndpoint;
  indoor: IndoorRouteOptions;
  outdoorPreferences: OutdoorPreferences;
  // Restrict the selection (for example to keep the current entrance). Omitted: every mapped entrance.
  entranceIds?: readonly string[];
  routeOutdoor: (entrance: OutdoorEntrance, preferences: OutdoorPreferences) => Promise<OutdoorLeg | null>;
  routeIndoor: (pkg: BuildingPackage, request: IndoorRouteRequest) => IndoorRoutingResult;
  // Returns false once a newer request owns the journey; the result is then discarded.
  isCurrent?: () => boolean;
};

export async function selectEntrance(input: SelectionInput): Promise<EntranceSelection> {
  const { pkg, destination, indoor, outdoorPreferences } = input;
  const current = input.isCurrent ?? (() => true);
  const evaluations: EntranceEvaluation[] = [];
  const candidates: { entrance: Entrance; outdoor: OutdoorEntrance; indoorRoute: IndoorRoute }[] = [];
  let indoorFeasible = false;
  const entrances = [...pkg.entrances].filter((entrance) => !input.entranceIds || input.entranceIds.includes(entrance.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const entrance of entrances) {
    const outdoor = input.outdoorEntrances.find(({ name }) => name === entrance.outdoorEntranceName);
    if (!outdoor) {
      evaluations.push({ entrance, leg: "outdoor", reason: "no-outdoor-entrance" });
      continue;
    }
    const indoorResult = input.routeIndoor(pkg, {
      origin: { kind: "entrance", buildingId: pkg.buildingId, entranceIds: [entrance.id] }, destination, options: indoor,
    });
    if (indoorResult.status !== "route") {
      evaluations.push({ entrance, outdoor, leg: "indoor", reason: indoorResult.status });
      continue;
    }
    indoorFeasible = true;
    // The outdoor data's accessibility flag is the existing outdoor rule for Avoid Stairs.
    if (outdoorPreferences.avoidStairs && outdoor.accessibility !== true) {
      evaluations.push({ entrance, outdoor, leg: "outdoor", reason: "outdoor-entrance-not-accessible",
        indoorSeconds: indoorResult.totalSeconds });
      continue;
    }
    candidates.push({ entrance, outdoor, indoorRoute: indoorResult });
  }
  const legs = await Promise.all(candidates.map(({ outdoor }) => input.routeOutdoor(outdoor, outdoorPreferences).catch(() => null)));
  if (!current()) return { status: "stale" };
  let best: EntranceChoice | undefined;
  candidates.forEach((candidate, index) => {
    const leg = legs[index];
    if (!leg) {
      evaluations.push({ entrance: candidate.entrance, outdoor: candidate.outdoor, leg: "outdoor", reason: "no-outdoor-route",
        indoorSeconds: candidate.indoorRoute.totalSeconds });
      return;
    }
    const totalSeconds = leg.seconds + candidate.indoorRoute.totalSeconds;
    evaluations.push({ entrance: candidate.entrance, outdoor: candidate.outdoor, leg: "both", outdoorSeconds: leg.seconds,
      indoorSeconds: candidate.indoorRoute.totalSeconds, totalSeconds });
    const choice = { ...candidate, outdoorSeconds: leg.seconds, outdoorMeters: leg.meters, totalSeconds };
    // Lowest whole-journey time; ties go to the shorter outdoor leg, then the entrance ID (already sorted).
    if (!best || totalSeconds < best.totalSeconds - 1e-9 ||
        (Math.abs(totalSeconds - best.totalSeconds) <= 1e-9 && leg.seconds < best.outdoorSeconds - 1e-9)) best = choice;
  });
  return best ? { status: "selected", choice: best, evaluations } : { status: "none", evaluations, indoorFeasible };
}

// ---- Planning ------------------------------------------------------------------------------------------------------

export type JourneyPolicy = { outdoor: OutdoorPreferences; indoor: IndoorRouteOptions };
export type ConsentRequest = {
  // The indoor route relies on unverified (preliminary) mapping, access or accessibility.
  preliminary: boolean;
  // Outdoor preferences that would be turned off for this journey.
  relaxedOutdoor: (keyof OutdoorPreferences)[];
};
export type PlanningResult =
  | { status: "ready"; choice: EntranceChoice; policy: JourneyPolicy; consent?: ConsentRequest }
  | { status: "failed"; reason: "no-permitted-entrance" | "no-indoor-route" | "no-outdoor-route"; evaluations: EntranceEvaluation[] }
  | { status: "stale" };

// Tries the accepted policy first. Only if nothing qualifies does it look for options that would need consent:
// unverified indoor mapping (never stricter restrictions relaxed), then relaxed outdoor preferences (fewest first).
// Indoor access and accessibility restrictions are never relaxed.
export async function planCombinedJourney(input: Omit<SelectionInput, "indoor" | "outdoorPreferences"> & {
  policy: JourneyPolicy;
  relaxations: (preferences: OutdoorPreferences) => { options: OutdoorPreferences; relaxed: (keyof OutdoorPreferences)[] }[];
}): Promise<PlanningResult> {
  const { policy } = input;
  const attempt = (outdoorPreferences: OutdoorPreferences, allowUnverified: boolean) => selectEntrance({ ...input,
    outdoorPreferences, indoor: { ...policy.indoor, allowUnverified: allowUnverified && policy.indoor.mode !== "confirmed-accessible" } });
  const strict = await attempt(policy.outdoor, policy.indoor.allowUnverified);
  if (strict.status === "stale") return strict;
  if (strict.status === "selected") return { status: "ready", choice: strict.choice, policy };
  const canPreview = !policy.indoor.allowUnverified && policy.indoor.mode !== "confirmed-accessible";
  const previewPolicy = canPreview ? { ...policy, indoor: { ...policy.indoor, allowUnverified: true } } : policy;
  let effective = strict;
  if (canPreview) {
    const preview = await attempt(policy.outdoor, true);
    if (preview.status === "stale") return preview;
    if (preview.status === "selected") {
      return { status: "ready", choice: preview.choice, policy: previewPolicy, consent: { preliminary: true, relaxedOutdoor: [] } };
    }
    effective = preview;
  }
  // No entrance has a permitted indoor route: relaxing outdoor preferences cannot help.
  if (!effective.indoorFeasible) return { status: "failed", reason: "no-indoor-route", evaluations: effective.evaluations };
  for (const relaxation of input.relaxations(policy.outdoor)) {
    const relaxed = await attempt(relaxation.options, previewPolicy.indoor.allowUnverified);
    if (relaxed.status === "stale") return relaxed;
    if (relaxed.status === "selected") {
      return { status: "ready", choice: relaxed.choice, policy: { ...previewPolicy, outdoor: relaxation.options },
        consent: { preliminary: previewPolicy !== policy, relaxedOutdoor: relaxation.relaxed } };
    }
  }
  const outdoorRouteMissing = effective.evaluations.some((evaluation) => evaluation.reason === "no-outdoor-route");
  return { status: "failed", reason: outdoorRouteMissing ? "no-outdoor-route" : "no-permitted-entrance",
    evaluations: effective.evaluations };
}

// Indoor route options from the user's routing preferences. Confirmed Accessible is never chosen automatically: it
// refuses all preliminary mapping, so the journey would fail without saying why.
export function indoorOptionsFor(avoidStairs: boolean, elevatorWaitSeconds: number): IndoorRouteOptions {
  return { mode: avoidStairs ? "avoid-stairs" : "shortest-time", allowUnverified: false, elevatorWaitSeconds };
}
