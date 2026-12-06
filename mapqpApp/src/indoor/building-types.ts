// Indoor building package, schema version 1.
//
// One package describes one building: its floors (with floor-plan alignment), a walkable graph, rooms, and the
// entrances that connect it to the outdoor campus graph. Packages are generic: nothing in the navigation code may
// depend on a particular building.
//
// Coordinates. All stored geometry uses WGS84 latitude/longitude in decimal degrees. Calculations convert to local
// east/north metres (see plan-alignment.ts). Coordinate *precision* (how many decimals are stored) is not measurement
// *accuracy*: a point stored to 1 cm may only be known to a few metres. Source and accuracy metadata may be
// omitted from preliminary maps, but are required to establish field verification.
//
// Accessibility is three-valued. "unknown" is never treated as accessible.

export const BUILDING_SCHEMA_VERSION = 1;

export type Accessibility = "accessible" | "inaccessible" | "unknown";
// Restricted areas (for example keycard-only) are excluded from public navigation.
export type Access = "public" | "restricted" | "unknown";
export type EvidenceSource = "plan-inferred" | "user-confirmed" | "field-verified";
export type Evidence = { source: EvidenceSource; reference: string };
export type MappingEvidence = {
  geometry?: Evidence;
  access?: Evidence;
  accessibility?: Evidence;
};

export type LatLng = { lat: number; lng: number };
// Image pixel coordinates: x to the right, y down, origin at the top-left corner.
export type Pixel = readonly [x: number, y: number];

// "derived": calculated from other data (for example a building-footprint fit, or another floor's alignment through
// shared stair and elevator shafts) rather than measured. Derived points reproduce the transform they were calculated
// from, so their residuals are not evidence of accuracy, and they never qualify for field verification.
export type ReferenceSource = "survey" | "plan-dimension" | "gps" | "satellite" | "derived" | "other";
export type ReferencePoint = LatLng & {
  id: string;
  px: Pixel;
  source?: ReferenceSource;
  // Estimated accuracy of lat/lng for this point (one standard deviation, metres), not its stored precision.
  accuracyMeters?: number;
  note?: string;
};

// An independent tape-measured distance between two plan points, used to check (not fit) the alignment. Distances
// calculated from the plan or the alignment are never recorded here.
export type CheckDistance = { fromPx: Pixel; toPx: Pixel; meters: number; accuracyMeters: number; note?: string };

// "preliminary": the floor plan placement has not been field-verified.
// "field-verified": reference points measured on site to sub-metre accuracy and checked against tape measurements.
export type CalibrationStatus = "preliminary" | "field-verified";

export type FloorPlan = {
  // Key of a private image (for example "unity-hall/floor-4"); images are never part of the package.
  asset: string;
  widthPx: number;
  heightPx: number;
  // Geographic image corners, clockwise from the top-left except for bottom-left.
  placement?: { topLeft: LatLng; topRight: LatLng; bottomLeft: LatLng };
  calibration?: {
    status: CalibrationStatus;
    referencePoints?: ReferencePoint[];
    checkDistances?: CheckDistance[];
    verifiedOn?: string;
    note?: string;
  };
};

export type Floor = {
  id: string;
  // Vertical order; also the floor number used by outdoor entrance data.
  ordinal: number;
  label: string;
  elevationMeters?: number;
  plan?: FloorPlan;
};

export type NodeKind = "hallway" | "junction" | "door" | "entrance" | "stairs" | "elevator" | "landmark";
export type IndoorNode = LatLng & { id: string; floor: string; kind: NodeKind; name?: string; access?: Access;
  evidence?: MappingEvidence;
  connector?: { id: string; stepFreeLanding?: boolean };
};

// walk/door/ramp stay on one floor (length from coordinates); stairs/elevator connect floors (cost in seconds).
export type EdgeKind = "walk" | "door" | "ramp" | "stairs" | "elevator";
export type IndoorEdge = {
  from: string;
  to: string;
  kind: EdgeKind;
  accessibility: Accessibility;
  access?: Access;
  // Traversable only from `from` to `to`.
  oneWay?: boolean;
  seconds?: number;
  timing?: { basis: "estimated" | "measured"; reference: string };
  // Interior access for specific destinations. Excluded from general circulation.
  destinationRooms?: string[];
  // Identifies geometry belonging to an exterior entrance approach.
  entranceConnection?: string;
  evidence?: MappingEvidence;
};

// A room without doors is searchable but explicitly unmapped.
export type Room = {
  id: string; number: string; name: string; aliases?: string[]; floor: string; doors: string[];
  labelPosition?: LatLng;
  planLabel?: string;
  unmappedReason?: string;
};

// "preliminary": linked by name and approximate position; "verified": the indoor node and the outdoor entrance point
// were checked on site to describe the same doorway.
export type EntranceAlignment = "preliminary" | "verified";
export type Entrance = {
  id: string;
  // The entrance's `name` in the outdoor building data (wpi-buildings.json).
  outdoorEntranceName: string;
  node: string;
  accessibility: Accessibility;
  alignment: EntranceAlignment;
};

export type BuildingPackage = {
  schemaVersion: typeof BUILDING_SCHEMA_VERSION;
  buildingId: string;
  revision: string;
  name: string;
  // The building's `name` in the outdoor building data.
  outdoorBuildingName: string;
  floors: Floor[];
  nodes: IndoorNode[];
  edges: IndoorEdge[];
  rooms: Room[];
  entrances: Entrance[];
  pressureProfile?: import("./indoor-floor-detection").PressureProfile;
  mapping?: {
    status: "preliminary" | "field-verified";
    unresolved: { floor: string; kind: "doorway" | "corridor" | "connector" | "entrance"; reference: string; reason: string }[];
  };
  note?: string;
};

// The outdoor building data the package links to (the object form used by wpi-buildings.json).
export type OutdoorBuilding = {
  name: string;
  entrances: { latitude: number; longitude: number; name?: string; floor?: number; accessibility?: boolean }[];
};
