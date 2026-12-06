import { CALIBRATION, calibrateStride, type OutdoorFix, type OutdoorSteps, type CalibrationConfig } from "./outdoor-calibration";

// Learn only from long, nearly straight stretches with accurate, fresh location fixes and continuous step counts.
// The calibration calculation accounts for correlated position errors and step-counter delivery lag. Each walking
// segment can be used once: repeatedly observing the same fixes must not make one estimate look more certain.
const WINDOW_MS = 180_000;
const CHECK_INTERVAL_MS = 15_000;
const MAX_FIXES = 250;
const MAX_STEPS = 1000;
const LEARNING_RATE = 0.1;
const MAX_CHANGE_METERS = 0.025;
// Shorter corridors can still supply useful evidence when two distinct walks agree. Do not reduce the
// endpoint/step-count error bounds, or treat more samples from the same walk as independent observations.
const INDOOR_CALIBRATION = { ...CALIBRATION, maxAccuracyMeters: 3, minSegmentMs: 18_000,
  minSegmentMeters: 25, minTotalMeters: 50, maxRelativeError: 0.28 } satisfies CalibrationConfig;

export function createAdaptiveStride(initialMeters: number) {
  let meters = Number.isFinite(initialMeters) && initialMeters >= CALIBRATION.minStride && initialMeters <= CALIBRATION.maxStride
    ? initialMeters : 0.65;
  let fixes: OutdoorFix[] = [];
  let steps: OutdoorSteps[] = [];
  let lastCheck = -Infinity;
  let usedThrough = -Infinity;
  const reset = () => { fixes = []; steps = []; lastCheck = -Infinity; usedThrough = -Infinity; };
  return {
    value: () => meters,
    reset,
    addSteps: (step: OutdoorSteps) => {
      if (!Number.isFinite(step.at) || !Number.isFinite(step.total) || step.total < 0) { reset(); return; }
      const previous = steps.at(-1);
      // A pedometer restart or non-monotonic clock cannot be bridged into a calibration segment.
      if (previous && (step.session !== previous.session || step.total < previous.total || step.at < previous.at)) reset();
      steps.push(step);
      steps = steps.filter(item => item.at >= step.at - WINDOW_MS).slice(-MAX_STEPS);
    },
    addFix: (fix: OutdoorFix) => {
      if (![fix.latitude, fix.longitude, fix.timestamp, fix.receivedAt].every(Number.isFinite) ||
          Math.abs(fix.latitude) > 90 || Math.abs(fix.longitude) > 180) { reset(); return meters; }
      if (fix.receivedAt < (fixes.at(-1)?.receivedAt ?? -Infinity)) return meters;
      // The location stream may deliver several correlated fixes per second. Bound computation without
      // treating a burst as extra evidence. Keep unusable samples so they still break a continuous run.
      const previous = fixes.at(-1);
      const usable = fix.accuracy !== null && fix.accuracy > 0 && fix.accuracy <= INDOOR_CALIBRATION.maxAccuracyMeters &&
        fix.receivedAt - fix.timestamp <= INDOOR_CALIBRATION.maxFixAgeMs && fix.receivedAt - fix.timestamp >= -500;
      if (previous && usable && fix.receivedAt - previous.receivedAt < 900) return meters;
      fixes.push(fix);
      fixes = fixes.filter(item => item.receivedAt >= fix.receivedAt - WINDOW_MS && item.receivedAt > usedThrough).slice(-MAX_FIXES);
      steps = steps.filter(item => item.at >= fix.receivedAt - WINDOW_MS && item.at > usedThrough).slice(-MAX_STEPS);
      if (fix.receivedAt - lastCheck < CHECK_INTERVAL_MS) return meters;
      lastCheck = fix.receivedAt;
      const result = calibrateStride(fixes, steps, INDOOR_CALIBRATION);
      if (result.status !== "calibrated" || result.segments.length < 2) return meters;
      const adjustment = Math.max(-MAX_CHANGE_METERS, Math.min(MAX_CHANGE_METERS, (result.strideMeters - meters) * LEARNING_RATE));
      meters = Math.max(CALIBRATION.minStride, Math.min(CALIBRATION.maxStride, meters + adjustment));
      usedThrough = Math.max(...result.segments.map(segment => segment.endAt));
      fixes = fixes.filter(item => item.receivedAt > usedThrough);
      steps = steps.filter(item => item.at > usedThrough);
      return meters;
    },
  };
}
