// Phase 7: combined outdoor-to-indoor journeys. Pure entrance selection, planning and journey state, plus the shared
// hook driven by a minimal hook renderer (two navigation screens can be mounted at once).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { loadIndoor } = require('./load-indoor-modules.cjs');

const selection = loadIndoor('entrance-selection');
const journeys = loadIndoor('combined-journey');
const { journeyStore, updateJourney, idleJourney, entranceProximity, prepareHandoff, samePolicy } = journeys;

// ---- Fixtures ------------------------------------------------------------------------------------------------------
const pkg = {
  buildingId: 'hall', outdoorBuildingName: 'Hall', revision: 'r1', floors: [{ id: '1', ordinal: 1, label: 'Floor 1' }],
  entrances: [
    { id: 'e-east', outdoorEntranceName: 'East Door', node: 'n-east', accessibility: 'unknown', alignment: 'preliminary' },
    { id: 'e-west', outdoorEntranceName: 'West Door', node: 'n-west', accessibility: 'unknown', alignment: 'preliminary' },
    { id: 'e-lot', outdoorEntranceName: 'Lot Door', node: 'n-lot', accessibility: 'unknown', alignment: 'preliminary' },
  ],
};
const outdoorEntrances = [
  { name: 'West Door', latitude: 42.0, longitude: -71.001, accessibility: true },
  { name: 'East Door', latitude: 42.0, longitude: -70.999, accessibility: false },
  { name: 'Lot Door', latitude: 42.001, longitude: -71.0, accessibility: true },
];
const room = { kind: 'room', buildingId: 'hall', roomId: 'r101', floorId: '1', doorwayIds: ['d101'] };
const policy = (avoidStairs = false) => ({
  outdoor: { avoidStairs, avoidIndoorRoutes: false, avoidInaccessibleCrosswalks: false },
  indoor: selection.indoorOptionsFor(avoidStairs, 30),
});
// Indoor routes from each entrance (seconds). The lot entrance only serves another room (destination-only).
const indoorSeconds = { 'e-east': 20, 'e-west': 90 };
function fakeIndoor({ requireUnverified = true, stairsOnly = [] } = {}) {
  const calls = [];
  const route = (data, request) => {
    calls.push(request);
    const id = request.origin.entranceIds[0];
    if (!(id in indoorSeconds)) return { status: 'disconnected' };
    if (requireUnverified && !request.options.allowUnverified) return { status: 'no-permitted-route', reason: 'unverified-permission-or-alignment' };
    if (request.options.mode !== 'shortest-time' && stairsOnly.includes(id)) return { status: 'no-stair-free-route' };
    return { status: 'route', buildingId: data.buildingId, revision: data.revision, totalSeconds: indoorSeconds[id],
      origin: { node: { id: `n-${id}`, floor: '1' } }, destination: { requested: request.destination, node: { id: 'd101' } },
      legs: [], warnings: request.options.allowUnverified ? ['preliminary-mapping'] : [], preliminary: !!request.options.allowUnverified,
      options: request.options };
  };
  route.calls = calls;
  return route;
}
const outdoorSeconds = { 'West Door': 60, 'East Door': 100, 'Lot Door': 10 };
const fakeOutdoor = (blocked = []) => async (entrance, preferences) =>
  blocked.includes(entrance.name) && preferences.avoidInaccessibleCrosswalks ? null : { seconds: outdoorSeconds[entrance.name], meters: outdoorSeconds[entrance.name] * 1.4 };
function relaxations(preferences) {
  const enabled = Object.keys(preferences).filter((key) => preferences[key]);
  return Array.from({ length: (1 << enabled.length) - 1 }, (_, index) => {
    const relaxed = enabled.filter((_, bit) => (index + 1) & (1 << bit));
    const options = { ...preferences };
    for (const key of relaxed) options[key] = false;
    return { options, relaxed };
  }).sort((a, b) => a.relaxed.length - b.relaxed.length);
}
const select = (overrides = {}) => selection.selectEntrance({ pkg, outdoorEntrances, destination: room, indoor: { ...policy().indoor, allowUnverified: true },
  outdoorPreferences: policy().outdoor, routeOutdoor: fakeOutdoor(), routeIndoor: fakeIndoor(), ...overrides });

// ---- Entrance selection --------------------------------------------------------------------------------------------
test('entrances prioritize outdoor travel time among viable indoor routes', async () => {
  const result = await select();
  assert.equal(result.status, 'selected');
  // West: 60 + 90 = 150; East: 100 + 20 = 120. West is faster to reach outdoors.
  assert.equal(result.choice.entrance.id, 'e-west');
  assert.equal(result.choice.totalSeconds, 150, 'the ETA still includes both legs');
  const lot = result.evaluations.find((entry) => entry.entrance.id === 'e-lot');
  assert.equal(lot.reason, 'disconnected', 'a destination-only entrance never serves unrelated rooms');
});

test('Avoid Stairs applies to both legs: outdoor entrance accessibility and the indoor stair-free route', async () => {
  const result = await select({ outdoorPreferences: policy(true).outdoor, indoor: { ...policy(true).indoor, allowUnverified: true },
    routeIndoor: fakeIndoor({ stairsOnly: ['e-west'] }) });
  assert.equal(result.status, 'none');
  const reasons = Object.fromEntries(result.evaluations.map((entry) => [entry.entrance.id, entry.reason]));
  assert.equal(reasons['e-east'], 'outdoor-entrance-not-accessible');
  assert.equal(reasons['e-west'], 'no-stair-free-route');
});

test('equal outdoor times favor shorter indoor routes, then entrance ID; stale results are discarded', async () => {
  const equal = await select({ routeOutdoor: async () => ({ seconds: 60, meters: 1 }) });
  assert.equal(equal.choice.entrance.id, 'e-east', 'equal outdoor times use the indoor time');
  const exact = await select({ routeOutdoor: async () => ({ seconds: 60, meters: 1 }),
    routeIndoor: (data, request) => { const route = fakeIndoor()(data, request);
      return route.status === 'route' ? { ...route, totalSeconds: 20 } : route; } });
  assert.equal(exact.choice.entrance.id, 'e-east', 'fully equal times are deterministic by entrance ID');
  const stale = await select({ isCurrent: () => false });
  assert.equal(stale.status, 'stale');
});

test('planning asks for one consent when only unverified mapping allows a route, and never relaxes indoor restrictions', async () => {
  const indoor = fakeIndoor();
  const ready = await selection.planCombinedJourney({ pkg, outdoorEntrances, destination: room, policy: policy(),
    routeOutdoor: fakeOutdoor(), routeIndoor: indoor, relaxations });
  assert.equal(ready.status, 'ready');
  assert.deepEqual(ready.consent, { preliminary: true, relaxedOutdoor: [] });
  assert.equal(ready.policy.indoor.allowUnverified, true);
  assert.equal(ready.policy.indoor.mode, 'shortest-time');
  // No stair-free indoor route from any entrance: relaxing outdoor preferences is never tried.
  const strict = policy(true);
  let relaxationsAsked = 0;
  const failed = await selection.planCombinedJourney({ pkg, outdoorEntrances, destination: room, policy: strict,
    routeOutdoor: fakeOutdoor(), routeIndoor: fakeIndoor({ stairsOnly: ['e-east', 'e-west'] }),
    relaxations: (preferences) => { relaxationsAsked++; return relaxations(preferences); } });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason, 'no-indoor-route');
  assert.equal(relaxationsAsked, 0);
  // Confirmed Accessible is never previewed automatically.
  const confirmed = { ...policy(), indoor: { ...policy().indoor, mode: 'confirmed-accessible' } };
  const refused = await selection.planCombinedJourney({ pkg, outdoorEntrances, destination: room, policy: confirmed,
    routeOutdoor: fakeOutdoor(), routeIndoor: fakeIndoor(), relaxations });
  assert.equal(refused.status, 'failed');
  assert.ok(indoor.calls.every((request) => request.options.mode === 'shortest-time'));
});

test('outdoor relaxation needs consent, reruns the whole selection, and keeps indoor restrictions', async () => {
  const strict = { outdoor: { avoidStairs: false, avoidIndoorRoutes: false, avoidInaccessibleCrosswalks: true }, indoor: policy().indoor };
  const seen = [];
  const result = await selection.planCombinedJourney({ pkg, outdoorEntrances, destination: room, policy: strict,
    routeOutdoor: async (entrance, preferences) => { seen.push([entrance.name, preferences.avoidInaccessibleCrosswalks]);
      return preferences.avoidInaccessibleCrosswalks ? null : { seconds: outdoorSeconds[entrance.name], meters: 1 }; },
    routeIndoor: fakeIndoor(), relaxations });
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.consent.relaxedOutdoor, ['avoidInaccessibleCrosswalks']);
  assert.equal(result.consent.preliminary, true);
  assert.equal(result.policy.outdoor.avoidInaccessibleCrosswalks, false);
  assert.equal(result.policy.indoor.mode, 'shortest-time');
  assert.ok(seen.some(([name, avoid]) => name === 'West Door' && !avoid) && seen.some(([name, avoid]) => name === 'East Door' && !avoid),
    'every entrance is evaluated again with the relaxed preferences');
  assert.equal(result.choice.entrance.id, 'e-west');
});

