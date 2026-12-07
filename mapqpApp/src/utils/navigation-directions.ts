import type { NavigationPoint } from "./routing";

export type DirectionStep = {
  instruction: string;
  pointIndex: number;
  turnDegrees?: number;
  continuation?: string;
};

function deg2rad(deg: number): number {
  return deg * (Math.PI / 180);
}

export function getDistanceFromLatLonInMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = deg2rad(lat2 - lat1);
  const dLon = deg2rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(deg2rad(lat1)) * Math.cos(deg2rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function getBearing(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLon = deg2rad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(deg2rad(lat2));
  const x = Math.cos(deg2rad(lat1)) * Math.sin(deg2rad(lat2)) - Math.sin(deg2rad(lat1)) * Math.cos(deg2rad(lat2)) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function closestGeometryIndex(geometry: [number, number][], point: [number, number]): number {
  let closestIndex = 0;
  let closestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < geometry.length; index++) {
    const distance = getDistanceFromLatLonInMeters(geometry[index][0], geometry[index][1], point[0], point[1]);
    if (distance < closestDistance) {
      closestDistance = distance;
      closestIndex = index;
    }
  }
  return closestIndex;
}

function crossingAhead(navigationPath: NavigationPoint[], start: number, maxDistanceMeters: number): boolean {
  let distance = 0;
  for (let index = start; index < navigationPath.length - 1; index++) {
    if (navigationPath[index].roadCrossingToNext) return distance <= maxDistanceMeters;
    distance += getDistanceFromLatLonInMeters(...navigationPath[index].coordinate, ...navigationPath[index + 1].coordinate);
    if (distance > maxDistanceMeters) return false;
  }
  return false;
}

export function formatDirectionInstruction(step: DirectionStep, style: "natural" | "degrees"): string {
  if (style === "natural" || step.turnDegrees === undefined || step.instruction === "Arrive at destination") {
    return step.instruction;
  }
  const degrees = Math.round(Math.abs(step.turnDegrees));
  const turn = degrees >= 150 ? "Turn around" : degrees <= 15 ? "Continue straight" :
    step.turnDegrees > 0 ? `Turn right ${degrees}°` : `Turn left ${degrees}°`;
  return step.continuation ? `${turn}${step.continuation.startsWith("then ") ? ", " : " "}${step.continuation}` : turn;
}

export function generateDirections(geometry: [number, number][], navigationPath: NavigationPoint[] = []): DirectionStep[] {
  const steps: DirectionStep[] = [];
  if (!geometry || geometry.length < 2) return steps;

  for (let index = 0; index < navigationPath.length - 1; index++) {
    const decisionPoint = navigationPath[index];
    const previousPoint = navigationPath[index - 1]?.coordinate;
    const currentPoint = decisionPoint.coordinate;
    const nextPoint = navigationPath[index + 1].coordinate;
    const crossingStarts = !!decisionPoint.roadCrossingToNext && !navigationPath[index - 1]?.roadCrossingToNext;
    const segmentLength = getDistanceFromLatLonInMeters(...currentPoint, ...nextPoint);
    if (segmentLength < 0.5) continue;
    let diff: number | undefined;
    // Coincident points have no direction and can manufacture a turn.
    if (previousPoint && getDistanceFromLatLonInMeters(...previousPoint, ...currentPoint) >= 0.5) {
      const incomingBearing = getBearing(...previousPoint, ...currentPoint);
      const outgoingBearing = getBearing(...currentPoint, ...nextPoint);
      diff = outgoingBearing - incomingBearing;
      if (diff > 180) diff -= 360;
      if (diff < -180) diff += 360;
      if (Math.abs(diff) <= 30 || (decisionPoint.connectionCount <= 2 && Math.abs(diff) < 50)) diff = undefined;
    }
    if (diff === undefined && !crossingStarts) continue;
    let instruction = diff === undefined ? "Use the crosswalk" :
      Math.abs(diff) >= 150 ? "Turn around" : diff > 45 ? "Turn right" : diff > 0 ? "Slight right" : diff < -45 ? "Turn left" : "Slight left";
    let continuation: string | undefined;
    if (diff !== undefined && crossingStarts) continuation = "then use the crosswalk";
    else if (diff !== undefined && !navigationPath[index - 1]?.roadCrossingToNext && crossingAhead(navigationPath, index, 15)) {
      continuation = "toward the crosswalk";
    }
    if (continuation) instruction += `${continuation.startsWith("then ") ? ", " : " "}${continuation}`;
    // Route geometry normally includes every graph vertex, including repeated
    // coordinates at the start or on different floors.
    const matchingVertex = geometry[index] && geometry[index][0] === currentPoint[0] && geometry[index][1] === currentPoint[1];
    const pointIndex = matchingVertex ? index : closestGeometryIndex(geometry, currentPoint);
    const lastStep = steps[steps.length - 1];
    // Smoothed geometry can have many vertices within a few meters. Merge
    // repeated instructions by walking distance rather than vertex count.
    if (lastStep && pointIndex <= lastStep.pointIndex) continue;
    if (lastStep && lastStep.instruction === instruction &&
        getSegmentDistance(geometry, lastStep.pointIndex, pointIndex) <= 10) continue;
    steps.push({ instruction, pointIndex, ...(diff !== undefined ? { turnDegrees: diff } : {}), ...(continuation ? { continuation } : {}) });
  }
  steps.push({ instruction: "Arrive at destination", pointIndex: geometry.length - 1 });
  return steps;
}

export function generateRouteDirections(
  geometry: [number, number][],
  navigationPath: NavigationPoint[],
  indoor?: { entryPointIndex: number; directions: DirectionStep[]; requiresEntry?: boolean },
): DirectionStep[] {
  if (!indoor) return generateDirections(geometry, navigationPath);
  const entryIndex = indoor.entryPointIndex;
  const indoorPointCount = geometry.length - entryIndex;
  const outdoorNavigationCount = navigationPath.length - indoorPointCount + 1;
  // Generate outdoor and indoor turns separately: floors often share the
  // same coordinates, so a global nearest-point lookup picks the wrong floor.
  const steps = generateDirections(
    geometry.slice(0, entryIndex + 1), navigationPath.slice(0, outdoorNavigationCount),
  ).filter((step) => step.instruction !== "Arrive at destination");
  if (indoor.requiresEntry !== false) {
    // Maneuvers at the entrance share a progress index. Combining them keeps
    // the first indoor instruction from being skipped when progress advances.
    const entryDirections = indoor.directions.filter((step) => step.pointIndex === entryIndex);
    const followOn = entryDirections.map(({ instruction }) =>
      instruction.charAt(0).toLowerCase() + instruction.slice(1));
    steps.push({
      instruction: ["Enter the building", ...followOn].join(", then "),
      pointIndex: entryIndex,
    });
    steps.push(...indoor.directions.filter((step) => step.pointIndex !== entryIndex));
  } else {
    steps.push(...indoor.directions);
  }
  steps.push({ instruction: "Arrive at destination", pointIndex: geometry.length - 1 });
  return steps.sort((first, second) => first.pointIndex - second.pointIndex);
}

export function getSegmentDistance(geometry: [number, number][], startIndex: number, endIndex: number): number {
  if (!geometry || startIndex >= endIndex) return 0;
  let totalMeters = 0;
  for (let i = startIndex; i < endIndex && i < geometry.length - 1; i++) totalMeters += getDistanceFromLatLonInMeters(...geometry[i], ...geometry[i + 1]);
  return Math.round(totalMeters);
}

