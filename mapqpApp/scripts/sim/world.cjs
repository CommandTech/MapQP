// SYNTHETIC: NOT FIELD VALIDATION. Ground truth and sensor models for the simulator.
//
// Ground truth (where the person really is, how many steps they really took, which floor they are on) is generated
// here and frozen. Sensor models read the truth and emit only what the phone would report: motion samples, step
// counter callbacks, barometer readings and GPS fixes, with the condition's noise, bias, latency and failures. The
// driver gives the algorithms those sensor events and nothing else; truth is used only afterwards, for metrics.
const { rng, wrap, bearingOf, dist, truth: freezeTruth, modules } = require('./core.cjs');
const { fromLocal } = modules.alignment;

// Sensor and walker conditions. These are modelling assumptions, not measured phone characteristics, except where a
// value is taken from the 2026-12-04 iPhone recording (step callback interval ~2.57 s with 4-6 steps, a first callback
// 0.4-0.7 s after starting, repeated totals while standing, a 26.6 degree attitude jump in 80 ms, 1 Hz barometer).
const CONDITIONS = {
  ideal: { stride: () => .65, undercount: 0, cadenceHz: 1.8, preWalkMs: [0, 0], stepIntervalMs: 1000, stepLagMs: [0, 0],
    startupWindowMs: 0, skipCallback: 0, repeatWhileStandingMs: 0, yawNoise: 0, sway: 0, gyroDriftDegPerMin: 0,
    attitudeJumps: 0, slowMagneticBias: 0, motionGap: 0, motionJitterMs: 0, lateral: 0,
    pressureNoise: .005, pressureDriftPerS: 0, pressureSpikes: 0, gpsSigma: 1, gpsAccuracy: [3, 3], gpsFacadeBias: 0, gpsCorr: .5, gpsIndoorRampMs: Infinity },
  typical: { stride: r => r.uniform(.6, .76), undercount: .02, cadenceHz: 1.8, preWalkMs: [0, 1500], stepIntervalMs: 2570,
    stepLagMs: [300, 800], startupWindowMs: 2500, skipCallback: 0, repeatWhileStandingMs: 5000, yawNoise: 1.5, sway: 6,
    gyroDriftDegPerMin: .5, attitudeJumps: .3, slowMagneticBias: 0, motionGap: 0, motionJitterMs: 10, lateral: .25,
    pressureNoise: .02, pressureDriftPerS: .002, pressureSpikes: 0, gpsSigma: 3.5, gpsAccuracy: [3, 6], gpsFacadeBias: 0, gpsCorr: .9,
    gpsIndoorRampMs: 8000 },
  degraded: { stride: r => r.uniform(.5, .78), undercount: .08, cadenceHz: 1.6, preWalkMs: [500, 2500], stepIntervalMs: 2570,
    stepLagMs: [500, 1200], startupWindowMs: 2500, skipCallback: .15, repeatWhileStandingMs: 5000, yawNoise: 3, sway: 10,
    gyroDriftDegPerMin: 1.5, attitudeJumps: 1.5, slowMagneticBias: 0, motionGap: .5, motionJitterMs: 25, lateral: .4,
    pressureNoise: .04, pressureDriftPerS: .004, pressureSpikes: .5, gpsSigma: 8, gpsAccuracy: [10, 15], gpsFacadeBias: 0, gpsCorr: .95,
    gpsIndoorRampMs: 4000 },
  // Adversarial: systematic errors that the uncertainty model does not describe, to look for overconfidence.
  adversarial: { stride: r => r.chance(.5) ? .8 : .52, undercount: .25, cadenceHz: 1.5, preWalkMs: [0, 2500], stepIntervalMs: 2570,
    stepLagMs: [300, 1000], startupWindowMs: 2500, skipCallback: .1, repeatWhileStandingMs: 5000, yawNoise: 2, sway: 8,
    gyroDriftDegPerMin: 1, attitudeJumps: .5, slowMagneticBias: 30, motionGap: 0, motionJitterMs: 15, lateral: .4,
    pressureNoise: .03, pressureDriftPerS: .008, pressureSpikes: 1, gpsSigma: 6, gpsAccuracy: [4, 6], gpsFacadeBias: 9, gpsCorr: .97,
    gpsIndoorRampMs: 8000 },
};