// ---- Journey state -------------------------------------------------------------------------------------------------
const labels = { room: 'Room 101', building: 'Hall', floor: 'Floor 1' };
const choice = (id = 'e-east') => ({ entrance: pkg.entrances.find((entry) => entry.id === id),
  outdoor: outdoorEntrances.find((entry) => entry.name === pkg.entrances.find((e) => e.id === id).outdoorEntranceName),
  indoorRoute: { revision: 'r1', totalSeconds: 20 }, outdoorSeconds: 100, outdoorMeters: 140, totalSeconds: 120 });
const start = (state = idleJourney) => updateJourney(state, { type: 'start', destination: room, labels, requested: policy(), owner: 'a' });

test('journey state: planning, consent, outdoor leg, hand-off, indoor and arrival, with the survey only at the end', () => {
  let state = start();
  assert.equal(state.phase, 'planning');
  state = updateJourney(state, { type: 'planned', id: state.id, choice: choice(), outdoorBuildingId: 'hall', policy: policy(),
    consent: { preliminary: true, relaxedOutdoor: [] } });
  assert.equal(state.phase, 'consent');
  state = updateJourney(state, { type: 'consent', id: state.id, accepted: true });
  assert.equal(state.phase, 'outdoor');
  assert.equal(state.entrance.name, 'East Door');
  assert.equal(state.surveyPending, false);
  assert.equal(updateJourney(state, { type: 'arrived', id: state.id }), state, 'no arrival at the entrance');
  state = updateJourney(state, { type: 'handoff', id: state.id, indoorRoute: { revision: 'r1' }, packageRevision: 'r1' });
  assert.equal(state.phase, 'handoff');
  const again = updateJourney(state, { type: 'handoff', id: state.id, indoorRoute: { revision: 'r2' }, packageRevision: 'r2' });
  assert.equal(again, state, 'a duplicate hand-off is ignored');
  state = updateJourney(state, { type: 'indoor-started', id: state.id });
  state = updateJourney(state, { type: 'arrived', id: state.id });
  assert.equal(state.phase, 'arrived');
  assert.equal(state.surveyPending, true);
  state = updateJourney(state, { type: 'clear', id: state.id });
  assert.equal(state.phase, 'idle');
});

test('journey state ignores stale IDs and supports cancellation in planning, consent and hand-off', () => {
  const first = start();
  const second = start(first);
  assert.equal(updateJourney(second, { type: 'planned', id: first.id, choice: choice(), outdoorBuildingId: 'hall', policy: policy() }), second);
  for (const phase of ['planning', 'consent', 'handoff']) {
    let state = start();
    if (phase !== 'planning') state = updateJourney(state, { type: 'planned', id: state.id, choice: choice(), outdoorBuildingId: 'hall',
      policy: policy(), consent: phase === 'consent' ? { preliminary: true, relaxedOutdoor: [] } : undefined });
    if (phase === 'handoff') state = updateJourney(state, { type: 'handoff', id: state.id, indoorRoute: {}, packageRevision: 'r1' });
    const cancelled = updateJourney(state, { type: 'cancel', id: state.id });
    assert.equal(cancelled.phase, 'idle', phase);
    assert.equal(updateJourney(cancelled, { type: 'consent', id: state.id, accepted: true }).phase, 'idle');
    assert.equal(updateJourney(cancelled, { type: 'indoor-started', id: state.id }).phase, 'idle');
  }
});

test('a failed hand-off is recoverable, and a replacement entrance is announced once', () => {
  let state = updateJourney(start(), { type: 'planned', id: 1, choice: choice(), outdoorBuildingId: 'hall', policy: policy() });
  state = updateJourney(state, { type: 'handoff', id: state.id, indoorRoute: {}, packageRevision: 'r1' });
  state = updateJourney(state, { type: 'handoff-failed', id: state.id, failure: { message: 'x' } });
  assert.equal(state.phase, 'outdoor');
  assert.equal(state.handoffFailure.message, 'x');
  state = updateJourney(state, { type: 'resume-outdoor', id: state.id });
  assert.equal(state.handoffFailure, undefined);
  state = updateJourney(state, { type: 'replan', id: state.id });
  state = updateJourney(state, { type: 'planned', id: state.id, choice: choice('e-west'), outdoorBuildingId: 'hall', policy: state.policy });
  assert.equal(state.entranceChanged, 'West Door');
  assert.equal(updateJourney(state, { type: 'acknowledge-entrance-change', id: state.id }).entranceChanged, undefined);
});

test('proximity only suggests nearness; GPS accuracy is reported; settings changes are detected, never applied', () => {
  const door = { latitude: 42, longitude: -71 };
  assert.equal(entranceProximity(null, door).proximity, 'unknown');
  assert.equal(entranceProximity({ latitude: 42.00005, longitude: -71, accuracy: 5 }, door).proximity, 'maybe-near');
  assert.equal(entranceProximity({ latitude: 42.001, longitude: -71, accuracy: 5 }, door).proximity, 'far');
  assert.equal(entranceProximity({ latitude: 42.001, longitude: -71, accuracy: 80 }, door).poorAccuracy, true);
  assert.equal(samePolicy(policy(), policy()), true);
  assert.equal(samePolicy(policy(), policy(true)), false);
});

test('hand-off validation needs the package and an indoor route; a changed revision is reported', () => {
  let state = updateJourney(start(), { type: 'planned', id: 1, choice: choice(), outdoorBuildingId: 'hall', policy: { ...policy(),
    indoor: { ...policy().indoor, allowUnverified: true } } });
  assert.equal(prepareHandoff(state, undefined, fakeIndoor()).status, 'failed');
  assert.equal(prepareHandoff(state, pkg, () => ({ status: 'disconnected' })).status, 'failed');
  const ready = prepareHandoff(state, { ...pkg, revision: 'r2' }, fakeIndoor());
  assert.equal(ready.status, 'ready');
  assert.equal(ready.revisionChanged, true);
});

test('the final outdoor step names the entrance only for a journey', () => {
  const directions = compile('utils/navigation-directions.ts', {});
  assert.equal(directions.formatDirectionInstruction({ instruction: 'Arrive at destination', pointIndex: 1 }, 'natural'), 'Arrive at destination');
  assert.equal(directions.formatDirectionInstruction({ instruction: 'Arrive at destination', pointIndex: 1, arrivalLabel: 'the East Door' }, 'degrees'),
    'Arrive at the East Door');
});

// ---- Shared hook ---------------------------------------------------------------------------------------------------
function compile(relative, dependencies, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../src', relative), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } });
  const exports = {};
  vm.runInNewContext(outputText, { exports, require(name) { if (!(name in dependencies)) throw Error(`Unexpected import ${name}`); return dependencies[name]; },
    console, Promise, Math, JSON, Object, Array, Number, String, Error, Set, Map, Symbol, ...globals });
  return exports;
}

// A tiny hook renderer: state lives in the external store; effects run after render; store changes re-render.
function hookRuntime() {
  let rendering;
  const dirty = new Set();
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((value, index) => !Object.is(value, b[index]));
  const slot = (init) => { const s = rendering.slots[rendering.index] ??= init(); rendering.index++; return s; };
  const react = {
    useRef: (value) => slot(() => ({ current: value })),
    useState: (initial) => { const instance = rendering;
      const s = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      s.set ??= (next) => { const value = typeof next === 'function' ? next(s.value) : next;
        if (!Object.is(value, s.value)) { s.value = value; dirty.add(instance); } };
      return [s.value, s.set]; },
    useMemo: (factory, deps) => { const s = slot(() => ({})); if (changed(s.deps, deps)) { s.value = factory(); s.deps = deps; } return s.value; },
    useCallback: (fn, deps) => { const s = slot(() => ({})); if (changed(s.deps, deps)) { s.value = fn; s.deps = deps; } return s.value; },
    useEffect: (effect, deps) => { const s = slot(() => ({})); if (deps === undefined || changed(s.deps, deps)) { s.deps = deps;
      rendering.effects.push(() => { s.cleanup?.(); s.cleanup = effect(); }); } },
    useSyncExternalStore: (subscribe, get) => { const instance = rendering; const s = slot(() => ({}));
      if (!s.unsubscribe) s.unsubscribe = subscribe(() => dirty.add(instance)); return get(); },
  };
  const mount = (hook, props) => {
    const instance = { slots: [], index: 0, effects: [], props, result: undefined };
    instance.render = () => { rendering = instance; instance.index = 0; instance.effects = []; instance.result = hook(instance.props);
      rendering = undefined; for (const effect of instance.effects) effect(); };
    dirty.add(instance);
    return instance;
  };
  const flush = () => { for (let i = 0; dirty.size && i < 100; i++) { const [next] = dirty; dirty.delete(next); next.render(); } };
  const update = (instance, props) => { Object.assign(instance.props, props); dirty.add(instance); flush(); };
  return { react, mount, flush, update };
}

