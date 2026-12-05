import type { BuildingPackage } from "./building-types";
import type { ConfirmedIndoorOrigin } from "./indoor-routing";
import { fitPlanAlignment, toLocal } from "./plan-alignment";

// A floor plan is an approximate footprint, and GPS cannot determine floor. Candidates must be confirmed by floor
// when more than one mapped level matches; this is an estimated corridor position, not a verified indoor fix.
export function indoorStartCandidates(pkg: BuildingPackage, fix: { latitude: number; longitude: number; accuracy: number; timestamp?: number }, now = Date.now()): ConfirmedIndoorOrigin[] {
  if (!Number.isFinite(fix.latitude) || !Number.isFinite(fix.longitude) || !Number.isFinite(fix.accuracy) ||
      fix.accuracy <= 0 || fix.accuracy > 20 || (fix.timestamp != null && (now - fix.timestamp > 30000 || fix.timestamp > now + 5000))) return [];
  const nodes = new Map(pkg.nodes.map(node => [node.id, node]));
  const point = { lat: fix.latitude, lng: fix.longitude };
  const result: ConfirmedIndoorOrigin[] = [];
  for (const floor of pkg.floors) {
    const plan = floor.plan;
    const alignment = plan && fitPlanAlignment(plan, plan.calibration?.referencePoints ?? [], false);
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
      revision: pkg.revision, floorId: floor.id, edgeIndex: best.edgeIndex, offsetMeters: best.offsetMeters });
  }
  return result;
}
