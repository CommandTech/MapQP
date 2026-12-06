import type { LatLng } from "./building-types";
import { distanceMeters, toLocal } from "./plan-alignment";

// Calibration from the outdoor approach. Raw GPS readings and cumulative step counts
// recorded during the outdoor leg give a stride length, and the last straight approach gives a weak direction prior.
// GPS errors are correlated over time, so repeated readings are not treated as independent evidence: endpoint errors
// are taken at twice the reported accuracy, segment errors are not reduced by averaging, and identical repeated
// readings count once. When the evidence is insufficient the default stride is kept. Nothing is stored or sent.
export const CALIBRATION = {
  maxAccuracyMeters: 5, maxFixAgeMs: 1500, maxFixGapMs: 3000,
  minSegmentMs: 30000, maxSegmentMs: 120000, minSegmentMeters: 40, minStraightness: .9, minTotalMeters: 80,
  decimateMs: 5000, endpointMs: 3000, minSpeed: .5, minCadence: 1.2, maxCadence: 2.6,
  // Step counts arrive late by up to about one callback interval, so each end of a segment may miss that many steps.
  countLagMs: 2600, minStride: .4, maxStride: 1, maxRelativeError: .1,
  courseWindowMs: 20000, courseMinMs: 4000, courseMinMeters: 8, courseMaxToEntranceMeters: 30,
  courseToEntranceDegrees: 45, courseStepRatio: [.6, 1.5], courseErrorFloor: 30, courseBiasDegrees: 15,
  bufferMs: 15 * 60 * 1000, bufferEntries: 4000,
} as const;
export type CalibrationConfig = { readonly [K in keyof typeof CALIBRATION]: typeof CALIBRATION[K] extends number ? number : typeof CALIBRATION[K] };
type Config = CalibrationConfig;

export type OutdoorFix = { latitude: number; longitude: number; accuracy: number | null; timestamp: number; receivedAt: number };
export type OutdoorSteps = { total: number; at: number; session?: number };
export type StrideSegment = { startAt: number; endAt: number; meters: number; steps: number; stride: number; errorMeters: number;
  accuracy: number; straightness: number };
export type StrideCalibration =
  | { status: "calibrated"; strideMeters: number; errorMeters: number; segments: StrideSegment[]; rejected: Record<string, number> }
  | { status: "insufficient"; reason: string; segments: StrideSegment[]; rejected: Record<string, number> };
export type ApproachCourse =
  | { status: "available"; bearing: number; errorDegrees: number; meters: number; endAt: number; toEntranceMeters: number }
  | { status: "unavailable"; reason: string };

const point = (fix: OutdoorFix): LatLng => ({ lat: fix.latitude, lng: fix.longitude });
const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]; };
const bearingOf = (from: LatLng, to: LatLng) => {
  const { x, y } = toLocal({ lat0: from.lat, lng0: from.lng }, to);
  return ((Math.atan2(x, y) * 180 / Math.PI) + 360) % 360;
};
const angle = (a: number, b: number) => Math.abs(((b - a + 540) % 360) - 180);
function average(fixes: OutdoorFix[]): LatLng {
  return { lat: fixes.reduce((sum, fix) => sum + fix.latitude, 0) / fixes.length,
    lng: fixes.reduce((sum, fix) => sum + fix.longitude, 0) / fixes.length };
}

// Splits readings into runs of usable fixes: accurate, fresh, strictly increasing, without gaps. An identical
// repeated reading is dropped, so a frozen fix cannot accumulate confidence.
export function usableRuns(fixes: OutdoorFix[], config: Config = CALIBRATION) {
  const rejected: Record<string, number> = {};
  const reject = (reason: string) => { rejected[reason] = (rejected[reason] ?? 0) + 1; };
  const runs: OutdoorFix[][] = [];
  let run: OutdoorFix[] = [];
  const end = () => { if (run.length) runs.push(run); run = []; };
  for (const fix of [...fixes].sort((a, b) => a.receivedAt - b.receivedAt)) {
    const previous = run.at(-1);
    const age = fix.receivedAt - fix.timestamp;
    if (![fix.latitude, fix.longitude, fix.timestamp, fix.receivedAt].every(Number.isFinite)) { reject("invalid"); end(); continue; }
    if (!(fix.accuracy !== null && fix.accuracy > 0 && fix.accuracy <= config.maxAccuracyMeters)) { reject("accuracy"); end(); continue; }
    if (age > config.maxFixAgeMs || age < -500) { reject("stale"); end(); continue; }
    if (previous && fix.timestamp <= previous.timestamp) { reject("out-of-order"); continue; }
    if (previous && fix.latitude === previous.latitude && fix.longitude === previous.longitude) { reject("repeated"); continue; }
    if (previous && fix.receivedAt - previous.receivedAt > config.maxFixGapMs) { reject("gap"); end(); }
    run.push(fix);
  }
  end();
  return { runs, rejected };
}

