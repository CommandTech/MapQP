import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";
import { isServerOnline } from "./server-status";

type LatLng = { lat: number; lng: number };

// The floor plan is a rotated parallelogram. Measure to its boundary, not
// just to the selected entrance, so large buildings work from any side.
export function isNearIndoorFloor(latitude: number | undefined, longitude: number | undefined,
  placement?: { topLeft: LatLng; topRight: LatLng; bottomLeft: LatLng }, distanceLimit = 30) {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || !placement) return false;
  const { topLeft: a, topRight: b, bottomLeft: d } = placement;
  if (!a || !b || !d || ![a.lat, a.lng, b.lat, b.lng, d.lat, d.lng].every(Number.isFinite)) return false;
  const corners = [a, b, { lat: b.lat + d.lat - a.lat, lng: b.lng + d.lng - a.lng }, d];
  const points = corners.map((p) => ({ x: (p.lng - longitude!) * 111320 * Math.cos(latitude! * Math.PI / 180), y: (p.lat - latitude!) * 111320 }));
  let positive = false, negative = false, nearest = Infinity, area = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i], q = points[(i + 1) % points.length];
    const dx = q.x - p.x, dy = q.y - p.y;
    const cross = dx * -p.y - dy * -p.x;
    positive ||= cross > 1e-6;
    negative ||= cross < -1e-6;
    area += p.x * q.y - q.x * p.y;
    const length = dx * dx + dy * dy;
    const t = length ? Math.max(0, Math.min(1, -(p.x * dx + p.y * dy) / length)) : 0;
    nearest = Math.min(nearest, Math.hypot(p.x + t * dx, p.y + t * dy));
  }
  return Math.abs(area) >= 1 && (!(positive && negative) || nearest <= distanceLimit);
}

export function shouldDownloadIndoorFloor(options: {
  online: boolean; routeKey: string | null; activeRouteKey?: string; floorId?: string; nearBuilding: boolean;
}) {
  return options.online && options.nearBuilding && !!options.routeKey &&
    options.activeRouteKey === options.routeKey && !!options.floorId;
}

// The caller supplies only the currently detected floor after checking route
// and proximity. Abort on a route/floor/location change to discard stale data.
export async function downloadIndoorFloor(buildingId: string, floorId: string, signal: AbortSignal) {
  if (!isServerOnline() || signal.aborted) return null;
  const extra = Constants.expoConfig?.extra;
  const server = extra?.SERVER_IP ?? process.env.SERVER_IP;
  const port = extra?.PORT ?? process.env.PORT;
  if (!server || !port) return null;
  const token = await SecureStore.getItemAsync("mapqp_access_token");
  if (!token || !isServerOnline() || signal.aborted) return null;
  const response = await fetch(
    `http://${server}:${port}/buildings/${encodeURIComponent(buildingId)}/floors/${encodeURIComponent(floorId)}`,
    { headers: { Authorization: `Bearer ${token}` }, signal },
  );
  if (!response.ok) return null;
  const data = await response.json();
  if (signal.aborted || data.building_id !== buildingId || data.floor?.id !== floorId ||
      typeof data.plan_data_uri !== "string" || !/^data:image\/(webp|png|jpeg);base64,/.test(data.plan_data_uri) ||
      !Array.isArray(data.routing?.nodes) || typeof data.routing?.connections !== "object") return null;
  return data as { building_id: string; floor: { id: string; plan: unknown }; plan_data_uri: string; routing: unknown };
}
