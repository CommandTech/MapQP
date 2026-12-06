export type PressureProfile = {
  format: "mapqp-private-pressure-profile-1";
  buildingId: string;
  mappingRevision: string;
  profileRevision: string;
  // Cumulative pressure drop at a 1,000 hPa reference, increasing with elevation.
  floors: { floorId: string; relativePressureHpa: number }[];
};

// Trial values for foreground playback and field tests. These are not confidence bounds.
// Pressure thresholds use the 1,000 hPa reference. Time is measured in milliseconds.
export const FLOOR_DETECTION = {
  baselineMs: 8000, baselineWindowMs: 12000, baselineSpread: .08, stableRate: .012,
  trendWindowMs: 2200, minTrendMs: 1000, medianMs: 650, smoothingMs: 450,
  movementHpa: .25, movementRate: .012, sustainMs: 2000,
  settlingMs: 6000, plateauSpread: .08, fitHpa: .16, leadHpa: .08,
  withdrawHpa: .21, resumeHpa: .10, returnHpa: .10, driftHpa: .18, driftMs: 4000,
  staleMs: 3000, lateMs: 1500, anchorMaxAgeMs: 15 * 60 * 1000, tripMaxAgeMs: 3 * 60 * 1000,
  minSamples: 5, maxSamples: 512, metersPerHpa: 8.5,
} as const;
type Config = { [K in keyof typeof FLOOR_DETECTION]: number };
export type FloorContext = "elevator" | "stairs" | "ordinary";
export type FloorEvent =
  | { type: "anchor"; floorId: string; at: number; pressure?: number; pressureAt?: number }
  | { type: "pressure"; pressure: number; sensorAt: number; at: number; relativeAltitude?: number }
  | { type: "context"; context: FloorContext; at: number }
  // "pause" ends a sensor subscription; "resume" starts the next one without a new floor confirmation.
  | { type: "tick" | "pause" | "resume" | "unavailable"; at: number };
type Sample = { at: number; pressure: number; filtered: number };
export type FloorState = {
  status: "waiting" | "measuring" | "ready" | "moving" | "settling" | "possible" | "unavailable";
  reason: string;
  anchorFloor?: string;
  anchoredAt?: number;
  baseline?: { pressure: number; at: number };
  // The first fresh reading can be on a different floor from the entrance reference. Use it only
  // to detect subsequent movement; absolute floor matching always uses baseline.
  movementBaseline?: number;
  context: FloorContext;
  samples: Sample[];
  estimatedFloor?: string;
  // Provisional map display only; unlike estimatedFloor this can change during vertical movement.
  displayFloor?: string;
  candidates: { floorId: string; residualHpa: number }[];
  relativeHeight?: number;
  tripAt?: number;
  lastSettledAt?: number;
  lastMovementAt?: number;
  suggestedAtPressure?: number;
  trend?: { sign: number; at: number };
  stableSince?: number;
  driftSince?: number;
  lastEventAt: number;
  lastPressureAt?: number;
  lastPressure?: number;
  lastRelativeAltitude?: number;
  lastSensorAt?: number;
  deliveryOffset?: number;
  // Readings missing between a pause and the first reading after resuming. Never classified as movement or rest.
  interruptedAt?: number;
  resumedAt?: number;
  gapReference?: number;
  gaps: { at: number; until?: number; reason?: string }[];
  stats: { baselines: number; movements: number; suggestions: number; rejected: number };
};

export function validPressureProfile(profile: PressureProfile, pkg: {
  buildingId: string; revision: string; floors: { id: string; ordinal: number }[];
}) {
  if (profile.format !== "mapqp-private-pressure-profile-1" || profile.buildingId !== pkg.buildingId ||
      profile.mappingRevision !== pkg.revision || !profile.profileRevision || !Array.isArray(profile.floors) ||
      profile.floors.length < 2 || profile.floors.length !== pkg.floors.length) return false;
  const floors = [...pkg.floors].sort((a, b) => a.ordinal - b.ordinal);
  return floors.every((floor, i) => profile.floors[i]?.floorId === floor.id &&
    Number.isFinite(profile.floors[i].relativePressureHpa) &&
    (i === 0 || profile.floors[i].relativePressureHpa > profile.floors[i - 1].relativePressureHpa));
}

