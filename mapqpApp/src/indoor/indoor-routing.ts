import type { Accessibility, BuildingPackage, Entrance, IndoorEdge, IndoorNode, OutdoorBuilding } from "./building-types";
import type { Destination } from "./destination-search";
import { distanceMeters } from "./plan-alignment";
import { validateBuildingPackage, type ValidationIssue } from "./validate-building";

type RoomEndpoint = Pick<Extract<Destination, { kind: "room" }>, "kind" | "buildingId" | "roomId">;
export type IndoorEndpoint = RoomEndpoint | { kind: "entrance"; buildingId: string; entranceIds: readonly string[] };
export type ConfirmedIndoorOrigin =
  | { kind: "node"; buildingId: string; revision: string; floorId: string; nodeId: string; roomId?: string; uncertaintyMeters?: number }
  | { kind: "edge"; buildingId: string; revision: string; floorId: string; edgeIndex: number; offsetMeters: number;
      direction?: "forward" | "reverse"; uncertaintyMeters?: number };
export type IndoorOrigin = IndoorEndpoint | ConfirmedIndoorOrigin;
export type IndoorRoutingMode = "shortest-time" | "avoid-stairs" | "confirmed-accessible";
export type IndoorRouteOptions = {
  mode: IndoorRoutingMode;
  allowUnverified: boolean;
  elevatorWaitSeconds: number;
};

// Fixed horizontal speed for development comparisons. The wait is a planning
// allowance per boarding, including the first elevator, and can be set to zero.
export const INDOOR_WALK_METERS_PER_SECOND = 1.2;
export const DEFAULT_ELEVATOR_WAIT_SECONDS = 30;

export type ResolvedIndoorEndpoint<Endpoint extends IndoorOrigin = IndoorEndpoint> = {
  requested: Endpoint;
  node: IndoorNode;
  entrance?: Entrance;
};
export type IndoorTraversal = {
  // Together with package revision, this identifies the exact stored edge,
  // even when several edges have identical endpoints.
  edgeIndex: number;
  edge: IndoorEdge;
  from: IndoorNode;
  to: IndoorNode;
  reversed: boolean;
  /** Range measured from the stored edge's from node, in traversal order. */
  partial?: { fromMeters: number; toMeters: number };
  horizontalMeters: number;
  travelSeconds: number;
  timingBasis: "estimated" | "measured";
  boardingSeconds: number;
};
export type IndoorRouteLeg =
  | { kind: "floor"; floorId: string; traversals: IndoorTraversal[] }
  | { kind: "transition"; connectorKind: "stairs" | "elevator"; connectorId?: string;
      fromFloorId: string; toFloorId: string; traversals: IndoorTraversal[] };
export type IndoorRouteWarning =
  "preliminary-mapping" | "unknown-access" | "unknown-accessibility" | "unverified-accessibility-evidence" |
  "preliminary-entrance" | "known-inaccessible-connection";
export type IndoorRoute = {
  status: "route";
  buildingId: string;
  revision: string;
  origin: ResolvedIndoorEndpoint<IndoorOrigin>;
  destination: ResolvedIndoorEndpoint;
  options: IndoorRouteOptions;
  horizontalSpeedMetersPerSecond: number;
  legs: IndoorRouteLeg[];
  horizontalMeters: number;
  horizontalSeconds: number;
  connectorSeconds: number;
  elevatorWaitSeconds: number;
  totalSeconds: number;
  warnings: IndoorRouteWarning[];
  preliminary: boolean;
};
export type IndoorRouteFailure = {
  status: "missing-package" | "invalid-graph" | "invalid-endpoint" | "unmapped-room" |
    "already-there" | "disconnected" | "no-permitted-route" | "no-stair-free-route" |
    "no-confirmed-accessible-route" | "invalid-options";
  endpoint?: "origin" | "destination";
  issues?: readonly ValidationIssue[];
  reason?: "restricted-access" | "unverified-permission-or-alignment" | "unknown-physical-accessibility" | "preliminary-mapping";
};
export type IndoorRoutingResult = IndoorRoute | IndoorRouteFailure;