// Doorway geometry for entrance detection: each entrance node with a hallway neighbour about 4 m inside.
const RAD = Math.PI / 180;
const EARTH = 6_371_008.8;
const doors = { 'n-east': [42.0, -70.999, -1, 0], 'n-west': [42.0, -71.001, 1, 0], 'n-lot': [42.001, -71.0, 0, -1] };
const detectionPkg = { ...pkg,
  nodes: Object.entries(doors).flatMap(([id, [lat, lng, ix, iy]]) => [{ id, floor: '1', lat, lng },
    { id: `h-${id}`, floor: '1', lat: lat + iy * 4 / (RAD * EARTH), lng: lng + ix * 4 / (RAD * EARTH * Math.cos(lat * RAD)) }]),
  edges: Object.keys(doors).map((id) => ({ id: `e-${id}`, from: id, to: `h-${id}`, ...(id === 'n-lot' ? { destinationRooms: ['r999'] } : {}) })),
};
// A reading `inside` metres beyond a doorway (negative = outside), measured along its inward direction.
const at = (node, inside, across = 0) => { const [lat, lng, ix, iy] = doors[node];
  const x = ix * inside - iy * across; const y = iy * inside + ix * across;
  return { latitude: lat + y / (RAD * EARTH), longitude: lng + x / (RAD * EARTH * Math.cos(lat * RAD)) }; };
const detectionModule = loadIndoor('entrance-detection');

function harness({ avoidStairs = false, reader = true, automatic = false, pedometer = { available: true, granted: true } } = {}) {
  journeyStore.reset();
  const runtime = hookRuntime();
  const timers = [];
  const pushes = [];
  const launches = [];
  const announcements = [];
  const settings = { avoidStairs, avoidIndoorRoutes: false, avoidInaccessibleCrosswalks: false, navigationMode: 'standard',
    deviceAccessibility: { screenReaderEnabled: true, detectionStatus: { screenReaderEnabled: 'available' } } };
  const deferred = [];
  const routing = { routeBetween: (origin, destination) => new Promise((resolve, reject) => deferred.push({ destination, resolve, reject })),
    getRelaxedRoutingPreferences: relaxations };
  const router = { push: (href) => { if (router.fail) throw Error('navigation failed'); pushes.push(href); }, fail: false };
  const indoor = fakeIndoor();
  let indoorAvailable = true;
  let entranceCallbacks;
  // Entrance detection: a controllable clock, raw readings, pedometer, app state and share sheet.
  const clock = { now: 5_000_000 };
  const FakeDate = { now: () => clock.now };
  const intervals = [];
  const rawListeners = new Set();
  const appState = new Set();
  const shares = [];
  const ped = { ...pedometer, cb: null, requests: 0 };
  const nativeApp = { currentState: 'active',
    addEventListener: (type, cb) => { appState.add(cb); return { remove: () => appState.delete(cb) }; } };
  const automation = compile('indoor/automation-session.ts', {
    './indoor-automation': loadIndoor('indoor-automation'),
  }, { __DEV__: true, performance: { now: () => clock.now } });
  const sensors = { Pedometer: {
    isAvailableAsync: async () => ped.available, getPermissionsAsync: async () => ({ granted: ped.granted, canAskAgain: true }),
    requestPermissionsAsync: async () => { ped.requests++; return { granted: ped.granted, canAskAgain: false }; },
    watchStepCount: (cb) => { ped.watches = (ped.watches ?? 0) + 1; ped.cb = cb; return { remove: () => { ped.cb = null; } }; } } };
  // The real shared step session on the mocked pedometer. Its close timer is held, not run, unless a test runs it.
  const stepTimers = [];
  const stepSession = compile('indoor/step-session.ts', { 'expo-sensors': sensors, 'react-native': { AppState: nativeApp } }, { performance: { now: () => clock.now },
    setTimeout: (fn, ms) => { const timer = { fn, ms }; stepTimers.push(timer); return timer; },
    clearTimeout: (timer) => { const index = stepTimers.indexOf(timer); if (index >= 0) stepTimers.splice(index, 1); } });
  const detectionHook = compile('hooks/use-entrance-detection.ts', {
    'expo-sensors': sensors,
    '../indoor/step-session': stepSession,
    '../indoor/outdoor-calibration': loadIndoor('outdoor-calibration'),
    react: runtime.react,
    'react-native': { AppState: nativeApp,
      Share: { share: async (content) => { shares.push(content); } } },
    '../indoor/combined-journey': journeys, '../indoor/entrance-detection': detectionModule,
    '../indoor/automation-session': automation,
    '../indoor/private-data': { loadPrivateIndoorData: () => ({ packages: [detectionPkg], floorPlanImages: {} }) },
    '../indoor/raw-location': { ...loadIndoor('raw-location'), subscribeRawFixes: (listener) => { rawListeners.add(listener); return () => rawListeners.delete(listener); } },
  }, { __DEV__: true, Date: FakeDate, setInterval: (fn) => { const entry = { fn, live: true }; intervals.push(entry); return entry; },
    clearInterval: (entry) => { if (entry) entry.live = false; } });
  detectionHook.automaticEntry.set(automatic);
  const hookModule = compile('hooks/use-combined-journey.ts', {
    './use-entrance-detection': { ...detectionHook, useEntranceDetection(options) {
      entranceCallbacks = options;
      return detectionHook.useEntranceDetection(options);
    } },
    '../indoor/automation-session': automation,
    'expo-router': { router }, react: runtime.react,
    'react-native': { AccessibilityInfo: { announceForAccessibility: (text) => announcements.push(text) } },
    '../context/settings-context': { useSettings: () => settings },
    '../indoor/combined-journey': journeys, '../indoor/entrance-selection': selection,
    '../indoor/indoor-launch': { prepareIndoorLaunch: (launch) => { launches.push(launch); return true; } },
    '../indoor/indoor-routing': { DEFAULT_ELEVATOR_WAIT_SECONDS: 30,
      routeIndoors: (...args) => indoorAvailable ? indoor(...args) : { status: 'disconnected' } },
    '../indoor/private-data': { loadPrivateIndoorData: () => ({ packages: [detectionPkg], floorPlanImages: {} }), outdoorBuildings: [] },
    '../utils/routing': routing,
  }, { __DEV__: true, setTimeout: (fn, ms) => timers.push({ fn, ms }) });
  settings.deviceAccessibility.screenReaderEnabled = reader;
  // One second passes: the detector's interval ticks, then an optional raw reading arrives.
  const second = (position, accuracy = 5) => {
    clock.now += 1000;
    for (const entry of [...intervals]) if (entry.live) entry.fn();
    if (position) for (const listener of [...rawListeners]) listener({ ...position, accuracy, timestamp: clock.now, receivedAt: clock.now });
    runtime.flush();
  };
  const raw = (position, accuracy = 5, timestamp = clock.now) => {
    for (const listener of [...rawListeners]) listener({ ...position, accuracy, timestamp, receivedAt: clock.now });
    runtime.flush();
  };
  // Walk at 1.2 m/s from `from` to `to` metres relative to a doorway's inside direction.
  const walkThrough = (node, from = -25, to = 8, stepsPerSecond = 0) => {
    let walked = 0;
    for (let inside = from; inside <= to; inside += 1.2) {
      if (stepsPerSecond && ped.cb) { walked += stepsPerSecond; ped.cb({ steps: walked }); }
      second(at(node, inside));
    }
  };
  const app = (status) => { nativeApp.currentState = status; for (const cb of [...appState]) cb(status); runtime.flush(); };
  const detection = { clock, second, raw, walkThrough, app, ped, shares, rawListeners, module: detectionHook, automation, stepSession, stepTimers };
  const buildings = [{ id: 'hall', name: 'Hall', entrances: outdoorEntrances }];
  const screen = (mode, focused) => {
    const nav = { coordinates: { latitude: 42.0005, longitude: -71.0, accuracy: 5 }, activeTargetKey: null, calls: [], cancels: 0,
      spoken: [], speechCancels: 0 };
    nav.handleDestinationChange = (buildingId, target) => { nav.calls.push({ buildingId, target }); nav.activeTargetKey = target?.key ?? null; };
    nav.handleCancelRoute = () => { nav.cancels++; nav.activeTargetKey = null; };
    nav.navigationSpeech = { cancel: () => nav.speechCancels++, request: (text) => { nav.spoken.push(text); return true; } };
    const instance = runtime.mount((props) => hookModule.useCombinedJourney({ ...props.nav }, buildings, props.mode, props.focused),
      { nav, mode, focused });
    runtime.flush();
    return { nav, instance, get: () => instance.result, set: (props) => runtime.update(instance, props),
      refresh: () => runtime.update(instance, { nav }) };
  };
  const resolveOutdoor = async () => {
    while (deferred.length) { const call = deferred.shift(); call.resolve({ duration: outdoorSeconds[call.destination.label], distance: 1 }); }
    await new Promise((resolve) => setImmediate(resolve));
    runtime.flush();
  };
  const result = { roomResult: { destination: room, room: { number: '101' }, buildingName: 'Hall', floorLabel: 'Floor 1', mapping: 'preliminary' } };
  return { runtime, screen, resolveOutdoor, deferred, pushes, launches, timers, router, settings, announcements, hookModule, detection,
    setIndoorAvailable: value => { indoorAvailable = value; }, entranceCallbacks: () => entranceCallbacks, ...result };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const plain = (value) => JSON.parse(JSON.stringify(value));

test('selecting a room plans directly, asks consent before guidance, then routes outdoors to the chosen entrance', async () => {
  const h = harness();
  const s = h.screen('standard', true);
  assert.equal(s.get().startRoom(h.roomResult), true);
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'planning');
  await h.resolveOutdoor(); // strict attempt (refused indoors) then preview attempt
  await h.resolveOutdoor();
  assert.equal(journeyStore.get().phase, 'consent');
  assert.equal(s.nav.calls.length, 0, 'no guidance before consent');
  s.get().answerConsent(true);
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'outdoor');
  const call = s.nav.calls.at(-1);
  assert.equal(call.buildingId, 'hall');
  assert.equal(call.target.entranceName, 'East Door');
  assert.equal(call.target.label, 'Room 101');
  assert.deepEqual(plain(call.target.preferences), policy().outdoor);
  assert.equal(s.get().destinationLabel, 'Room 101');
  s.refresh();
  assert.equal(s.nav.calls.length, 1, 'rendering again does not restart guidance');
});

