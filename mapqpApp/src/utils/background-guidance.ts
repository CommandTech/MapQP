import type { RoutePoint, RoutingPreferences, WalkingRoute } from "./routing";

export type MotionFix = { latitude: number; longitude: number; timestamp: number;
  accuracy: number | null; heading?: number | null; speed?: number | null };

export type BackgroundRoute = {
  motionFix?: MotionFix;
  geometry: [number, number][];
  steps: { instruction: string; pointIndex: number }[];
  destination: string;
  units: "metric" | "imperial";
  guidanceDistance?: number;
  arrivalVibration?: boolean;
  expiresAt: number;
  duration?: number;
  lastNotice?: string;
  navigationId?: string;
  destinationPoint?: RoutePoint;
  preferences?: RoutingPreferences;
  directionStyle?: "natural" | "degrees";
  revision?: number;
  reroutePlan?: WalkingRoute & { origin: RoutePoint };
  offRouteSamples?: number;
  lastOffRouteFix?: number;
  lastRerouteAttempt?: number;
  rerouteFailed?: boolean;
  indoor?: { entryPointIndex: number; buildingName: string; entryFloorId: string; destinationFloorId: string };
  indoorEntryReached?: boolean;
  pendingIndoor?: boolean;
};

function distance(a: [number, number], b: [number, number]) {
  const radians = Math.PI / 180;
  const x = (a[1] - b[1]) * radians * Math.cos((a[0] + b[0]) * radians / 2);
  const y = (a[0] - b[0]) * radians;
  return Math.hypot(x, y) * 6371000;
}

export function isAtIndoorEntrance(route: BackgroundRoute, lat: number, lng: number) {
  const entry = route.indoor && route.geometry[route.indoor.entryPointIndex];
  return !!entry && distance([lat, lng], entry) <= 8;
}

export function getBackgroundGuidance(route: BackgroundRoute, lat: number, lng: number, accuracy?: number | null) {
  const point: [number, number] = [lat, lng];
  let nearest = Infinity;
  const entryIndex = route.indoor?.entryPointIndex;
  // Until the entrance is reached, interior segments can overlap outdoor
  // coordinates and must not cause entrance guidance to be skipped.
  const indoorActive = !!route.indoor && (route.indoorEntryReached || isAtIndoorEntrance(route, lat, lng));
  const firstSegment = indoorActive ? Math.min(entryIndex!, route.geometry.length - 2) : 0;
  const lastSegment = route.indoor && !indoorActive ? Math.min(entryIndex!, route.geometry.length - 1) : route.geometry.length - 1;
  let segment = Math.max(0, firstSegment);
  let fraction = 0;
  for (let i = segment; i < lastSegment; i++) {
    const a = route.geometry[i], b = route.geometry[i + 1];
    const cos = Math.cos(a[0] * Math.PI / 180);
    const x = (b[1] - a[1]) * cos, y = b[0] - a[0];
    const t = Math.max(0, Math.min(1, (((lng - a[1]) * cos * x + (lat - a[0]) * y) / (x * x + y * y)) || 0));
    const d = distance(point, [a[0] + t * y, a[1] + t * (b[1] - a[1])]);
    if (d < nearest) { nearest = d; segment = i; fraction = t; }
  }
  let total = 0, completed = 0;
  for (let i = 0; i < route.geometry.length - 1; i++) {
    const length = distance(route.geometry[i], route.geometry[i + 1]);
    total += length;
    if (i < segment) completed += length;
    else if (i === segment) completed += length * fraction;
  }
  const progress = total > 0 ? Math.max(0, Math.min(100, completed / total * 100)) : 0;
  const presentation = {
    progress: route.indoor || route.pendingIndoor ? Math.min(progress, 99) : progress,
    arrivalTime: Date.now() + (route.duration ?? total / 1.4) * (1 - progress / 100) * 1000,
  };
  // Match foreground detection, allowing a larger radius for imprecise fixes.
  const offRouteThreshold = Number.isFinite(accuracy) ? Math.max(7, Math.min(15, accuracy!)) : 7;
  if (nearest > offRouteThreshold) return { ...presentation, maneuver: "off-route", key: "off-route",
    body: route.indoor ? "Open the app to update your route."
      : route.rerouteFailed ? "Unable to find a route with your routing preferences. Retrying automatically."
      : "Recalculating your route…", arrived: false };
  const end = route.geometry[route.geometry.length - 1];
  if (distance(point, end) <= 8 && (!route.indoor || indoorActive)) {
    if (route.pendingIndoor) return { ...presentation, maneuver: "straight", key: "await-indoor",
      body: "You are at the building entrance. Open the app for indoor directions.", arrived: false };
    // GPS cannot distinguish overlapping floors in the background.
    if (route.indoor) {
      return { ...presentation, maneuver: "straight", key: "confirm-indoor-floor",
        body: "Open the app to check your floor and continue indoor directions.", arrived: false };
    }
    return { ...presentation, progress: 100, maneuver: "arrive", key: "arrival", body: `You have arrived at ${route.destination}.`, arrived: true };
  }
  const step = route.steps.find(s => s.pointIndex > segment);
  if (!step) return { ...presentation, maneuver: "straight", key: "continue", body: "Continue towards your destination.", arrived: false };
  if (route.indoor && step.instruction.toLowerCase().includes("arrive")) {
    return { ...presentation, maneuver: "straight", key: "indoor-room",
      body: "Continue toward the room. Open the app to check your floor.", arrived: false };
  }
  let meters = distance(route.geometry[segment], route.geometry[segment + 1]) * (1 - fraction);
  for (let i = segment + 1; i < step.pointIndex; i++) meters += distance(route.geometry[i], route.geometry[i + 1]);
  const stage = meters <= 10 ? "now" : meters <= (route.guidanceDistance ?? 30) ? "near" : "ahead";
  const amount = route.units === "imperial" ? `${Math.round(meters * 3.28084)} ft` : `${Math.round(meters)} m`;
  const instruction = step.instruction.toLowerCase();
  const maneuver = /around|u.turn/.test(instruction) ? "uturn"
    : instruction.includes("left") ? "left" : instruction.includes("right") ? "right"
      : instruction.includes("arrive") ? "arrive" : "straight";
  return { ...presentation, maneuver, key: `${step.pointIndex}:${stage}`, body: `${step.instruction}${stage === "now" ? " now" : ` in ${amount}`}`, arrived: false };
}