type Candidate = Omit<ResolvedIndoorEndpoint, "requested"> & {
  requiredEdge?: { edge: IndoorEdge; from: IndoorNode; to: IndoorNode };
};
type Arc = Omit<IndoorTraversal, "boardingSeconds"> & { elevatorId?: string };
type Graph = Map<string, Arc[]>;
export type IndoorAccessScope = "origin" | "circulation" | "destination";
type Scope = IndoorAccessScope;
type Label = {
  key: string;
  nodeId: string;
  scope: Scope;
  elevatorId?: string;
  cost: number;
  start: Candidate;
  predecessor?: { label: Label; traversal: IndoorTraversal };
};
type Policy = "topology" | "access" | "route";

function compareLabels(a: Label, b: Label) {
  return a.cost - b.cost || (a.key < b.key ? -1 : a.key === b.key ? 0 : 1);
}

class RouteQueue {
  private entries: Label[] = [];

  push(value: Label) {
    let index = this.entries.length;
    this.entries.push(value);
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (compareLabels(this.entries[parent], value) <= 0) break;
      this.entries[index] = this.entries[parent];
      index = parent;
    }
    this.entries[index] = value;
  }

  pop(): Label | undefined {
    const first = this.entries[0];
    const last = this.entries.pop();
    if (!last || !this.entries.length) return first;
    let index = 0;
    while (index * 2 + 1 < this.entries.length) {
      let child = index * 2 + 1;
      if (child + 1 < this.entries.length && compareLabels(this.entries[child + 1], this.entries[child]) < 0) child++;
      if (compareLabels(last, this.entries[child]) <= 0) break;
      this.entries[index] = this.entries[child];
      index = child;
    }
    this.entries[index] = last;
    return first;
  }
}

function buildGraph(pkg: BuildingPackage, nodes: Map<string, IndoorNode>): Graph {
  const graph: Graph = new Map();
  const add = (arc: Arc) => {
    const neighbors = graph.get(arc.from.id) ?? [];
    neighbors.push(arc);
    graph.set(arc.from.id, neighbors);
  };
  for (const [edgeIndex, edge] of pkg.edges.entries()) {
    const from = nodes.get(edge.from)!;
    const to = nodes.get(edge.to)!;
    const vertical = edge.kind === "stairs" || edge.kind === "elevator";
    const horizontalMeters = vertical ? 0 : distanceMeters(from, to);
    const elevatorId = edge.kind === "elevator" && from.connector?.id === to.connector?.id ? from.connector?.id : undefined;
    const weights = {
      horizontalMeters, travelSeconds: vertical ? edge.seconds! : horizontalMeters / INDOOR_WALK_METERS_PER_SECOND,
      timingBasis: vertical && edge.timing?.basis === "measured" ? "measured" as const : "estimated" as const,
    };
    add({ edge, edgeIndex, from, to, reversed: false, elevatorId, ...weights });
    if (!edge.oneWay) add({ edge, edgeIndex, from: to, to: from, reversed: true, elevatorId, ...weights });
  }
  return graph;
}

function resolveEndpoint(pkg: BuildingPackage, nodes: Map<string, IndoorNode>, requested: IndoorEndpoint,
  endpoint: "origin" | "destination"): Candidate[] | IndoorRouteFailure {
  const invalid = { status: "invalid-endpoint", endpoint } as const;
  if (requested.buildingId !== pkg.buildingId) return invalid;
  if (requested.kind === "room") {
    const room = pkg.rooms.find(({ id }) => id === requested.roomId);
    if (!room) return invalid;
    if (!room.doors.length) return { status: "unmapped-room", endpoint };
    return [...new Set(room.doors)].sort().map((door) => ({ node: nodes.get(door)! }));
  }
  if (!requested.entranceIds.length) return invalid;
  const entrances = [...new Set(requested.entranceIds)].sort().map((id) => pkg.entrances.find((entry) => entry.id === id));
  if (entrances.some((entrance) => !entrance)) return invalid;
  return entrances.flatMap((entrance) => entrance ? [{ entrance, node: nodes.get(entrance.node)! }] : []);
}

