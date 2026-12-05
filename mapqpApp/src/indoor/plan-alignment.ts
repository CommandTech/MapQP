// Floor-plan alignment: a uniform-scale similarity transform (scale, rotation, translation) from image pixels to
// latitude/longitude, fitted by least squares to the plan's reference points.
//
// Calculations use local east/north metres around the reference points' centroid (an equirectangular projection,
// accurate to millimetres over a building). Image y points down and north points up, so pixel (u, v) is fitted as
// the complex number w = u - i·v; the fit z = a·w + b then never mirrors the plan, |a| is metres per pixel, and
// arg(a) is the rotation.
import type { CheckDistance, FloorPlan, LatLng, Pixel, ReferencePoint } from "./building-types";

export const ALIGNMENT_LIMITS = {
  minReferencePoints: 3,
  maxRmsMeters: 1,
  maxResidualMeters: 2,
  // Convex hull of the reference points, as a fraction of the image area: points must be spread out.
  minCoverage: 0.1,
  minMetersPerPixel: 0.01,
  maxMetersPerPixel: 1,
  // A check distance must agree within max(1 m, 3 %) plus its own measurement accuracy.
  checkMinToleranceMeters: 1,
  checkRelativeTolerance: 0.03,
} as const;

const EARTH_RADIUS_METERS = 6_371_008.8;
const RAD = Math.PI / 180;

export type LocalFrame = { lat0: number; lng0: number };
export type LocalPoint = { x: number; y: number };

export function toLocal(frame: LocalFrame, point: LatLng): LocalPoint {
  return {
    x: (point.lng - frame.lng0) * RAD * EARTH_RADIUS_METERS * Math.cos(frame.lat0 * RAD),
    y: (point.lat - frame.lat0) * RAD * EARTH_RADIUS_METERS,
  };
}

export function fromLocal(frame: LocalFrame, point: LocalPoint): LatLng {
  return {
    lat: frame.lat0 + point.y / EARTH_RADIUS_METERS / RAD,
    lng: frame.lng0 + point.x / (EARTH_RADIUS_METERS * Math.cos(frame.lat0 * RAD)) / RAD,
  };
}

export function distanceMeters(a: LatLng, b: LatLng) {
  const frame = { lat0: (a.lat + b.lat) / 2, lng0: a.lng };
  const p = toLocal(frame, a);
  const q = toLocal(frame, b);
  return Math.hypot(p.x - q.x, p.y - q.y);
}

// Area of the convex hull of a point set (monotone chain).
function hullArea(points: readonly Pixel[]) {
  const sorted = [...points].sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  if (sorted.length < 3) return 0;
  const cross = (o: Pixel, a: Pixel, b: Pixel) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list: Pixel[]) => {
    const hull: Pixel[] = [];
    for (const point of list) {
      while (hull.length >= 2 && cross(hull[hull.length - 2], hull[hull.length - 1], point) <= 0) hull.pop();
      hull.push(point);
    }
    return hull.slice(0, -1);
  };
  const hull = [...half(sorted), ...half([...sorted].reverse())];
  let twice = 0;
  for (let i = 0; i < hull.length; i++) {
    const [x1, y1] = hull[i];
    const [x2, y2] = hull[(i + 1) % hull.length];
    twice += x1 * y2 - x2 * y1;
  }
  return Math.abs(twice) / 2;
}

export type PlanAlignment = {
  frame: LocalFrame;
  metersPerPixel: number;
  // Bearing of the image's "up" direction, degrees clockwise from north.
  rotationDegrees: number;
  // meters: distance from the fitted plan. leaveOneOutMeters: distance from a fit of the other points only, which
  // identifies the inconsistent point (least squares spreads one bad point's error over all of them).
  residuals: { id: string; meters: number; leaveOneOutMeters?: number }[];
  rmsMeters: number;
  maxResidualMeters: number;
  coverage: number;
  pixelToLatLng(px: Pixel): LatLng;
  latLngToPixel(point: LatLng): Pixel;
  // Corners for drawing the rotated image on the map.
  corners: { topLeft: LatLng; topRight: LatLng; bottomLeft: LatLng };
};

// Read the geographic image corners directly. Legacy plans can still be fitted from reference points.
export function getPlanAlignment(plan: FloorPlan, leaveOneOut = true): PlanAlignment | undefined {
  const placement = plan.placement;
  if (!placement) return fitPlanAlignment(plan, plan.calibration?.referencePoints ?? [], leaveOneOut);
  const { topLeft, topRight, bottomLeft } = placement;
  const validPoint = (point: LatLng | undefined) => point && Number.isFinite(point.lat) && Number.isFinite(point.lng) &&
    Math.abs(point.lat) <= 90 && Math.abs(point.lng) <= 180;
  if (!validPoint(topLeft) || !validPoint(topRight) || !validPoint(bottomLeft) ||
      !(plan.widthPx > 0) || !(plan.heightPx > 0)) return undefined;
  const frame = { lat0: topLeft.lat, lng0: topLeft.lng };
  const right = toLocal(frame, topRight), down = toLocal(frame, bottomLeft);
  const ux = right.x / plan.widthPx, uy = right.y / plan.widthPx;
  const vx = down.x / plan.heightPx, vy = down.y / plan.heightPx;
  const determinant = ux * vy - uy * vx;
  const widthScale = Math.hypot(ux, uy), heightScale = Math.hypot(vx, vy);
  // Placements describe a rotated, uniformly scaled image, never a reflection or a collapsed image.
  if (!Number.isFinite(determinant) || determinant >= 0 || !widthScale || !heightScale ||
      Math.abs(widthScale - heightScale) > Math.max(widthScale, heightScale) * 0.001 ||
      Math.abs(ux * vx + uy * vy) > widthScale * heightScale * 0.001) return undefined;
  const pixelToLatLng = ([x, y]: Pixel) => fromLocal(frame, { x: ux * x + vx * y, y: uy * x + vy * y });
  const latLngToPixel = (point: LatLng): Pixel => {
    const local = toLocal(frame, point);
    return [(local.x * vy - local.y * vx) / determinant, (ux * local.y - uy * local.x) / determinant];
  };
  return {
    frame, metersPerPixel: (widthScale + heightScale) / 2,
    rotationDegrees: ((-Math.atan2(uy, ux) / RAD) % 360 + 360) % 360,
    // A stored placement has no independent fit residual or reference-point coverage.
    residuals: [], rmsMeters: 0, maxResidualMeters: 0, coverage: 0,
    pixelToLatLng, latLngToPixel, corners: { topLeft, topRight, bottomLeft },
  };
}

