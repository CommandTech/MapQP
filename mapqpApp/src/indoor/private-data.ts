// Development access to private building data (real packages and floor plans in mapqpApp/private/).
//
// Exclusion from production does not depend on __DEV__: "mapqp-private" resolves to an empty stub unless the
// developer opted in for a non-production bundle (scripts/private-data-resolver.cjs), and production exports are
// checked by scripts/check-private-data-export.cjs. The __DEV__ guard here is an extra layer.
import wpiBuildings from "../data/wpi-buildings.json";
import type { BuildingPackage, Floor, OutdoorBuilding } from "./building-types";
import { fitPlanAlignment, type PlanAlignment } from "./plan-alignment";
import { validateBuildingPackage, type BuildingValidation } from "./validate-building";

type PrivateData = {
  packages: BuildingPackage[];
  floorPlanImages: Record<string, number>;
  pressureProfiles?: import("./indoor-floor-detection").PressureProfile[];
  FloorDetectionPanel?: typeof import("../components/indoor-floor-detection-panel").default;
  fieldScenarios?: import("./automation-session").FieldScenario[];
  FieldPanel?: typeof import("../components/indoor-field-testing-panel").default;
  PositioningSession?: typeof import("../components/indoor-positioning-session").default;
  SensorStrip?: typeof import("../components/indoor-sensor-strip").default;
};
const EMPTY: PrivateData = { packages: [], floorPlanImages: {} };

export function loadPrivateIndoorData(): PrivateData {
  if (typeof __DEV__ === "undefined" || !__DEV__) return EMPTY;
  return require("mapqp-private") as PrivateData;
}

// Whether the development-only indoor floor review can be offered: a development bundle that was started with private
// building data (MAPQP_PRIVATE_DATA=1). Production bundles always get the empty stub, and __DEV__ is false there.
export function indoorReviewAvailable(): boolean {
  return typeof __DEV__ !== "undefined" && __DEV__ && loadPrivateIndoorData().packages.length > 0;
}

export const outdoorBuildings = wpiBuildings as OutdoorBuilding[];

export type ReviewBuilding = { pkg: BuildingPackage; validation: BuildingValidation; floors: Floor[] };

export function reviewBuildings(packages: readonly BuildingPackage[]): ReviewBuilding[] {
  return packages.map((pkg) => ({
    pkg,
    validation: validateBuildingPackage(pkg, outdoorBuildings),
    floors: [...(Array.isArray(pkg.floors) ? pkg.floors : [])].sort((a, b) => a.ordinal - b.ordinal),
  }));
}

// Map overlay for one floor, or a reason it cannot be drawn. Drawn whenever an alignment can be computed, even if it
// fails validation, so problems can be seen; the review screen states the calibration result next to it.
// "entrance": an outdoor entrance point from the campus data; "indoor-entrance": the package's entrance node.
export type OverlayPoint = {
  lat: number; lng: number; fittedLat?: number; fittedLng?: number; kind: "reference" | "entrance" | "indoor-entrance"; label: string;
};
export type FloorOverlayInput =
  | { placed: true; alignment: PlanAlignment; plan: NonNullable<Floor["plan"]>; points: OverlayPoint[] }
  | { placed: false; reason: string };

export function floorOverlayInput(pkg: BuildingPackage, floor: Floor): FloorOverlayInput {
  const plan = floor.plan;
  if (!plan) return { placed: false, reason: "This floor has no floor plan in the package." };
  const alignment = fitPlanAlignment(plan, plan.calibration?.referencePoints ?? []);
  if (!alignment) return { placed: false, reason: "Not calibrated: at least two reference points are needed to place the plan (three to check it)." };
  const outdoor = outdoorBuildings.find((building) => building.name === pkg.outdoorBuildingName);
  const points: OverlayPoint[] = [
    ...plan.calibration.referencePoints.map((point): OverlayPoint => {
      const fitted = alignment.pixelToLatLng(point.px);
      const residual = alignment.residuals.find((entry) => entry.id === point.id);
      return { lat: point.lat, lng: point.lng, fittedLat: fitted.lat, fittedLng: fitted.lng, kind: "reference",
        label: `${point.id}${point.source === "derived" ? " (derived)" : ""}: ${(residual?.meters ?? 0).toFixed(1)} m` };
    }),
    ...(outdoor?.entrances ?? []).filter((entrance) => entrance.floor === floor.ordinal).map((entrance): OverlayPoint => ({
      lat: entrance.latitude, lng: entrance.longitude, kind: "entrance", label: `Outdoor data: ${entrance.name ?? "entrance"}`,
    })),
    ...(Array.isArray(pkg.entrances) ? pkg.entrances : []).flatMap((entrance): OverlayPoint[] => {
      const node = pkg.nodes?.find((candidate) => candidate.id === entrance.node);
      return node && node.floor === floor.id ? [{ lat: node.lat, lng: node.lng, kind: "indoor-entrance",
        label: `Package (${entrance.alignment}): ${entrance.outdoorEntranceName}` }] : [];
    }),
  ];
  return { placed: true, alignment, plan, points };
}