export function resolveConfirmedIndoorOrigin(pkg: BuildingPackage, origin: ConfirmedIndoorOrigin):
  (Candidate & { length?: number; endpoint?: IndoorNode }) | undefined {
  if (origin.buildingId !== pkg.buildingId || origin.revision !== pkg.revision) return;
  if (origin.kind === "node") {
    const node = pkg.nodes.find(entry => entry.id === origin.nodeId && entry.floor === origin.floorId);
    if (!node || (origin.roomId && !pkg.rooms.some(room => room.id === origin.roomId &&
        room.floor === node.floor && room.doors.includes(node.id)))) return;
    return { node, entrance: pkg.entrances.find(entrance => entrance.node === node.id) };
  }
  if (!Number.isSafeInteger(origin.edgeIndex)) return;
  const edge = pkg.edges[origin.edgeIndex];
  if (!edge || (edge.kind !== "walk" && edge.kind !== "ramp")) return;
  const from = pkg.nodes.find(node => node.id === edge.from && node.floor === origin.floorId);
  const to = pkg.nodes.find(node => node.id === edge.to && node.floor === origin.floorId);
  if (!from || !to) return;
  const length = distanceMeters(from, to), offset = origin.offsetMeters;
  if (!Number.isFinite(length) || length <= 0 || !Number.isFinite(offset) || offset < 0 || offset > length) return;
  const endpoint = offset <= .05 || length - offset <= .05 ? (offset <= length / 2 ? from : to) : undefined;
  const t = offset / length;
  let id = "$confirmed-edge-origin";
  while (pkg.nodes.some(node => node.id === id)) id += "-";
  const access = [edge.access, from.access, to.access];
  const node: IndoorNode = endpoint ?? { id, floor: from.floor, kind: "hallway",
    lat: from.lat + t * (to.lat - from.lat), lng: from.lng + t * (to.lng - from.lng),
    access: access.includes("restricted") ? "restricted" : access.every(value => value === "public") ? "public" : "unknown" };
  return { node, requiredEdge: { edge, from, to }, length, endpoint };
}

export function possibleScopes(scope: Scope, rooms: readonly string[] | undefined, originRoom?: string, destinationRoom?: string): Scope[] {
  if (!rooms) return scope === "destination" ? [] : ["circulation"];
  const next: Scope[] = [];
  if (scope === "origin" && originRoom && rooms.includes(originRoom)) next.push("origin");
  if (destinationRoom && rooms.includes(destinationRoom)) next.push("destination");
  return next;
}

export function routePolicy(options: Pick<IndoorRouteOptions, "mode" | "allowUnverified">) {
  const strict = options.mode === "confirmed-accessible";
  const preview = options.allowUnverified && !strict;
  const access = (value: IndoorNode["access"]) => value === "public" || (preview && value !== "restricted");
  const physical = (value: Accessibility, verified: boolean) => {
    if (strict) return value === "accessible" && verified;
    if (value === "unknown") return preview;
    return options.mode === "shortest-time" || value === "accessible";
  };
  return { access, physical, preview };
}

