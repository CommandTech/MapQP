import type { BuildingPackage, LatLng } from "./building-types";
import type { ConfirmedIndoorOrigin } from "./indoor-routing";
import { isFreshGpsFix, type RawFix } from "./raw-location";
import { distanceMeters, getPlanAlignment } from "./plan-alignment";
import type { PositionGraph, PositionState } from "./indoor-positioning";

// Only an in-memory, short-lived estimate: the user can move after guidance is stopped.
const MAX_AGE_MS = 60_000;
let recent: { origin: ConfirmedIndoorOrigin; point: LatLng; at: number } | undefined;
let context: { buildingId: string; revision: string; point: LatLng; at: number } | undefined;

export function rememberIndoorOrigin(origin: ConfirmedIndoorOrigin, point: LatLng, at = Date.now()) {
  if (!Number.isFinite(at) || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)) return;
  // A route restart may require travelling in the opposite direction along the same edge.
  const saved = origin.kind === "edge" ? { ...origin, direction: undefined } : { ...origin };
  recent = { origin: saved, point: { ...point }, at };
  context = { buildingId: origin.buildingId, revision: origin.revision, point: { ...point }, at };
}

export function clearRecentIndoorOrigin() { recent = undefined; context = undefined; }
export function forgetRecentIndoorPosition() { recent = undefined; }

function contradicts(pkg: BuildingPackage, point: LatLng, fix: RawFix | undefined, now: number) {
  if (!(fix && fix.accuracy != null && Number.isFinite(fix.accuracy) && fix.accuracy > 0 && fix.accuracy <= 20 &&
    Number.isFinite(fix.latitude) && Number.isFinite(fix.longitude) && isFreshGpsFix(fix, now) &&
    distanceMeters(point, { lat: fix.latitude, lng: fix.longitude }) > fix.accuracy + 15)) return undefined;
  // A person can move a long way inside a large building; a fix within its floor-plan footprint does not imply exit.
  const inside = pkg.floors.some(floor => {
    const alignment = floor.plan && getPlanAlignment(floor.plan, false);
    if (!alignment || !floor.plan) return false;
    const [x, y] = alignment.latLngToPixel({ lat: fix.latitude, lng: fix.longitude });
    const margin = fix.accuracy! / alignment.metersPerPixel;
    return x >= -margin && y >= -margin && x <= floor.plan.widthPx + margin && y <= floor.plan.heightPx + margin;
  });
  return inside ? "inside" : "outside";
}

// The building context outlives a precise position briefly, allowing a fresh GPS corridor projection even near the
// entrance when the tracker has lost a unique position. It does not by itself establish a floor or position.
export function hasRecentIndoorContext(pkg: BuildingPackage, fix?: RawFix, now = Date.now()): boolean {
  if (!context || context.buildingId !== pkg.buildingId || context.revision !== pkg.revision ||
      now < context.at || now - context.at > 120_000) return false;
  const disagreement = contradicts(pkg, context.point, fix, now);
  if (disagreement === "outside") { clearRecentIndoorOrigin(); return false; }
  if (disagreement === "inside") forgetRecentIndoorPosition();
  return true;
}

export function getRecentIndoorOrigin(pkg: BuildingPackage, fix?: RawFix, pressureFloor?: string, now = Date.now()): ConfirmedIndoorOrigin | undefined {
  const saved = recent;
  if (!saved) return;
  const age = now - saved.at;
  if (!Number.isFinite(age) || age < 0 || age > MAX_AGE_MS || saved.origin.buildingId !== pkg.buildingId ||
      saved.origin.revision !== pkg.revision || !pkg.floors.some(floor => floor.id === saved.origin.floorId) ||
      (pressureFloor && pressureFloor !== saved.origin.floorId)) return;
  // Indoor GPS is often noisy; only a recent, reasonably accurate fix well beyond its uncertainty contradicts
  // the saved indoor estimate. Forget it so it cannot be used again if the GPS reading later disappears.
  const disagreement = contradicts(pkg, saved.point, fix, now);
  if (disagreement) {
    if (disagreement === "outside") clearRecentIndoorOrigin();
    else forgetRecentIndoorPosition();
    return;
  }
  // Movement is not tracked while guidance is cancelled, so report growing uncertainty instead of treating the
  // previous position as a fresh measurement.
  return { ...saved.origin, uncertaintyMeters: (saved.origin.uncertaintyMeters ?? 3) + age / 2000 };
}

// Save a tracker fix, or the known anchor before any movement. Unresolved movement invalidates the position but
// keeps the building context for a fresh GPS estimate; never silently route back to the old entrance.
export function recordTrackedIndoorOrigin(pkg: BuildingPackage, graph: PositionGraph, position: PositionState,
  sensor: "idle" | "starting" | "active" | "unavailable" | "denied", at = Date.now()) {
  const anchor = position.anchor;
  if (sensor === "active" && anchor && !position.needsAnchor && !position.pending && position.steps.observed === 0) {
    const node = graph.nodes.get(anchor.nodeId);
    const edge = anchor.edge && pkg.edges[anchor.edge.edgeIndex];
    const from = edge && graph.nodes.get(edge.from), to = edge && graph.nodes.get(edge.to);
    const length = edge && from && to ? graph.arcs.get(`${anchor.edge!.edgeIndex}:f`)?.meters : undefined;
    if (edge && from && to && length && anchor.edge) {
      const fraction = Math.max(0, Math.min(1, anchor.edge.offsetMeters / length));
      rememberIndoorOrigin({ kind: "edge", buildingId: pkg.buildingId, revision: pkg.revision, floorId: graph.floorId,
        edgeIndex: anchor.edge.edgeIndex, offsetMeters: anchor.edge.offsetMeters, uncertaintyMeters: position.uncertaintyMeters },
      { lat: from.lat + (to.lat - from.lat) * fraction, lng: from.lng + (to.lng - from.lng) * fraction }, at);
      return;
    }
    if (node && !anchor.edge) {
      rememberIndoorOrigin({ kind: "node", buildingId: pkg.buildingId, revision: pkg.revision, floorId: graph.floorId,
        nodeId: node.id, uncertaintyMeters: position.uncertaintyMeters }, node, at);
      return;
    }
  }
  const estimate = position.estimate;
  const candidate = position.candidates.length === 1 ? position.candidates[0] : undefined;
  const match = candidate && /^(\d+):(f|r)$/.exec(candidate.arcId);
  const arc = candidate && graph.arcs.get(candidate.arcId);
  if (!estimate || !candidate || !match || !arc || position.status !== "estimated" || position.needsAnchor) {
    if (position.steps.observed > 0 || position.needsAnchor || sensor === "unavailable" || sensor === "denied") forgetRecentIndoorPosition();
    return;
  }
  const offsetMeters = match[2] === "f" ? candidate.offset : arc.meters - candidate.offset;
  rememberIndoorOrigin({ kind: "edge", buildingId: pkg.buildingId, revision: pkg.revision, floorId: graph.floorId,
    edgeIndex: Number(match[1]), offsetMeters, uncertaintyMeters: position.uncertaintyMeters }, estimate.point, at);
}
