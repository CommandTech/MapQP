// Empty indoor data stand-in for tests and callers that need a data-free module.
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
