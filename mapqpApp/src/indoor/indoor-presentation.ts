import type { IndoorRouteFailure, IndoorRouteWarning } from "./indoor-routing";
import type { IndoorInstruction } from "./indoor-instructions";

export const indoorWarnings: Record<IndoorRouteWarning, string> = {
  "preliminary-mapping": "Indoor mapping has not been field verified.",
  "unknown-access": "Permission to use some doors or connections is unknown.",
  "unknown-accessibility": "Physical accessibility is unknown along part of this route.",
  "unverified-accessibility-evidence": "Accessibility information has not been field verified.",
  "preliminary-entrance": "An entrance location is preliminary.",
  "known-inaccessible-connection": "The route includes stairs or a known accessibility barrier.",
};

export function indoorFailureMessage(result: IndoorRouteFailure) {
  if (result.reason === "restricted-access") return "Restricted access blocks the mapped paths.";
  if (result.reason === "unverified-permission-or-alignment") {
    return "The mapped paths require restricted or unverified access, or an unverified entrance location.";
  }
  if (result.reason === "unknown-physical-accessibility") return "Physical accessibility is unknown along the mapped paths.";
  if (result.reason === "preliminary-mapping") return "The indoor mapping is preliminary, so accessible routing cannot be confirmed.";
  switch (result.status) {
    case "missing-package": return "The indoor map is unavailable.";
    case "invalid-graph": return "The indoor map contains invalid route data.";
    case "invalid-endpoint": return `The ${result.endpoint === "origin" ? "starting location" : "destination"} is unavailable.`;
    case "unmapped-room": return `The ${result.endpoint === "origin" ? "starting room" : "destination"} has no mapped doorway.`;
    case "already-there": return "The starting location and destination share a mapped location.";
    case "disconnected": return "The indoor map has no connection between these locations.";
    case "no-permitted-route": return "No route meets the selected access restrictions.";
    case "no-stair-free-route": return "No stair-free route meets the selected restrictions.";
    case "no-confirmed-accessible-route": return "The available data cannot confirm an accessible route.";
    case "invalid-options": return "The routing preferences are invalid.";
  }
}

export function indoorInstructionText(step: IndoorInstruction, units: "imperial" | "metric", style: "natural" | "degrees") {
  let text = step.direction;
  if (style === "degrees" && step.turn !== undefined && Math.abs(step.turn) < 150) {
    text = text.replace(/^Turn (left|right)/, `Turn $1 ${Math.round(Math.abs(step.turn))} degrees`);
  }
  if (step.kind !== "walk" || !step.meters) return `${text}.`;
  if (step.turn !== undefined && step.meters < 0.75) return `${text}.`;
  const value = Math.max(1, Math.round(units === "imperial" ? step.meters * 3.28084 : step.meters));
  const unit = units === "imperial" ? value === 1 ? "foot" : "feet" : value === 1 ? "metre" : "metres";
  const movement = step.turn === undefined ? text : `${text} and continue`;
  return `${movement} for about ${value} ${unit}${step.towardsDoorway ? " to the doorway" : ""}.`;
}
