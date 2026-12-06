// The connecting logic between the positioning estimator, floor detection, the automation coordinator and the
// guidance progress reducer. Pure functions: the Indoor Guidance screen applies the returned commands, and the
// development simulator drives the same functions with synthetic sensors. Nothing here reads sensors, the clock,
// speech or stores directly.
import type { BuildingPackage } from "./building-types";
import { AUTOMATION, coordinateAutomation, initialAutomation, type AutomaticAction, type AutomationInput,
  type AutomationObservation, type AutomationState } from "./indoor-automation";
import { inferredRecovery } from "./automation-evidence";
import type { DeviationObservation } from "./indoor-deviation";
import { generateIndoorInstructions, type IndoorInstruction } from "./indoor-instructions";
import type { PositionGraph, PositionState } from "./indoor-positioning";
import { updateIndoorProgress, type IndoorRecovery, type ManualJourney } from "./indoor-progress";
import { resolveConfirmedIndoorOrigin, routeIndoors, type IndoorEndpoint } from "./indoor-routing";

export type ProgressAction = Parameters<typeof updateIndoorProgress>[1];
export type AutomationStatus = { status: string; reason: string };
// "unlessPaused": keep the previous status when it already says Paused.
export type AutomationStatusUpdate = AutomationStatus & { unlessPaused?: boolean };
export type AutomationMemory = { automation: AutomationState; blockedScope: string; rerouteAt: number };
export const initialAutomationMemory = (): AutomationMemory =>
  ({ automation: initialAutomation(), blockedScope: "", rerouteAt: -Infinity });

export type PipelineCommand =
  | { kind: "record"; channel: string; data: object; notifyLive?: boolean }
  | { kind: "cancel-speech" }
  | { kind: "dispatch"; action: ProgressAction }
  // The screen pairs this with its invalidation token; a reroute is committed only while both still hold.
  | { kind: "reroute-validity"; scope: string; at: number }
  // A lookahead announcement of the upcoming instruction, spoken only if it is still current when dispatched.
  | { kind: "lookahead"; instruction: IndoorInstruction; key: string; scope: string };

export type FloorSignal = { verticalMovement?: boolean; estimate?: string };

// Vertical transitions and screen state that pause positioning. Shared by the screen and the simulator.
export function positioningGates(input: { automatic: boolean; positionEnabled: boolean; correcting: boolean; active: boolean;
  arrived: boolean; focused: boolean; foreground: boolean; step?: IndoorInstruction; floorSignal?: FloorSignal }) {
  const { step, floorSignal } = input;
  const changingFloors = step?.kind === "board" || step?.kind === "floor";
  const suspendPosition = (input.automatic ? step?.kind === "floor" : changingFloors) || !!floorSignal?.verticalMovement;
  const inactiveReason = !input.positionEnabled ? "positioning off" : input.correcting ? "location correction" :
    !input.active ? "guidance inactive" : input.arrived ? "arrived" : floorSignal?.verticalMovement ? "vertical movement" :
    suspendPosition ? "vertical transition" : !input.focused ? "screen not focused" : !input.foreground ? "app not in foreground" : undefined;
  return { changingFloors, suspendPosition, inactiveReason };
}

export type AutomationStepInput = {
  automatic: boolean;
  recovery?: IndoorRecovery;
  automaticConflict: boolean;
  journey?: ManualJourney;
  step?: IndoorInstruction;
  graph?: PositionGraph;
  evidenceRoute?: { start: number; legs: AutomationInput["legs"]; arrival?: AutomationInput["arrival"] };
  active: boolean; arrived: boolean; reviewing: boolean; focused: boolean; foreground: boolean;
  // False when a combined journey is no longer this screen's indoor journey: nothing happens.
  journeyCurrent: boolean;
  hasAnchor: boolean;
  position?: PositionState;
  sensor?: string;
  observation?: DeviationObservation;
  scope: string;
  now: number;
  changingFloors: boolean;
  suspendPosition: boolean;
  floorSignal?: FloorSignal;
  // The key of the last lookahead announcement, so it is not repeated.
  announced: string;
  pkg: BuildingPackage;
};

export type AutomationStepResult = {
  memory: AutomationMemory;
  status?: AutomationStatusUpdate;
  // Automation was turned off: the pending automatic reroute is no longer valid.
  clearRerouteValidity?: boolean;
  commands: PipelineCommand[];
};

export function applyAutomationStatus(previous: AutomationStatus, update?: AutomationStatusUpdate): AutomationStatus {
  if (!update) return previous;
  if (update.unlessPaused && previous.status === "Paused") return previous;
  return previous.status === update.status && previous.reason === update.reason ? previous
    : { status: update.status, reason: update.reason };
}

