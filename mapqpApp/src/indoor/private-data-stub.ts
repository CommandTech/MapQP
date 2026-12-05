// Committed stand-in for the "mapqp-private" module: no private building data. Used by every production build and by
// development builds that have not opted in (see scripts/private-data-resolver.cjs).
import type { BuildingPackage } from "./building-types";

export const packages: BuildingPackage[] = [];
// Private floor-plan image modules by plan asset key (for example "unity-hall/floor-4").
export const floorPlanImages: Record<string, number> = {};
export const pressureProfiles = [];
export const FloorDetectionPanel = undefined;
export const fieldScenarios = [];
export const FieldPanel = undefined;
export const PositioningSession = undefined;
export const SensorStrip = undefined;