test('rapid room reselection discards the earlier evaluation', async () => {
  const h = harness();
  const s = h.screen('standard', true);
  s.get().startRoom(h.roomResult);
  h.runtime.flush();
  const firstCalls = h.deferred.splice(0);
  s.get().startRoom({ ...h.roomResult, room: { number: '102' } });
  h.runtime.flush();
  for (const call of firstCalls) call.resolve({ duration: 1, distance: 1 });
  await tick();
  assert.equal(journeyStore.get().phase, 'planning', 'the first room\'s late results are ignored');
  assert.equal(journeyStore.get().labels.room, 'Room 102');
  await h.resolveOutdoor(); await h.resolveOutdoor();
  assert.equal(journeyStore.get().phase, 'consent');
  assert.equal(journeyStore.get().labels.room, 'Room 102');
});

test('cancelling during planning or consent ends the journey and late results do nothing', async () => {
  const h = harness();
  const s = h.screen('standard', true);
  s.get().startRoom(h.roomResult);
  h.runtime.flush();
  s.get().cancel();
  await h.resolveOutdoor();
  assert.equal(journeyStore.get().phase, 'idle');
  s.get().startRoom(h.roomResult);
  h.runtime.flush();
  await h.resolveOutdoor(); await h.resolveOutdoor();
  assert.equal(journeyStore.get().phase, 'consent');
  s.get().answerConsent(false);
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'idle');
  assert.equal(s.nav.calls.length, 0);
});

async function toOutdoor(h, s) {
  s.get().startRoom(h.roomResult);
  h.runtime.flush();
  await h.resolveOutdoor(); await h.resolveOutdoor();
  s.get().answerConsent(true);
  h.runtime.flush();
}

function journeyPanelHarness(h, screen, { bounded = false, expanded = false, diagnosticsOpen = false, fontScale = 1 } = {}) {
  const element = (type, props) => ({ type, props });
  const slots = [diagnosticsOpen, expanded ? screen.get().journey.id : undefined];
  let nextSlot = 0;
  const Panel = compile('components/journey-panel.tsx', {
    react: { useEffect() {}, useRef: current => ({ current }), useSyncExternalStore: (_, read) => read(),
      useState() { const slot = nextSlot++; return [slots[slot], value => { slots[slot] = value; }]; } },
    'react/jsx-runtime': { jsx: element, jsxs: element, Fragment: 'fragment' },
    'react-native': { StyleSheet: { create: styles => styles }, useWindowDimensions: () => ({ height: 850, fontScale }),
      View: 'view', Text: 'text', Pressable: 'pressable', ScrollView: 'scroll', Keyboard: { dismiss() {} } },
    '@expo/vector-icons/MaterialCommunityIcons': { default: 'icon' },
    '../context/settings-context': { useSettings: () => ({ fontSize: 1 }) },
    '../hooks/use-accessibility-preferences': { useAccessibilityPreferences: () => ({}) },
    '../hooks/use-app-theme': { useAppTheme: () => ({ preset: 'default' }) },
    '../hooks/use-entrance-detection': h.detection.module,
    '../indoor/automation-session': h.detection.automation,
    '../indoor/private-data': { loadPrivateIndoorData: () => ({}) },
    '../theme/color-vision-palettes': { COLOR_VISION_PALETTES: { default: {} } },
    './automatic-navigation-control': { default: 'automation-controls' },
  }, { __DEV__: true }).default;
  return () => {
    nextSlot = 0;
    return Panel({ journey: screen.get(), hasLocation: !!screen.nav.coordinates, bounded });
  };
}

function renderJourneyPanel(h, screen, options) {
  return journeyPanelHarness(h, screen, options)();
}

function* panelElements(node, includeHidden = false) {
  if (Array.isArray(node)) {
    for (const child of node) yield* panelElements(child, includeHidden);
  } else if (node?.props) {
    if (!includeHidden && node.props.style?.display === 'none') return;
    yield node;
    yield* panelElements(node.props.children, includeHidden);
  }
}

function pressJourneyButton(panel, label) {
  const button = [...panelElements(panel)].find(node => node.type === 'pressable' && node.props.accessibilityLabel === label);
  assert.ok(button, `Missing rendered button: ${label}`);
  button.props.onPress({ nativeEvent: { target: 42, pageX: 100, pageY: 600, timestamp: 500 }, preventDefault() {} });
}

for (const mode of ['standard', 'accessibility']) {
  for (const automatic of [false, true]) {
    for (const recording of [false, true]) {
      test(`rendered manual entry press works in ${mode}, automation ${automatic}, recording ${recording}`, async () => {
        const h = harness({ reader: false, pedometer: { available: true, granted: false } });
        const s = h.screen(mode, true);
        if (automatic) h.detection.automation.automationSession.set(true);
        if (recording) h.detection.automation.automationTrace.start();
        await toOutdoor(h, s);
        await tick(); h.runtime.flush();
        const before = journeyStore.get();
        assert.equal(s.get().rawLocation, false);
        assert.equal(s.get().detection.pedometer, 'denied');
        assert.equal(s.get().detection.prompt, undefined);
        const panel = renderJourneyPanel(h, s, { bounded: true, diagnosticsOpen: recording, fontScale: 2 });
        pressJourneyButton(panel, "I'm inside the building");
        pressJourneyButton(panel, "I'm inside the building");
        h.runtime.flush();
        const after = journeyStore.get();
        assert.equal(after.phase, 'handoff');
        assert.equal(after.id, before.id);
        assert.equal(after.destination, before.destination);
        assert.equal(after.policy, before.policy);
        assert.equal(after.inferredEntry, undefined);
        assert.deepEqual(h.pushes, ['/indoor-guidance']);
        const events = h.detection.automation.automationTrace.payload().events.filter(event => event.channel === 'handoff-outcome');
        assert.equal(events.filter(event => event.data.phase === 'accepted').length, Number(recording));
        assert.ok(events.every(event => event.data.source === 'manual'));
      });
    }
  }
}

test('rendered Start now confirms manually during the automatic countdown', async () => {
  const { h, s, d } = await detecting({ reader: false, automatic: true });
  d.automation.automationTrace.start();
  d.walkThrough('n-east', -25, 8, 2);
  assert.equal(s.get().detection.prompt.kind, 'countdown');
  const prompt = renderJourneyPanel(h, s);
  // The user pressed Start now, but crossing evidence was withdrawn before the press was handled.
  d.second(at('n-east', -10), 4);
  assert.equal(s.get().detection.prompt, undefined);
  pressJourneyButton(prompt, 'Start now');
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'handoff');
  assert.equal(journeyStore.get().inferredEntry, undefined);
  assert.deepEqual(h.pushes, ['/indoor-guidance']);
});

