import type { DirectedSpan } from "./indoor-positioning";

export const AUTOMATION = {
  observations: 2, maxAgeMs: 3000, maxUncertaintyMeters: 5,
  announcementMinMeters: 4, announcementMaxMeters: 8,
  arrivalDwellMs: 2000, arrivalEnvelopeMeters: 1.5,
  arrivalCompetingDoorMeters: 4, entryHeadingDegrees: 25, entryStepAllowanceMeters: 1,
  rerouteObservations: 5, rerouteMs: 8000, rerouteMeters: 6, rerouteCooldownMs: 30000,
} as const;
export type AutomationConfig = { [K in keyof typeof AUTOMATION]: number };
export const AUTOMATION_REVISION = "phase-13-v1";
export type AutomationLeg = DirectedSpan;
export type AutomationObservation = {
  at: number; uncertainty: number; traveled: number; spans: DirectedSpan[]; onRoute: boolean;
};
export type AutomationInput = {
  scope: string; now: number; instruction: number; boundary: number;
  kind: "horizontal" | "board" | "floor" | "arrive"; legs: AutomationLeg[];
  observation?: AutomationObservation; eligible: boolean;
  vertical?: { connector: string; moved: boolean; candidateFloor?: string; landing?: {
    floor: string; connector: string; unique: boolean; independentlyMatched: boolean; at: number; uncertainty: number;
  } };
  arrival?: { doorway: string; isolated: boolean; finalArc: string };
};
export type AutomaticAction = {
  kind: "advance" | "board" | "land" | "arrive" | "reroute"; at: number;
  uncertainty: number; scope: string; instruction: number; floor?: string; doorway?: string;
};
export type AutomationState = {
  scope: string; cursor: number; offset: number; observations: number; lastAt?: number;
  offRoute?: AutomationObservation; offCount: number; actionAt?: number;
  latest?: AutomationObservation; approachAt?: number; lastInstruction?: number;
  boardedConnector?: string;
};
export const initialAutomation = (scope = ""): AutomationState =>
  ({ scope, cursor: 0, offset: 0, observations: 0, offCount: 0 });

function matchMovement(state: AutomationState, legs: AutomationLeg[], spans: DirectedSpan[]) {
  let { cursor, offset } = state;
  for (const span of spans) {
    if (span.to <= span.from) continue;
    const leg = legs[cursor];
    if (!leg) return { cursor, offset };
    const entry = cursor === state.cursor && state.observations > 0 ? offset : leg.from;
    // Matching begins at the current occurrence and can only cross ordered, adjacent spans.
    if (span.arcId !== leg.arcId || Math.abs(span.from - entry) > .1 || span.to > leg.to + .1) return;
    offset = span.to;
    if (span.to >= leg.to - .001) {
      cursor++;
      offset = legs[cursor]?.from ?? 0;
    }
  }
  return { cursor, offset };
}