// Embedded profiles travel with the building package. The separate list remains a fallback for older packages.
export function pressureProfileForPackage(pkg: {
  buildingId: string; revision: string; floors: { id: string; ordinal: number }[]; pressureProfile?: PressureProfile;
}, legacyProfiles: readonly PressureProfile[] = []): PressureProfile | undefined {
  return [pkg.pressureProfile, ...legacyProfiles].find((profile): profile is PressureProfile =>
    !!profile && validPressureProfile(profile, pkg));
}

export function initialFloorState(): FloorState {
  return { status: "waiting", reason: "confirm a floor", samples: [], candidates: [], context: "ordinary", lastEventAt: -1,
    gaps: [], stats: { baselines: 0, movements: 0, suggestions: 0, rejected: 0 } };
}

const delta = (reference: number, pressure: number) => 1000 * Math.log(reference / pressure);
const quantile = (values: number[], fraction: number) =>
  [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * fraction)];
const spread = (values: number[]) => Math.abs(delta(quantile(values, .9), quantile(values, .1)));
const median = (values: number[]) => quantile(values, .5);

function unavailable(state: FloorState, reason: string): FloorState {
  return { ...state, status: "unavailable", reason, estimatedFloor: undefined, displayFloor: undefined, candidates: [], trend: undefined };
}

function reject(state: FloorState, reason: string): FloorState {
  return { ...state, reason, stats: { ...state.stats, rejected: state.stats.rejected + 1 } };
}

function compare(profile: PressureProfile, anchorFloor: string, observed: number) {
  const start = profile.floors.find(floor => floor.floorId === anchorFloor)!;
  return profile.floors.map(floor => ({ floorId: floor.floorId,
    residualHpa: Math.abs(observed - (floor.relativePressureHpa - start.relativePressureHpa)) }))
    .sort((a, b) => a.residualHpa - b.residualHpa);
}