const HPA_PER_METER = 1 / 8.5;

// ---------------------------------------------------------------------------------------------------------------
// Truth: a piecewise-linear walk with smoothed turns, a standing start and a standing finish.
function cutPolyline(points, cutIds, cutMeters = 2) {
  if (!cutIds?.length) return points;
  const first = points.findIndex(p => p.id === cutIds[0]), last = points.findIndex(p => p.id === cutIds.at(-1));
  const before = points[first - 1], after = points[last + 1];
  const toward = (a, b, meters) => { const d = dist(a, b); return { x: a.x + (b.x - a.x) * meters / d, y: a.y + (b.y - a.y) * meters / d }; };
  return [...points.slice(0, first), { ...toward(points[first], before, cutMeters), id: `${cutIds[0]}-cut` },
    { ...toward(points[last], after, cutMeters), id: `${cutIds.at(-1)}-cut` }, ...points.slice(last + 1)];
}

function walkTruth({ points, path, cutCorners, condition, seed, startStandMs = 2000, endStandMs = 8000, floor = '1', preWalk = true }) {
  const r = rng(seed).fork(1);
  const c = CONDITIONS[condition];
  const stride = c.stride(r);
  const speed = stride * c.cadenceHz;
  const preWalkMs = preWalk ? r.uniform(...c.preWalkMs) : 0;
  const vertices = cutPolyline(path.map(id => ({ id, ...points.get(id) })), cutCorners);
  // Time 0 is the anchor confirmation. The person may already be walking (preWalkMs before it).
  const walkStart = preWalkMs > 0 ? -preWalkMs : startStandMs;
  const segments = [];
  let t = walkStart, along = 0;
  for (let i = 1; i < vertices.length; i++) {
    const a = vertices[i - 1], b = vertices[i], meters = dist(a, b);
    const duration = meters / speed * 1000;
    segments.push({ a: { x: a.x, y: a.y }, b: { x: b.x, y: b.y }, from: a.id, to: b.id, start: t, end: t + duration, along, meters,
      bearing: bearingOf(a, b) });
    t += duration; along += meters;
  }
  const walkEnd = t;
  const turnMs = 700;
  const turns = segments.slice(1).map((s, i) => ({ at: s.start, delta: ((s.bearing - segments[i].bearing + 540) % 360) - 180 }));
  const lateralPhase = r.uniform(0, 2 * Math.PI);
  const truth = {
    kind: 'walk', condition, seed, stride, speed, preWalkMs, walkStart, walkEnd, end: walkEnd + endStandMs, floor,
    segments, length: along, turns, vertices: vertices.map(v => ({ id: v.id, x: v.x, y: v.y })),
    lateral: c.lateral, lateralPhase,
  };
  return freezeTruth(truth);
}

// Truth state at time t (ms, anchor time 0).
function truthAt(truth, t) {
  const { segments } = truth;
  const walking = t >= truth.walkStart && t < truth.walkEnd;
  let segment = segments[0];
  for (const s of segments) if (t >= s.start) segment = s;
  const k = segment ? Math.min(1, Math.max(0, (t - segment.start) / (segment.end - segment.start))) : 0;
  const base = segment ? { x: segment.a.x + (segment.b.x - segment.a.x) * k, y: segment.a.y + (segment.b.y - segment.a.y) * k } :
    { x: 0, y: 0 };
  const along = segment ? segment.along + segment.meters * k : 0;
  // Lateral wander inside the corridor (perpendicular to the segment), slowly varying.
  const offset = truth.lateral * Math.sin(truth.lateralPhase + along / 7);
  const perpendicular = segment ? (segment.bearing + 90) * Math.PI / 180 : 0;
  const point = { x: base.x + offset * Math.sin(perpendicular), y: base.y + offset * Math.cos(perpendicular) };
  // Smoothed heading through turns.
  let heading = segments[0]?.bearing ?? 0, yawRate = 0;
  for (const turn of truth.turns) {
    const f = (t - turn.at + 350) / 700;
    heading += turn.delta * Math.min(1, Math.max(0, f));
    if (f > 0 && f < 1) yawRate += turn.delta / .7;
  }
  const steps = Math.max(0, Math.min(t, truth.walkEnd) - truth.walkStart) / 1000 * truth.speed / truth.stride;
  return { point, along, heading: wrap(heading), yawRate, walking, steps: t < truth.walkStart ? 0 : steps,
    segment: segment && { from: segment.from, to: segment.to }, floor: truth.floor };
}