test('a rendered entry button cannot confirm a newer journey on the same screen', async () => {
  const h = harness();
  const s = h.screen('standard', true);
  await toOutdoor(h, s);
  const oldPanel = renderJourneyPanel(h, s);
  const oldId = journeyStore.get().id;
  s.get().cancel();
  await toOutdoor(h, s);
  assert.notEqual(journeyStore.get().id, oldId);
  pressJourneyButton(oldPanel, "I'm inside the building");
  assert.equal(journeyStore.get().phase, 'outdoor');
  pressJourneyButton(renderJourneyPanel(h, s), "I'm inside the building");
  assert.equal(journeyStore.get().phase, 'handoff');
  assert.deepEqual(h.pushes, ['/indoor-guidance']);
});

test('rendered manual entry stays available with VoiceOver and automatic entry enabled', async () => {
  const { h, s, d } = await detecting({ reader: true, automatic: true });
  d.walkThrough('n-east', -25, 8, 2);
  assert.equal(s.get().detection.prompt.kind, 'confirm');
  pressJourneyButton(renderJourneyPanel(h, s), "I'm inside the building");
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'handoff');
  assert.equal(journeyStore.get().inferredEntry, undefined);
});

test('rendered Try again recovers from route validation, a screen-open failure and a handoff timeout', async () => {
  const h = harness();
  const s = h.screen('standard', true);
  await toOutdoor(h, s);
  const before = journeyStore.get();
  const cancels = s.nav.cancels;
  h.setIndoorAvailable(false);
  pressJourneyButton(renderJourneyPanel(h, s), "I'm inside the building");
  h.runtime.flush();
  assert.match(journeyStore.get().handoffFailure.message, /no longer|not available/);
  assert.equal(s.nav.cancels, cancels);
  h.setIndoorAvailable(true);
  h.router.fail = true;
  pressJourneyButton(renderJourneyPanel(h, s, { bounded: true }), 'Try again');
  h.runtime.flush();
  assert.match(journeyStore.get().handoffFailure.message, /could not be opened/);
  h.router.fail = false;
  pressJourneyButton(renderJourneyPanel(h, s), 'Try again');
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'handoff');
  h.timers.at(-1).fn();
  h.runtime.flush();
  assert.match(journeyStore.get().handoffFailure.message, /did not start/);
  pressJourneyButton(renderJourneyPanel(h, s), 'Try again');
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'handoff');
  assert.equal(journeyStore.get().destination, before.destination);
  assert.equal(journeyStore.get().policy, before.policy);
});

test('stale automatic evidence is logged and an old screen cannot confirm after ownership changes', async () => {
  const h = harness();
  const standard = h.screen('standard', true);
  h.detection.automation.automationTrace.start();
  await toOutdoor(h, standard);
  const stalePanel = renderJourneyPanel(h, standard);
  h.entranceCallbacks().confirmAutomaticEntry({ key: 'stale:entrance' });
  assert.ok(h.detection.automation.automationTrace.payload().events.some(event =>
    event.channel === 'handoff-outcome' && event.data.phase === 'rejected' && event.data.reason === 'stale-entrance-evidence'));
  standard.set({ focused: false });
  const accessible = h.screen('accessibility', true);
  pressJourneyButton(stalePanel, "I'm inside the building");
  assert.equal(journeyStore.get().phase, 'outdoor');
  pressJourneyButton(renderJourneyPanel(h, accessible), "I'm inside the building");
  assert.equal(journeyStore.get().phase, 'handoff');
});

test('the bounded journey panel reserves the map controls and puts manual entry before diagnostics at large text', async () => {
  const { combinedPlannerMaxHeight } = loadIndoor('journey-panel-layout');
  assert.equal(combinedPlannerMaxHeight(850, 420, 0, 65, 112), 241);
  assert.equal(combinedPlannerMaxHeight(850, 420, 200, 65, 112), 41);
  assert.equal(combinedPlannerMaxHeight(850, 420, 0, 65, 112, 490), 183);
  const h = harness();
  const s = h.screen('accessibility', true);
  await toOutdoor(h, s);
  const panel = renderJourneyPanel(h, s, { bounded: true, expanded: true, diagnosticsOpen: true, fontScale: 2 });
  assert.equal(panel.type, 'scroll');
  assert.equal(panel.props.style.flexShrink, 1);
  assert.equal(panel.props.nestedScrollEnabled, true);
  const nodes = [...panelElements(panel)];
  const entry = nodes.findIndex(node => node.props.accessibilityLabel === "I'm inside the building");
  const diagnostics = nodes.findIndex(node => node.props.accessibilityLabel === 'Hide entry detection details');
  assert.ok(entry > 0 && entry < diagnostics, JSON.stringify(nodes.map(node => [node.type, node.props.accessibilityLabel])));
});

test('both journey panels start compact and can record a checkpoint without disrupting the journey', async () => {
  for (const mode of ['standard', 'accessibility']) {
    const h = harness();
    const s = h.screen(mode, true);
    await toOutdoor(h, s);
    const { automationTrace, automationSession } = h.detection.automation;
    automationTrace.configure({ scenario: { id: 'test', label: 'Hallway',
      checkpoints: [{ id: 'one', label: 'First door' }, { id: 'two', label: 'Second door' }] } });
    automationTrace.start();
    automationSession.set(true);
    h.runtime.flush();
    const render = journeyPanelHarness(h, s, { bounded: true, diagnosticsOpen: true, fontScale: 2 });
    const header = tree => [...panelElements(tree)].find(node => node.props.accessibilityState?.expanded !== undefined);
    const hasAction = (tree, label) => [...panelElements(tree)].some(node => node.props.accessibilityLabel === label);
    const before = journeyStore.get();
    const rawListeners = h.detection.rawListeners.size;
    let tree = render();
    assert.equal(header(tree).props.accessibilityState.expanded, false);
    assert.match(header(tree).props.accessibilityLabel, /Room 101, Floor 1.*East Door.*Recording/);
    assert.equal(hasAction(tree, "I'm inside the building"), true);
    assert.equal(hasAction(tree, 'Cancel journey'), false);
    assert.equal(hasAction(tree, 'Hide entry detection details'), false);
    pressJourneyButton(tree, 'Mark next checkpoint, First door');
    assert.equal(automationTrace.get().next, 1);
    header(tree).props.onPress({ nativeEvent: { target: 42 } });
    tree = render();
    assert.equal(header(tree).props.accessibilityState.expanded, true);
    assert.equal(hasAction(tree, 'Cancel journey'), true);
    assert.equal(hasAction(tree, 'Hide entry detection details'), true);
    header(tree).props.onPress({ nativeEvent: { target: 42 } });
    tree = render();
    assert.equal(header(tree).props.accessibilityState.expanded, false);
    assert.equal(hasAction(tree, 'Mark next checkpoint, Second door'), true);
    assert.equal(automationTrace.get().recording, true);
    assert.equal(automationSession.get(), true);
    assert.equal(h.detection.rawListeners.size, rawListeners);
    assert.equal(journeyStore.get(), before);
  }
});

test('a collapsed journey keeps countdown and recovery actions outside the hidden details', async () => {
  const { h, s, d } = await detecting({ reader: false, automatic: true });
  d.walkThrough('n-east', -25, 8, 2);
  const render = journeyPanelHarness(h, s, { bounded: true });
  const labels = () => [...panelElements(render())].map(node => node.props.accessibilityLabel);
  assert.ok(labels().includes('Start now') && labels().includes('Not yet'));
  h.router.fail = true;
  pressJourneyButton(render(), 'Start now');
  h.runtime.flush();
  assert.ok(labels().includes('Try again') && labels().includes('Resume outdoor directions'));
});

test('only the focused owning screen plans and drives; a mode change continues with the accepted policy', async () => {
  const h = harness({ avoidStairs: false });
  const standard = h.screen('standard', true);
  const accessible = h.screen('accessibility', false);
  await toOutdoor(h, standard);
  assert.equal(standard.nav.calls.length, 1);
  assert.equal(accessible.nav.calls.length, 0, 'the unfocused screen never acts');
  const accepted = journeyStore.get().policy;
  // Mode change: the old screen loses focus, the new one gains it; settings change meanwhile.
  h.settings.avoidStairs = true;
  standard.set({ focused: false });
  accessible.set({ focused: true });
  h.runtime.flush();
  assert.equal(journeyStore.get().owner !== undefined && accessible.get().owns, true);
  const resumed = accessible.nav.calls.at(-1);
  assert.equal(resumed.target.key, standard.nav.calls[0].target.key);
  assert.deepEqual(plain(resumed.target.preferences), plain(accepted.outdoor), 'the accepted policy is not weakened or replaced');
  assert.equal(accessible.get().policyChanged, true, 'the settings change is reported, not applied');
  accessible.get().keepPolicy();
  h.runtime.flush();
  assert.equal(accessible.get().policyChanged, false);
});