function evaluate(profile: PressureProfile, state: FloorState, sample: Sample, config: Config): FloorState {
  const baseline = state.baseline;
  if (!baseline) {
    const window = state.samples.filter(value => sample.at - value.at <= config.baselineWindowMs);
    if (window.length < config.minSamples || sample.at - window[0].at < config.baselineMs) return state;
    const recent = window.filter(value => sample.at - value.at <= config.baselineMs);
    const values = recent.map(value => value.pressure);
    const coverage = sample.at - recent[0].at;
    if (values.length < config.minSamples || coverage < config.baselineMs - config.minTrendMs) return state;
    const rate = Math.abs(delta(recent[0].filtered, sample.filtered)) / (coverage / 1000);
    if (spread(values) > config.baselineSpread || rate > config.stableRate) {
      return { ...state, reason: "pressure has not stabilized at the confirmed floor" };
    }
    return { ...state, status: "ready", reason: "baseline established", baseline: { pressure: median(values), at: sample.at },
      movementBaseline: median(values), displayFloor: state.anchorFloor,
      samples: [sample], stats: { ...state.stats, baselines: state.stats.baselines + 1 } };
  }

  if (sample.at - baseline.at >= config.anchorMaxAgeMs) return unavailable(state, "baseline expired; confirm your floor");

  const past = state.samples.find(value => sample.at - value.at <= config.trendWindowMs)!;
  const elapsed = sample.at - past.at;
  const rate = elapsed >= config.minTrendMs ? delta(past.filtered, sample.filtered) / (elapsed / 1000) : 0;
  const observed = delta(baseline.pressure, sample.filtered);
  const fresh = state.samples.filter(value => value.at > (state.anchoredAt ?? sample.at));
  const movementBaseline = state.movementBaseline ?? (fresh.length >= 3 ? median(fresh.slice(0, 3).map(value => value.pressure)) : undefined);
  const movement = delta(movementBaseline ?? sample.filtered, sample.filtered);
  const risingOrFalling = Math.abs(rate) >= config.movementRate;
  const trend = risingOrFalling ? state.trend?.sign === Math.sign(rate) ? state.trend :
    { sign: Math.sign(rate), at: sample.at } : undefined;
  state = { ...state, trend, movementBaseline, relativeHeight: config.metersPerHpa * observed,
    ...(state.tripAt !== undefined && risingOrFalling ? { lastMovementAt: sample.at } : {}) };

  if (state.tripAt === undefined) {
    if (trend && Math.sign(movement) === trend.sign && Math.abs(movement) >= config.movementHpa &&
        sample.at - trend.at >= config.sustainMs) {
      return { ...state, status: "moving", reason: state.context === "ordinary" ? "unexpected vertical movement" : "vertical movement",
        tripAt: sample.at, stableSince: undefined, driftSince: undefined,
        stats: { ...state.stats, movements: state.stats.movements + 1 } };
    }
    const drifting = !trend && elapsed >= config.minTrendMs && Math.abs(movement) >= config.driftHpa;
    const driftSince = drifting ? state.driftSince ?? sample.at : undefined;
    return driftSince !== undefined && sample.at - driftSince >= config.driftMs
      ? unavailable(state, "slow pressure change; confirm your floor")
      : { ...state, driftSince, reason: drifting ? "pressure drifting" : "monitoring from confirmed floor" };
  }

  if (sample.at - Math.max(state.lastSettledAt ?? state.tripAt, state.lastMovementAt ?? state.tripAt) >= config.tripMaxAgeMs)
    return unavailable(state, "transition did not settle; confirm your floor");
  const candidates = compare(profile, state.anchorFloor!, observed);
  const chosen = candidates.find(candidate => candidate.floorId === state.estimatedFloor);
  const [best, next] = candidates;
  const departed = state.suggestedAtPressure !== undefined && Math.abs(delta(state.suggestedAtPressure, sample.filtered)) > config.resumeHpa;
  const contradicted = chosen && (chosen.residualHpa > config.withdrawHpa ||
    (chosen.floorId !== best.floorId && chosen.residualHpa - best.residualHpa >= config.leadHpa));
  if (contradicted && !risingOrFalling && !departed) {
    return { ...state, status: "settling", reason: "pressure contradicted the suggestion",
      estimatedFloor: undefined, suggestedAtPressure: undefined, stableSince: undefined, candidates };
  }
  if (risingOrFalling || departed) {
    return { ...state, status: "moving", reason: chosen ? "movement resumed; suggestion withdrawn" :
      state.context === "ordinary" ? "unexpected vertical movement" : "vertical movement",
      estimatedFloor: undefined, suggestedAtPressure: undefined, stableSince: undefined, candidates };
  }
  if (Math.abs(rate) > config.stableRate || elapsed < config.minTrendMs) {
    return { ...state, status: "settling", reason: "waiting for pressure to settle",
      stableSince: undefined, candidates, estimatedFloor: undefined, suggestedAtPressure: undefined };
  }
  const stableSince = state.stableSince ?? sample.at;
  // At the iOS ~1 Hz cadence the first reading inside the window can arrive up to 1.5 s after its start. The
  // reading held at the window start covers that interval, and its value is included in the spread check.
  const held = state.samples.findLastIndex(value => value.at <= sample.at - config.settlingMs);
  const window = state.samples.slice(Math.max(0, held));
  const noisy = window.length < config.minSamples || sample.at - window[0].at < config.settlingMs - config.minTrendMs ||
    spread(window.map(value => value.filtered)) > config.plateauSpread;
  if (sample.at - stableSince < config.settlingMs || noisy) {
    return { ...state, status: "settling", reason: "waiting for a stable pressure plateau",
      stableSince: noisy && chosen ? undefined : stableSince, candidates, estimatedFloor: undefined, suggestedAtPressure: undefined };
  }
  if (Math.abs(observed) <= config.returnHpa) {
    return { ...state, status: "ready", reason: "returned to starting-floor pressure", tripAt: undefined,
      stableSince: undefined, lastSettledAt: undefined, lastMovementAt: undefined, movementBaseline: sample.filtered,
      candidates: [], estimatedFloor: undefined, suggestedAtPressure: undefined };
  }
  if (chosen) return { ...state, status: "possible", stableSince, candidates, lastSettledAt: sample.at };
  if (best.floorId === state.anchorFloor || best.residualHpa > config.fitHpa ||
      next.residualHpa - best.residualHpa < config.leadHpa) {
    return { ...state, status: "settling", reason: "plateau is between or outside known floors", stableSince, candidates };
  }
  return { ...state, status: "possible", reason: "pressure matches a possible floor; verify after exiting",
    stableSince, candidates, estimatedFloor: best.floorId, suggestedAtPressure: sample.filtered, lastSettledAt: sample.at,
    stats: { ...state.stats, suggestions: state.stats.suggestions + 1 } };
}