export function coordinateAutomation(previous: AutomationState, input: AutomationInput, config: AutomationConfig = AUTOMATION) {
  let state = previous.scope === input.scope ? previous : initialAutomation(input.scope);
  const result = (reason: string, action?: AutomaticAction, announce?: boolean) => ({ state, reason, action, announce });
  if (!input.eligible) return result("Automatic navigation is paused");
  const observation = input.observation;
  const fresh = observation && input.now >= observation.at && input.now - observation.at <= config.maxAgeMs &&
    Number.isFinite(observation.uncertainty) && observation.uncertainty >= 0 && observation.uncertainty <= config.maxUncertaintyMeters;
  const distinct = fresh && (state.lastAt === undefined || observation.at > state.lastAt);
  let matched = false;
  if (distinct) {
    const match = observation.spans.length && observation.onRoute && matchMovement(state, input.legs, observation.spans);
    const continuous = state.lastAt !== undefined && observation.at - state.lastAt <= config.maxAgeMs;
    state = { ...state, lastAt: observation.at, latest: observation,
      offRoute: observation.onRoute ? undefined : continuous ? state.offRoute ?? observation : observation,
      offCount: observation.onRoute ? 0 : continuous ? state.offCount + 1 : 1 };
    if (match) {
      matched = true;
      state = { ...state, ...match, observations: state.observations + 1,
        approachAt: match.cursor === input.legs.length ? observation.at : undefined };
    }
    else if (observation.onRoute) state = { ...state, approachAt: undefined };
  }
  const act = (kind: AutomaticAction["kind"], evidence: AutomationObservation, floor?: string, doorway?: string) => {
    if (state.lastInstruction === input.instruction || (state.actionAt !== undefined && evidence.at <= state.actionAt)) {
      return result("Waiting for new evidence");
    }
    state = { ...state, actionAt: evidence.at, lastInstruction: input.instruction };
    return result(kind, { kind, at: evidence.at, uncertainty: evidence.uncertainty, scope: input.scope,
      instruction: input.instruction, ...(floor ? { floor } : {}), ...(doorway ? { doorway } : {}) });
  };
  if (input.kind === "floor") {
    const vertical = input.vertical, landing = vertical?.landing;
    if (vertical?.moved && !state.boardedConnector && state.latest?.onRoute &&
        state.cursor === input.legs.length && state.observations >= config.observations &&
        state.approachAt === state.latest.at &&
        input.now - state.latest.at <= config.maxAgeMs) state = { ...state, boardedConnector: vertical.connector };
    if (!vertical?.moved || vertical.connector !== state.boardedConnector || !landing?.unique || !landing.independentlyMatched ||
        landing.connector !== vertical.connector || landing.floor !== vertical.candidateFloor ||
        input.now < landing.at || input.now - landing.at > config.maxAgeMs ||
        !Number.isFinite(landing.uncertainty) || landing.uncertainty < 0 || landing.uncertainty > config.maxUncertaintyMeters ||
        !state.latest || landing.at <= state.latest.at || state.lastInstruction === undefined) {
      return result("Waiting for independent evidence of leaving a landing");
    }
    return act("land", { ...state.latest, at: landing.at, uncertainty: Math.max(state.latest.uncertainty, landing.uncertainty) }, landing.floor);
  }
  if (input.kind === "board") {
    const latest = state.latest;
    if (!input.vertical?.moved || state.cursor < input.boundary || !latest?.onRoute || state.approachAt !== latest.at ||
        state.observations < config.observations || input.now - latest.at > config.maxAgeMs) {
      return result("Waiting for connector approach and vertical movement");
    }
    state = { ...state, boardedConnector: input.vertical.connector };
    return act("board", { ...latest, at: input.now });
  }
  if (!fresh || !observation) return result("Waiting for fresh, unambiguous movement");
  if (!observation.onRoute && state.offRoute && distinct && state.offCount >= config.rerouteObservations &&
      observation.at - state.offRoute.at >= config.rerouteMs &&
      observation.traveled - state.offRoute.traveled >= config.rerouteMeters + observation.uncertainty) {
    return act("reroute", observation);
  }
  if (!observation.onRoute || state.observations < config.observations) return result("Waiting for an ordered route approach");
  if (input.kind === "arrive") {
    const final = input.legs.at(-1), last = observation.spans.at(-1);
    if (!input.arrival?.isolated || !final || !last || input.arrival.finalArc !== final.arcId || last.arcId !== final.arcId ||
        state.approachAt === undefined || observation.at !== state.approachAt ||
        observation.uncertainty > config.arrivalEnvelopeMeters || input.now - state.approachAt < config.arrivalDwellMs) {
      return result("Waiting for a distinguishable destination doorway");
    }
    return act("arrive", { ...observation, at: input.now }, undefined, input.arrival.doorway);
  }
  if (matched && state.cursor >= input.boundary) {
    const leg = input.legs[state.cursor];
    if (state.cursor > input.boundary || (leg && state.offset - leg.from > observation.uncertainty) ||
        (input.boundary === input.legs.length && state.approachAt === observation.at)) {
      return act("advance", observation);
    }
  }
  // The incoming route occurrence is determined before measuring lookahead.
  const distance = input.legs.slice(state.cursor, input.boundary).reduce((sum, leg, index) =>
    sum + leg.to - (index === 0 ? Math.max(state.offset, leg.from) : leg.from), 0);
  return result("Waiting to cross the next instruction boundary", undefined,
    matched && distance >= config.announcementMinMeters && distance <= config.announcementMaxMeters);
}