function stepsAt(steps: OutdoorSteps[], at: number, after: boolean) {
  return after ? steps.find(entry => entry.at >= at) : [...steps].reverse().find(entry => entry.at <= at);
}

function straightness(fixes: OutdoorFix[], config: Config) {
  const decimated = [fixes[0]];
  for (const fix of fixes) if (fix.receivedAt - decimated.at(-1)!.receivedAt >= config.decimateMs) decimated.push(fix);
  if (decimated.at(-1) !== fixes.at(-1)) decimated.push(fixes.at(-1)!);
  let path = 0;
  for (let i = 1; i < decimated.length; i++) path += distanceMeters(point(decimated[i - 1]), point(decimated[i]));
  const straight = distanceMeters(point(fixes[0]), point(fixes.at(-1)!));
  return path > 0 ? straight / path : 0;
}

function segmentOf(fixes: OutdoorFix[], steps: OutdoorSteps[], config: Config, reject: (reason: string) => void): StrideSegment | undefined {
  const first = stepsAt(steps, fixes[0].receivedAt, true), last = stepsAt(steps, fixes.at(-1)!.receivedAt, false);
  if (!first || !last || last.at - first.at < config.minSegmentMs * .8) { reject("no step coverage"); return; }
  if (first.session !== last.session || steps.some(entry => entry.at > first.at && entry.at <= last.at &&
      (entry.session !== first.session || entry.total < first.total))) { reject("step session changed"); return; }
  const near = (at: number) => fixes.filter(fix => Math.abs(fix.receivedAt - at) <= config.endpointMs / 2);
  const startFixes = near(first.at), endFixes = near(last.at);
  if (!startFixes.length || !endFixes.length) { reject("no fix near step count"); return; }
  const meters = distanceMeters(average(startFixes), average(endFixes));
  const count = last.total - first.total;
  const seconds = (last.at - first.at) / 1000;
  if (meters / seconds < config.minSpeed) { reject("stationary"); return; }
  const cadence = count / seconds;
  if (cadence < config.minCadence || cadence > config.maxCadence) { reject("cadence"); return; }
  const accuracy = median(fixes.map(fix => fix.accuracy!));
  const stride = meters / count;
  // Correlated GPS error at both ends, and step-count lag at both ends.
  const relative = Math.hypot(2 * accuracy / meters, 2 * cadence * config.countLagMs / 1000 / count);
  return { startAt: first.at, endAt: last.at, meters, steps: count, stride, errorMeters: stride * relative, accuracy,
    straightness: straightness(fixes, config) };
}

export function calibrateStride(fixes: OutdoorFix[], steps: OutdoorSteps[], config: Config = CALIBRATION): StrideCalibration {
  const { runs, rejected } = usableRuns(fixes, config);
  const reject = (reason: string) => { rejected[reason] = (rejected[reason] ?? 0) + 1; };
  const ordered = [...steps].sort((a, b) => a.at - b.at);
  const segments: StrideSegment[] = [];
  for (const run of runs) {
    let i = 0;
    while (i < run.length) {
      // Longest straight window from i, within the maximum duration.
      let best: number | undefined;
      for (let j = i + 1; j < run.length && run[j].receivedAt - run[i].receivedAt <= config.maxSegmentMs; j++) {
        if (run[j].receivedAt - run[i].receivedAt >= config.minSegmentMs &&
            straightness(run.slice(i, j + 1), config) >= config.minStraightness) best = j;
      }
      const window = best !== undefined ? run.slice(i, best + 1) : undefined;
      const segment = window && distanceMeters(point(window[0]), point(window.at(-1)!)) >= config.minSegmentMeters
        ? segmentOf(window, ordered, config, reject) : undefined;
      if (segment && segment.errorMeters / segment.stride <= config.maxRelativeError &&
          segment.stride >= config.minStride && segment.stride <= config.maxStride) {
        segments.push(segment);
        i = best! + 1;
      } else {
        if (segment) reject(segment.stride < config.minStride || segment.stride > config.maxStride ? "implausible stride" : "imprecise");
        // Move on by roughly one decimation interval.
        const next = run.findIndex(fix => fix.receivedAt >= run[i].receivedAt + config.decimateMs);
        i = next > i ? next : run.length;
      }
    }
  }
  const total = segments.reduce((sum, segment) => sum + segment.meters, 0);
  if (total < config.minTotalMeters) return { status: "insufficient", reason: "not enough straight, accurate walking", segments, rejected };
  for (const a of segments) for (const b of segments) {
    if (Math.abs(a.stride - b.stride) > 2 * Math.max(a.errorMeters, b.errorMeters)) {
      return { status: "insufficient", reason: "segments disagree", segments, rejected };
    }
  }
  const strideMeters = total / segments.reduce((sum, segment) => sum + segment.steps, 0);
  const spread = segments.length > 1 ? Math.sqrt(segments.reduce((sum, segment) =>
    sum + (segment.stride - strideMeters) ** 2, 0) / (segments.length - 1)) : 0;
  // Correlated errors: the combined error is not reduced below a typical segment's error.
  const errorMeters = Math.max(median(segments.map(segment => segment.errorMeters)), spread);
  return { status: "calibrated", strideMeters, errorMeters, segments, rejected };
}