function findPath(graph: Graph, origins: Candidate[], destinations: Candidate[],
  request: IndoorRouteRequest, policy: Policy) {
  const { access, physical, preview } = routePolicy(request.options);
  const allowEndpoint = ({ node, entrance, requiredEdge }: Candidate) => policy === "topology" || (access(node.access) &&
    (!requiredEdge || (access(requiredEdge.edge.access) && access(requiredEdge.from.access) && access(requiredEdge.to.access) &&
      (policy === "access" || physical(requiredEdge.edge.accessibility,
        requiredEdge.edge.evidence?.accessibility?.source === "field-verified")))) &&
    (!entrance || ((preview || entrance.alignment === "verified") &&
      (policy === "access" || physical(entrance.accessibility, node.evidence?.accessibility?.source === "field-verified")))));
  const finishes = new Map<string, Candidate>();
  for (const candidate of destinations) {
    if (!finishes.has(candidate.node.id) && allowEndpoint(candidate)) finishes.set(candidate.node.id, candidate);
  }
  if (!finishes.size) return undefined;
  const originRoom = request.origin.kind === "room" || request.origin.kind === "node" ? request.origin.roomId : undefined;
  const destinationRoom = request.destination.kind === "room" ? request.destination.roomId : undefined;
  const queue = new RouteQueue();
  const best = new Map<string, Label>();
  for (const start of origins) {
    if (!allowEndpoint(start)) continue;
    const rooms = start.requiredEdge?.edge.destinationRooms;
    if (rooms && (!destinationRoom || !rooms.includes(destinationRoom))) continue;
    const scope = rooms ? "destination" : "origin";
    const key = JSON.stringify([start.node.id, scope, null]);
    if (best.has(key)) continue;
    const label: Label = { key, nodeId: start.node.id, scope, cost: 0, start };
    best.set(key, label);
    queue.push(label);
  }

  for (let current = queue.pop(); current; current = queue.pop()) {
    if (best.get(current.key) !== current) continue;
    const finish = finishes.get(current.nodeId);
    if (finish) return { finish, label: current };
    for (const arc of graph.get(current.nodeId) ?? []) {
      if (policy !== "topology" && (!access(arc.from.access) || !access(arc.to.access) || !access(arc.edge.access))) continue;
      if (policy === "route" && ((arc.edge.kind === "stairs" && request.options.mode !== "shortest-time") ||
        !physical(arc.edge.accessibility, arc.edge.evidence?.accessibility?.source === "field-verified"))) continue;
      const scopes = possibleScopes(current.scope, arc.edge.destinationRooms, originRoom, destinationRoom);
      // Only consecutive links on an identified car share a boarding. A walk,
      // stairs, or a different car resets the ride state before the next link.
      const boardingSeconds = arc.edge.kind === "elevator" &&
        (!arc.elevatorId || arc.elevatorId !== current.elevatorId) ? request.options.elevatorWaitSeconds : 0;
      const cost = current.cost + arc.travelSeconds + boardingSeconds;
      for (const scope of scopes) {
        const key = JSON.stringify([arc.to.id, scope, arc.elevatorId ?? null]);
        if (cost >= (best.get(key)?.cost ?? Infinity)) continue;
        const label = { key, nodeId: arc.to.id, scope, elevatorId: arc.elevatorId, cost, start: current.start,
          predecessor: { label: current, traversal: { ...arc, boardingSeconds } } };
        best.set(key, label);
        queue.push(label);
      }
    }
  }
  return undefined;
}

function groupLegs(traversals: IndoorTraversal[]): IndoorRouteLeg[] {
  const legs: IndoorRouteLeg[] = [];
  for (const traversal of traversals) {
    const { from, to, edge } = traversal;
    const previous = legs.at(-1);
    if (edge.kind === "stairs" || edge.kind === "elevator") {
      const connectorId = from.connector?.id === to.connector?.id ? from.connector?.id : undefined;
      if (edge.kind === "elevator" && connectorId && previous?.kind === "transition" &&
        previous.connectorKind === "elevator" && previous.connectorId === connectorId) {
        previous.traversals.push(traversal);
        previous.toFloorId = to.floor;
      } else legs.push({ kind: "transition", connectorKind: edge.kind, connectorId, fromFloorId: from.floor,
        toFloorId: to.floor, traversals: [traversal] });
    } else if (previous?.kind === "floor" && previous.floorId === from.floor) previous.traversals.push(traversal);
    else legs.push({ kind: "floor", floorId: from.floor, traversals: [traversal] });
  }
  return legs;
}