// ---------------------------------------------------------------------------------------------------------------
// Sensor models. Each returns time-ordered events in the app's formats; nothing in them refers to the truth objects.
function motionStream(truth, condition, seed, from, until, handlePhone = false) {
  const c = CONDITIONS[condition];
  const r = rng(seed).fork(2);
  const frameOffset = r.uniform(0, 360);
  const jumps = [];
  for (let i = 0; i < Math.floor(c.attitudeJumps) + (r.chance(c.attitudeJumps % 1) ? 1 : 0); i++) {
    jumps.push({ at: r.uniform(from + 3000, Math.max(from + 3001, until - 2000)), size: r.chance(.5) ? 26.6 : -22 });
  }
  const gap = r.chance(c.motionGap) ? r.uniform(from + 4000, Math.max(from + 4001, until - 3000)) : undefined;
  const biasStart = r.uniform(from + 4000, Math.max(from + 4001, until - 12000));
  const events = [];
  let sensorAt = 1e6 + r.uniform(0, 1000);
  let jumpTotal = 0;
  const pending = [...jumps].sort((a, b) => a.at - b.at);
  for (let at = from; at <= until; at += 80) {
    if (gap !== undefined && at >= gap && at < gap + 700) continue;
    const s = truthAt(truth, at);
    while (pending.length && pending[0].at <= at) jumpTotal += pending.shift().size;
    // A slow magnetic disturbance: the attitude drifts toward a bias over 10 s, too slowly to be flagged as a jump.
    const bias = c.slowMagneticBias * Math.min(1, Math.max(0, (at - biasStart) / 10000));
    const stepPhase = 2 * Math.PI * c.cadenceHz * at / 1000;
    const sway = s.walking ? c.sway * Math.sin(stepPhase / 2) : 0;
    const drift = c.gyroDriftDegPerMin * (at - from) / 60000;
    const handling = handlePhone && at >= 4000 && at < 6500;
    const yaw = wrap(s.heading + frameOffset + sway + drift + bias + jumpTotal + r.gauss(c.yawNoise) + (handling ? 95 : 0));
    const bodyRate = s.walking ? 30 + 10 * Math.abs(Math.sin(stepPhase)) : 2;
    const swayRate = s.walking ? Math.abs(c.sway * Math.PI * c.cadenceHz * Math.cos(stepPhase / 2)) : 0;
    const vertical = s.yawRate + (s.walking ? c.sway * Math.PI * c.cadenceHz * Math.cos(stepPhase / 2) : 0) + r.gauss(1);
    const rotationRate = Math.abs(s.yawRate) + bodyRate + swayRate + Math.abs(r.gauss(2));
    const acceleration = s.walking ? Math.max(.2, 1 + .5 * Math.abs(Math.sin(stepPhase)) + r.gauss(.15)) : Math.abs(r.gauss(.04));
    sensorAt += 80 + (c.motionJitterMs ? r.uniform(-c.motionJitterMs, c.motionJitterMs) / 4 : 0);
    const receivedAt = at + (c.motionJitterMs ? r.uniform(0, c.motionJitterMs) : 0);
    events.push({ type: 'motion', at: receivedAt, sensorAt, yaw, pitch: 35 + r.gauss(1.5), roll: r.gauss(1.5), orientation: handling ? 1 : 0,
      acceleration, rotationRate, rate: { alpha: vertical, beta: r.gauss(5), gamma: r.gauss(5) }, verticalRate: vertical });
  }
  return events;
}