test('entry confirmation is manual, once only, validated first, and ends outdoor guidance quietly', async () => {
  const h = harness();
  const s = h.screen('standard', true);
  await toOutdoor(h, s);
  await tick(); h.runtime.flush();
  // The filtered navigation position is not used for hints; the raw reading is.
  s.nav.coordinates = { latitude: 42.0, longitude: -70.999, accuracy: 2 };
  s.refresh();
  assert.equal(s.get().proximity.proximity, 'unknown');
  h.detection.raw(at('n-east', -1));
  assert.equal(s.get().proximity.proximity, 'maybe-near');
  assert.equal(journeyStore.get().phase, 'outdoor', 'GPS never moves the journey indoors');
  s.get().confirmEntry();
  s.get().confirmEntry();
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'handoff');
  assert.deepEqual(h.pushes, ['/indoor-guidance'], 'one hand-off');
  assert.equal(s.nav.speechCancels, 1);
  assert.ok(s.nav.cancels >= 1, 'outdoor guidance and background guidance end');
  // The indoor screen did not start in time: the journey returns to a recoverable state at the entrance.
  h.timers.at(-1).fn();
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'outdoor');
  assert.ok(journeyStore.get().handoffFailure);
  const before = s.nav.calls.length;
  s.get().resumeOutdoor();
  h.runtime.flush();
  assert.equal(s.nav.calls.length, before + 1, 'outdoor directions can resume to the same entrance');
});

test('hand-off keeps one native step session for the indoor screen without resetting the counter', async () => {
  const h = harness();
  const s = h.screen('standard', true);
  await toOutdoor(h, s);
  await tick(); h.runtime.flush();
  const { stepSession, ped, stepTimers } = h.detection;
  assert.equal(stepSession.stepSessionInfo().listeners, 1, 'entrance detection listens during the outdoor leg');
  h.detection.walkThrough('n-east', -25, -12, 2);
  const outdoorTotal = stepSession.stepSessionInfo().last.total;
  assert.ok(outdoorTotal > 0);
  s.get().confirmEntry();
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'handoff');
  // Entrance detection has left; the native session stays open for the hand-off grace period.
  assert.equal(stepSession.stepSessionInfo().listeners, 0);
  assert.equal(stepSession.stepSessionInfo().closing, true);
  assert.ok(ped.cb, 'the native counter was not removed at the hand-off');
  const indoor = [];
  const join = stepSession.joinStepSession(update => indoor.push(update.total));
  assert.equal(join.joined.total, outdoorTotal, 'the indoor screen continues from the last outdoor total');
  assert.equal(ped.watches, 1, 'one native subscription across the hand-off');
  ped.cb({ steps: outdoorTotal + 3 });
  assert.deepEqual(indoor, [outdoorTotal + 3], 'steps during the transition are delivered once, to the indoor listener');
  join.leave('exit');
  for (const timer of stepTimers.splice(0)) timer.fn();
  assert.equal(ped.cb, null, 'the session closes after the grace period');
});

test('cancelling a journey closes the shared step session after the grace period, and a new start is fresh', async () => {
  const h = harness();
  const s = h.screen('standard', true);
  await toOutdoor(h, s);
  await tick(); h.runtime.flush();
  const { stepSession, ped, stepTimers } = h.detection;
  h.detection.walkThrough('n-east', -25, -15, 2);
  journeyStore.dispatch({ type: 'cancel', id: journeyStore.get().id });
  h.runtime.flush();
  assert.equal(stepSession.stepSessionInfo().listeners, 0);
  for (const timer of stepTimers.splice(0)) timer.fn();
  assert.equal(ped.cb, null);
  const fresh = stepSession.joinStepSession(() => {});
  assert.equal(fresh.joined, undefined, 'indoor-only navigation after a closed session starts fresh');
  fresh.leave('test');
});

test('a failed screen navigation and a missing location are handled without guessing', async () => {
  const h = harness();
  const s = h.screen('standard', true);
  s.nav.coordinates = null;
  s.refresh();
  s.get().startRoom(h.roomResult);
  h.runtime.flush();
  assert.equal(h.deferred.length, 0, 'no planning without a location');
  assert.equal(s.get().proximity.proximity, 'unknown');
  s.nav.coordinates = { latitude: 42.0005, longitude: -71.0, accuracy: 80 };
  s.refresh();
  await h.resolveOutdoor(); await h.resolveOutdoor();
  s.get().answerConsent(true);
  h.runtime.flush();
  await tick(); h.runtime.flush();
  assert.equal(s.get().rawLocation, false, 'no raw reading yet: the panel says the location is unavailable');
  h.detection.raw({ latitude: 42.0005, longitude: -71.0 }, 80);
  assert.equal(s.get().proximity.poorAccuracy, true, 'raw accuracy, not the filtered 2 m clamp');
  h.router.fail = true;
  s.get().confirmEntry();
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'outdoor');
  assert.match(journeyStore.get().handoffFailure.message, /could not be opened/);
});

test('backgrounding keeps the outdoor leg and never confirms entry; arrival ends with the survey and no stale guidance', async () => {
  const h = harness();
  const s = h.screen('standard', true);
  await toOutdoor(h, s);
  const calls = s.nav.calls.length;
  s.set({ focused: false });
  s.set({ focused: true });
  assert.equal(journeyStore.get().phase, 'outdoor');
  assert.equal(s.nav.calls.length, calls, 'returning to the app does not restart guidance');
  s.get().confirmEntry();
  h.runtime.flush();
  const id = journeyStore.get().id;
  journeyStore.dispatch({ type: 'indoor-started', id });
  journeyStore.dispatch({ type: 'arrived', id });
  h.runtime.flush();
  assert.equal(s.get().surveyVisible, true);
  s.get().dismissSurvey();
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'idle');
  assert.equal(s.nav.calls.length, calls, 'no outdoor guidance is restored after arrival');
});

test('outdoor-only and manual indoor-only navigation keep their existing paths', async () => {
  const h = harness();
  const s = h.screen('standard', true);
  s.get().onPickerChange('library');
  assert.deepEqual(plain(s.nav.calls), [{ buildingId: 'library' }]);
  assert.equal(journeyStore.get().phase, 'idle');
  await toOutdoor(h, s);
  s.get().onPickerChange('library');
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'idle', 'choosing a building ends the journey first');
  s.get().startRoom(h.roomResult);
  h.runtime.flush();
  s.get().startInside();
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'idle');
  assert.equal(h.launches.length, 1);
  assert.equal(h.launches[0].destination.roomId, 'r101');
  assert.deepEqual(h.pushes, ['/indoor-guidance']);
  assert.equal(s.get().startRoom({ ...h.roomResult, mapping: 'unmapped' }), false, 'unmapped rooms keep the room preview');
});

test('navigation events from a stale outdoor leg are ignored; an unreachable entrance replans; an exit cancels', async () => {
  const h = harness();
  const s = h.screen('standard', true);
  await toOutdoor(h, s);
  const key = s.nav.calls.at(-1).target.key;
  h.hookModule.onJourneyNavigationEvent({ type: 'target-unreachable', key: 'stale:key' });
  assert.equal(journeyStore.get().phase, 'outdoor');
  h.hookModule.onJourneyNavigationEvent({ type: 'target-unreachable', key });
  assert.equal(journeyStore.get().phase, 'planning');
  h.runtime.flush();
  await h.resolveOutdoor();
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'outdoor', 'replanning keeps the accepted policy without asking again');
  h.hookModule.onJourneyNavigationEvent({ type: 'exit-requested', key: s.nav.calls.at(-1).target.key });
  assert.equal(journeyStore.get().phase, 'idle');
});

// ---- Phase 8: entrance detection in the shared hook ------------------------------------------------------------------
async function detecting(options = {}) {
  const h = harness(options);
  const s = h.screen('standard', true);
  await toOutdoor(h, s);
  for (let i = 0; i < 5; i++) await tick();
  h.runtime.flush();
  return { h, s, d: h.detection };
}
const h_flush = (s) => s.refresh();
const spokenMatching = (s, pattern) => s.nav.spoken.filter((text) => pattern.test(text)).length;

test('automatic start disabled (default): detected entry is only suggested, never started', async () => {
  const { h, s, d } = await detecting({ reader: false });
  assert.equal(d.module.automaticEntry.get(), false, 'experimental automatic start is off by default');
  assert.equal(s.get().detection.active, true);
  d.walkThrough('n-east', -25, 8, 2);
  assert.equal(s.get().detection.prompt.kind, 'confirm');
  assert.equal(spokenMatching(s, /may have entered Hall through the East Door/), 1);
  for (let i = 0; i < 10; i++) d.second();
  assert.equal(journeyStore.get().phase, 'outdoor');
  assert.deepEqual(h.pushes, [], 'no hand-off without the user');
  s.get().confirmEntry();
  h.runtime.flush();
  assert.deepEqual(h.pushes, ['/indoor-guidance'], 'manual confirmation stays available');
});