function describeRoute(pkg: BuildingPackage, request: IndoorRouteRequest, start: Candidate, finish: Candidate,
  traversals: IndoorTraversal[]): IndoorRoute {
  const warnings = new Set<IndoorRouteWarning>();
  const reportPhysical = (value: Accessibility, verified: boolean) => {
    if (value === "unknown") warnings.add("unknown-accessibility");
    else if (value === "inaccessible") warnings.add("known-inaccessible-connection");
    else if (!verified) warnings.add("unverified-accessibility-evidence");
  };
  if (pkg.mapping?.status !== "field-verified") warnings.add("preliminary-mapping");
  for (const { node, entrance } of [start, finish]) {
    if (node.access !== "public") warnings.add("unknown-access");
    if (!entrance) continue;
    if (entrance.alignment !== "verified") warnings.add("preliminary-entrance");
    reportPhysical(entrance.accessibility, node.evidence?.accessibility?.source === "field-verified");
  }
  let horizontalMeters = 0;
  let horizontalSeconds = 0;
  let connectorSeconds = 0;
  let elevatorWaitSeconds = 0;
  for (const { edge, from, to, horizontalMeters: meters, travelSeconds, boardingSeconds } of traversals) {
    if (edge.access !== "public" || from.access !== "public" || to.access !== "public") warnings.add("unknown-access");
    reportPhysical(edge.accessibility, edge.evidence?.accessibility?.source === "field-verified");
    horizontalMeters += meters;
    if (from.floor === to.floor) horizontalSeconds += travelSeconds;
    else connectorSeconds += travelSeconds;
    elevatorWaitSeconds += boardingSeconds;
  }
  return { status: "route", buildingId: pkg.buildingId, revision: pkg.revision,
    origin: { requested: request.origin, node: start.node, ...(start.entrance ? { entrance: start.entrance } : {}) },
    destination: { requested: request.destination, node: finish.node, ...(finish.entrance ? { entrance: finish.entrance } : {}) },
    options: request.options, horizontalSpeedMetersPerSecond: INDOOR_WALK_METERS_PER_SECOND,
    legs: groupLegs(traversals), horizontalMeters, horizontalSeconds, connectorSeconds, elevatorWaitSeconds,
    totalSeconds: horizontalSeconds + connectorSeconds + elevatorWaitSeconds, warnings: [...warnings],
    preliminary: [...warnings].some((warning) => warning !== "known-inaccessible-connection") };
}

export type IndoorRouteRequest = { origin: IndoorOrigin; destination: IndoorEndpoint; options: IndoorRouteOptions };

