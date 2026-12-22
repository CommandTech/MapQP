import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";
import { isServerOnline } from "./server-status";
import { generateDirections } from "./navigation-directions";
import type { DirectionStep } from "./navigation-directions";
import type { IndoorFloor, IndoorPressureProfile, IndoorRouteDescriptor } from "./indoor-routing";
import type { RoutePlan } from "./map-logic";
import type { NavigationPoint, RoutePoint } from "./routing";

export type PendingIndoorRoute = {
  buildingId: string; buildingName: string; roomId: string; roomName: string;
  entryFloorId: string | null; entryPoint: RoutePoint;
  alreadyInside?: boolean;
};

export type RemoteIndoorFloor = {
  building_id: string; floor: IndoorFloor; plan_data_uri: string;
  floor_levels: { id: string; label: string }[];
  pressure_profile?: IndoorPressureProfile | null;
  route: { room_id: string; destination_floor_id: string; geometry: [number, number][];
    connection_counts: number[]; remaining_distance: number; remaining_duration: number;
    transition: { kind: string; floor_id: string; floor_label: string } | null };
};

export async function fetchRemoteIndoorFloor(buildingId: string, floorId: string, roomId: string,
  position: Pick<RoutePoint, "latitude" | "longitude">, avoidStairs: boolean, signal: AbortSignal): Promise<RemoteIndoorFloor | null> {
  if (!isServerOnline() || signal.aborted) return null;
  const extra = Constants.expoConfig?.extra;
  const server = extra?.SERVER_IP ?? process.env.SERVER_IP;
  const port = extra?.PORT ?? process.env.PORT;
  if (!server || !port) return null;
  const token = await SecureStore.getItemAsync("mapqp_access_token");
  if (!token || !isServerOnline() || signal.aborted) return null;
  const query = `room_id=${encodeURIComponent(roomId)}&latitude=${encodeURIComponent(position.latitude)}` +
    `&longitude=${encodeURIComponent(position.longitude)}&avoid_stairs=${avoidStairs}`;
  const response = await fetch(`http://${server}:${port}/buildings/${encodeURIComponent(buildingId)}/floors/${encodeURIComponent(floorId)}/route?${query}`, {
    headers: { Authorization: `Bearer ${token}` }, signal,
  });
  if (!response.ok) throw new Error("Indoor route data is unavailable.");
  const value: unknown = await response.json();
  if (signal.aborted) return null;
  if (!value || typeof value !== "object") throw new Error("Invalid indoor route data.");
  const data = value as RemoteIndoorFloor;
  const floor = data.floor, plan = floor?.plan, placement = plan?.placement, segment = data.route;
  const validPoint = (point: { lat?: unknown; lng?: unknown } | undefined) => !!point &&
    typeof point.lat === "number" && Number.isFinite(point.lat) && Math.abs(point.lat) <= 90 &&
    typeof point.lng === "number" && Number.isFinite(point.lng) && Math.abs(point.lng) <= 180;
  if (data.building_id !== buildingId || floor?.id !== floorId || typeof floor.label !== "string" ||
      !plan || !Number.isFinite(plan.widthPx) || plan.widthPx <= 0 || !Number.isFinite(plan.heightPx) || plan.heightPx <= 0 ||
      !validPoint(placement?.topLeft) || !validPoint(placement?.topRight) || !validPoint(placement?.bottomLeft) ||
      typeof data.plan_data_uri !== "string" || !/^data:image\/(webp|png|jpeg);base64,/.test(data.plan_data_uri) ||
      segment?.room_id !== roomId || typeof segment.destination_floor_id !== "string" || !segment.destination_floor_id ||
      !Array.isArray(segment.geometry) || !segment.geometry.length || !segment.geometry.every((point) =>
        Array.isArray(point) && point.length === 2 && point.every(Number.isFinite) && Math.abs(point[0]) <= 90 && Math.abs(point[1]) <= 180) ||
      !Array.isArray(segment.connection_counts) || segment.connection_counts.length !== segment.geometry.length ||
      !segment.connection_counts.every((count) => Number.isFinite(count) && count >= 0) ||
      !Number.isFinite(segment.remaining_distance) || segment.remaining_distance < 0 ||
      !Number.isFinite(segment.remaining_duration) || segment.remaining_duration < 0 ||
      !Array.isArray(data.floor_levels) || !data.floor_levels.every((level) =>
        !!level && typeof level.id === "string" && !!level.id && typeof level.label === "string") ||
      !data.floor_levels.some((level) => level.id === floorId) ||
      !data.floor_levels.some((level) => level.id === segment.destination_floor_id) ||
      (segment.transition !== null && (!segment.transition || typeof segment.transition.floor_id !== "string" ||
        typeof segment.transition.floor_label !== "string" || !["stairs", "elevator"].includes(segment.transition.kind)))) {
    throw new Error("Invalid indoor route data.");
  }
  if (data.pressure_profile && (!Array.isArray(data.pressure_profile.floors) ||
      !data.pressure_profile.floors.every((item) => typeof item.floorId === "string" && Number.isFinite(item.relativePressureHpa)))) {
    throw new Error("Invalid indoor floor calibration.");
  }
  return data;
}

