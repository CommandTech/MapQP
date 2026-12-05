// Type of the "mapqp-private" module, resolved by metro.config.js to private/index.ts (opted-in development builds)
// or to src/indoor/private-data-stub.ts (everything else).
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
