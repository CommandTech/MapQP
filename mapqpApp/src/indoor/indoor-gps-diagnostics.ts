// Indoor GPS diagnostics (development only, opt-in). Readings are recorded for later research into whether indoor
// GPS carries any usable information. They are never used by positioning, floor detection, instruction progress,
// rerouting or arrival: nothing in the indoor estimator imports this module or receives these readings.
export const INDOOR_GPS = {
  // A reading older than this when it arrives, or timestamped before the watch started, is stale or cached.
  maxAgeMs: 2000, cachedSlackMs: 500, maxAccuracyMeters: 50,
  watchIntervalMs: 1000, overlapRetryMs: 2000,
} as const;

export type IndoorGpsReading = {
  latitude: number; longitude: number; accuracy: number | null; altitude: number | null; altitudeAccuracy: number | null;
  speed: number | null; course: number | null; timestamp: number; receivedAt: number;
};
export type IndoorGpsFlag = "invalid" | "cached" | "stale" | "out-of-order" | "repeated" | "inaccurate" | "no-accuracy";
export type IndoorGpsClassification = { ageMs: number; flags: IndoorGpsFlag[]; usable: boolean };

// Classifies a reading for any future use. "usable" only means not stale, cached, repeated, out of order or
// grossly inaccurate. It does not mean the reading is accurate indoors.
export function classifyIndoorFix(reading: IndoorGpsReading, previous: IndoorGpsReading | undefined, watchStartedAt: number,
  config = INDOOR_GPS): IndoorGpsClassification {
  const flags: IndoorGpsFlag[] = [];
  const ageMs = reading.receivedAt - reading.timestamp;
  if (![reading.latitude, reading.longitude, reading.timestamp, reading.receivedAt].every(Number.isFinite) ||
      Math.abs(reading.latitude) > 90 || Math.abs(reading.longitude) > 180) flags.push("invalid");
  if (reading.timestamp < watchStartedAt - config.cachedSlackMs) flags.push("cached");
  if (ageMs > config.maxAgeMs) flags.push("stale");
  if (previous && reading.timestamp < previous.timestamp) flags.push("out-of-order");
  if (previous && reading.timestamp === previous.timestamp ||
      previous && reading.latitude === previous.latitude && reading.longitude === previous.longitude &&
      reading.accuracy === previous.accuracy) flags.push("repeated");
  if (reading.accuracy === null || !(reading.accuracy > 0)) flags.push("no-accuracy");
  else if (reading.accuracy > config.maxAccuracyMeters) flags.push("inaccurate");
  return { ageMs, flags, usable: flags.length === 0 };
}

export function readingOf(location: { coords: { latitude: number; longitude: number; accuracy?: number | null;
  altitude?: number | null; altitudeAccuracy?: number | null; speed?: number | null; heading?: number | null }; timestamp: number },
receivedAt: number): IndoorGpsReading {
  const { coords } = location;
  const optional = (value: number | null | undefined) => value === undefined || value === null || !Number.isFinite(value) ? null : value;
  return { latitude: coords.latitude, longitude: coords.longitude, accuracy: optional(coords.accuracy),
    altitude: optional(coords.altitude), altitudeAccuracy: optional(coords.altitudeAccuracy),
    // iOS reports -1 for unknown speed and course.
    speed: optional(coords.speed) !== null && coords.speed! >= 0 ? coords.speed! : null,
    course: optional(coords.heading) !== null && coords.heading! >= 0 ? coords.heading! : null,
    timestamp: location.timestamp, receivedAt };
}
