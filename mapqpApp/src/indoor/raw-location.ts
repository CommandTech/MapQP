// Raw location readings for entrance detection (Phase 8), separate from the filtered and route-snapped position used by
// outdoor navigation. map-logic publishes every reading from its existing foreground location watch, unchanged; the
// outdoor position processing and routing are not affected. Nothing here transmits readings.
export type RawFix = { latitude: number; longitude: number; accuracy: number | null; timestamp: number; receivedAt: number };

export const MAX_GPS_FIX_AGE_MS = 10_000;

// Use the measurement time, not just the time it arrived: providers can deliver cached readings.
export function isFreshGpsFix(fix: { timestamp: number; receivedAt?: number }, now = Date.now()): boolean {
  return Number.isFinite(now) && Number.isFinite(fix.timestamp) && fix.timestamp <= now &&
    now - fix.timestamp < MAX_GPS_FIX_AGE_MS && (fix.receivedAt === undefined ||
      (Number.isFinite(fix.receivedAt) && fix.receivedAt <= now && now - fix.receivedAt < MAX_GPS_FIX_AGE_MS));
}

type Listener = (fix: RawFix) => void;
const listeners = new Set<Listener>();
let lastPublished: RawFix | undefined;

export function publishRawFix(reading: { coords: { latitude: number; longitude: number; accuracy?: number | null }; timestamp: number }) {
  if (!listeners.size) return;
  const fix: RawFix = { latitude: reading.coords.latitude, longitude: reading.coords.longitude,
    accuracy: reading.coords.accuracy ?? null, timestamp: reading.timestamp, receivedAt: Date.now() };
  if (!isFreshGpsFix(fix, fix.receivedAt) || !Number.isFinite(fix.latitude) || !Number.isFinite(fix.longitude) ||
      (lastPublished && isFreshGpsFix(lastPublished, fix.receivedAt) && fix.timestamp <= lastPublished.timestamp)) return;
  lastPublished = fix;
  for (const listener of [...listeners]) listener(fix);
}

export function subscribeRawFixes(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); if (!listeners.size) lastPublished = undefined; };
}