// iOS-like step counter session starting at `subscribedAt`. Totals are cumulative from the session start; the first
// callback may include steps from shortly before the subscription (the observed startup batch).
function stepStream(truth, condition, seed, subscribedAt, until, { baselineFrom } = {}) {
  const c = CONDITIONS[condition];
  const r = rng(seed).fork(3);
  const lag = r.uniform(...c.stepLagMs);
  const counted = t => Math.floor(truthAt(truth, t - lag).steps * (1 - c.undercount));
  const baseline = counted(baselineFrom ?? subscribedAt - c.startupWindowMs);
  const events = [];
  let at = subscribedAt + (c.stepIntervalMs > 1000 ? r.uniform(400, 700) : c.stepIntervalMs);
  let lastTotal = -1, lastChange = subscribedAt;
  while (at <= until) {
    const total = Math.max(0, counted(at) - baseline);
    const walking = truthAt(truth, at).walking || truthAt(truth, at - c.stepIntervalMs).walking;
    if (total !== lastTotal) lastChange = at;
    const deliver = total !== lastTotal || walking || at - lastChange <= c.repeatWhileStandingMs || c.stepIntervalMs <= 1000;
    if (deliver && !(events.length && r.chance(c.skipCallback))) {
      events.push({ type: 'steps', at, total });
      lastTotal = total;
    }
    at += c.stepIntervalMs + (c.stepIntervalMs > 1000 ? r.uniform(-80, 80) : 0);
  }
  return events;
}

function pressureStream(levelAt, condition, seed, from, until) {
  const c = CONDITIONS[condition];
  const r = rng(seed).fork(4);
  const events = [];
  let drift = 0, spike = 0;
  const base = 1000 + r.uniform(-15, 15);
  for (let at = from; at <= until; at += 1000) {
    drift += r.gauss(c.pressureDriftPerS);
    spike = r.chance(c.pressureSpikes / 60) ? r.uniform(-.08, .08) : spike * .3;
    const elevation = levelAt(at);
    events.push({ type: 'pressure', pressure: base - elevation * HPA_PER_METER + drift + spike + r.gauss(c.pressureNoise),
      sensorAt: at, at: at + r.uniform(0, 60) });
  }
  return events;
}

// GPS fixes for an outdoor polyline walked at the condition's speed, then continuing along an indoor path.
function gpsStream(track, condition, seed, frame, { indoorAfter, stopAfterMs = 6000 } = {}) {
  const c = CONDITIONS[condition];
  const r = rng(seed).fork(5);
  const events = [];
  let ex = 0, ey = 0;
  for (let at = track.start; at <= track.end; at += 1000) {
    const s = track.at(at);
    const inside = indoorAfter !== undefined && at > indoorAfter;
    if (inside && at - indoorAfter > stopAfterMs) break;
    // Indoors, accuracy and error degrade over several seconds rather than at the doorway itself.
    const k = inside ? Math.min(1, (at - indoorAfter) / c.gpsIndoorRampMs) : 0;
    const sigma = c.gpsSigma * (1 + 2 * k);
    ex = c.gpsCorr * ex + Math.sqrt(1 - c.gpsCorr ** 2) * r.gauss(sigma);
    ey = c.gpsCorr * ey + Math.sqrt(1 - c.gpsCorr ** 2) * r.gauss(sigma);
    // Facade multipath: a bias along the facade (north-south here), reported with ordinary accuracy.
    const facade = c.gpsFacadeBias * Math.sin(at / 9000);
    const point = fromLocal(frame, { x: s.x + ex, y: s.y + ey + facade });
    const outdoorAccuracy = r.uniform(...c.gpsAccuracy);
    const accuracy = outdoorAccuracy * (1 - k) + r.uniform(15, 40) * k;
    const timestamp = Date.UTC(2026, 11, 4, 15) + at;
    events.push({ type: 'fix', fix: { latitude: point.lat, longitude: point.lng, accuracy, timestamp, receivedAt: timestamp + r.uniform(50, 300) } });
  }
  return events;
}

module.exports = { CONDITIONS, HPA_PER_METER, walkTruth, truthAt, motionStream, stepStream, pressureStream, gpsStream, cutPolyline };