// One evaluation of the automation coordinator for the current guidance state.
export function automationStep(memory: AutomationMemory, input: AutomationStepInput): AutomationStepResult {
  const { journey, step, graph, evidenceRoute, recovery, position } = input;
  if (!input.automatic) {
    return { memory: { ...memory, automation: initialAutomation() }, clearRerouteValidity: true, commands: [] };
  }
  if (recovery?.inferred || input.automaticConflict) {
    return { memory, commands: [], status: { status: "Paused",
      reason: recovery?.pending ? "Checking a replacement route." : "Use Update my location to continue." } };
  }
  if (!journey || !step || !graph || !evidenceRoute || !input.active || input.arrived || input.reviewing ||
      !input.focused || !input.foreground) {
    return { memory: { ...memory, automation: initialAutomation() }, commands: [], status: {
      status: journey ? "Paused" : "Waiting for evidence",
      reason: journey ? "Manual guidance is available." : "Choose and confirm an indoor starting location." } };
  }
  if (!input.journeyCurrent) return { memory, commands: [] };
  if (!input.hasAnchor) {
    return { memory, commands: [], status: { status: "Paused", reason: "Use Update my location to confirm a starting point.",
      unlessPaused: true } };
  }
  let blockedScope = memory.blockedScope;
  if (position?.needsAnchor || position?.status === "ambiguous") blockedScope = input.scope;
  else if (position?.status === "estimated" && position.candidates.length === 1) blockedScope = "";
  if (blockedScope === input.scope && !input.suspendPosition) {
    return { memory: { ...memory, blockedScope }, commands: [], status: { status: "Paused",
      reason: "Confirm a location to resume automatic navigation.", unlessPaused: true } };
  }
  const { observation } = input;
  const candidate = position?.candidates.length === 1 ? position.candidates[0] : undefined;
  const move: AutomationObservation | undefined = position && candidate?.spans && observation ? {
    at: observation.at, uncertainty: observation.uncertainty, traveled: observation.traveled,
    onRoute: observation.onRoute, spans: candidate.spans,
  } : undefined;
  const automationInput: AutomationInput = {
    scope: input.scope, now: input.now, instruction: step.id,
    boundary: step.completedTraversals - evidenceRoute.start,
    kind: step.kind === "floor" || step.kind === "board" || step.kind === "arrive" ? step.kind : "horizontal",
    legs: evidenceRoute.legs, arrival: evidenceRoute.arrival, observation: move,
    locationCorrection: position?.lastLocationCorrection,
    vertical: input.changingFloors ? { connector: step.from.id, moved: !!input.floorSignal?.verticalMovement,
      candidateFloor: input.floorSignal?.estimate } : undefined,
    eligible: true,
  };
  // Pressure does not identify a corridor or distinguish standing in the car from leaving it.
  // These adapters have no independently localized landing observation.
  const before = memory.automation;
  const decision = coordinateAutomation(before, automationInput);
  const next: AutomationMemory = { ...memory, blockedScope, automation: decision.state };
  const action: AutomaticAction | undefined = decision.action;
  const commands: PipelineCommand[] = [{ kind: "record", channel: "decision", notifyLive: false, data: {
    revision: input.pkg.revision, generation: journey.generation, before, input: automationInput,
    action, reason: decision.reason, announce: decision.announce } }];
  const status = input.sensor === "denied" || input.sensor === "unavailable" ? "Unavailable" :
    step.kind === "floor" || position?.needsAnchor ? "Paused" : move && !position?.needsAnchor ? "Active" : "Waiting for evidence";
  const result: AutomationStepResult = { memory: next, commands, status: { status, reason: decision.reason } };
  if (action?.kind === "reroute" && position) {
    const origin = inferredRecovery(input.pkg, graph, position);
    if (!origin || automationInput.now - memory.rerouteAt < AUTOMATION.rerouteCooldownMs) {
      commands.push({ kind: "record", channel: "reroute-rejected",
        data: { scope: input.scope, reason: origin ? "cooldown" : "origin not eligible" } });
      // Try again on new evidence. Neither a cooldown nor an ineligible estimate means the old route is invalid.
      next.automation = { ...next.automation, lastInstruction: undefined };
      return result;
    }
    const resolved = resolveConfirmedIndoorOrigin(input.pkg, origin.endpoint);
    if (!resolved) {
      next.automation = { ...next.automation, lastInstruction: undefined };
      return result;
    }
    next.rerouteAt = automationInput.now;
    commands.push({ kind: "reroute-validity", scope: action.scope, at: action.at }, { kind: "cancel-speech" },
      { kind: "dispatch", action: { type: "automatic-recalculate", generation: journey.generation, revision: input.pkg.revision,
        evidence: action, anchor: origin.anchor, location: { endpoint: origin.endpoint, node: resolved.node, label: "Estimated location" } } });
  } else if (action) {
    commands.push({ kind: "dispatch", action: { type: "automatic", generation: journey.generation, evidence: action } });
  } else if (decision.announce) {
    const upcoming = journey.instructions[journey.next + 1];
    const key = `${journey.generation}:${upcoming?.id}`;
    if (upcoming && upcoming.kind !== "arrive" && input.announced !== key) {
      commands.push({ kind: "lookahead", instruction: upcoming, key, scope: automationInput.scope });
    }
  }
  return result;
}

// Calculates a pending replacement route. `stillValid` is checked before and after the calculation; an automatic
// request that is no longer valid is reported as a failure, never committed.
export function calculateRecovery(pkg: BuildingPackage, recovery: IndoorRecovery, destination: IndoorEndpoint,
  outdoor: Parameters<typeof routeIndoors>[2], stillValid: () => boolean, clock: () => number) {
  const calculationStart = clock();
  const validAtStart = stillValid();
  const result = validAtStart ? routeIndoors(pkg, { origin: recovery.location.endpoint, destination,
    options: recovery.policy }, outdoor) : { status: "invalid-endpoint", endpoint: "origin" } as const;
  const committable = result.status === "route" && result.revision === recovery.revision && stillValid();
  const record = { generation: recovery.generation, source: recovery.inferred ? "automatic" : "manual",
    status: result.status, validAtStart, committable, durationMs: clock() - calculationStart };
  const action: ProgressAction = committable && result.status === "route"
    ? { type: "recalculated", request: recovery, outcome: { route: result, instructions: generateIndoorInstructions(result, pkg.floors) } }
    : { type: "recalculated", request: recovery, outcome: { failure: result.status === "route" ?
      { status: "invalid-endpoint", endpoint: "origin" } : result } };
  return { record, action };
}