// The last straight, accurate stretch toward the entrance just before the hand-off. Readings that slide along a
// facade (inconsistent with the counted steps) or that do not head toward the entrance give no prior.
export function approachCourse(fixes: OutdoorFix[], steps: OutdoorSteps[], entrance: LatLng, handoffAt: number,
  strideMeters: number, config: Config = CALIBRATION): ApproachCourse {
  const recent = fixes.filter(fix => fix.receivedAt <= handoffAt && fix.receivedAt >= handoffAt - config.courseWindowMs);
  const { runs } = usableRuns(recent, config);
  const run = runs.at(-1);
  if (!run || run.length < 4 || run.at(-1)!.receivedAt - run[0].receivedAt < config.courseMinMs) {
    return { status: "unavailable", reason: "no recent accurate approach readings" };
  }
  if (straightness(run, config) < config.minStraightness) return { status: "unavailable", reason: "approach was not straight" };
  const edge = (from: number, to: number) => run.filter(fix => fix.receivedAt >= from && fix.receivedAt <= to);
  const start = average(edge(run[0].receivedAt, run[0].receivedAt + 2000));
  const end = average(edge(run.at(-1)!.receivedAt - 2000, run.at(-1)!.receivedAt));
  const meters = distanceMeters(start, end);
  if (meters < config.courseMinMeters) return { status: "unavailable", reason: "approach too short" };
  const toEntranceMeters = distanceMeters(end, entrance);
  if (toEntranceMeters > config.courseMaxToEntranceMeters) return { status: "unavailable", reason: "approach ended far from the entrance" };
  const bearing = bearingOf(start, end);
  if (toEntranceMeters > 2 && angle(bearing, bearingOf(end, entrance)) > config.courseToEntranceDegrees) {
    return { status: "unavailable", reason: "approach was not toward the entrance" };
  }
  const first = stepsAt(steps, run[0].receivedAt, true), last = stepsAt(steps, run.at(-1)!.receivedAt, false);
  if (first && last && last.at > first.at && first.session === last.session && last.total > first.total) {
    const ratio = meters / ((last.total - first.total) * strideMeters);
    if (ratio < config.courseStepRatio[0] || ratio > config.courseStepRatio[1]) {
      return { status: "unavailable", reason: "readings moved inconsistently with the counted steps" };
    }
  }
  const accuracy = median(run.map(fix => fix.accuracy!));
  const errorDegrees = Math.max(config.courseErrorFloor, Math.atan2(2 * accuracy, meters) * 180 / Math.PI + config.courseBiasDegrees);
  return { status: "available", bearing, errorDegrees, meters, endAt: run.at(-1)!.receivedAt, toEntranceMeters };
}

// In-memory buffer of the current outdoor approach. Bounded by age and count.
let fixBuffer: OutdoorFix[] = [];
let stepBuffer: OutdoorSteps[] = [];
const trim = <T extends { at?: number; receivedAt?: number }>(entries: T[], now: number) =>
  entries.filter(entry => now - (entry.receivedAt ?? entry.at ?? now) <= CALIBRATION.bufferMs).slice(-CALIBRATION.bufferEntries);
export function recordOutdoorFix(fix: OutdoorFix) { fixBuffer = trim([...fixBuffer, fix], fix.receivedAt); }
export function recordOutdoorSteps(steps: OutdoorSteps) { stepBuffer = trim([...stepBuffer, steps], steps.at); }
export function outdoorEvidence() { return { fixes: [...fixBuffer], steps: [...stepBuffer] }; }
export function clearOutdoorEvidence() { fixBuffer = []; stepBuffer = []; }

export type ApproachCalibration = { stride: StrideCalibration; course: ApproachCourse; fixes: number; steps: number };
// Calibration for the indoor leg of a combined journey, from the buffered outdoor approach.
export function approachCalibration(entrance: LatLng, handoffAt: number, defaultStride: number): ApproachCalibration {
  const { fixes, steps } = outdoorEvidence();
  const stride = calibrateStride(fixes, steps);
  const course = approachCourse(fixes, steps, entrance, handoffAt,
    stride.status === "calibrated" ? stride.strideMeters : defaultStride);
  return { stride, course, fixes: fixes.length, steps: steps.length };
}
