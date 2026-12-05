// Validation of an indoor building package (building-types.ts).
//
// Reports every problem at once, with a path (for example "edges[3].to"), separating errors from warnings. Beyond
// structure it derives what a package actually supports: floor-plan calibration quality, entrance alignment with the
// outdoor data, mapping completeness, and step-free reachability. Incomplete packages are valid during mapping but
// are reported as "incomplete", never as navigable.
import {
  BUILDING_SCHEMA_VERSION,
  type Access, type Accessibility, type BuildingPackage, type CalibrationStatus, type EntranceAlignment, type Floor, type IndoorEdge,
  type IndoorNode, type OutdoorBuilding, type ReferencePoint,
} from "./building-types";
import { ALIGNMENT_LIMITS, checkDistances, distanceMeters, fitPlanAlignment, getPlanAlignment, type PlanAlignment } from "./plan-alignment";

export const VALIDATION_LIMITS = {
  maxDistanceFromBuildingMeters: 250,
  minWalkEdgeMeters: 0.3,
  maxWalkEdgeMeters: 150,
  // Endpoints of a stairs/elevator edge are expected to be (nearly) stacked.
  maxVerticalOffsetMeters: 10,
  maxVerticalSeconds: 600,
  // How far an entrance node may be from the outdoor entrance point it is linked to.
  verifiedEntranceToleranceMeters: 5,
  preliminaryEntranceToleranceMeters: 25,
  // Nodes must lie inside their floor's aligned plan, with this margin (fraction of the image size).
  planMarginFraction: 0.02,
  // "field-verified" calibration requires every reference point to be at least this accurate, and measured on site
  // (not satellite-, GPS- or otherwise derived).
  fieldVerifiedMaxPointAccuracyMeters: 0.5,
} as const;

export type ValidationIssue = { path: string; message: string };
export type FloorCalibrationReport = {
  floor: string;
  status: CalibrationStatus | "none";
  valid: boolean;
  metersPerPixel?: number;
  rotationDegrees?: number;
  rmsMeters?: number;
  maxResidualMeters?: number;
  coverage?: number;
  residuals?: { id: string; meters: number; leaveOneOutMeters?: number }[];
  checks?: { measuredMeters: number; mappedMeters: number; errorMeters: number; toleranceMeters: number; ok: boolean }[];
};
export type EntranceReport = {
  entrance: string;
  alignment: EntranceAlignment;
  resolved: boolean;
  discrepancyMeters?: number;
};
export type BuildingValidation = {
  status: "invalid" | "incomplete" | "complete";
  // True only when every plan calibration and every entrance alignment is field-verified.
  fieldVerified: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  calibration: FloorCalibrationReport[];
  entrances: EntranceReport[];
  completeness: {
    unmappedFloors: string[];
    unmappedRooms: string[];
    unreachableRooms: string[];
    disconnectedFloors: string[];
    unresolvedEntrances: string[];
    roomsWithUnconfirmedPublicAccess: string[];
    unconnectedEntranceNodes: string[];
  };
  // Over public, connected rooms: step-free route confirmed, only through unknown accessibility, or none.
  accessibility: { stepFreeRooms: string[]; unknownAccessibilityRooms: string[]; noStepFreeRooms: string[] };
};

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const ASSET = /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)*$/;
const ACCESS: readonly Access[] = ["public", "restricted", "unknown"];
const ACCESSIBILITY: readonly Accessibility[] = ["accessible", "inaccessible", "unknown"];
const NODE_KINDS = ["hallway", "junction", "door", "entrance", "stairs", "elevator", "landmark"];
const SAME_FLOOR_EDGES = ["walk", "door", "ramp"];
const VERTICAL_EDGES = ["stairs", "elevator"];
const SOURCES = ["survey", "plan-dimension", "gps", "satellite", "derived", "other"];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const isId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isLatLng = (value: Record<string, unknown>) => isNumber(value.lat) && Math.abs(value.lat) <= 90 &&
  isNumber(value.lng) && Math.abs(value.lng) <= 180;
