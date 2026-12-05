// SYNTHETIC: NOT FIELD VALIDATION. Shared helpers for the deterministic indoor simulator: seeded randomness,
// local geometry and the isolation guard that keeps ground truth out of every estimator input.
const { loadIndoor } = require('../load-indoor-modules.cjs');

const LABEL = 'SYNTHETIC: NOT FIELD VALIDATION';

// mulberry32: small, fast, reproducible across platforms.
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let spare;
  const gauss = (sd = 1) => {
    if (spare !== undefined) { const value = spare; spare = undefined; return value * sd; }
    let u = 0, v = 0;
    while (u === 0) u = next();
    v = next();
    const r = Math.sqrt(-2 * Math.log(u));
    spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v) * sd;
  };
  return { next, gauss, uniform: (low, high) => low + (high - low) * next(), chance: p => next() < p,
    fork: salt => rng((seed * 2654435761 + salt * 40503) >>> 0) };
}

const wrap = value => ((value % 360) + 360) % 360;
const headingDelta = (a, b) => wrap(b - a + 180) - 180;
const bearingOf = (a, b) => wrap(Math.atan2(b.x - a.x, b.y - a.y) * 180 / Math.PI);
const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);

function quantiles(values, qs = [.5, .9, 1]) {
  const finite = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!finite.length) return Object.fromEntries(qs.map(q => [q === 1 ? 'max' : `p${q * 100}`, null]));
  return Object.fromEntries(qs.map(q => [q === 1 ? 'max' : `p${q * 100}`,
    finite[Math.min(finite.length - 1, Math.floor(q * (finite.length - 1) + .5))]]));
}

// ---------------------------------------------------------------------------------------------------------------
// Isolation guard. Truth objects are frozen and registered. Every algorithm input passes through `input()`, which
// rejects any registered truth object or any key outside the event's allowed fields, and copies the value so the
// algorithm never holds a reference into the truth model.
const truthObjects = new WeakSet();
function truth(value) {
  const freeze = item => {
    if (item && typeof item === 'object' && !Object.isFrozen(item)) {
      truthObjects.add(item);
      Object.freeze(item);
      for (const key of Object.keys(item)) freeze(item[key]);
    }
    return item;
  };
  return freeze(value);
}
const ALLOWED = {
  motion: ['type', 'at', 'sensorAt', 'yaw', 'pitch', 'roll', 'orientation', 'acceleration', 'rotationRate', 'rate', 'verticalRate'],
  steps: ['type', 'at', 'total'],
  anchor: ['type', 'at', 'anchor'],
  subscribed: ['type', 'at', 'joined'],
  suspend: ['type', 'at'], pause: ['type', 'at'], tick: ['type', 'at'], unavailable: ['type', 'at'],
  pressure: ['type', 'pressure', 'sensorAt', 'at', 'relativeAltitude'],
  context: ['type', 'context', 'at'], resume: ['type', 'at'],
  fix: ['type', 'fix'], reset: ['type', 'key', 'gates', 'now'], foreground: ['type', 'active', 'now'],
  'steps-unavailable': ['type'],
  // Channel-specific shapes.
  'floor:anchor': ['type', 'floorId', 'at'],
  'entrance:tick': ['type', 'now'],
};
const ANCHOR_KEYS = ['nodeId', 'directionId', 'originRoom', 'offsetMeters', 'uncertaintyMeters', 'prior'];
const FIX_KEYS = ['latitude', 'longitude', 'accuracy', 'timestamp', 'receivedAt'];
function assertNoTruth(value, path) {
  if (value && typeof value === 'object') {
    if (truthObjects.has(value)) throw Error(`ground truth reached an estimator input at ${path}`);
    for (const [key, item] of Object.entries(value)) assertNoTruth(item, `${path}.${key}`);
  }
}
function input(event, channel) {
  const allowed = ALLOWED[`${channel}:${event.type}`] ?? ALLOWED[event.type];
  if (!allowed) throw Error(`unknown ${channel} input type ${event.type}`);
  for (const key of Object.keys(event)) if (!allowed.includes(key)) throw Error(`${channel} input ${event.type} has extra field ${key}`);
  if (event.anchor) for (const key of Object.keys(event.anchor)) if (!ANCHOR_KEYS.includes(key)) throw Error(`anchor field ${key}`);
  if (event.fix) for (const key of Object.keys(event.fix)) if (!FIX_KEYS.includes(key)) throw Error(`fix field ${key}`);
  assertNoTruth(event, channel);
  return structuredClone(event);
}

// The app's own modules, loaded once (TypeScript transpiled in process; no React or Expo).
const modules = {
  positioning: loadIndoor('indoor-positioning'),
  floor: loadIndoor('indoor-floor-detection'),
  entrance: loadIndoor('entrance-detection'),
  automation: loadIndoor('indoor-automation'),
  evidence: loadIndoor('automation-evidence'),
  deviation: loadIndoor('indoor-deviation'),
  progress: loadIndoor('indoor-progress'),
  pipeline: loadIndoor('indoor-pipeline'),
  routing: loadIndoor('indoor-routing'),
  instructions: loadIndoor('indoor-instructions'),
  alignment: loadIndoor('plan-alignment'),
  calibration: loadIndoor('outdoor-calibration'),
};

module.exports = { LABEL, rng, wrap, headingDelta, bearingOf, dist, quantiles, truth, input, modules };