test('automatic start enabled: one announced 5-second countdown, then one validated hand-off', async () => {
  const { h, s, d } = await detecting({ reader: false, automatic: true });
  d.walkThrough('n-east', -25, 8, 2);
  const detection = s.get().detection;
  assert.equal(detection.prompt.kind, 'countdown');
  assert.ok(detection.countdownSeconds <= 5 && detection.countdownSeconds >= 3);
  assert.equal(spokenMatching(s, /start in 5 seconds/), 1);
  const spoken = s.nav.spoken.length;
  for (let i = 0; i < 3; i++) d.second(at('n-east', 9 + i));
  assert.equal(s.nav.spoken.length, spoken, 'no announcement per countdown second or per reading');
  for (let i = 0; i < 4; i++) d.second();
  assert.equal(journeyStore.get().phase, 'handoff');
  assert.deepEqual(h.pushes, ['/indoor-guidance']);
  for (let i = 0; i < 6; i++) d.second();
  assert.deepEqual(h.pushes, ['/indoor-guidance'], 'no duplicate hand-off');
});

test('unified automation can be enabled before selection and hands off once with traceable entrance evidence', async () => {
  const h = harness({ reader: false });
  const { automationSession, automationTrace } = h.detection.automation;
  const standard = h.screen('standard', true);
  assert.equal(standard.get().automationAvailable, true);
  automationTrace.configure({ scenario: { id: 'synthetic-handoff', label: 'Handoff',
    checkpoints: [{ id: 'outside', label: 'Outside' }, { id: 'inside', label: 'Inside' }] } });
  automationTrace.start();
  automationTrace.annotate('checkpoint');
  automationSession.set(true);
  h.runtime.flush();
  assert.equal(standard.get().detection.unified, true);
  await toOutdoor(h, standard);
  for (let i = 0; i < 5; i++) await tick();
  h.runtime.flush();
  h.detection.walkThrough('n-east', -25, 8, 2);
  assert.equal(standard.get().detection.prompt.kind, 'countdown');
  h.detection.ped.cb({ steps: 70 });
  for (let i = 0; i < 6; i++) h.detection.second();
  const state = journeyStore.get();
  assert.equal(state.phase, 'handoff');
  assert.equal(state.inferredEntry.proposal.entranceId, 'e-east');
  assert.ok(state.inferredEntry.stepsSinceReading > 0);
  journeyStore.dispatch({ type: 'indoor-started', id: state.id });
  automationTrace.annotate('checkpoint');
  automationSession.set(false);
  h.runtime.flush();
  assert.equal(journeyStore.get().phase, 'indoor');
  assert.equal(journeyStore.get().indoorRoute, state.indoorRoute);
  automationTrace.stop();
  const trace = plain(automationTrace.payload());
  assert.equal(trace.events.filter(event => event.channel === 'handoff').length, 1);
  assert.deepEqual(trace.field.annotations.map(({ checkpoint }) => checkpoint), ['outside', 'inside']);
  assert.equal(require('./replay-indoor-automation.cjs').replay(trace).decisions, 0);
});

test('turning unified automation off during the countdown restores manual entry without cancelling the route', async () => {
  const { h, s, d } = await detecting({ reader: false });
  d.automation.automationSession.set(true);
  h.runtime.flush();
  d.walkThrough('n-east', -25, 8, 2);
  assert.equal(s.get().detection.prompt.kind, 'countdown');
  const id = journeyStore.get().id;
  d.automation.automationSession.set(false);
  h.runtime.flush();
  assert.equal(s.get().detection.prompt.kind, 'confirm');
  for (let i = 0; i < 6; i++) d.second();
  assert.equal(journeyStore.get().id, id);
  assert.equal(journeyStore.get().phase, 'outdoor');
  assert.equal(h.pushes.length, 0);
});

test('contradictory readings during the countdown cancel it and keep outdoor guidance', async () => {
  const { h, s, d } = await detecting({ reader: false, automatic: true });
  d.walkThrough('n-east', -25, 8, 2);
  assert.equal(s.get().detection.prompt.kind, 'countdown');
  const calls = s.nav.calls.length;
  const cancels = s.nav.cancels;
  d.second(at('n-east', -7), 4);
  assert.equal(s.get().detection.prompt, undefined);
  assert.equal(spokenMatching(s, /Indoor directions not started/), 1);
  for (let i = 0; i < 8; i++) d.second();
  assert.equal(journeyStore.get().phase, 'outdoor');
  assert.deepEqual(h.pushes, []);
  assert.equal(s.nav.calls.length, calls, 'outdoor guidance continues without restarting');
  assert.equal(s.nav.cancels, cancels, 'the outdoor route is not cancelled');
});

test('"Not yet" restores outdoor guidance without restarting it and does not prompt again while still inside', async () => {
  const { h, s, d } = await detecting({ reader: false, automatic: true });
  d.walkThrough('n-east', -25, 8, 2);
  const calls = s.nav.calls.length;
  const cancels = s.nav.cancels;
  const speechCancels = s.nav.speechCancels;
  s.get().detection.notYet();
  h.runtime.flush();
  assert.equal(s.get().detection.prompt, undefined);
  assert.equal(spokenMatching(s, /Continuing outdoor directions/), 1);
  for (let i = 0; i < 10; i++) d.second(at('n-east', 8 + i * 0.5));
  assert.equal(s.get().detection.prompt, undefined, 'suppressed');
  assert.equal(journeyStore.get().phase, 'outdoor');
  assert.equal(s.nav.calls.length, calls);
  assert.equal(s.nav.cancels, cancels);
  assert.equal(s.nav.speechCancels, speechCancels, 'outdoor speech is not cancelled');
  assert.deepEqual(h.pushes, []);
});

test('backgrounding during the countdown cancels it; returning needs fresh readings, not stale ones or saved steps', async () => {
  const { h, s, d } = await detecting({ reader: false, automatic: true });
  d.walkThrough('n-east', -25, 8, 2);
  assert.equal(s.get().detection.prompt.kind, 'countdown');
  d.app('background');
  assert.equal(s.get().detection.prompt, undefined);
  for (let i = 0; i < 30; i++) d.second();
  assert.deepEqual(h.pushes, [], 'never hands off in the background');
  d.app('active');
  await tick(); h.runtime.flush();
  const before = d.clock.now;
  d.raw(at('n-east', 10), 5, before - 20_000);          // recorded while away, delivered late
  d.ped.cb({ steps: 500 });                              // steps taken while away
  d.second(at('n-east', 11));
  d.second(at('n-east', 12));
  for (let i = 0; i < 8; i++) d.second();
  assert.equal(s.get().detection.prompt, undefined);
  assert.deepEqual(h.pushes, []);
  assert.equal(journeyStore.get().phase, 'outdoor');
});

test('losing focus or ownership cancels the countdown; the other screen does not detect', async () => {
  const h = harness({ reader: false, automatic: true });
  const standard = h.screen('standard', true);
  const accessible = h.screen('accessibility', false);
  await toOutdoor(h, standard);
  for (let i = 0; i < 5; i++) await tick();
  h.runtime.flush();
  assert.equal(accessible.get().detection.active, false);
  h.detection.walkThrough('n-east', -25, 8, 2);
  assert.equal(standard.get().detection.prompt.kind, 'countdown');
  standard.set({ focused: false });
  assert.equal(standard.get().detection.prompt, undefined);
  for (let i = 0; i < 8; i++) h.detection.second();
  assert.deepEqual(h.pushes, []);
});

test('VoiceOver: no countdown even when automatic start is enabled; entry is confirmed, and Not yet stays available', async () => {
  const { h, s, d } = await detecting({ reader: true, automatic: true });
  d.walkThrough('n-east', -25, 8, 2);
  assert.equal(s.get().detection.prompt.kind, 'confirm');
  assert.equal(s.get().detection.countdownSeconds, undefined);
  for (let i = 0; i < 20; i++) d.second();
  assert.deepEqual(h.pushes, []);
  assert.equal(spokenMatching(s, /Confirm when you are inside/), 1, 'announced once through the urgent speech queue');
  s.get().detection.notYet();
  h.runtime.flush();
  assert.equal(s.get().detection.prompt, undefined);
});

test('wheelchair movement or no detectable steps: suggestion only; denied motion permission keeps manual navigation', async () => {
  const { h, s, d } = await detecting({ reader: false, automatic: true });
  d.walkThrough('n-east', -25, 8, 0);                    // the pedometer works but counts no steps
  assert.equal(s.get().detection.prompt.kind, 'confirm');
  const denied = await detecting({ reader: false, automatic: true, pedometer: { available: true, granted: false } });
  assert.equal(denied.s.get().detection.pedometer, 'denied');
  assert.equal(denied.d.ped.requests, 1, 'asked once, optionally');
  denied.d.walkThrough('n-east', -25, 8);
  assert.equal(denied.s.get().detection.prompt.kind, 'confirm');
  denied.s.get().confirmEntry();
  denied.h.runtime.flush();
  assert.deepEqual(denied.h.pushes, ['/indoor-guidance']);
  assert.deepEqual(h.pushes, []);
});