// Undefined when the points cannot define a transform (fewer than two distinct pixels).
export function fitPlanAlignment(
  plan: { widthPx: number; heightPx: number },
  referencePoints: readonly ReferencePoint[],
  leaveOneOut = true,
): PlanAlignment | undefined {
  if (referencePoints.length < 2) return undefined;
  const frame = {
    lat0: referencePoints.reduce((sum, point) => sum + point.lat, 0) / referencePoints.length,
    lng0: referencePoints.reduce((sum, point) => sum + point.lng, 0) / referencePoints.length,
  };
  const w = referencePoints.map((point) => ({ x: point.px[0], y: -point.px[1] }));
  const z = referencePoints.map((point) => toLocal(frame, point));
  const mean = (list: LocalPoint[]) => ({
    x: list.reduce((sum, p) => sum + p.x, 0) / list.length, y: list.reduce((sum, p) => sum + p.y, 0) / list.length,
  });
  const wMean = mean(w);
  const zMean = mean(z);
  let numeratorX = 0;
  let numeratorY = 0;
  let denominator = 0;
  for (let i = 0; i < w.length; i++) {
    const wx = w[i].x - wMean.x, wy = w[i].y - wMean.y;
    const zx = z[i].x - zMean.x, zy = z[i].y - zMean.y;
    // z · conj(w)
    numeratorX += zx * wx + zy * wy;
    numeratorY += zy * wx - zx * wy;
    denominator += wx * wx + wy * wy;
  }
  if (!(denominator > 0)) return undefined;
  const a = { x: numeratorX / denominator, y: numeratorY / denominator };
  const b = { x: zMean.x - (a.x * wMean.x - a.y * wMean.y), y: zMean.y - (a.x * wMean.y + a.y * wMean.x) };
  const scale = Math.hypot(a.x, a.y);
  if (!(scale > 0)) return undefined;

  const forward = (px: Pixel): LocalPoint => {
    const wx = px[0], wy = -px[1];
    return { x: a.x * wx - a.y * wy + b.x, y: a.x * wy + a.y * wx + b.y };
  };
  const inverse = (point: LocalPoint): Pixel => {
    const dx = point.x - b.x, dy = point.y - b.y;
    const norm = scale * scale;
    // (z - b) · conj(a) / |a|²
    const wx = (dx * a.x + dy * a.y) / norm;
    const wy = (dy * a.x - dx * a.y) / norm;
    return [wx, -wy];
  };
  const residuals = referencePoints.map((point, i) => {
    const fitted = forward(point.px);
    const others = leaveOneOut && referencePoints.length >= 3
      ? fitPlanAlignment(plan, referencePoints.filter((_, j) => j !== i), false) : undefined;
    return { id: point.id, meters: Math.hypot(fitted.x - z[i].x, fitted.y - z[i].y),
      ...(others ? { leaveOneOutMeters: distanceMeters(others.pixelToLatLng(point.px), point) } : {}) };
  });
  const rmsMeters = Math.sqrt(residuals.reduce((sum, r) => sum + r.meters ** 2, 0) / residuals.length);
  const rotationDegrees = ((-Math.atan2(a.y, a.x) / RAD) % 360 + 360) % 360;
  const pixelToLatLng = (px: Pixel) => fromLocal(frame, forward(px));
  return {
    frame, metersPerPixel: scale, rotationDegrees, residuals, rmsMeters,
    maxResidualMeters: Math.max(...residuals.map((r) => r.meters)),
    coverage: hullArea(referencePoints.map((point) => point.px)) / (plan.widthPx * plan.heightPx),
    pixelToLatLng,
    latLngToPixel: (point) => inverse(toLocal(frame, point)),
    corners: {
      topLeft: pixelToLatLng([0, 0]),
      topRight: pixelToLatLng([plan.widthPx, 0]),
      bottomLeft: pixelToLatLng([0, plan.heightPx]),
    },
  };
}

// Compares independent tape-measured distances with the fitted plan scale.
export function checkDistances(alignment: PlanAlignment, checks: readonly CheckDistance[]) {
  return checks.map((check) => {
    const mappedMeters = Math.hypot(check.toPx[0] - check.fromPx[0], check.toPx[1] - check.fromPx[1]) * alignment.metersPerPixel;
    const toleranceMeters = Math.max(ALIGNMENT_LIMITS.checkMinToleranceMeters, ALIGNMENT_LIMITS.checkRelativeTolerance * check.meters) +
      check.accuracyMeters;
    const errorMeters = Math.abs(mappedMeters - check.meters);
    return { measuredMeters: check.meters, mappedMeters, errorMeters, toleranceMeters, ok: errorMeters <= toleranceMeters };
  });
}