const isPixel = (value: unknown): value is [number, number] =>
  Array.isArray(value) && value.length === 2 && isNumber(value[0]) && isNumber(value[1]);

export function validateBuildingPackage(input: unknown, outdoorBuildings?: readonly OutdoorBuilding[]): BuildingValidation {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const error = (path: string, message: string) => errors.push({ path, message });
  const warn = (path: string, message: string) => warnings.push({ path, message });
  const result = (): BuildingValidation => ({
    status: "invalid", fieldVerified: false, errors, warnings, calibration: [], entrances: [],
    completeness: { unmappedFloors: [], unmappedRooms: [], unreachableRooms: [], disconnectedFloors: [], unresolvedEntrances: [], roomsWithUnconfirmedPublicAccess: [], unconnectedEntranceNodes: [] },
    accessibility: { stepFreeRooms: [], unknownAccessibilityRooms: [], noStepFreeRooms: [] },
  });
  if (!isObject(input)) {
    error("", "The package must be a JSON object.");
    return result();
  }
  const pkg = input as Partial<BuildingPackage> & Record<string, unknown>;
  if (pkg.schemaVersion !== BUILDING_SCHEMA_VERSION) error("schemaVersion", `Expected schema version ${BUILDING_SCHEMA_VERSION}.`);
  if (!isId(pkg.buildingId)) error("buildingId", "Missing or malformed building ID.");
  for (const key of ["revision", "name", "outdoorBuildingName"] as const) {
    if (!isText(pkg[key])) error(key, `Missing ${key}.`);
  }
  const list = (key: "floors" | "nodes" | "edges" | "rooms" | "entrances") => {
    if (Array.isArray(pkg[key])) return pkg[key] as unknown[];
    error(key, `${key} must be an array.`);
    return [];
  };

  const outdoor = outdoorBuildings?.find((building) => building.name === pkg.outdoorBuildingName);
  if (outdoorBuildings && isText(pkg.outdoorBuildingName) && !outdoor) {
    error("outdoorBuildingName", `No outdoor building named "${pkg.outdoorBuildingName}".`);
  }
  const outdoorCenter = outdoor?.entrances.length ? {
    lat: outdoor.entrances.reduce((sum, entrance) => sum + entrance.latitude, 0) / outdoor.entrances.length,
    lng: outdoor.entrances.reduce((sum, entrance) => sum + entrance.longitude, 0) / outdoor.entrances.length,
  } : undefined;

  // Floors and floor-plan calibration.
  const floors = new Map<string, Floor>();
  const ordinals = new Set<number>();
  const alignments = new Map<string, { plan: NonNullable<Floor["plan"]>; alignment: PlanAlignment }>();
  const calibration: FloorCalibrationReport[] = [];
  list("floors").forEach((raw, i) => {
    const path = `floors[${i}]`;
    if (!isObject(raw) || !isId(raw.id) || !Number.isInteger(raw.ordinal) || !isText(raw.label)) {
      error(path, "A floor needs an id, an integer ordinal and a label.");
      return;
    }
    const floor = raw as unknown as Floor;
    if (floors.has(floor.id)) error(`${path}.id`, `Duplicate floor "${floor.id}".`);
    if (ordinals.has(floor.ordinal)) error(`${path}.ordinal`, `Duplicate floor ordinal ${floor.ordinal}.`);
    floors.set(floor.id, floor);
    ordinals.add(floor.ordinal);
    if (floor.elevationMeters !== undefined && !isNumber(floor.elevationMeters)) error(`${path}.elevationMeters`, "Must be a number.");
    if (floor.plan === undefined) {
      calibration.push({ floor: floor.id, status: "none", valid: false });
      return;
    }
    const report = calibratePlan(floor, `${path}.plan`, error, warn);
    calibration.push(report.report);
    if (report.alignment && floor.plan) alignments.set(floor.id, { plan: floor.plan, alignment: report.alignment });
  });

  // Nodes.
  const nodes = new Map<string, IndoorNode>();
  list("nodes").forEach((raw, i) => {
    const path = `nodes[${i}]`;
    if (!isObject(raw) || !isId(raw.id) || !isLatLng(raw) || !NODE_KINDS.includes(raw.kind as string)) {
      error(path, "A node needs an id, valid lat/lng and a known kind.");
      return;
    }
    const node = raw as unknown as IndoorNode;
    if (nodes.has(node.id)) error(`${path}.id`, `Duplicate node "${node.id}".`);
    if (!floors.has(node.floor)) error(`${path}.floor`, `Unknown floor "${node.floor}".`);
    if (node.access !== undefined && !ACCESS.includes(node.access)) error(`${path}.access`, "Must be public, restricted or unknown.");
    nodes.set(node.id, node);
    if (outdoorCenter && distanceMeters(node, outdoorCenter) > VALIDATION_LIMITS.maxDistanceFromBuildingMeters) {
      error(path, `Node is ${distanceMeters(node, outdoorCenter).toFixed(0)} m from the building's outdoor entrances.`);
    }
    const aligned = alignments.get(node.floor);
    if (aligned) {
      const [x, y] = aligned.alignment.latLngToPixel(node);
      const marginX = aligned.plan.widthPx * VALIDATION_LIMITS.planMarginFraction;
      const marginY = aligned.plan.heightPx * VALIDATION_LIMITS.planMarginFraction;
      if (x < -marginX || y < -marginY || x > aligned.plan.widthPx + marginX || y > aligned.plan.heightPx + marginY) {
        error(path, `Node lies outside floor "${node.floor}"'s plan (pixel ${x.toFixed(0)}, ${y.toFixed(0)}).`);
      }
    }
  });

  // Edges.
  const edges: IndoorEdge[] = [];
  const seenEdges = new Set<string>();
  list("edges").forEach((raw, i) => {
    const path = `edges[${i}]`;
    if (!isObject(raw) || !isId(raw.from) || !isId(raw.to) ||
      ![...SAME_FLOOR_EDGES, ...VERTICAL_EDGES].includes(raw.kind as string) ||
      !ACCESSIBILITY.includes(raw.accessibility as Accessibility)) {
      error(path, "An edge needs from, to, a known kind and accessibility (accessible, inaccessible or unknown).");
      return;
    }
    const edge = raw as unknown as IndoorEdge;
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (!from) error(`${path}.from`, `Unknown node "${edge.from}".`);
    if (!to) error(`${path}.to`, `Unknown node "${edge.to}".`);
    if (edge.from === edge.to) error(path, "An edge cannot connect a node to itself.");
    if (edge.access !== undefined && !ACCESS.includes(edge.access)) error(`${path}.access`, "Must be public, restricted or unknown.");
    if (edge.destinationRooms !== undefined && (!Array.isArray(edge.destinationRooms) ||
        edge.destinationRooms.length === 0 || !edge.destinationRooms.every(isId))) {
      error(`${path}.destinationRooms`, "Destination-only edges need at least one room ID.");
    }
    if (edge.oneWay !== undefined && typeof edge.oneWay !== "boolean") error(`${path}.oneWay`, "Must be true or false.");
    if (edge.kind === "stairs" && edge.accessibility !== "inaccessible") error(`${path}.accessibility`, "Stairs are never step-free.");
    const key = [edge.from, edge.to].sort().join("|") + "|" + edge.kind;
    if (seenEdges.has(key)) warn(path, "Duplicate edge between the same nodes.");
    seenEdges.add(key);
    if (!from || !to) return;
    if (SAME_FLOOR_EDGES.includes(edge.kind)) {
      if (from.floor !== to.floor) error(path, `A ${edge.kind} edge must stay on one floor.`);
      const meters = distanceMeters(from, to);
      if (meters < VALIDATION_LIMITS.minWalkEdgeMeters || meters > VALIDATION_LIMITS.maxWalkEdgeMeters) {
        error(path, `Edge length ${meters.toFixed(2)} m is outside ${VALIDATION_LIMITS.minWalkEdgeMeters}–${VALIDATION_LIMITS.maxWalkEdgeMeters} m.`);
      }
    } else {
      if (from.floor === to.floor) error(path, `A ${edge.kind} edge must connect two floors.`);
      if (!isNumber(edge.seconds) || edge.seconds <= 0 || edge.seconds > VALIDATION_LIMITS.maxVerticalSeconds) {
        error(`${path}.seconds`, `A ${edge.kind} edge needs a travel time of 1–${VALIDATION_LIMITS.maxVerticalSeconds} s.`);
      }
      if (from.kind !== edge.kind || to.kind !== edge.kind) warn(path, `Endpoints of a ${edge.kind} edge should be ${edge.kind} nodes.`);
      const offset = distanceMeters(from, to);
      if (offset > VALIDATION_LIMITS.maxVerticalOffsetMeters) warn(path, `${edge.kind} endpoints are ${offset.toFixed(1)} m apart horizontally.`);
    }
    edges.push(edge);
  });

  // Rooms.
  const rooms: { id: string; doors: string[] }[] = [];
  const roomIds = new Set<string>();
  const roomNumbers = new Set<string>();
  list("rooms").forEach((raw, i) => {
    const path = `rooms[${i}]`;
    if (!isObject(raw) || !isId(raw.id) || !isText(raw.number) || !isText(raw.name) || !isId(raw.floor) || !Array.isArray(raw.doors)) {
      error(path, "A room needs an id, number, name, floor and a doors array (empty while unmapped).");
      return;
    }
    const room = raw as unknown as BuildingPackage["rooms"][number];
    if (roomIds.has(room.id)) error(`${path}.id`, `Duplicate room "${room.id}".`);
    const number = room.number.trim().toLowerCase();
    if (roomNumbers.has(number)) error(`${path}.number`, `Duplicate room number "${room.number}".`);
    roomIds.add(room.id);
    roomNumbers.add(number);
    if (!floors.has(room.floor)) error(`${path}.floor`, `Unknown floor "${room.floor}".`);
    room.doors.forEach((door, j) => {
      const node = nodes.get(door);
      if (!node) error(`${path}.doors[${j}]`, `Unknown node "${door}".`);
      else if (node.floor !== room.floor) error(`${path}.doors[${j}]`, `Door "${door}" is not on floor "${room.floor}".`);
      else if (node.kind !== "door" && node.kind !== "entrance") warn(`${path}.doors[${j}]`, `Door node "${door}" has kind "${node.kind}".`);
    });
    rooms.push({ id: room.id, doors: room.doors.filter((door) => nodes.has(door)) });
  });

  edges.forEach((edge) => {
    if (Array.isArray(edge.destinationRooms)) edge.destinationRooms.forEach((id) => {
      if (!roomIds.has(id)) error("edges.destinationRooms", `Unknown destination room "${id}".`);
    });
  });

  // Entrances: linked to the outdoor data by name; the discrepancy is always measured and reported.
  const entranceReports: EntranceReport[] = [];
  const entranceSources: { node: string; accessibility: Accessibility }[] = [];
  list("entrances").forEach((raw, i) => {
    const path = `entrances[${i}]`;
    if (!isObject(raw) || !isId(raw.id) || !isText(raw.outdoorEntranceName) || !isId(raw.node) ||
      !ACCESSIBILITY.includes(raw.accessibility as Accessibility) || (raw.alignment !== "preliminary" && raw.alignment !== "verified")) {
      error(path, "An entrance needs an id, outdoorEntranceName, node, accessibility and alignment (preliminary or verified).");
      return;
    }
    const entrance = raw as unknown as BuildingPackage["entrances"][number];
    const node = nodes.get(entrance.node);
    const match = outdoor?.entrances.find((candidate) => candidate.name === entrance.outdoorEntranceName);
    const report: EntranceReport = { entrance: entrance.id, alignment: entrance.alignment, resolved: false };
    entranceReports.push(report);
    if (!node) {
      error(`${path}.node`, `Unknown node "${entrance.node}".`);
      return;
    }
    if (node.kind !== "entrance") error(`${path}.node`, `Node "${entrance.node}" has kind "${node.kind}", not "entrance".`);
    // Standalone indoor validation can check the doorway without a campus catalog.
    if (!outdoorBuildings) return;
    if (!match) {
      warn(path, `No outdoor entrance named "${entrance.outdoorEntranceName}"; the entrance is unresolved.`);
      return;
    }
    const discrepancy = distanceMeters(node, { lat: match.latitude, lng: match.longitude });
    report.discrepancyMeters = discrepancy;
    const tolerance = entrance.alignment === "verified"
      ? VALIDATION_LIMITS.verifiedEntranceToleranceMeters : VALIDATION_LIMITS.preliminaryEntranceToleranceMeters;
    if (discrepancy > tolerance) {
      error(path, `The ${entrance.alignment} entrance node is ${discrepancy.toFixed(1)} m from the outdoor entrance point (limit ${tolerance} m).`);
      return;
    }
    if (entrance.alignment === "preliminary") {
      warn(path, `Preliminary entrance alignment: ${discrepancy.toFixed(1)} m from the outdoor entrance point; not verified on site.`);
    }
    const floor = floors.get(node.floor);
    if (match.floor !== undefined && floor && match.floor !== floor.ordinal) {
      error(path, `The outdoor data places this entrance on floor ${match.floor}, the node on floor ordinal ${floor.ordinal}.`);
      return;
    }
    if (match.accessibility !== undefined && entrance.accessibility !== "unknown" &&
      match.accessibility !== (entrance.accessibility === "accessible")) {
      warn(`${path}.accessibility`, "Accessibility differs from the outdoor entrance data.");
    }
    report.resolved = true;
    entranceSources.push({ node: node.id, accessibility: entrance.accessibility });
  });

  // Omitted access in older packages is usable as a preliminary graph link. Confirmed public
  // reachability always requires explicit public access on both the edges and their endpoints.
  const connected = (allowed: (edge: IndoorEdge) => boolean, sources: string[],
    allowsAccess: (access: Access | undefined) => boolean) => {
    const available = edges.filter((edge) => allowsAccess(edge.access) &&
      allowsAccess(nodes.get(edge.from)?.access) && allowsAccess(nodes.get(edge.to)?.access) && allowed(edge));
    const adjacency = (reverse: boolean) => {
      const links = new Map<string, string[]>();
      const link = (a: string, b: string) => {
        const destinations = links.get(a) ?? [];
        destinations.push(b);
        links.set(a, destinations);
      };
      return { links, add(edge: IndoorEdge) {
        link(reverse ? edge.to : edge.from, reverse ? edge.from : edge.to);
        if (!edge.oneWay) link(reverse ? edge.from : edge.to, reverse ? edge.to : edge.from);
      } };
    };
    const directions = [adjacency(false), adjacency(true)];
    for (const direction of directions) for (const edge of available) {
      if (edge.destinationRooms === undefined) direction.add(edge);
    }
    const reach = (links: Map<string, string[]>, origins: readonly string[]) => {
      const seen = new Set(origins);
      const queue = [...seen];
      for (let index = 0; index < queue.length; index++) {
        for (const next of links.get(queue[index]) ?? []) if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
      return seen;
    };
    const origins = sources.filter((id) => allowsAccess(nodes.get(id)?.access));
    const circulation = directions.map(({ links }) => reach(links, origins));
    return (id: string, room?: string) => {
      const destination = room === undefined ? [] : available.filter((edge) =>
        Array.isArray(edge.destinationRooms) && edge.destinationRooms.includes(room));
      return circulation.every((seen, index) => {
        if (seen.has(id)) return true;
        if (!destination.length) return false;
        const local = adjacency(index === 1);
        destination.forEach(local.add);
        return reach(local.links, [...seen]).has(id);
      });
    };
  };
  const preliminaryAccess = (access: Access | undefined) => access !== "restricted";
  const confirmedPublic = (access: Access | undefined) => access === "public";
  const sourceIds = entranceSources.map((source) => source.node);
  const anyRoute = connected(() => true, sourceIds, preliminaryAccess);
  const publicRoute = connected(() => true, sourceIds, confirmedPublic);
  const stepFree = connected((edge) => edge.accessibility === "accessible",
    entranceSources.filter((source) => source.accessibility === "accessible").map((source) => source.node), confirmedPublic);
  const stepFreeOrUnknown = connected((edge) => edge.accessibility !== "inaccessible",
    entranceSources.filter((source) => source.accessibility !== "inaccessible").map((source) => source.node), preliminaryAccess);
  const reachesRoom = (room: { id: string; doors: string[] }, route: ReturnType<typeof connected>) =>
    room.doors.some((door) => route(door, room.id));

  const mappedFloors = new Set([...nodes.values()].map((node) => node.floor));
  const connectedRooms = rooms.filter((room) => reachesRoom(room, anyRoute));
  const completeness = {
    unmappedFloors: [...floors.keys()].filter((id) => !mappedFloors.has(id)),
    unmappedRooms: rooms.filter((room) => room.doors.length === 0).map((room) => room.id),
    unreachableRooms: rooms.filter((room) => room.doors.length > 0 && !reachesRoom(room, anyRoute)).map((room) => room.id),
    disconnectedFloors: [...mappedFloors].filter((floor) => floors.has(floor) &&
      ![...nodes.values()].some((node) => node.floor === floor && anyRoute(node.id))),
    unresolvedEntrances: entranceReports.filter((report) => !report.resolved).map((report) => report.entrance),
    roomsWithUnconfirmedPublicAccess: connectedRooms.filter((room) => !reachesRoom(room, publicRoute)).map((room) => room.id),
    unconnectedEntranceNodes: sourceIds.filter((id) => !edges.some((edge) => edge.from === id || edge.to === id)),
  };
  const accessibility = {
    stepFreeRooms: connectedRooms.filter((room) => reachesRoom(room, stepFree)).map((room) => room.id),
    unknownAccessibilityRooms: connectedRooms.filter((room) => !reachesRoom(room, stepFree) && reachesRoom(room, stepFreeOrUnknown))
      .map((room) => room.id),
    noStepFreeRooms: connectedRooms.filter((room) => !reachesRoom(room, stepFreeOrUnknown)).map((room) => room.id),
  };
  const preliminaryMapping = isObject(input.mapping) && input.mapping.status === "preliminary";
  const incomplete = Object.values(completeness).some((ids) => ids.length > 0) || entranceSources.length === 0 || preliminaryMapping;
  const fieldVerified = !preliminaryMapping && calibration.every((report) => report.status !== "preliminary") &&
    entranceReports.every((report) => report.alignment === "verified");
  return {
    status: errors.length ? "invalid" : incomplete ? "incomplete" : "complete",
    fieldVerified: errors.length === 0 && fieldVerified,
    errors, warnings, calibration, entrances: entranceReports, completeness, accessibility,
  };
}

function calibratePlan(
  floor: Floor, path: string, error: (path: string, message: string) => void, warn: (path: string, message: string) => void,
): { report: FloorCalibrationReport; alignment?: PlanAlignment } {
  const plan = floor.plan as unknown;
  const failed = (status: FloorCalibrationReport["status"]) => ({ report: { floor: floor.id, status, valid: false } });
  if (!isObject(plan) || !isText(plan.asset) || !ASSET.test(plan.asset) || !Number.isInteger(plan.widthPx) ||
    !Number.isInteger(plan.heightPx) || (plan.widthPx as number) <= 0 || (plan.heightPx as number) <= 0) {
    error(path, "A plan needs an asset key and positive integer pixel dimensions.");
    return failed("none");
  }
  if (plan.calibration !== undefined && !isObject(plan.calibration)) {
    error(`${path}.calibration`, "Calibration must be an object.");
    return failed("none");
  }
  const calibration = isObject(plan.calibration) ? plan.calibration : undefined;
  if (!calibration && plan.placement === undefined) {
    error(path, "A plan needs a geographic placement or calibration.");
    return failed("none");
  }
  const status = calibration?.status ?? (plan.placement !== undefined && !calibration ? "preliminary" : undefined);
  if (status !== "preliminary" && status !== "field-verified") {
    error(`${path}.calibration.status`, "Must be preliminary or field-verified.");
    return failed("none");
  }
  if (plan.placement !== undefined) {
    const placement = plan.placement;
    if (!isObject(placement) || ![placement.topLeft, placement.topRight, placement.bottomLeft]
      .every((corner) => isObject(corner) && isLatLng(corner))) {
      error(`${path}.placement`, "A placement needs topLeft, topRight and bottomLeft latitude/longitude corners.");
      return failed(status);
    }
    const alignment = getPlanAlignment(plan as unknown as NonNullable<Floor["plan"]>, false);
    if (!alignment || alignment.metersPerPixel < ALIGNMENT_LIMITS.minMetersPerPixel ||
        alignment.metersPerPixel > ALIGNMENT_LIMITS.maxMetersPerPixel) {
      error(`${path}.placement`, "Corners must describe an unmirrored floor plan with a plausible, uniform scale.");
      return failed(status);
    }
    // Geographic corners preserve placement, not the on-site evidence needed to verify a calibration.
    if (status === "field-verified") {
      error(`${path}.calibration.status`, "Field-verified calibration requires measured reference points and independent checks.");
      return failed(status);
    }
    warn(`${path}.calibration.status`, "Preliminary placement; for development and visual review only.");
    return { alignment, report: { floor: floor.id, status, valid: true,
      metersPerPixel: alignment.metersPerPixel, rotationDegrees: alignment.rotationDegrees } };
  }
  if (!calibration) return failed("none");
  const points: ReferencePoint[] = [];
  const ids = new Set<string>();
  (Array.isArray(calibration.referencePoints) ? calibration.referencePoints : []).forEach((raw: unknown, i: number) => {
    const pointPath = `${path}.calibration.referencePoints[${i}]`;
    if (!isObject(raw) || !isId(raw.id) || !isPixel(raw.px) || !isLatLng(raw) ||
      (raw.source !== undefined && !SOURCES.includes(raw.source as string)) ||
      (raw.accuracyMeters !== undefined && (!isNumber(raw.accuracyMeters) || raw.accuracyMeters <= 0))) {
      error(pointPath, "A reference point needs an id, px [x, y], lat/lng, and, when supplied, a valid source and accuracyMeters > 0.");
      return;
    }
    if (ids.has(raw.id)) error(`${pointPath}.id`, `Duplicate reference point "${raw.id}".`);
    ids.add(raw.id);
    points.push(raw as unknown as ReferencePoint);
  });
  if (points.length < ALIGNMENT_LIMITS.minReferencePoints) {
    error(`${path}.calibration.referencePoints`, `At least ${ALIGNMENT_LIMITS.minReferencePoints} reference points are required.`);
    return failed(status);
  }
  const alignment = fitPlanAlignment({ widthPx: plan.widthPx as number, heightPx: plan.heightPx as number }, points);
  if (!alignment) {
    error(`${path}.calibration.referencePoints`, "The reference points do not define an alignment.");
    return failed(status);
  }
  let valid = true;
  const fail = (subPath: string, message: string) => { valid = false; error(`${path}.calibration${subPath}`, message); };
  if (alignment.coverage < ALIGNMENT_LIMITS.minCoverage) {
    fail(".referencePoints", `Reference points cover ${(alignment.coverage * 100).toFixed(1)} % of the plan; spread them out ` +
      `(at least ${ALIGNMENT_LIMITS.minCoverage * 100} %, not in a line).`);
  }
  if (alignment.metersPerPixel < ALIGNMENT_LIMITS.minMetersPerPixel || alignment.metersPerPixel > ALIGNMENT_LIMITS.maxMetersPerPixel) {
    fail("", `Implausible scale: ${alignment.metersPerPixel.toFixed(4)} m per pixel.`);
  }
  if (alignment.rmsMeters > ALIGNMENT_LIMITS.maxRmsMeters) {
    fail("", `Alignment error ${alignment.rmsMeters.toFixed(2)} m RMS exceeds ${ALIGNMENT_LIMITS.maxRmsMeters} m.`);
  }
  alignment.residuals.forEach((residual, i) => {
    if (residual.meters > ALIGNMENT_LIMITS.maxResidualMeters) {
      fail(`.referencePoints[${i}]`, `Reference point "${residual.id}" is ${residual.meters.toFixed(2)} m from the fitted plan ` +
        `(limit ${ALIGNMENT_LIMITS.maxResidualMeters} m).`);
    }
  });
  const checks = checkDistances(alignment, (Array.isArray(calibration.checkDistances) ? calibration.checkDistances : [])
    .filter((raw: unknown, i: number) => {
      const ok = isObject(raw) && isPixel(raw.fromPx) && isPixel(raw.toPx) && isNumber(raw.meters) && raw.meters > 0 &&
        isNumber(raw.accuracyMeters) && raw.accuracyMeters >= 0;
      if (!ok) error(`${path}.calibration.checkDistances[${i}]`, "A check distance needs fromPx, toPx, meters and accuracyMeters.");
      return ok;
    }));
  checks.forEach((check, i) => {
    if (!check.ok) {
      fail(`.checkDistances[${i}]`, `Measured ${check.measuredMeters.toFixed(2)} m, plan gives ${check.mappedMeters.toFixed(2)} m ` +
        `(tolerance ${check.toleranceMeters.toFixed(2)} m).`);
    }
  });
  if (!valid) {
    const worst = [...alignment.residuals].sort((p, q) => (q.leaveOneOutMeters ?? 0) - (p.leaveOneOutMeters ?? 0))[0];
    if (worst?.leaveOneOutMeters !== undefined) {
      error(`${path}.calibration.referencePoints`, `Most inconsistent reference point: "${worst.id}", ` +
        `${worst.leaveOneOutMeters.toFixed(2)} m from a fit of the other points. Re-measure it first.`);
    }
  }
  if (status === "field-verified") {
    const weak = points.filter((point) => !point.source || point.source === "satellite" || point.source === "gps" ||
      point.source === "derived" || point.accuracyMeters === undefined ||
      point.accuracyMeters > VALIDATION_LIMITS.fieldVerifiedMaxPointAccuracyMeters);
    if (weak.length) {
      fail(".status", `Field-verified calibration needs on-site reference points accurate to ` +
        `${VALIDATION_LIMITS.fieldVerifiedMaxPointAccuracyMeters} m; ${weak.map((point) => point.id).join(", ")} do not qualify.`);
    }
    if (!checks.length) fail(".checkDistances", "Field-verified calibration needs at least one passing check distance.");
    if (!isText(calibration.verifiedOn)) fail(".verifiedOn", "Field-verified calibration needs a verification date.");
  } else if (valid) {
    warn(`${path}.calibration.status`, `Preliminary calibration (${alignment.rmsMeters.toFixed(2)} m RMS); for development and ` +
      "visual review only.");
  }
  const derived = points.filter((point) => point.source === "derived");
  if (derived.length) {
    warn(`${path}.calibration.referencePoints`, `${derived.length} of ${points.length} reference points are derived (calculated, ` +
      "not measured); their fit error says nothing about real-world accuracy.");
  }
  return {
    alignment: valid ? alignment : undefined,
    report: {
      floor: floor.id, status, valid, metersPerPixel: alignment.metersPerPixel, rotationDegrees: alignment.rotationDegrees,
      rmsMeters: alignment.rmsMeters, maxResidualMeters: alignment.maxResidualMeters, coverage: alignment.coverage,
      residuals: alignment.residuals, checks,
    },
  };
}