export function updateFloorDetection(profile: PressureProfile, state: FloorState, event: FloorEvent,
  config: Config = FLOOR_DETECTION): FloorState {
  if (!Number.isFinite(event.at) || event.at < state.lastEventAt) return reject(state, "out-of-order event");
  state = { ...state, lastEventAt: event.at };
  if (event.type === "anchor") {
    if (!profile.floors.some(floor => floor.floorId === event.floorId)) return unavailable(state, "floor is not in the profile");
    const pressure = event.pressure;
    const knownPressure = pressure !== undefined && Number.isFinite(pressure) && pressure >= 800 && pressure <= 1100;
    const pressureAt = event.pressureAt !== undefined && Number.isFinite(event.pressureAt) && event.pressureAt <= event.at
      ? event.pressureAt : event.at;
    return { ...initialFloorState(), status: knownPressure ? "ready" : "measuring",
      reason: knownPressure ? "entrance baseline established" : "measuring the confirmed floor", anchorFloor: event.floorId,
      ...(knownPressure ? { baseline: { pressure, at: pressureAt }, samples: [{ pressure, filtered: pressure, at: pressureAt }] } : {}),
      anchoredAt: event.at, lastEventAt: event.at, context: state.context,
      stats: knownPressure ? { ...state.stats, baselines: state.stats.baselines + 1 } : state.stats,
      lastSensorAt: state.lastSensorAt, deliveryOffset: state.deliveryOffset };
  }
  if (event.type === "pause") {
    // Keep a valid baseline and any trip in progress; the missing interval stays unclassified.
    if (!state.baseline || state.status === "unavailable" || state.status === "waiting") {
      return unavailable(state, "session interrupted; confirm your floor");
    }
    return { ...unavailable(state, "readings interrupted; the missing interval is unclassified"), interruptedAt: event.at,
      gapReference: state.samples.at(-1)?.filtered, stableSince: undefined, suggestedAtPressure: undefined,
      gaps: [...state.gaps, { at: event.at }].slice(-16) };
  }
  if (event.type === "resume") {
    if (state.interruptedAt === undefined || !state.baseline) return state;
    if (event.at - state.baseline.at >= config.anchorMaxAgeMs) {
      return { ...unavailable(state, "baseline expired; confirm your floor"), interruptedAt: undefined };
    }
    // Restart filtering from fresh readings. A trip in progress must settle again from new readings.
    return { ...state, status: state.tripAt === undefined ? "ready" : "settling", interruptedAt: undefined, resumedAt: event.at,
      reason: "resumed after an unclassified gap", samples: [], lastPressureAt: undefined, trend: undefined,
      driftSince: undefined, stableSince: undefined, estimatedFloor: undefined, suggestedAtPressure: undefined };
  }
  if (event.type === "unavailable") return unavailable(state, "barometer unavailable");
  if (event.type === "context") return { ...state, context: event.context };
  if (state.status === "unavailable" || state.status === "waiting") return state;
  const startedAt = state.resumedAt ?? state.anchoredAt;
  if (event.type === "tick" && state.lastPressureAt === undefined && startedAt !== undefined &&
      event.at - startedAt > config.baselineWindowMs) return unavailable(state, "no barometer readings arrived");
  if (state.lastPressureAt !== undefined && event.at - state.lastPressureAt > config.staleMs) {
    return unavailable(state, "pressure readings became stale; confirm your floor");
  }
  if (event.type !== "pressure") return state;
  if (!Number.isFinite(event.pressure) || event.pressure <= 0 || !Number.isFinite(event.sensorAt) ||
      (state.lastSensorAt !== undefined && event.sensorAt <= state.lastSensorAt)) {
    return reject(state, "invalid, duplicate or out-of-order pressure reading");
  }
  const offset = event.at - event.sensorAt;
  if (state.deliveryOffset !== undefined && offset - state.deliveryOffset > config.lateMs) {
    return reject(state, "pressure reading arrived late");
  }
  if (state.resumedAt !== undefined && state.lastPressureAt === undefined) {
    const gaps = state.gaps.map((gap, i) => i === state.gaps.length - 1 && gap.until === undefined ? { ...gap, until: event.at } : gap);
    // Outside a trip, a change across the gap at the vertical movement threshold cannot be attributed to the floor.
    if (state.tripAt === undefined && state.gapReference !== undefined &&
        Math.abs(delta(state.gapReference, event.pressure)) >= config.movementHpa) {
      return { ...unavailable({ ...state, gaps }, "pressure changed while readings were missing; confirm your floor"),
        lastSensorAt: event.sensorAt, resumedAt: undefined };
    }
    state = { ...state, gaps };
  }
  // A supplied entrance reference may be old and on another floor. It is not a fresh sensor sample and
  // must not be blended into the first reading or interpreted as movement while the monitor was inactive.
  const previous = state.lastPressureAt === undefined ? undefined : state.samples.at(-1);
  const window = state.lastPressureAt === undefined ? [] :
    state.samples.filter(value => event.at - value.at <= config.baselineWindowMs).slice(1 - config.maxSamples);
  const recent = window.filter(value => event.at - value.at <= config.medianMs).map(value => value.pressure);
  const center = median([...recent, event.pressure]);
  const weight = previous ? 1 - Math.exp(-(event.at - previous.at) / config.smoothingMs) : 1;
  const sample = { at: event.at, pressure: event.pressure, filtered: previous ? previous.filtered + weight * (center - previous.filtered) : center };
  const next = evaluate(profile, { ...state, samples: [...window, sample], lastPressureAt: event.at, lastPressure: event.pressure,
    lastRelativeAltitude: Number.isFinite(event.relativeAltitude) ? event.relativeAltitude : undefined,
    lastSensorAt: event.sensorAt, deliveryOffset: Math.min(state.deliveryOffset ?? offset, offset) }, sample, config);
  if (next.status === "unavailable" || !next.baseline || !next.anchorFloor) return next;
  // Keep the last displayed floor while between floors. An unambiguous match can update the map even when
  // the user doesn't stop at an intermediate floor; it must never serve as a confirmed route position.
  // When a monitor begins after the entrance, the first fresh samples may already be on a different floor.
  // Wait for a stable short window to seed the display without treating that offset as observed movement.
  let pressure = sample.filtered;
  if (state.tripAt === undefined && next.tripAt === undefined) {
    const fresh = next.samples.filter(value => value.at > (next.anchoredAt ?? sample.at) && sample.at - value.at <= 3000);
    if (fresh.length < 3 || sample.at - fresh[0].at < 1900 || spread(fresh.map(value => value.pressure)) > config.plateauSpread)
      return next;
    pressure = median(fresh.map(value => value.pressure));
  }
  const [best, second] = compare(profile, next.anchorFloor, delta(next.baseline.pressure, pressure));
  if (best && best.residualHpa <= config.fitHpa && (!second || second.residualHpa - best.residualHpa >= config.leadHpa)) {
    return { ...next, displayFloor: best.floorId };
  }
  return next;
}

export type FloorTrace = {
  format: "mapqp-floor-trace-1"; buildingId: string; profileRevision: string; config: Config; initial: FloorState;
  entries: { event: FloorEvent; snapshot: Omit<FloorState, "samples"> }[];
};

export const FLOOR_TRACE_LIMIT = 2400;
export function floorTraceEntry(event: FloorEvent, state: FloorState) {
  const { samples: _samples, ...snapshot } = state;
  return { event, snapshot };
}
