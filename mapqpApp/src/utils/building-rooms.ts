import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";
import type { Building } from "./map-logic";
import { isServerOnline, setServerOnline } from "./server-status";
import { ensureBackendSession } from "./backend-session";

type RoomChoice = { id: string; name: string; floor_id: string; floor_label: string };
export type BuildingRoomCatalog = { buildings: { building_id: string; rooms: RoomChoice[] }[]; unavailable_buildings: string[] };

async function requestRoomData(path: string, signal: AbortSignal): Promise<Response | null> {
  if (signal.aborted) return null;
  const extra = Constants.expoConfig?.extra;
  const server = extra?.SERVER_IP ?? process.env.SERVER_IP;
  const port = extra?.PORT ?? process.env.PORT;
  if (!server || !port) throw new Error("The server is not configured.");
  const baseUrl = `http://${server}:${port}`;
  // The monitor may still report offline when the server has just come up.
  // Verify connectivity before asking for rooms rather than skipping the UI.
  if (!isServerOnline()) {
    const ping = await fetch(`${baseUrl}/auth/public-key`, { signal, cache: "no-store" });
    if (!ping.ok) throw new Error("The server is unavailable. Try again.");
    if (signal.aborted) return null;
    setServerOnline(true);
  }
  let token = await SecureStore.getItemAsync("mapqp_access_token");
  if (!token && !signal.aborted) {
    await ensureBackendSession();
    if (signal.aborted) return null;
    token = await SecureStore.getItemAsync("mapqp_access_token");
  }
  if (signal.aborted) return null;
  if (!token) throw new Error("Sign in again to load room choices.");
  if (!isServerOnline()) throw new Error("The server is unavailable. Try again.");
  return fetch(`${baseUrl}${path}`, {
    headers: { Authorization: `Bearer ${token}` }, signal,
  });
}

function requireRoomResponse(response: Response) {
  if (response.status === 401 || response.status === 403) throw new Error("Your session could not be verified. Sign in again.");
  if (!response.ok) throw new Error("Room choices could not be loaded.");
}

function validateRooms(value: unknown): RoomChoice[] {
  if (!Array.isArray(value)) throw new Error("Invalid room choices.");
  const seen = new Set<string>();
  return value.map((item: unknown) => {
    if (!item || typeof item !== "object") throw new Error("Invalid room choices.");
    const room = item as Partial<RoomChoice>;
    if (![room.id, room.name, room.floor_id, room.floor_label].every((field) => typeof field === "string" && field.trim())) {
      throw new Error("Invalid room choices.");
    }
    if (seen.has(room.id!)) throw new Error("Duplicate room choices.");
    seen.add(room.id!);
    return room as RoomChoice;
  });
}

function asDestinations(building: Building, rooms: RoomChoice[]): Building[] {
  return rooms.map((room) => ({
    id: room.id, name: room.name.replace(/^Room (?=\d)/, `${building.name} `),
    entrances: building.entrances, indoorBuildingId: building.id,
    indoorRoomId: room.id, indoorFloor: room.floor_label, indoorFloorId: room.floor_id,
  }));
}

export async function fetchBuildingRooms(building: Building, signal: AbortSignal): Promise<Building[] | null> {
  const response = await requestRoomData(`/buildings/${encodeURIComponent(building.id)}/rooms`, signal);
  if (!response || signal.aborted) return null;
  if (response.status === 404) return [];
  requireRoomResponse(response);
  const data: unknown = await response.json();
  if (signal.aborted) return null;
  if (!data || typeof data !== "object") throw new Error("Invalid room choices.");
  const result = data as { building_id?: unknown; rooms?: unknown };
  if (result.building_id !== building.id) throw new Error("Invalid room choices.");
  return asDestinations(building, validateRooms(result.rooms));
}

export async function fetchRoomCatalog(signal: AbortSignal): Promise<BuildingRoomCatalog | null> {
  const response = await requestRoomData("/buildings/rooms", signal);
  if (!response || signal.aborted) return null;
  requireRoomResponse(response);
  const value: unknown = await response.json();
  if (signal.aborted) return null;
  if (!value || typeof value !== "object") throw new Error("Invalid room choices.");
  const result = value as { buildings?: unknown; unavailable_buildings?: unknown };
  if (!Array.isArray(result.buildings) || !Array.isArray(result.unavailable_buildings) ||
      !result.unavailable_buildings.every((id: unknown) => typeof id === "string")) throw new Error("Invalid room choices.");
  const seen = new Set<string>();
  const buildings = result.buildings.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") throw new Error("Invalid room choices.");
    const item = entry as { building_id?: unknown; rooms?: unknown };
    if (typeof item.building_id !== "string" || !item.building_id || seen.has(item.building_id)) throw new Error("Invalid room choices.");
    seen.add(item.building_id);
    return { building_id: item.building_id, rooms: validateRooms(item.rooms) };
  });
  return { buildings, unavailable_buildings: result.unavailable_buildings };
}

export function mergeRoomCatalog(buildings: Building[], catalog: BuildingRoomCatalog): Building[] {
  return catalog.buildings.reduce((current, item) => {
    const parent = current.find((building) => building.id === item.building_id && !building.indoorRoomId);
    if (!parent || (!item.rooms.length && parent.indoorRooms?.length)) return current;
    return mergeBuildingRooms(current, item.building_id, asDestinations(parent, item.rooms));
  }, buildings);
}

// Keep the flattened destinations in sync with the nested picker choices.
export function mergeBuildingRooms(buildings: Building[], buildingId: string, rooms: Building[]): Building[] {
  const parent = buildings.find((building) => building.id === buildingId && !building.indoorRoomId);
  if (!parent) return buildings;
  const occupied = new Set(buildings.filter((building) => !building.indoorRoomId || building.indoorBuildingId !== buildingId)
    .map((building) => building.id));
  const safeRooms = rooms.filter((room) => !occupied.has(room.id) && room.indoorBuildingId === buildingId);
  return [...buildings.filter((building) => building.indoorBuildingId !== buildingId || !building.indoorRoomId)
    .map((building) => building.id === buildingId ? { ...building, indoorRooms: safeRooms } : building), ...safeRooms];
}
