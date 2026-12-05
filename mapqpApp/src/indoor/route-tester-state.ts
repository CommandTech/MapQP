import { DEFAULT_ELEVATOR_WAIT_SECONDS } from "./indoor-routing";
import type { IndoorEndpoint, IndoorRouteRequest, IndoorRoutingMode, IndoorRoutingResult } from "./indoor-routing";

export type RouteTesterState = {
  origin?: IndoorEndpoint;
  destination?: IndoorEndpoint;
  mode: IndoorRoutingMode;
  preview: boolean;
  elevatorWait: string;
  result?: IndoorRoutingResult;
};

export type RouteTesterAction =
  | { type: "endpoint"; which: "origin" | "destination"; endpoint: IndoorEndpoint }
  | { type: "mode"; mode: IndoorRoutingMode }
  | { type: "preview"; enabled: boolean }
  | { type: "wait"; seconds: string }
  | { type: "swap" | "clear" }
  | { type: "result"; result: IndoorRoutingResult }
  | { type: "reset"; avoidStairs: boolean };

export function initialRouteTesterState(avoidStairs: boolean): RouteTesterState {
  return { mode: avoidStairs ? "avoid-stairs" : "shortest-time", preview: false,
    elevatorWait: String(DEFAULT_ELEVATOR_WAIT_SECONDS) };
}

export function updateRouteTester(state: RouteTesterState, action: RouteTesterAction): RouteTesterState {
  switch (action.type) {
    case "endpoint": return { ...state, [action.which]: action.endpoint, result: undefined };
    case "mode": return { ...state, mode: action.mode, preview: action.mode === "confirmed-accessible" ? false : state.preview,
      result: undefined };
    case "preview": return { ...state, preview: state.mode !== "confirmed-accessible" && action.enabled, result: undefined };
    case "wait": return { ...state, elevatorWait: action.seconds, result: undefined };
    case "swap": return { ...state, origin: state.destination, destination: state.origin, result: undefined };
    case "clear": return { ...state, result: undefined };
    case "result": return { ...state, result: action.result };
    case "reset": return initialRouteTesterState(action.avoidStairs);
  }
}

export function routeTesterRequest(state: RouteTesterState): IndoorRouteRequest | undefined {
  if (!state.origin || !state.destination) return undefined;
  const text = state.elevatorWait.trim().replace(",", ".");
  return { origin: state.origin, destination: state.destination, options: {
    mode: state.mode, allowUnverified: state.preview, elevatorWaitSeconds: /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : NaN,
  } };
}
