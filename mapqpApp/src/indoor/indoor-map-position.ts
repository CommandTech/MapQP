import type { PositionState } from "./indoor-positioning";

// This is an estimate with a modeled uncertainty, not a GPS fix or a confirmed location.
export type IndoorMapPosition = { latitude: number; longitude: number; accuracy: number; edgeIndex?: number };

export function indoorMapPosition(state: PositionState | undefined, sensor: string, floorId: string | undefined,
  enabled: boolean): IndoorMapPosition | undefined {
  const estimate = state?.estimate;
  if (!enabled || sensor !== "active" || state?.status !== "estimated" || state.needsAnchor ||
      !estimate || !floorId || estimate.floorId !== floorId ||
      !Number.isFinite(estimate.point.lat) || Math.abs(estimate.point.lat) > 90 ||
      !Number.isFinite(estimate.point.lng) || Math.abs(estimate.point.lng) > 180 ||
      !Number.isFinite(state.uncertaintyMeters) || state.uncertaintyMeters < 0) return undefined;
  const match = state.candidates?.length === 1 && /^(\d+):(f|r)$/.exec(state.candidates[0].arcId);
  return { latitude: estimate.point.lat, longitude: estimate.point.lng, accuracy: state.uncertaintyMeters,
    ...(match ? { edgeIndex: Number(match[1]) } : {}) };
}