export function routeIndoors(pkg: BuildingPackage | undefined, request: IndoorRouteRequest,
  outdoorBuildings?: readonly OutdoorBuilding[]): IndoorRoutingResult {
  if (!pkg) return { status: "missing-package" };
  const wait = request.options.elevatorWaitSeconds;
  if (!Number.isFinite(wait) || wait < 0) return { status: "invalid-options" };
  const validation = validateBuildingPackage(pkg, outdoorBuildings);
  if (validation.errors.length) return { status: "invalid-graph", issues: validation.errors };
  const nodes = new Map(pkg.nodes.map((node) => [node.id, node]));
  const entranceIds = new Set<string>();
  const issues: ValidationIssue[] = [];
  for (const [index, entrance] of pkg.entrances.entries()) {
    if (entranceIds.has(entrance.id)) issues.push({ path: `entrances[${index}].id`, message: "Duplicate entrance ID." });
    entranceIds.add(entrance.id);
  }
  for (const [index, room] of pkg.rooms.entries()) for (const id of room.doors) {
    const door = nodes.get(id);
    if (door?.kind !== "door" && door?.kind !== "entrance") {
      issues.push({ path: `rooms[${index}].doors`, message: "A routing candidate must be a doorway or entrance." });
    }
  }
  for (const [index, edge] of pkg.edges.entries()) {
    if (edge.kind !== "stairs" && edge.kind !== "elevator") continue;
    const from = nodes.get(edge.from)!;
    const to = nodes.get(edge.to)!;
    if (from.kind !== edge.kind || to.kind !== edge.kind ||
      (from.connector && to.connector && from.connector.id !== to.connector.id)) {
      issues.push({ path: `edges[${index}]`, message: "Vertical edge endpoints must belong to the same connector." });
    }
  }
  if (issues.length) return { status: "invalid-graph", issues };

  const source = request.origin;
  const confirmed = source.kind === "node" || source.kind === "edge" ? resolveConfirmedIndoorOrigin(pkg, source) : undefined;
  const origin = source.kind === "node" || source.kind === "edge"
    ? confirmed ? [confirmed] : { status: "invalid-endpoint", endpoint: "origin" } as const
    : resolveEndpoint(pkg, nodes, source, "origin");
  if (!Array.isArray(origin)) return origin;
  const destination = resolveEndpoint(pkg, nodes, request.destination, "destination");
  if (!Array.isArray(destination)) return destination;
  const sameRoom = request.origin.kind === "room" && request.destination.kind === "room" &&
    request.origin.roomId === request.destination.roomId;
  const sharedSingleDoor = origin.length === 1 && destination.length === 1 && origin[0].node.id === destination[0].node.id;
  if (sameRoom || (sharedSingleDoor && !confirmed)) {
    return { status: "already-there" };
  }
  const graph = buildGraph(pkg, nodes);
  if (source.kind === "edge" && confirmed?.requiredEdge && !confirmed.endpoint) {
    const { node, requiredEdge: { edge, from, to }, length } = confirmed;
    if (length === undefined) return { status: "invalid-endpoint", endpoint: "origin" };
    const outgoing: Arc[] = [];
    for (const reversed of edge.oneWay ? [false] : [false, true]) {
      if (source.direction && reversed !== (source.direction === "reverse")) continue;
      const toMeters = reversed ? 0 : length;
      const horizontalMeters = Math.abs(toMeters - source.offsetMeters);
      outgoing.push({ from: node, to: reversed ? from : to, edge, edgeIndex: source.edgeIndex, reversed,
        horizontalMeters, travelSeconds: horizontalMeters / INDOOR_WALK_METERS_PER_SECOND, timingBasis: "estimated",
        partial: { fromMeters: source.offsetMeters, toMeters } });
    }
    graph.set(node.id, outgoing);
  }
  const mappingVerified = pkg.mapping?.status === "field-verified";
  const path = request.options.mode === "confirmed-accessible" && !mappingVerified
    ? undefined : findPath(graph, origin, destination, request, "route");
  if (!path) {
    // Diagnostic searches only classify the failure. They never return geometry.
    if (!findPath(graph, origin, destination, request, "topology")) return { status: "disconnected" };
    if (request.options.mode === "confirmed-accessible") {
      return { status: "no-confirmed-accessible-route", ...(mappingVerified ? {} : { reason: "preliminary-mapping" }) };
    }
    if (!findPath(graph, origin, destination, request, "access")) {
      return { status: "no-permitted-route",
        reason: request.options.allowUnverified ? "restricted-access" : "unverified-permission-or-alignment" };
    }
    if (request.options.mode === "avoid-stairs") return { status: "no-stair-free-route" };
    return { status: "no-permitted-route", reason: "unknown-physical-accessibility" };
  }
  const traversals: IndoorTraversal[] = [];
  for (let step = path.label.predecessor; step; step = step.label.predecessor) traversals.push(step.traversal);
  return traversals.length ? describeRoute(pkg, request, path.label.start, path.finish, traversals.reverse())
    : { status: "already-there" };
}