// Keep the original outdoor leg until the first floor is ready. Later floor
// changes replace only the indoor leg, preserving the active journey identity.
export function applyRemoteIndoorFloor(base: RoutePlan, data: RemoteIndoorFloor,
  position: Pick<RoutePoint, "latitude" | "longitude">, avoidStairs: boolean): RoutePlan {
  const pending = base.pendingIndoor;
  const previous = base.indoor;
  if (!pending && !previous?.remoteFloorId) throw new Error("Missing indoor route context.");
  const entry = pending?.entryPoint ?? previous!.entryPoint;
  const anchor: [number, number] = pending ? [entry.latitude, entry.longitude] : [position.latitude, position.longitude];
  const preserveOutdoor = !!pending && !pending.alreadyInside;
  const segment: [number, number][] = [anchor, ...data.route.geometry];
  const segmentPath: NavigationPoint[] = [{ coordinate: anchor, connectionCount: 1 }, ...data.route.geometry.map((coordinate, index) => ({
    coordinate, connectionCount: data.route.connection_counts[index],
  }))];
  const entryIndex = preserveOutdoor ? Math.max(0, base.geometry.length - 1) : 0;
  const geometry = preserveOutdoor ? base.geometry.concat(segment.slice(1)) : segment;
  const navigationPath = preserveOutdoor ? base.navigationPath.concat(segmentPath.slice(1)) : segmentPath;
  const finalIndex = geometry.length - 1;
  const steps: DirectionStep[] = generateDirections(segment, segmentPath)
    .filter((step) => step.instruction !== "Arrive at destination")
    .map((step) => ({ ...step, pointIndex: entryIndex + step.pointIndex }));
  const transition = data.route.transition;
  const roomName = pending?.roomName ?? base.destination.label;
  const instruction = transition
    ? `Take the ${transition.kind === "elevator" ? "elevator" : "stairs"} to ${transition.floor_label}`
    : `Enter ${roomName}`;
  steps.push({ instruction, pointIndex: transition ? finalIndex : Math.max(entryIndex, finalIndex - 1) });
  const indoor: IndoorRouteDescriptor = {
    buildingId: pending?.buildingId ?? previous!.buildingId,
    buildingName: pending?.buildingName ?? previous!.buildingName,
    roomId: data.route.room_id, entryNodeId: previous?.entryNodeId ?? `server-${data.floor.id}`,
    entryPoint: entry, entryFloorId: previous?.entryFloorId ?? data.floor.id,
    startFloorId: data.floor.id, destinationFloorId: data.route.destination_floor_id,
    avoidStairs, floors: [data.floor], pressureProfile: data.pressure_profile ?? undefined,
    floorGeometry: [{ floorId: data.floor.id, segments: [segment] }],
    floorChanges: transition ? [{ floorId: transition.floor_id, pointIndex: finalIndex, instruction }] : [],
    directions: steps, entryPointIndex: entryIndex,
    ...(pending && !pending.alreadyInside ? {} : { requiresEntry: false }),
    remoteFloorId: data.floor.id, remotePlanDataUri: data.plan_data_uri, remoteFloorLevels: data.floor_levels,
  };
  const last = data.route.geometry[data.route.geometry.length - 1];
  const distance = (preserveOutdoor ? base.distance : 0) + data.route.remaining_distance;
  const duration = (preserveOutdoor ? base.duration : 0) + data.route.remaining_duration;
  return { ...base, pendingIndoor: undefined, geometry, navigationPath, indoor, distance, duration,
    destination: { latitude: last[0], longitude: last[1], label: roomName }, arrivalTime: Date.now() + duration * 1000 };
}
