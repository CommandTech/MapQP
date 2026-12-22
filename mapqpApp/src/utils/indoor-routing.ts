import type { Building } from "./map-logic";
import type { NavigationPoint, RoutePoint, WalkingRoute } from "./routing";
import { generateDirections, type DirectionStep } from "./navigation-directions";

type IndoorNode = [id: string, latitude: number, longitude: number];
type IndoorConnection = {
  to: string;
  kind?: string;
  seconds?: number;
};
type IndoorRoom = {
  id: string;
  name: string;
  floor: string;
  doors: string[];
};
export type IndoorFloor = {
  id: string;
  ordinal?: number;
  label: string;
  plan: {
    asset: string;
    widthPx: number;
    heightPx: number;
    placement: {
      topLeft: { lat: number; lng: number };
      topRight: { lat: number; lng: number };
      bottomLeft: { lat: number; lng: number };
    };
  };
};
export type IndoorPressureProfile = {
  floors: { floorId: string; relativePressureHpa: number; sampleCount?: number;
    varianceHpa2?: number; lowDeltaHpa?: number; highDeltaHpa?: number;
    windowRangeP95Hpa?: number; windowVarianceP95Hpa2?: number }[];
};
type IndoorRouteData = {
  schemaVersion: number;
  buildingId: string;
  name: string;
  nodes: IndoorNode[];
  nodeDetails: Record<string, { floor?: string; kind?: string; name?: string }>;
  connections: Record<string, IndoorConnection[]>;
  entrances: { node: string }[];
  rooms: IndoorRoom[];
  floors: IndoorFloor[];
  pressureProfile?: IndoorPressureProfile;
};

const WALKING_SPEED_METERS_PER_SECOND = 1.4;
const indoorDataContext = require.context("../data", false, /\.json$/);
const floorPlanAssetContext = require.context(
  "../../assets/floor-plans",
  true,
  /\.(png|jpe?g|webp)$/i,
);

function unwrapDefaultExport(value: unknown): unknown {
  if (typeof value === "object" && value !== null && "default" in value) {
    return value.default;
  }
  return value;
}

function isIndoorRouteData(value: unknown): value is IndoorRouteData {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return record.schemaVersion === 1 &&
    typeof record.buildingId === "string" &&
    typeof record.name === "string" &&
    Array.isArray(record.nodes) &&
    record.nodeDetails !== null && typeof record.nodeDetails === "object" &&
    record.connections !== null && typeof record.connections === "object" &&
    Array.isArray(record.entrances) &&
    Array.isArray(record.rooms) &&
    Array.isArray(record.floors);
}

const indoorDataByBuildingId = new Map<string, IndoorRouteData>();
for (const key of indoorDataContext.keys()) {
  const routeData = unwrapDefaultExport(indoorDataContext(key));
  if (isIndoorRouteData(routeData)) {
    indoorDataByBuildingId.set(routeData.buildingId, routeData);
  }
}

export function hasIndoorRoomRoutingData(buildingId: string, roomId: string) {
  return indoorDataByBuildingId.get(buildingId)?.rooms.some((room) => room.id === roomId && room.doors.length > 0) ?? false;
}

