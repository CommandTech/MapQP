// Indoor map module: runtime data in every build, with optional diagnostics.
declare module "mapqp-private" {
  export const packages: import("./building-types").BuildingPackage[];
  export const floorPlanImages: Record<string, number>;
  export const pressureProfiles: import("./indoor-floor-detection").PressureProfile[];
  export const FloorDetectionPanel: typeof import("../components/indoor-floor-detection-panel").default | undefined;
  export const fieldScenarios: import("./automation-session").FieldScenario[];
  export const FieldPanel: typeof import("../components/indoor-field-testing-panel").default | undefined;
  export const PositioningSession: typeof import("../components/indoor-positioning-session").default | undefined;
  export const SensorStrip: typeof import("../components/indoor-sensor-strip").default | undefined;
}
