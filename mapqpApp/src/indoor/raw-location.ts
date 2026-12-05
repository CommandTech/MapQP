// Raw location readings for entrance detection (Phase 8), separate from the filtered and route-snapped position used by
// outdoor navigation. map-logic publishes every reading from its existing foreground location watch, unchanged; the
// outdoor position processing and routing are not affected. Nothing here stores or transmits readings.
export type RawFix = { latitude: number; longitude: number; accuracy: number | null; timestamp: number; receivedAt: number };

type Listener = (fix: RawFix) => void;
const listeners = new Set<Listener>();

export function publishRawFix(reading: { coords: { latitude: number; longitude: number; accuracy?: number | null }; timestamp: number }) {
  if (!listeners.size) return;
  const fix: RawFix = { latitude: reading.coords.latitude, longitude: reading.coords.longitude,
    accuracy: reading.coords.accuracy ?? null, timestamp: reading.timestamp, receivedAt: Date.now() };
  for (const listener of [...listeners]) listener(fix);
}

export function subscribeRawFixes(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
