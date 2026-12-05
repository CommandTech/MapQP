import type { PressureProfile } from "./indoor-floor-detection";

export type PressureSample = { at: number; pressure: number };
export type FloorPressureReference = { buildingId: string; revision: string; floorId: string; pressure: number; at: number };

export function stablePressure(samples: readonly PressureSample[], now: number): number | undefined {
  const recent = samples.filter(sample => sample.at >= now - 9000 && sample.at <= now &&
    Number.isFinite(sample.pressure) && sample.pressure >= 800 && sample.pressure <= 1100);
  if (recent.length < 5 || now - recent[recent.length - 1].at > 2000 ||
      recent[recent.length - 1].at - recent[0].at < 6000) return;
  const ordered = recent.map(sample => sample.pressure).sort((a, b) => a - b);
  if (ordered[ordered.length - 1] - ordered[0] > 0.08) return;
  return ordered[Math.floor(ordered.length / 2)];
}

export function estimateFloorFromPressure(profile: PressureProfile, reference: FloorPressureReference | undefined,
  pressure: number | undefined, now: number): string | undefined {
  if (!reference || reference.buildingId !== profile.buildingId || reference.revision !== profile.mappingRevision ||
      !Number.isFinite(pressure) || pressure! <= 0 || now < reference.at || now - reference.at > 15 * 60 * 1000) return;
  const anchor = profile.floors.find(floor => floor.floorId === reference.floorId);
  if (!anchor) return;
  const change = 1000 * Math.log(reference.pressure / pressure!);
  const scores = profile.floors.map(floor => ({ floorId: floor.floorId,
    error: Math.abs(change - (floor.relativePressureHpa - anchor.relativePressureHpa)) })).sort((a, b) => a.error - b.error);
  return scores[0] && scores[0].error <= 0.16 && (!scores[1] || scores[1].error - scores[0].error >= 0.08)
    ? scores[0].floorId : undefined;
}
