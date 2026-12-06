import type { BuildingPackage } from "./building-types";
import type { ConfirmedIndoorOrigin } from "./indoor-routing";
import { distanceMeters, getPlanAlignment, toLocal } from "./plan-alignment";
import { isFreshGpsFix } from "./raw-location";

// Resolve the actual doorway from a fresh GPS fix. Overlapping mapped entrances are ambiguous even when one was
// previously selected as the destination; using that selection would anchor pressure to an unverified floor.
export function nearbyEntranceId(pkg: BuildingPackage, fix: { latitude: number; longitude: number; accuracy: number; timestamp?: number }, now = Date.now()): string | undefined {
  if (!Number.isFinite(fix.latitude) || !Number.isFinite(fix.longitude) || !Number.isFinite(fix.accuracy) ||
      fix.accuracy <= 0 || fix.accuracy > 20 || (fix.timestamp != null && !isFreshGpsFix({ timestamp: fix.timestamp }, now))) return;
  const point = { lat: fix.latitude, lng: fix.longitude };
  const nodes = new Map(pkg.nodes.map(node => [node.id, node]));
  const matches = pkg.entrances.filter(entrance => {
    const node = nodes.get(entrance.node);
    return !!node && pkg.floors.some(floor => floor.id === node.floor) && distanceMeters(point, node) <= 5;
  });
  return matches.length === 1 ? matches[0].id : undefined;
}

// Near a doorway, an imprecise fix may fall inside a floor-plan footprint before the user has entered. Keep the
// outdoor approach in that case instead of asking for a floor while the user is still outside.
export function possiblyNearEntrance(pkg: BuildingPackage, fix: { latitude: number; longitude: number; accuracy: number; timestamp?: number }, now = Date.now()): boolean {
  if (!Number.isFinite(fix.latitude) || !Number.isFinite(fix.longitude) || !Number.isFinite(fix.accuracy) ||
      fix.accuracy <= 0 || fix.accuracy > 20 || (fix.timestamp != null && !isFreshGpsFix({ timestamp: fix.timestamp }, now))) return false;
  const point = { lat: fix.latitude, lng: fix.longitude };
  const nodes = new Map(pkg.nodes.map(node => [node.id, node]));
  return pkg.entrances.some(entrance => {
    const node = nodes.get(entrance.node);
    return !!node && distanceMeters(point, node) <= 5 + fix.accuracy;
  });
}

// A fresh, precise fix near exactly one mapped entrance gives us a known starting floor. Do not pick between
// overlapping entrances: GPS alone cannot distinguish floors in that case.
export function nearbyEntranceOrigin(pkg: BuildingPackage, fix: { latitude: number; longitude: number; accuracy: number; timestamp?: number }, now = Date.now()): ConfirmedIndoorOrigin | undefined {
  if (!Number.isFinite(fix.latitude) || !Number.isFinite(fix.longitude) || !Number.isFinite(fix.accuracy) ||
      fix.accuracy <= 0 || fix.accuracy > 5 || (fix.timestamp != null && !isFreshGpsFix({ timestamp: fix.timestamp }, now))) return;
  const point = { lat: fix.latitude, lng: fix.longitude };
  const nodes = new Map(pkg.nodes.map(node => [node.id, node]));
  const nearby = pkg.entrances.flatMap(entrance => {
    const node = nodes.get(entrance.node);
    return node && distanceMeters(point, node) <= 5 && pkg.floors.some(floor => floor.id === node.floor) ? [node] : [];
  });
  if (nearby.length !== 1) return;
  return { kind: "node", buildingId: pkg.buildingId, revision: pkg.revision, floorId: nearby[0].floor, nodeId: nearby[0].id };
}

// A floor plan is an approximate footprint, and GPS cannot determine floor. Candidates must be confirmed by floor
// when more than one mapped level matches; this is an estimated corridor position, not a verified indoor fix.
export function indoorStartCandidates(pkg: BuildingPackage, fix: { latitude: number; longitude: number; accuracy: number; timestamp?: number }, now = Date.now()): ConfirmedIndoorOrigin[] {
  if (!Number.isFinite(fix.latitude) || !Number.isFinite(fix.longitude) || !Number.isFinite(fix.accuracy) ||
      fix.accuracy <= 0 || fix.accuracy > 20 || (fix.timestamp != null && !isFreshGpsFix({ timestamp: fix.timestamp }, now))) return [];
  const nodes = new Map(pkg.nodes.map(node => [node.id, node]));
  const point = { lat: fix.latitude, lng: fix.longitude };
  const result: ConfirmedIndoorOrigin[] = [];
  for (const floor of pkg.floors) {
    const plan = floor.plan;
    const alignment = plan && getPlanAlignment(plan, false);
    if (!plan || !alignment) continue;
    const [x, y] = alignment.latLngToPixel(point);
    const margin = 2 / alignment.metersPerPixel;
    if (x < margin || y < margin || x > plan.widthPx - margin || y > plan.heightPx - margin) continue;
    const frame = { lat0: point.lat, lng0: point.lng };
    let best: { distance: number; edgeIndex: number; offsetMeters: number } | undefined;
    pkg.edges.forEach((edge, edgeIndex) => {
      const from = nodes.get(edge.from), to = nodes.get(edge.to);
      if (!from || !to || from.floor !== floor.id || to.floor !== floor.id || edge.access === "restricted" ||
          from.access === "restricted" || to.access === "restricted" || edge.destinationRooms?.length || edge.entranceConnection ||
          (edge.kind !== "walk" && edge.kind !== "ramp")) return;
      const a = toLocal(frame, from), b = toLocal(frame, to);
      const dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy);
      if (!length) return;
      const t = Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / (length * length)));
      const distance = Math.hypot(a.x + t * dx, a.y + t * dy);
      if (!best || distance < best.distance) best = { distance, edgeIndex, offsetMeters: t * length };
    });
    if (best && best.distance <= Math.max(5, fix.accuracy)) result.push({ kind: "edge", buildingId: pkg.buildingId,
      revision: pkg.revision, floorId: floor.id, edgeIndex: best.edgeIndex, offsetMeters: best.offsetMeters,
      uncertaintyMeters: fix.accuracy });
  }
  return result;
}
