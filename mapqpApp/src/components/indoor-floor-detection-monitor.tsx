import { useEffect } from "react";
import { useIndoorFloorDetection } from "../hooks/use-indoor-floor-detection";
import type { BuildingPackage } from "../indoor/building-types";
import { validPressureProfile, type FloorContext, type FloorState, type PressureProfile } from "../indoor/indoor-floor-detection";
import type { FloorPressureReference } from "../indoor/pressure-floor-reference";

export type FloorDetectionSnapshot = {
  scope: object; anchorFloor: string; status: FloorState["status"]; estimate?: string; verticalMovement: boolean;
  displayFloor?: string; sampleHz?: number;
};

// Keep pressure tracking separate from the optional developer diagnostics UI.
export default function IndoorFloorDetectionMonitor({ profile, pkg, scope, floorId, active, finished, context, confirmation, pressureReference, report }: {
  profile: PressureProfile; pkg: BuildingPackage; scope: object; floorId: string; active: boolean; finished: boolean;
  context: FloorContext; confirmation: number; pressureReference?: FloorPressureReference; report: (snapshot?: FloorDetectionSnapshot) => void;
}) {
  const valid = validPressureProfile(profile, pkg);
  // A known-floor reading must be captured at the entrance, before this monitor is mounted.
  const enabled = valid && active && !finished && confirmation > 0 && !!pressureReference &&
    pressureReference.floorId === floorId && pressureReference.buildingId === profile.buildingId &&
    pressureReference.revision === profile.mappingRevision && Date.now() >= pressureReference.at &&
    Date.now() - pressureReference.at <= 15 * 60 * 1000 && Number.isFinite(pressureReference.pressure) &&
    pressureReference.pressure >= 800 && pressureReference.pressure <= 1100;
  const { state } = useIndoorFloorDetection({ active: enabled, profile: valid ? profile : undefined, scope, floorId,
    confirmation: confirmation ? -confirmation : 0, context, pressureReference });
  const status = state?.status ?? "waiting";
  const estimate = state?.estimatedFloor;
  const displayFloor = state?.displayFloor;
  const verticalMovement = state?.tripAt !== undefined;
  const samples = state?.samples;
  const span = samples?.length ? samples.at(-1)!.at - samples[0].at : 0;
  const sampleHz = samples && span > 0 ? Math.round((samples.length - 1) * 10000 / span) / 10 : undefined;
  useEffect(() => {
    report(enabled ? { scope, anchorFloor: floorId, status, estimate, displayFloor, verticalMovement, sampleHz } : undefined);
  }, [enabled, estimate, displayFloor, floorId, report, scope, status, verticalMovement, sampleHz]);
  useEffect(() => () => report(undefined), [report]);
  return null;
}