test('a different entrance needs explicit confirmation and is planned under the accepted policy', async () => {
  const { h, s, d } = await detecting({ reader: false, automatic: true });
  d.walkThrough('n-west', -25, 8, 2);
  const prompt = s.get().detection.prompt;
  assert.equal(prompt.kind, 'switch', 'never a countdown for another entrance');
  assert.equal(prompt.name, 'West Door');
  for (let i = 0; i < 8; i++) d.second();
  assert.equal(journeyStore.get().entrance.id, 'e-east', 'nothing changes without the user');
  await s.get().detection.useOtherEntrance();
  h.runtime.flush();
  assert.equal(journeyStore.get().entrance.id, 'e-west');
  assert.equal(journeyStore.get().phase, 'handoff');
  assert.deepEqual(h.pushes, ['/indoor-guidance']);
});

test('a destination-only entrance cannot serve an unrelated room: the current journey is kept', async () => {
  const { h, s, d } = await detecting({ reader: false });
  const before = plain(journeyStore.get());
  d.walkThrough('n-lot', -25, 8, 2);
  assert.equal(s.get().detection.prompt.kind, 'switch');
  await s.get().detection.useOtherEntrance();
  h.runtime.flush();
  const after = journeyStore.get();
  assert.equal(after.phase, 'outdoor');
  assert.equal(after.entrance.id, 'e-east');
  assert.deepEqual(plain(after.policy), before.policy, 'restrictions are never relaxed');
  assert.match(s.get().detection.switchMessage, /not available from the Lot Door.*still uses the East Door/);
  assert.deepEqual(h.pushes, []);
  for (let i = 0; i < 5; i++) d.second(at('n-lot', 9 + i));
  assert.equal(s.get().detection.prompt, undefined, 'not offered again immediately');
});

test('trace recording is explicit, in memory, shared only on request, and can be discarded', async () => {
  const { s, d } = await detecting({ reader: false });
  d.walkThrough('n-east', -25, -15);
  assert.equal(s.get().detection.trace.entries.length, 0);
  s.get().detection.startRecording();
  d.walkThrough('n-east', -14, 8, 2);
  s.get().detection.notYet();
  d.raw(at('n-east', 9), 5, d.clock.now - 30_000);
  s.get().detection.stopRecording();
  d.second();
  const trace = s.get().detection.trace;
  assert.equal(trace.recording, false);
  assert.ok(trace.entries.some((entry) => entry.fix && entry.fix.accuracy === 5));
  assert.ok(trace.entries.some((entry) => entry.steps !== undefined));
  assert.ok(trace.entries.some((entry) => entry.action === 'not yet'));
  assert.ok(trace.entries.some((entry) => entry.reading?.accepted === false && entry.reading.reason === 'before-return'),
    'rejection reasons are kept in a recorded trace');
  assert.equal(d.shares.length, 0, 'nothing leaves the device unless shared');
  await s.get().detection.shareTrace();
  assert.equal(JSON.parse(d.shares[0].message).format, 'mapqp-entry-trace-1');
  s.get().detection.discardTrace();
  d.second();
  assert.equal(s.get().detection.trace.entries.length, 0);
});

test('location status: waiting, usable, imprecise, stale and rejected readings are distinguished; rejected ones never give proximity', async () => {
  const { s, d } = await detecting({ reader: false });
  const status = () => s.get().detection;
  assert.equal(status().location, 'waiting');
  assert.equal(status().readings.received, 0);
  d.raw(at('n-east', -1));
  assert.equal(status().location, 'ok');
  assert.equal(status().proximity.proximity, 'maybe-near');
  d.second();
  d.second();
  assert.equal(status().lastReadingAge, 2000, 'the age of the last reading updates every second');
  for (let i = 0; i < 14; i++) d.second();
  assert.equal(status().location, 'stale');
  assert.equal(status().proximity.proximity, 'unknown');
  // A reading at the doorway that was already 15.5 s old when it arrived: counted, reported, never used.
  d.raw(at('n-east', -1), 5, d.clock.now - 15_500);
  assert.equal(status().location, 'rejected');
  assert.equal(status().proximity.proximity, 'unknown');
  assert.deepEqual([status().readings.received, status().readings.accepted, status().readings.rejected], [2, 1, 1]);
  assert.equal(status().readings.lastRejection.reason, 'stale');
  assert.equal(status().lastReadingAge, 0);
  d.raw({ latitude: 42.0005, longitude: -71.0 }, 80);
  assert.equal(status().location, 'poor');
  assert.equal(status().proximity.poorAccuracy, true);
  assert.match(d.module.LOCATION_STATUS_TEXT.waiting, /^Waiting for your location/);
  assert.match(d.module.LOCATION_STATUS_TEXT.stale, /^No recent location update/);
  assert.match(d.module.LOCATION_STATUS_TEXT.rejected, /could not be used/);
  for (const text of Object.values(d.module.LOCATION_STATUS_TEXT)) assert.match(text, /Confirm entry yourself/);
});

test('the automatic-start description follows the switch and screen-reader state', async () => {
  const { s, d } = await detecting({ reader: true });
  const describe = d.module.automaticStartDescription;
  assert.equal(s.get().detection.readerEnabled, true);
  assert.match(describe(false, false), /^Off: detected entry is only suggested/);
  assert.match(describe(false, true), /^Off/);
  assert.match(describe(true, false), /^On \(experimental\).*5-second countdown you can cancel/);
  assert.match(describe(true, true), /^On \(experimental\), but a screen reader is running.*always asked to confirm.*No countdown/);
  assert.doesNotMatch(describe(true, false), /screen reader/);
  s.get().detection.setAutomatic(true);
  h_flush(s);
  assert.equal(s.get().detection.automatic, true);
});

test('outdoor-only navigation: no detection, no listeners and no prompts', async () => {
  const h = harness({ reader: false, automatic: true });
  const s = h.screen('standard', true);
  s.get().onPickerChange('library');
  for (let i = 0; i < 5; i++) await tick();
  h.runtime.flush();
  assert.equal(s.get().detection.active, false);
  assert.equal(h.detection.rawListeners.size, 0);
  assert.equal(h.detection.ped.requests, 0, 'no motion permission request without a journey');
  for (let i = 0; i < 10; i++) h.detection.second(at('n-east', -25 + i * 4));
  assert.equal(s.get().detection.prompt, undefined);
  assert.deepEqual(plain(s.nav.calls), [{ buildingId: 'library' }]);
});

test('private Unity Hall: entrance selection finds a viable nearby entrance and North Boyton serves only 141-143', {
  skip: !fs.existsSync(path.join(__dirname, '../src/data/unity-hall.json')),
}, async () => {
  const unity = require('./load-indoor-modules.cjs').loadIndoor('package-format').decodeIndoorPackage(JSON.parse(fs.readFileSync(path.join(__dirname, '../src/data/unity-hall.json'), 'utf8')));
  const { routeIndoors } = loadIndoor('indoor-routing');
  const buildingsData = require('../src/data/wpi-buildings.json');
  const outdoor = buildingsData.find((building) => building.name === unity.outdoorBuildingName).entrances
    .map((entry) => ({ name: entry.name, latitude: entry.latitude, longitude: entry.longitude, accessibility: entry.accessibility }));
  const endpoint = (number) => { const r = unity.rooms.find((entry) => entry.number === number);
    return { kind: 'room', buildingId: unity.buildingId, roomId: r.id }; };
  // Outdoor time approximated by straight-line walking from a fixed start (the real app uses the campus graph).
  const from = (lat, lng) => async (entrance) => { const meters = journeys.metersBetween({ latitude: lat, longitude: lng }, entrance);
    return { seconds: meters / 1.4, meters }; };
  const plan = (number, start, avoidStairs = false) => selection.planCombinedJourney({ pkg: unity, outdoorEntrances: outdoor,
    destination: endpoint(number), policy: policy(avoidStairs), routeOutdoor: start, routeIndoor: (p, r) => routeIndoors(p, r, buildingsData), relaxations });
  const west = from(42.2738, -71.8072);
  const east = from(42.2736, -71.8052);
  const toFive = await plan('540', west);
  assert.equal(toFive.status, 'ready');
  assert.equal(toFive.choice.entrance.outdoorEntranceName, 'Floor 5 Entrance');
  assert.equal(toFive.consent.preliminary, true, 'Unity Hall mapping is preliminary, so consent is required');
  const fromEast = await plan('100', east);
  assert.equal(fromEast.choice.entrance.outdoorEntranceName, 'Floor 1 Entrance');
  const lot = from(42.2739, -71.8062);
  for (const number of ['540', '235', '100']) {
    const result = await plan(number, lot);
    assert.notEqual(result.choice?.entrance.outdoorEntranceName, 'North Boyton Lot Entrance', number);
  }
  const avoid = await plan('540', west, true);
  assert.equal(avoid.status, 'ready');
  assert.ok(avoid.choice.indoorRoute.legs.every((leg) => leg.kind !== 'transition' || leg.connectorKind === 'elevator'));
});