const floorPlanAssetModules = new Map<string, number>();
for (const key of floorPlanAssetContext.keys()) {
  const assetKey = key
    .replace(/^\.\//, "")
    .replace(/\.(png|jpe?g|webp)$/i, "");
  floorPlanAssetModules.set(assetKey, floorPlanAssetContext<number>(key));
}

export type IndoorFloorChange = {
  pointIndex: number;
  floorId: string;
  instruction: string;
};

type IndoorFloorGeometry = {
  floorId: string;
  segments: [number, number][][];
};

export type IndoorRouteDescriptor = {
  buildingId: string;
  buildingName: string;
  roomId: string;
  entryNodeId: string;
  entryPoint: RoutePoint;
  entryFloorId: string;
  startFloorId?: string;
  destinationFloorId: string;
  avoidStairs: boolean;
  preferElevator?: boolean;
  floors: IndoorFloor[];
  pressureProfile?: IndoorPressureProfile;
  floorGeometry: IndoorFloorGeometry[];
  floorChanges: IndoorFloorChange[];
  directions: DirectionStep[];
  entryPointIndex: number;
  requiresEntry?: boolean;
  remoteFloorId?: string;
  remotePlanDataUri?: string;
  remoteFloorLevels?: { id: string; label: string }[];
};

export type IndoorBuildingRoomRoute = WalkingRoute & {
  destination: RoutePoint;
  indoor: IndoorRouteDescriptor;
};

function distanceMeters(
  a: Pick<RoutePoint, "latitude" | "longitude">,
  b: Pick<RoutePoint, "latitude" | "longitude">,
) {
  const radians = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * radians;
  const dLng = (b.longitude - a.longitude) * radians;
  const lat1 = a.latitude * radians;
  const lat2 = b.latitude * radians;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function getRoomDisplayName(room: IndoorRoom, building: IndoorRouteData) {
  return room.name.replace(/^Room (?=\d)/, `${building.name} `);
}

function createIndoorGraph(data: IndoorRouteData, avoidStairs: boolean) {
  const positions = new Map(data.nodes.map(([id, latitude, longitude]) => [
    id,
    { latitude, longitude },
  ]));
  const connectionsByNode = new Map<string, IndoorConnection[]>();
  for (const [from, connections] of Object.entries(data.connections)) {
    for (const connection of connections) {
      connectionsByNode.set(from, [...(connectionsByNode.get(from) ?? []), connection]);
      connectionsByNode.set(connection.to, [
        ...(connectionsByNode.get(connection.to) ?? []),
        { ...connection, to: from },
      ]);
    }
  }
  const allowedConnections = (nodeId: string) => (connectionsByNode.get(nodeId) ?? [])
    .filter((connection) => !(avoidStairs && connection.kind === "stairs"));
  return { positions, allowedConnections };
}

function searchIndoorPath(
  building: IndoorRouteData,
  room: IndoorRoom,
  startNodeId: string,
  graph: ReturnType<typeof createIndoorGraph>,
) {
  const distances = new Map<string, number>([[startNodeId, 0]]);
  const previous = new Map<string, { nodeId: string; connection: IndoorConnection }>();
  const visited = new Set<string>();

  while (true) {
    let current: string | undefined;
    let currentDistance = Number.POSITIVE_INFINITY;
    for (const [nodeId, distance] of distances) {
      if (!visited.has(nodeId) && distance < currentDistance) {
        current = nodeId;
        currentDistance = distance;
      }
    }
    if (!current) break;
    visited.add(current);

    for (const connection of graph.allowedConnections(current)) {
      if (!graph.positions.has(connection.to)) continue;
      const currentPosition = graph.positions.get(current)!;
      const nextPosition = graph.positions.get(connection.to)!;
      const distance = distanceMeters(currentPosition, nextPosition);
      // Choose the shortest mapped path, including the approach to the room.
      // Connector times are estimates used for the ETA; treating them as
      // distance favors elevators without accounting for an elevator's wait.
      const cost = currentDistance + distance;
      if (cost < (distances.get(connection.to) ?? Number.POSITIVE_INFINITY)) {
        distances.set(connection.to, cost);
        previous.set(connection.to, { nodeId: current, connection });
      }
    }
  }

  const destinationNodeId = room.doors
    .filter((door) => distances.has(door))
    .sort((a, b) => distances.get(a)! - distances.get(b)!)[0];
  if (!destinationNodeId) return null;

  const path = [destinationNodeId];
  while (path[0] !== startNodeId) {
    const step = previous.get(path[0]);
    if (!step) {
      throw new Error(`The indoor route to ${getRoomDisplayName(room, building)} is incomplete.`);
    }
    path.unshift(step.nodeId);
  }
  return { path, destinationNodeId, previous };
}

function findIndoorPath(
  building: IndoorRouteData,
  room: IndoorRoom,
  startNodeId: string,
  graph: ReturnType<typeof createIndoorGraph>,
  preserveElevatorPreference = false,
) {
  const floorNumber = (id: string | undefined) => {
    const floor = building.floors.find((candidate) => candidate.id === id);
    if (typeof floor?.ordinal === "number" && Number.isFinite(floor.ordinal)) return floor.ordinal;
    const number = floor?.label.match(/\b(\d+)(?:st|nd|rd|th)?\b/i)?.[1];
    return number === undefined ? undefined : Number(number);
  };
  const startFloor = floorNumber(building.nodeDetails[startNodeId]?.floor);
  const destinationFloor = floorNumber(room.floor);
  const preferElevator = preserveElevatorPreference || startFloor !== undefined && destinationFloor !== undefined &&
    ((startFloor === 1 && destinationFloor >= 3) || Math.abs(destinationFloor - startFloor) >= 3);

  // For longer floor changes, use an elevator if a complete stair-free route
  // exists. Fall back to the usual shortest path when it does not; if stairs
  // were explicitly avoided, the original graph still excludes them.
  const preferred = preferElevator ? searchIndoorPath(building, room, startNodeId, {
    ...graph,
    allowedConnections: (nodeId) => graph.allowedConnections(nodeId)
      .filter((connection) => connection.kind !== "stairs"),
  }) : null;
  const result = preferred ?? searchIndoorPath(building, room, startNodeId, graph);
  if (!result) throw new Error(`No indoor route was found to ${getRoomDisplayName(room, building)}.`);
  const elevatorPreferred = !!preferred && preferred.path.some((nodeId) =>
    preferred.previous.get(nodeId)?.connection.kind === "elevator");
  return { ...result, elevatorPreferred };
}

function getFloorGeometry(
  data: IndoorRouteData,
  path: string[],
  fallbackFloor: string,
  positions: Map<string, Pick<RoutePoint, "latitude" | "longitude">>,
) {
  const floorGeometry = new Map<string, IndoorFloorGeometry>();
  let segmentFloorId: string | null = null;
  let segment: [number, number][] | null = null;
  for (const nodeId of path) {
    const floorId = data.nodeDetails[nodeId]?.floor ?? fallbackFloor;
    if (floorId !== segmentFloorId) {
      segmentFloorId = floorId;
      segment = [];
      const floor = floorGeometry.get(floorId) ?? { floorId, segments: [] };
      floor.segments.push(segment);
      floorGeometry.set(floorId, floor);
    }
    const point = positions.get(nodeId)!;
    segment!.push([point.latitude, point.longitude]);
  }

  return Array.from(floorGeometry.values());
}

// Use local east/north coordinates so left and right do not depend on the
// orientation of the floor-plan image.
function directionVector(from: Pick<RoutePoint, "latitude" | "longitude">, to: Pick<RoutePoint, "latitude" | "longitude">) {
  return {
    x: (to.longitude - from.longitude) * Math.cos(from.latitude * Math.PI / 180),
    y: to.latitude - from.latitude,
  };
}

function ordinal(value: number) {
  const lastTwo = value % 100;
  const suffix = lastTwo >= 11 && lastTwo <= 13 ? "th" :
    value % 10 === 1 ? "st" : value % 10 === 2 ? "nd" : value % 10 === 3 ? "rd" : "th";
  return `${value}${suffix}`;
}

function getRoomApproach(
  data: IndoorRouteData,
  room: IndoorRoom,
  path: string[],
  graph: ReturnType<typeof createIndoorGraph>,
) {
  const doorIndex = path.length - 1;
  const hallIndex = doorIndex - 1;
  const floor = data.nodeDetails[path[doorIndex]]?.floor;
  if (hallIndex < 1 || data.nodeDetails[path[hallIndex]]?.floor !== floor) return null;
  const position = (index: number) => graph.positions.get(path[index])!;
  let start = hallIndex;
  let heading: ReturnType<typeof directionVector> | null = null;
  while (start > 0 && data.nodeDetails[path[start - 1]]?.floor === floor) {
    if (data.nodeDetails[path[start - 1]]?.kind === "door" ||
        data.nodeDetails[path[start - 1]]?.kind === "stairs" ||
        data.nodeDetails[path[start - 1]]?.kind === "elevator") break;
    const candidate = directionVector(position(start - 1), position(start));
    const magnitude = Math.hypot(candidate.x, candidate.y);
    if (magnitude < 1e-10) break;
    if (heading) {
      const cosAngle = (candidate.x * heading.x + candidate.y * heading.y) /
        (magnitude * Math.hypot(heading.x, heading.y));
      if (cosAngle < Math.cos(30 * Math.PI / 180)) break;
    }
    heading = candidate;
    start--;
  }
  if (!heading) return null;
  const doorVector = directionVector(position(hallIndex), position(doorIndex));
  const cross = heading.x * doorVector.y - heading.y * doorVector.x;
  const denominator = Math.hypot(heading.x, heading.y) * Math.hypot(doorVector.x, doorVector.y);
  if (!denominator || Math.abs(cross / denominator) < 0.5) return null;
  const side = cross > 0 ? "left" : "right";
  const knownDoors = new Set(data.rooms.filter((candidate) => candidate.floor === floor).flatMap((candidate) => candidate.doors));
  const passedDoors: Pick<RoutePoint, "latitude" | "longitude">[] = [];
  let ambiguousOrder = false;
  for (let index = start; index <= hallIndex; index++) {
    for (const connection of graph.allowedConnections(path[index])) {
      if (!knownDoors.has(connection.to) || connection.to === path[doorIndex]) continue;
      const door = graph.positions.get(connection.to);
      if (!door) continue;
      if (distanceMeters(door, position(doorIndex)) < 1) continue;
      const vector = directionVector(position(index), door);
      const candidateCross = heading.x * vector.y - heading.y * vector.x;
      const candidateDenominator = Math.hypot(heading.x, heading.y) * Math.hypot(vector.x, vector.y);
      if (!candidateDenominator || candidateCross * cross <= 0 || Math.abs(candidateCross / candidateDenominator) < 0.5) continue;
      if (index === hallIndex) {
        const alongMeters = ((vector.x - doorVector.x) * heading.x + (vector.y - doorVector.y) * heading.y) /
          Math.hypot(heading.x, heading.y) * 111320;
        if (alongMeters > 0.5) continue;
        if (alongMeters >= -0.5) { ambiguousOrder = true; continue; }
      }
      // Different room records can refer to the same physical doorway.
      if (!passedDoors.some((existing) => distanceMeters(existing, door) < 1)) passedDoors.push(door);
    }
  }
  if (ambiguousOrder) return { start, instruction: `enter ${getRoomDisplayName(room, data)} on your ${side}` };
  const count = passedDoors.length + 1;
  return { start, instruction: `enter the ${ordinal(count)} door on your ${side} for ${getRoomDisplayName(room, data)}` };
}

export function getIndoorFloorPlanAssetModule(asset: string) {
  const assetKey = asset
    .replace(/^\.\//, "")
    .replace(/\.(png|jpe?g|webp)$/i, "");
  return floorPlanAssetModules.get(assetKey);
}

export function getNearbyIndoorStart(buildingId: string, position: Pick<RoutePoint, "latitude" | "longitude">) {
  const data = indoorDataByBuildingId.get(buildingId);
  if (!data) return null;
  const nodes = data.nodes.filter(([id]) => data.nodeDetails[id]?.floor);
  if (!nodes.some(([, latitude, longitude]) => distanceMeters(position, { latitude, longitude }) <= 35)) return null;
  const entrances = data.entrances.map(({ node }) => data.nodes.find(([id]) => id === node))
    .filter((node): node is IndoorNode => !!node);
  entrances.sort((a, b) => distanceMeters(position, { latitude: a[1], longitude: a[2] }) -
    distanceMeters(position, { latitude: b[1], longitude: b[2] }));
  if (!entrances.length) return null;
  const floors = data.floors.filter((floor) => nodes.some(([id]) => data.nodeDetails[id]?.floor === floor.id))
    .map(({ id, label }) => ({ id, label }));
  return { buildingName: data.name, entranceNodeId: entrances[0][0], floors };
}

export function addIndoorRoomDestinations(buildings: Building[]): Building[] {
  const additionalRooms: Building[] = [];
  const buildingsWithRooms = buildings.map((building) => {
    const data = indoorDataByBuildingId.get(building.id);
    if (!data) return building;

    const floorsById = new Map(data.floors.map((floor) => [floor.id, floor]));
    const rooms = data.rooms.filter((room) => room.doors.length > 0).map((room) => {
      const floor = floorsById.get(room.floor);
      return {
        id: room.id,
        name: getRoomDisplayName(room, data),
        entrances: building.entrances,
        indoorBuildingId: data.buildingId,
        indoorRoomId: room.id,
        indoorFloorId: room.floor,
        indoorFloor: floor?.label ?? room.floor,
      };
    });
    additionalRooms.push(...rooms);
    return { ...building, indoorRooms: rooms };
  });

  return [...buildingsWithRooms, ...additionalRooms];
}

export function getIndoorRoomRoute(
  buildingId: string,
  roomId: string,
  outdoorEntrance: Pick<RoutePoint, "latitude" | "longitude">,
  avoidStairs: boolean,
  outdoorPointCount: number,
  indoorStart?: { floorId: string; position: Pick<RoutePoint, "latitude" | "longitude">; entranceNodeId: string },
): IndoorBuildingRoomRoute {
  const data = indoorDataByBuildingId.get(buildingId);
  if (!data) throw new Error(`Indoor route data is unavailable for ${buildingId}.`);
  const room = data.rooms.find((candidate) => candidate.id === roomId);
  if (!room) throw new Error(`That ${data.name} room is not in the indoor map.`);

  const graph = createIndoorGraph(data, avoidStairs);
  const entranceNodeId = indoorStart?.entranceNodeId ?? data.entrances
    .map(({ node }) => node)
    .filter((node) => graph.positions.has(node))
    .sort((a, b) => distanceMeters(graph.positions.get(a)!, outdoorEntrance) -
      distanceMeters(graph.positions.get(b)!, outdoorEntrance))[0];
  if (!entranceNodeId) throw new Error(`${data.name}'s indoor entrances are unavailable.`);
  if (!graph.positions.has(entranceNodeId)) throw new Error(`${data.name}'s indoor entrance is unavailable.`);

  const startNodeId = indoorStart
    ? data.nodes
      .map(([nodeId]) => nodeId)
      .filter((nodeId) => data.nodeDetails[nodeId]?.floor === indoorStart.floorId)
      .sort((a, b) => distanceMeters(graph.positions.get(a)!, indoorStart.position) -
        distanceMeters(graph.positions.get(b)!, indoorStart.position))[0]
    : entranceNodeId;
  if (!startNodeId) throw new Error(`No indoor route nodes were found on ${indoorStart?.floorId}.`);

  const { path, destinationNodeId, previous, elevatorPreferred } = findIndoorPath(data, room, startNodeId, graph);
  const navigationPath: NavigationPoint[] = path.map((nodeId) => ({
    coordinate: [graph.positions.get(nodeId)!.latitude, graph.positions.get(nodeId)!.longitude],
    connectionCount: graph.allowedConnections(nodeId).length,
  }));
  const geometry = path.map((nodeId) => [
    graph.positions.get(nodeId)!.latitude,
    graph.positions.get(nodeId)!.longitude,
  ] as [number, number]);
  const floorGeometry = getFloorGeometry(data, path, room.floor, graph.positions);
  let distance = 0;
  let duration = 0;
  const floorChanges: IndoorFloorChange[] = [];
  const floorById = new Map(data.floors.map((floor) => [floor.id, floor]));
  const entryPointIndex = Math.max(0, outdoorPointCount - 1);
  let pathOffset = 0;
  if (indoorStart) {
    const startPosition = graph.positions.get(startNodeId)!;
    if (startPosition.latitude !== indoorStart.position.latitude || startPosition.longitude !== indoorStart.position.longitude) {
      const position: [number, number] = [indoorStart.position.latitude, indoorStart.position.longitude];
      geometry.unshift(position);
      navigationPath.unshift({ coordinate: position, connectionCount: 1 });
      floorGeometry.find((floor) => floor.floorId === indoorStart.floorId)?.segments[0]?.unshift(position);
      distance = distanceMeters(indoorStart.position, startPosition);
      duration = distance / WALKING_SPEED_METERS_PER_SECOND;
      pathOffset = 1;
    }
  }
  const pathStartIndex = entryPointIndex + pathOffset;
  let previousConnectorKind: string | undefined;

  for (let index = 1; index < path.length; index++) {
    const from = path[index - 1];
    const to = path[index];
    const connection = previous.get(to)!.connection;
    const edgeDistance = distanceMeters(graph.positions.get(from)!, graph.positions.get(to)!);
    distance += edgeDistance;
    duration += edgeDistance / WALKING_SPEED_METERS_PER_SECOND;

    if (connection.kind === "stairs" || connection.kind === "elevator") {
      duration += connection.seconds ?? 0;
      const nextFloorId = data.nodeDetails[to]?.floor;
      const nextFloor = nextFloorId ? floorById.get(nextFloorId) : undefined;
      const connectorName = data.nodeDetails[from]?.name;
      if (nextFloor) {
        const connector = connection.kind === "elevator" ? "the elevator" : "the stairs";
        const instruction = `Take ${connector}${connectorName ? ` (${connectorName})` : ""} to ${nextFloor.label}`;
        if (previousConnectorKind === connection.kind && floorChanges.length) {
          floorChanges[floorChanges.length - 1].floorId = nextFloor.id;
          floorChanges[floorChanges.length - 1].instruction = instruction;
        } else {
          floorChanges.push({ pointIndex: pathStartIndex + index - 1, floorId: nextFloor.id, instruction });
        }
      }
    }
    previousConnectorKind = connection.kind === "stairs" || connection.kind === "elevator" ? connection.kind : undefined;
  }

  // Bearings between floors are meaningless: produce turns independently on
  // each floor and retain their exact index in the combined route geometry.
  const directions: DirectionStep[] = [];
  for (let start = 0; start < path.length;) {
    const floorId = data.nodeDetails[path[start]]?.floor;
    let end = start + 1;
    while (end < path.length && data.nodeDetails[path[end]]?.floor === floorId) end++;
    const floorDirections = generateDirections(geometry.slice(pathOffset + start, pathOffset + end), navigationPath.slice(pathOffset + start, pathOffset + end));
    for (const step of floorDirections) {
      if (step.instruction !== "Arrive at destination") directions.push({ ...step, pointIndex: pathStartIndex + start + step.pointIndex });
    }
    start = end;
  }
  const approach = getRoomApproach(data, room, path, graph);
  if (approach) {
    const startIndex = pathStartIndex + approach.start;
    // The final turn towards the door is covered by the room instruction.
    for (let index = directions.length - 1; index >= 0; index--) {
      if (directions[index].pointIndex > startIndex) directions.splice(index, 1);
    }
    const turn = directions.find((step) => step.pointIndex === startIndex);
    if (turn) {
      turn.continuation = `then ${approach.instruction}`;
      turn.instruction = `${turn.instruction}, ${turn.continuation}`;
    } else {
      directions.push({ pointIndex: startIndex, instruction: `Continue along the hallway, then ${approach.instruction}` });
    }
  } else if (path.length > 1) {
    const pointIndex = pathStartIndex + path.length - 2;
    for (let index = directions.length - 1; index >= 0; index--) {
      if (directions[index].pointIndex === pointIndex) directions.splice(index, 1);
    }
    directions.push({ pointIndex, instruction: `Enter ${getRoomDisplayName(room, data)}` });
  }
  directions.push(...floorChanges.map(({ pointIndex, instruction }) => ({ pointIndex, instruction })));
  directions.sort((first, second) => first.pointIndex - second.pointIndex);

  const destination = graph.positions.get(destinationNodeId)!;
  const entry = graph.positions.get(entranceNodeId)!;
  const destinationFloorId = data.nodeDetails[destinationNodeId]?.floor ?? room.floor;
  const entryFloorId = data.nodeDetails[entranceNodeId]?.floor ?? data.floors[0]?.id ?? "";
  const destinationFloor = floorById.get(destinationFloorId);

  return {
    geometry,
    navigationPath,
    distance,
    duration,
    destination: {
      ...destination,
      label: `${getRoomDisplayName(room, data)}, ${destinationFloor?.label ?? data.name}`,
    },
    indoor: {
      buildingId: data.buildingId,
      buildingName: data.name,
      roomId: room.id,
      entryNodeId: entranceNodeId,
      entryPoint: { ...entry, label: `${data.name} entrance` },
      entryFloorId,
      startFloorId: indoorStart?.floorId ?? entryFloorId,
      destinationFloorId,
      avoidStairs,
      preferElevator: elevatorPreferred,
      floors: data.floors,
      pressureProfile: data.pressureProfile,
      floorGeometry,
      floorChanges,
      directions,
      entryPointIndex,
      ...(indoorStart ? { requiresEntry: false } : {}),
    },
  };
}

export function getIndoorRoomRouteFromFloor(
  buildingId: string,
  roomId: string,
  floorId: string,
  position: Pick<RoutePoint, "latitude" | "longitude">,
  avoidStairs: boolean,
  entranceNodeId: string,
) {
  return getIndoorRoomRoute(buildingId, roomId, position, avoidStairs, 1, {
    floorId, position, entranceNodeId,
  });
}

export function getIndoorFloorRouteGeometry(
  buildingId: string,
  roomId: string,
  floorId: string,
  currentPosition: Pick<RoutePoint, "latitude" | "longitude">,
  avoidStairs: boolean,
  preferElevator = false,
) {
  const data = indoorDataByBuildingId.get(buildingId);
  if (!data) throw new Error(`Indoor route data is unavailable for ${buildingId}.`);
  const room = data.rooms.find((candidate) => candidate.id === roomId);
  if (!room) throw new Error(`That ${data.name} room is not in the indoor map.`);

  const graph = createIndoorGraph(data, avoidStairs);
  const startNodeId = data.nodes
    .map(([nodeId]) => nodeId)
    .filter((nodeId) => data.nodeDetails[nodeId]?.floor === floorId)
    .sort((a, b) => distanceMeters(graph.positions.get(a)!, currentPosition) -
      distanceMeters(graph.positions.get(b)!, currentPosition))[0];
  if (!startNodeId) throw new Error(`No indoor route nodes were found on ${floorId}.`);

  const { path } = findIndoorPath(data, room, startNodeId, graph, preferElevator);
  const floorGeometry = getFloorGeometry(data, path, room.floor, graph.positions);
  const currentFloorSegment = floorGeometry.find((floor) => floor.floorId === floorId)?.segments[0];
  if (currentFloorSegment) currentFloorSegment.unshift([
    currentPosition.latitude,
    currentPosition.longitude,
  ]);
  return floorGeometry;
}
