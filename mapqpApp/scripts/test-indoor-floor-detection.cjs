const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { replayFloorTrace } = require('./replay-indoor-floor-detection.cjs');
const { FLOOR_DETECTION, initialFloorState, updateFloorDetection, floorTraceEntry, validPressureProfile, pressureProfileForPackage } =
  loadIndoor('indoor-floor-detection');
const { visibleIndoorFloor, rememberDisplayedPressureFloor } = loadIndoor('visible-indoor-floor');

const profile = {
  format: 'mapqp-private-pressure-profile-1', buildingId: 'synthetic', mappingRevision: 'demo', profileRevision: 'demo-pressure',
  floors: [0, .52, .95, 1.45, 2.11].map((relativePressureHpa, i) => ({floorId: String(i + 1), relativePressureHpa})),
};
const pkg = {buildingId:'synthetic',revision:'demo',floors:profile.floors.map((f,i)=>({id:f.floorId,ordinal:i+1}))};
test('embedded pressure profiles work without a separate profile and reject incompatible revisions', () => {
  const embedded = { ...profile, profileRevision: 'embedded' };
  assert.equal(pressureProfileForPackage({ ...pkg, pressureProfile: embedded }), embedded);
  assert.equal(pressureProfileForPackage({ ...pkg, pressureProfile: embedded }, [profile]), embedded);
  assert.equal(pressureProfileForPackage({ ...pkg, pressureProfile: { ...embedded, mappingRevision: 'old' } }, [profile]), profile);
  assert.equal(pressureProfileForPackage({ ...pkg, revision: 'new', pressureProfile: embedded }), undefined);
});
test('Unity package carries the measured floor offsets used for pressure detection', () => {
  const packageFile = path.join(__dirname, '../src/data/unity-hall.json');
  const profileFile = path.join(__dirname, '../private/pressure-profiles/unity-hall.json');
  if (!fs.existsSync(packageFile) || !fs.existsSync(profileFile)) return;
  const stored = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
  const building = loadIndoor('package-format').decodeIndoorPackage(stored);
  const measured = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  const embedded = building.pressureProfile;
  assert.ok(validPressureProfile(embedded, building));
  for (const key of ['format', 'buildingId', 'mappingRevision', 'profileRevision', 'floors']) {
    assert.deepEqual(embedded[key], measured[key]);
  }
  const { estimateFloorFromPressure } = loadIndoor('pressure-floor-reference');
  const reference = { buildingId: building.buildingId, revision: building.revision, floorId: 'floor-1', pressure: 1000, at: 0 };
  const floor5Pressure = 1000 * Math.exp(-embedded.floors[4].relativePressureHpa / 1000);
  assert.equal(estimateFloorFromPressure(embedded, reference, floor5Pressure, 1000), 'floor-5');
});
const height = floor => profile.floors.find(entry => entry.floorId === floor).relativePressureHpa;
function simulate(start, {base = 978, spacing = [230, 280, 350]} = {}) {
  let state = initialFloorState();
  let at = 0, offset = 0, n = 0;
  const trace = {format:'mapqp-floor-trace-1',buildingId:profile.buildingId,profileRevision:profile.profileRevision,
    initial:state,config:FLOOR_DETECTION,entries:[]};
  const put = event => {
    state = updateFloorDetection(profile, state, event);
    trace.entries.push(floorTraceEntry(event,state));
    return state;
  };
  const anchor = id => put({type:'anchor',floorId:id,at});
  if (start !== undefined) anchor(start);
  const sweep = (duration, finish = offset, noise = 0) => {
    const prior = offset, until = at + duration;
    let elapsed = 0;
    while (at < until) {
      const dt = Math.min(until - at, spacing[n % spacing.length]);
      at += dt;
      elapsed += dt;
      const change = prior + (finish - prior) * elapsed / duration + noise * Math.sin(n++);
      put({type:'pressure',at,sensorAt:at+44000,pressure:base*Math.exp(-change/1000)});
    }
    offset = finish;
    return state;
  };
  return {sweep, anchor, put, trace, now:()=>at, state:()=>state, context: context=>put({type:'context',at,context})};
}
const settle = run => run.sweep(12000);

test('the map follows pressure floors rather than the unchanged route floor, and handles unavailable readings', () => {
  const floors = profile.floors.map(floor => ({ id: floor.floorId }));
  for (const pressureFloor of ['2', '3', '4', '5', '4', '3', '2', '1']) {
    assert.equal(visibleIndoorFloor(floors, undefined, pressureFloor, '1')?.id, pressureFloor);
  }
  assert.equal(visibleIndoorFloor(floors, undefined, undefined, '1')?.id, '1');
  assert.equal(visibleIndoorFloor(floors, undefined, 'unmapped', '1')?.id, '1');
  assert.equal(visibleIndoorFloor(floors, '4', '3', '1')?.id, '4', 'location correction retains its explicit preview');
  assert.equal(visibleIndoorFloor(floors, undefined, undefined, 'unmapped'), undefined);
});

test('a pressure outage retains only the same journey’s last displayed floor', () => {
  const firstJourney = {}, nextJourney = {};
  let remembered = rememberDisplayedPressureFloor(undefined, firstJourney, '2');
  remembered = rememberDisplayedPressureFloor(remembered, firstJourney, '3');
  assert.equal(remembered.floor, '3');
  remembered = rememberDisplayedPressureFloor(remembered, firstJourney, undefined);
  assert.equal(remembered.floor, '3', 'a sensor outage should not move the map back to the route floor');
  const floors = profile.floors.map(floor => ({ id: floor.floorId }));
  assert.equal(visibleIndoorFloor(floors, undefined, remembered.floor, '1')?.id, '3');
  assert.equal(rememberDisplayedPressureFloor(remembered, nextJourney, undefined), undefined);
  assert.equal(rememberDisplayedPressureFloor(remembered, undefined, undefined), undefined);
  assert.equal(rememberDisplayedPressureFloor(remembered, nextJourney, '5').floor, '5');
});

test('the displayed floor follows continuous stairs or elevator travel, independent of the planned connector', () => {
  // An ordinary context also covers taking stairs when the planned route says elevator, or vice versa.
  for (const context of ['ordinary', 'stairs', 'elevator']) {
    for (const floors of [['1', '2', '3', '4', '5'], ['5', '4', '3', '2', '1']]) {
      const [start, ...destinations] = floors;
      const run = simulate(start);
      run.context(context);
      run.sweep(10000);
      assert.equal(run.state().displayFloor, start, `${context}: starting floor ${start}`);
      for (const floor of destinations) {
        // Keep moving through each floor; no six-second stationary plateau is supplied.
        run.sweep(7000, height(floor) - height(start), .008);
        assert.equal(run.state().displayFloor, floor, `${context}: ${start} to ${floor}`);
        assert.equal(run.state().estimatedFloor, undefined, 'displaying a floor must not confirm route progress');
      }
    }
  }
});

test('the displayed floor follows slower noisy stair travel using Unity Hall pressure offsets', () => {
  const unity = JSON.parse(fs.readFileSync(path.join(__dirname, '../src/data/unity-hall.json'), 'utf8')).pressureProfile;
  for (const order of [unity.floors, [...unity.floors].reverse()]) {
    const start = order[0];
    let state = updateFloorDetection(unity, initialFloorState(), { type: 'anchor', floorId: start.floorId, at: 0, pressure: 1000 });
    let at = 0, previous = 0;
    for (const floor of order.slice(1)) {
      const target = floor.relativePressureHpa - start.relativePressureHpa;
      for (let step = 1; step <= 140; step++) {
        at += 250;
        const offset = previous + (target - previous) * step / 140 + .014 * Math.sin(step * 1.7);
        state = updateFloorDetection(unity, state, { type: 'pressure', at, sensorAt: at + 44000,
          pressure: 1000 * Math.exp(-offset / 1000) });
      }
      assert.equal(state.displayFloor, floor.floorId, `${start.floorId} to ${floor.floorId}`);
      assert.notEqual(state.status, 'unavailable');
      previous = target;
    }
  }
});

test('the displayed floor holds through an ambiguous landing and follows a reversal', () => {
  const run = simulate('1');
  run.sweep(10000);
  run.sweep(7000, height('2'));
  assert.equal(run.state().displayFloor, '2');
  const midpoint = (height('2') + height('3')) / 2;
  run.sweep(4000, midpoint);
  run.sweep(5000, midpoint, .015);
  assert.equal(run.state().displayFloor, '2', 'pressure between floors should not invent a new floor');
  run.sweep(7000, height('1'));
  assert.equal(run.state().displayFloor, '1', 'returning to the starting floor should update the map');
});

test('missing, interrupted or stale pressure cannot supply a displayed floor', () => {
  const unanchored = simulate(undefined);
  unanchored.sweep(20000, height('3'));
  assert.equal(unanchored.state().displayFloor, undefined);

  const run = simulate('1');
  run.sweep(10000);
  run.sweep(7000, height('2'));
  assert.equal(run.state().displayFloor, '2');
  run.put({ type: 'pause', at: run.now() });
  assert.equal(run.state().displayFloor, undefined);
  run.put({ type: 'resume', at: run.now() + 1000 });
  assert.equal(run.state().displayFloor, undefined, 'resuming is not evidence of a floor');

  const stale = simulate('1');
  stale.sweep(10000);
  stale.put({ type: 'tick', at: stale.now() + FLOOR_DETECTION.staleMs + 1 });
  assert.equal(stale.state().status, 'unavailable');
  assert.equal(stale.state().displayFloor, undefined);
});

test('floor tracking continues after a long stop but expires with its entrance reference', () => {
  const run = simulate('1');
  run.sweep(10000);
  run.sweep(7000, height('2'));
  run.sweep(190000, height('2'));
  assert.equal(run.state().displayFloor, '2');
  assert.notEqual(run.state().status, 'unavailable');
  run.sweep(7000, height('3'));
  assert.equal(run.state().displayFloor, '3');
  run.sweep(FLOOR_DETECTION.anchorMaxAgeMs, height('3'));
  assert.equal(run.state().status, 'unavailable');
  assert.equal(run.state().displayFloor, undefined);
});

test('a pressure plateau between floors eventually becomes unavailable', () => {
  const run = simulate('1');
  run.sweep(10000);
  run.sweep(7000, height('2'));
  const midpoint = (height('2') + height('3')) / 2;
  run.sweep(4000, midpoint);
  run.sweep(FLOOR_DETECTION.tripMaxAgeMs + 10000, midpoint);
  assert.equal(run.state().status, 'unavailable');
  assert.equal(run.state().displayFloor, undefined);
});

test('one anomalous startup reading does not invent movement from the entrance', () => {
  const base = 978;
  let at = 0, state = updateFloorDetection(profile, initialFloorState(),
    { type: 'anchor', floorId: '1', pressure: base, at });
  const feed = offset => {
    at += 250;
    state = updateFloorDetection(profile, state, { type: 'pressure', at, sensorAt: at + 44000,
      pressure: base * Math.exp(-offset / 1000) });
  };
  feed(0); // One bad initial sample points to the entrance instead of the current floor.
  for (let i = 0; i < 40; i++) feed(height('5'));
  assert.equal(state.displayFloor, '5');
  assert.equal(state.tripAt, undefined);
  assert.equal(state.stats.movements, 0);
  for (const [from, to] of [['5', '4'], ['4', '5']]) {
    for (let i = 1; i <= 140; i++) feed(height(from) + (height(to) - height(from)) * i / 140);
    assert.equal(state.displayFloor, to);
  }
});

test('an entrance pressure baseline survives an immediate trip to another floor', () => {
  // The user can start moving before the indoor monitor has collected its own stationary window.
  // The anchor pressure belongs to the entrance floor, not to the first floor where they later stop.
  for (const [from, to] of [['1', '2'], ['4', '2']]) {
    const baseline = 978;
    let state = updateFloorDetection(profile, initialFloorState(), {
      type: 'anchor', floorId: from, pressure: baseline, at: 0,
    });
    assert.equal(state.anchorFloor, from);
    assert.equal(state.baseline?.pressure, baseline);
    assert.equal(state.stats.baselines, 1);
    const offset = height(to) - height(from);
    for (let at = 250; at <= 22000; at += 250) {
      const progress = Math.min(at / 6000, 1);
      state = updateFloorDetection(profile, state, { type: 'pressure', at, sensorAt: at + 44000,
        pressure: baseline * Math.exp(-(offset * progress) / 1000) });
    }
    assert.equal(state.estimatedFloor, to, `entrance ${from} to floor ${to}`);
    assert.equal(state.displayFloor, to, `map follows immediate movement from entrance ${from} to ${to}`);
    assert.equal(state.anchorFloor, from);
    assert.equal(state.baseline.pressure, baseline);
  }
});

test('missing or invalid entrance pressure never establishes a bogus baseline', () => {
  for (const pressure of [undefined, NaN, Infinity, 0, 799, 1101]) {
    const state = updateFloorDetection(profile, initialFloorState(), { type: 'anchor', floorId: '1', pressure, at: 0 });
    assert.equal(state.baseline, undefined, `pressure ${pressure}`);
    assert.equal(state.status, 'measuring');
  }
});

test('time windows establish a separate stationary baseline on each of five floors at different ambient pressures', () => {
  for (const floor of ['1','2','3','4','5']) {
    for (const base of [960, 1024]) {
      const run = simulate(floor,{base,spacing:[420,760,910]});
      const state = run.sweep(21000,0,.018);
      assert.equal(state.status,'ready');
      assert.equal(state.anchorFloor,floor);
      assert.equal(state.stats.baselines,1);
      assert.equal(state.stats.movements,0);
      assert.equal(state.stats.suggestions,0);
    }
  }
});

test('single-floor and skipped-floor elevator travel works in both directions without steps or a destination input', () => {
  for (const [from,to] of [['2','3'],['4','3'],['1','5'],['5','2'],['3','1']]) {
    const run=simulate(from);
    run.context('elevator');run.sweep(10000);
    assert.equal(run.sweep(from==='2'||from==='4'?4500:8000,height(to)-height(from)).status,'moving');
    const state=settle(run);
    assert.equal(state.estimatedFloor,to);
    assert.equal(state.displayFloor,to, `elevator from ${from} to ${to}`);
    assert.equal(state.anchorFloor,from);
    assert.equal(state.stats.baselines,1);
  }
});

test('intermediate elevator stops remain suggestions and are withdrawn as movement resumes', () => {
  const run=simulate('1');
  run.context('elevator');run.sweep(10000);
  const baseline=run.state().baseline;
  run.sweep(6500,height('3'));settle(run);
  assert.equal(run.state().estimatedFloor,'3');
  assert.equal(run.state().anchorFloor,'1');
  run.sweep(4500,height('5'));
  assert.equal(run.state().estimatedFloor,undefined);
  assert.equal(run.state().status,'moving');
  settle(run);
  assert.equal(run.state().estimatedFloor,'5');
  assert.deepEqual(run.state().baseline,baseline);
  assert.equal(run.state().stats.suggestions,2);
});

test('stair landings between floors abstain, with successful up and down trips after settling', () => {
  for(const [from,to] of [['4','5'],['5','4']]){
    const run=simulate(from);
    run.context('stairs');run.sweep(10000);
    const change=height(to)-height(from);
    run.sweep(8500,change/2,.012);settle(run);
    assert.equal(run.state().status,'settling');
    assert.equal(run.state().estimatedFloor,undefined);
    run.sweep(8500,change,.012);settle(run);
    assert.equal(run.state().estimatedFloor,to);
  }
});

test('unexpected vertical movement outside route instructions is detected and manual confirmation is still required', () => {
  const run=simulate('2');
  run.sweep(10000);
  assert.equal(run.sweep(6500,height('4')-height('2')).reason,'unexpected vertical movement');
  assert.equal(settle(run).estimatedFloor,'4');
  assert.equal(run.state().anchorFloor,'2');
  run.anchor('4');
  assert.equal(run.state().estimatedFloor,undefined);
  assert.equal(run.state().status,'measuring');
  assert.equal(settle(run).anchorFloor,'4');
  assert.equal(run.state().stats.baselines,2);
});

test('reversing and returning to the starting floor leaves the original baseline in place', () => {
  const run=simulate('3');
  run.sweep(10000);
  const baseline=run.state().baseline;
  run.sweep(6200,height('4')-height('3'));settle(run);
  assert.equal(run.state().estimatedFloor,'4');
  run.sweep(6200,0);settle(run);
  assert.equal(run.state().status,'ready');
  assert.equal(run.state().estimatedFloor,undefined);
  assert.ok(run.trace.entries.some(entry=>entry.snapshot.reason==='returned to starting-floor pressure'));
  assert.deepEqual(run.state().baseline,baseline);
});

test('slow weather drift requires confirmation and brief ventilation swings never suggest a floor', () => {
  const run=simulate('2');
  run.sweep(10000,0,.016);
  const baseline=run.state().baseline;
  run.sweep(300,.31);run.sweep(650,.31);run.sweep(280,0);settle(run);
  assert.equal(run.state().stats.suggestions,0);
  assert.equal(run.state().stats.movements,0);
  run.sweep(65000,.52);settle(run);
  assert.equal(run.state().status,'unavailable');
  assert.match(run.state().reason,/slow pressure change/);
  assert.equal(run.state().anchorFloor,'2');
  assert.deepEqual(run.state().baseline,baseline);
});

test('missing, non-finite, duplicate, out-of-order and late pressure fail without guessing', () => {
  const run=simulate('1');
  run.sweep(9500);
  const at=run.now();
  run.put({type:'pressure',at:at+100,sensorAt:at+44100,pressure:NaN});
  run.put({type:'pressure',at:at+200,sensorAt:at+44000,pressure:980});
  run.put({type:'pressure',at:at-1,sensorAt:500,pressure:980});
  run.put({type:'pressure',at:at+2200,sensorAt:at+44100,pressure:980});
  assert.equal(run.state().stats.rejected,4);
  run.put({type:'tick',at:at+3200});
  assert.equal(run.state().status,'unavailable');
  assert.match(run.state().reason,/stale/);
  const missing=simulate('1');
  missing.put({type:'tick',at:13000});
  assert.equal(missing.state().status,'unavailable');
});

test('unknown floor, no anchor, and an incorrectly confirmed floor never silently choose a new baseline', () => {
  const none=simulate(undefined);
  none.sweep(20000,1);
  assert.equal(none.state().status,'waiting');
  none.anchor('unmapped');
  assert.equal(none.state().status,'unavailable');
  const wrong=simulate('5');
  wrong.sweep(10000);
  wrong.sweep(6200,.52);settle(wrong);
  assert.equal(wrong.state().anchorFloor,'5');
  assert.equal(wrong.state().estimatedFloor,undefined);
  assert.equal(wrong.state().stats.baselines,1);
});

test('pause and restart require an explicit anchor, and pressure decisions replay deterministically', () => {
  const run=simulate('2');
  run.sweep(10000);run.sweep(6000,height('3')-height('2'));settle(run);
  run.put({type:'pause',at:run.now()});
  run.sweep(15000,.66);
  assert.equal(run.state().status,'unavailable');
  assert.equal(run.state().estimatedFloor,undefined);
  run.anchor('3');run.sweep(12000);
  const trace=JSON.parse(JSON.stringify(run.trace));
  assert.equal(replayFloorTrace(profile,trace).at(-1).status,'ready');
  assert.throws(()=>replayFloorTrace({...profile,profileRevision:'other'},trace),/original pressure profile/);
});

test('generic pressure profiles match mapping revisions and all ordered stable floor IDs', () => {
  assert.equal(validPressureProfile(profile,pkg),true);
  assert.equal(validPressureProfile(profile,{...pkg,revision:'changed'}),false);
  assert.equal(validPressureProfile({...profile,floors:profile.floors.slice().reverse()},pkg),false);
});

test('headless pressure monitor reports estimates only while an anchored journey is active', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/components/indoor-floor-detection-monitor.tsx'), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {}, effects = [], reports = [], inputs = [];
  const deps = {
    react: { useEffect: fn => effects.push(fn) },
    '../hooks/use-indoor-floor-detection': { useIndoorFloorDetection: input => {
      inputs.push(input);
      return { state: { status: 'ready', estimatedFloor: '2', displayFloor: '3', tripAt: 100, samples: [] } };
    } },
    '../indoor/indoor-floor-detection': loadIndoor('indoor-floor-detection'),
  };
  vm.runInNewContext(js, { exports, require: name => deps[name] });
  const scope = {};
  const pressureReference = { buildingId: profile.buildingId, revision: profile.mappingRevision,
    floorId: '1', pressure: 978, at: Date.now() };
  const render = overrides => {
    exports.default({ profile, pkg, scope, floorId: '1', active: true, finished: false,
      context: 'stairs', confirmation: 1, pressureReference, report: value => reports.push(value), ...overrides });
    return effects.splice(0).map(effect => effect());
  };
  const cleanup = render({});
  assert.equal(inputs.at(-1).active, true);
  assert.equal(inputs.at(-1).confirmation, -1);
  assert.equal(inputs.at(-1).pressureReference, pressureReference);
  assert.equal(reports.at(-1).estimate, '2');
  assert.equal(reports.at(-1).displayFloor, '3', 'the map receives the provisional floor independently of route confirmation');
  assert.equal(reports.at(-1).scope, scope);
  assert.equal(reports.at(-1).verticalMovement, true);
  cleanup.forEach(fn => fn?.());
  assert.equal(reports.at(-1), undefined);
  for (const overrides of [
    { confirmation: 0 }, { active: false }, { finished: true }, { pkg: { ...pkg, revision: 'old' } },
    { pressureReference: undefined }, { pressureReference: { ...pressureReference, buildingId: 'other' } },
    { pressureReference: { ...pressureReference, revision: 'old' } },
    { pressureReference: { ...pressureReference, floorId: 'unmapped' } },
    { pressureReference: { ...pressureReference, at: Date.now() - 16 * 60 * 1000 } },
    { pressureReference: { ...pressureReference, at: Date.now() + 60000 } },
    { pressureReference: { ...pressureReference, pressure: NaN } },
  ]) {
    render(overrides);
    assert.equal(inputs.at(-1).active, false);
    assert.equal(reports.at(-1), undefined);
  }
});

test('a route started on floor five uses an entrance reference on floor one and tracks subsequent stairs', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/hooks/use-indoor-floor-detection.ts'), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {}, effects = [], records = [];
  let listener, clock = 10000, wall = 50000;
  const deps = {
    'expo-sensors': { Barometer: { isAvailableAsync: async () => true, setUpdateInterval() {},
      addListener: fn => { listener = fn; return { remove() {} }; } } },
    react: { useEffect: fn => effects.push(fn), useRef: current => ({ current }), useState: initial => [initial, () => {}] },
    'react-native': { AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) }, Share: {} },
    '../indoor/indoor-floor-detection': loadIndoor('indoor-floor-detection'),
    '../indoor/automation-session': { recordAutomation: (channel, data) => records.push({ channel, ...data }) },
  };
  vm.runInNewContext(js, { exports, require: name => deps[name], performance: { now: () => clock },
    Date: { now: () => wall }, setInterval: () => 1, clearInterval() {} });
  const entrance = { buildingId: profile.buildingId, revision: profile.mappingRevision,
    floorId: '1', pressure: 978, at: wall - 2000 };
  exports.useIndoorFloorDetection({ active: true, profile, scope: {}, floorId: entrance.floorId, confirmation: 1,
    context: 'ordinary', pressureReference: entrance });
  const cleanup = effects.map(effect => effect());
  await new Promise(resolve => setImmediate(resolve));
  const snapshot = () => records.filter(entry => entry.channel === 'pressure').at(-1).snapshot;
  const anchor = records.find(entry => entry.channel === 'pressure' && entry.event.type === 'anchor');
  assert.equal(anchor.event.floorId, '1', 'the pressure baseline belongs to the entrance floor');
  assert.equal(anchor.event.pressure, entrance.pressure);
  assert.equal(snapshot().displayFloor, undefined, 'do not display the reference floor before a sensor observation');
  assert.equal(visibleIndoorFloor(pkg.floors, undefined, snapshot().displayFloor, '5')?.id, '5');
  const feed = offset => {
    clock += 250; wall += 250;
    listener({ timestamp: (clock + 44000) / 1000, pressure: entrance.pressure * Math.exp(-offset / 1000) });
  };
  for (let i = 0; i < 24; i++) feed(height('5'));
  assert.equal(snapshot().displayFloor, '5');
  assert.equal(snapshot().tripAt, undefined, 'starting above the baseline is not a newly observed trip');
  let previous = height('5');
  for (const floor of ['4', '3', '2', '1', '2', '3']) {
    const target = height(floor);
    for (let i = 1; i <= 140; i++) feed(previous + (target - previous) * i / 140);
    assert.equal(snapshot().displayFloor, floor, `moving to floor ${floor}: ${snapshot().status}, ${snapshot().reason}`);
    previous = target;
  }
  assert.equal(snapshot().baseline.pressure, entrance.pressure, 'movement must retain the original pressure reference');
  cleanup.forEach(fn => fn?.());
});

test('active guidance keeps the entrance reading when the floor monitor starts later', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/hooks/use-indoor-floor-detection.ts'), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {}, effects = [], records = [];
  let listener, clock = 10000, wall = 50000;
  const deps = {
    'expo-sensors': { Barometer: { isAvailableAsync: async () => true, setUpdateInterval() {},
      addListener: fn => { listener = fn; return { remove() {} }; } } },
    react: { useEffect: fn => effects.push(fn), useRef: current => ({ current }), useState: initial => [initial, () => {}] },
    'react-native': { AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) }, Share: {} },
    '../indoor/indoor-floor-detection': loadIndoor('indoor-floor-detection'),
    '../indoor/automation-session': { recordAutomation: (channel, data) => records.push({ channel, ...data }) },
  };
  vm.runInNewContext(js, { exports, require: name => deps[name], performance: { now: () => clock },
    Date: { now: () => wall }, setInterval: () => 1, clearInterval() {} });
  const entrance = { buildingId: profile.buildingId, revision: profile.mappingRevision,
    floorId: '1', pressure: 978, at: wall - 2000 };
  exports.useIndoorFloorDetection({ active: true, profile, scope: {}, floorId: '1', confirmation: 1,
    context: 'stairs', pressureReference: entrance });
  const cleanup = effects.map(effect => effect());
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(listener);
  const anchor = records.find(entry => entry.channel === 'pressure' && entry.event.type === 'anchor');
  assert.equal(anchor.event.pressure, entrance.pressure);
  assert.equal(anchor.event.pressureAt, clock - 2000);
  assert.equal(anchor.snapshot.anchorFloor, entrance.floorId);
  for (let elapsed = 250; elapsed <= 22000; elapsed += 250) {
    clock += 250; wall += 250;
    listener({ timestamp: (clock + 44000) / 1000,
      pressure: entrance.pressure * Math.exp(-height('2') * Math.min(elapsed / 6000, 1) / 1000) });
  }
  const snapshot = records.filter(entry => entry.channel === 'pressure').at(-1).snapshot;
  assert.equal(snapshot.estimatedFloor, '2');
  assert.equal(snapshot.baseline.pressure, entrance.pressure);
  cleanup.forEach(fn => fn?.());
});

test('standalone barometer skips unconfirmed sessions and cleans up even when startup resolves after backgrounding', async () => {
  const source=fs.readFileSync(path.join(__dirname,'../src/hooks/use-indoor-floor-detection.ts'),'utf8');
  const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText;
  const exports={}, effects=[];
  const counts={availability:0,started:0,removed:0};
  let reachability, background, now=0;
  const app={currentState:'active',addEventListener:(_,callback)=>{background=callback;return {remove(){}};}};
  const deps={
    'expo-sensors':{Barometer:{
      isAvailableAsync:()=>{counts.availability++;return new Promise(resolve=>{reachability=resolve;});},
      addListener:()=>{counts.started++;return {remove(){counts.removed++;}};},
      setUpdateInterval(){},
    }},
    'react':{useEffect:fn=>effects.push(fn),useRef:current=>({current}),useState:value=>[value,()=>{}]},
    'react-native':{AppState:app,Platform:{OS:'ios'},Share:{}},
    '../indoor/indoor-floor-detection':loadIndoor('indoor-floor-detection'),
    '../indoor/automation-session':loadIndoor('automation-session'),
  };
  vm.runInNewContext(js,{exports,require:name=>deps[name],performance:{now:()=>++now},
    setInterval:()=>1,clearInterval(){}});
  const mount=(active,confirmation)=>{
    exports.useIndoorFloorDetection({active,profile,scope:{},floorId:'2',confirmation,context:'ordinary'});
    const [session, context]=effects.splice(0);
    const cleanup=session();context();return cleanup;
  };
  const wait=()=>new Promise(resolve=>setImmediate(resolve));
  mount(false,1);mount(true,0);
  assert.equal(counts.availability,0);
  const cleanup=mount(true,1);
  reachability(true);await wait();
  assert.equal(counts.started,1);
  app.currentState='background';background('background');cleanup();
  assert.equal(counts.removed,1);
  app.currentState='active';
  const late=mount(true,1);
  late();reachability(true);await wait();
  assert.equal(counts.started,1);
});

// Recorded iOS Expo Go barometer delivery: about one reading per second (median 1070 ms, up to 1.5 s).
const ios = { spacing: [1070, 980, 1500, 1040] };

test('recorded iOS 1 Hz cadence establishes a baseline and detects a one-floor elevator trip at unchanged thresholds', () => {
  const run = simulate('1', ios);
  run.sweep(10000);
  assert.equal(run.state().status, 'ready');
  run.sweep(8000, height('2') - height('1'));
  run.sweep(14000);
  assert.equal(run.state().estimatedFloor, '2');
  assert.equal(run.state().status, 'possible');
  // A stable plateau keeps one suggestion: 1.5 s delivery gaps do not withdraw and re-suggest it.
  assert.equal(run.state().stats.suggestions, 1);
});

test('an interruption keeps the baseline, leaves the gap unclassified, and resumes only on fresh readings', () => {
  const run = simulate('1', ios);
  run.sweep(10000);
  const baseline = run.state().baseline;
  run.put({ type: 'pause', at: run.now() });
  assert.equal(run.state().status, 'unavailable');
  assert.deepEqual(run.state().baseline, baseline);
  // Late readings from the stopped subscription are ignored.
  run.sweep(3000);
  assert.equal(run.state().status, 'unavailable');
  run.put({ type: 'resume', at: run.now() });
  assert.equal(run.state().status, 'ready');
  assert.equal(run.state().samples.length, 0);
  run.sweep(3000);
  assert.equal(run.state().status, 'ready');
  assert.deepEqual(run.state().baseline, baseline);
  assert.equal(run.state().estimatedFloor, undefined);
  assert.equal(run.state().gaps.length, 1);
  assert.ok(run.state().gaps[0].until > run.state().gaps[0].at);
});

test('a pressure change across an unsampled gap requires floor confirmation and never suggests a floor', () => {
  const run = simulate('1', ios);
  run.sweep(10000);
  run.put({ type: 'pause', at: run.now() });
  // The elevator ride happens while no readings arrive. Nothing is fabricated for the missing interval.
  run.put({ type: 'resume', at: run.now() + 30000 });
  const skip = run.now() + 30000;
  while (run.now() < skip) run.sweep(1000, height('4') - height('1'));
  assert.equal(run.state().status, 'unavailable');
  assert.match(run.state().reason, /confirm your floor/);
  assert.equal(run.state().estimatedFloor, undefined);
  assert.equal(run.state().stats.suggestions, 0);
  run.anchor('4');
  run.sweep(10000);
  assert.equal(run.state().status, 'ready');
  assert.equal(run.state().anchorFloor, '4');
});

test('barometer hook resumes the same anchor after an interruption and re-anchors only on a new confirmation', async () => {
  const source=fs.readFileSync(path.join(__dirname,'../src/hooks/use-indoor-floor-detection.ts'),'utf8');
  const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText;
  const exports={}, effects=[], records=[];
  let listener, background, now=0, started=0;
  const app={currentState:'active',addEventListener:(_,callback)=>{background=callback;return {remove(){}};}};
  const refs=[];let refIndex=0;
  const deps={
    'expo-constants':{__esModule:true,default:{executionEnvironment:'storeClient'},ExecutionEnvironment:{StoreClient:'storeClient'}},
    'expo-sensors':{Barometer:{isAvailableAsync:async()=>true,setUpdateInterval(){},
      addListener:callback=>{started++;listener=callback;return {remove(){listener=undefined;}};}}},
    // Stable refs across renders, as React provides.
    'react':{useEffect:fn=>effects.push(fn),useRef:current=>(refs[refIndex]??={current},refs[refIndex++]),useState:value=>[value,()=>{}]},
    'react-native':{AppState:app,Platform:{OS:'ios'},Share:{}},
    '../indoor/indoor-floor-detection':loadIndoor('indoor-floor-detection'),
    '../indoor/automation-session':{recordAutomation:(channel,data)=>records.push({channel,...data})},
  };
  vm.runInNewContext(js,{exports,require:name=>deps[name],performance:{now:()=>now},setInterval:()=>1,clearInterval(){}});
  const scope={};
  const render=(confirmation,floorId='1')=>{
    refIndex=0;
    exports.useIndoorFloorDetection({active:true,profile,scope,floorId,confirmation,context:'ordinary'});
    return effects.splice(0);
  };
  const wait=()=>new Promise(resolve=>setImmediate(resolve));
  const feed=(seconds,offset=0)=>{for(let i=0;i<seconds;i++){now+=1070;listener?.({timestamp:now/1000,pressure:978*Math.exp(-offset/1000)});}};
  let [session,key,context]=render(1);
  let cleanup=session();key();context();await wait();
  feed(10);
  const anchors=()=>records.filter(r=>r.channel==='pressure-session'&&r.phase==='anchored').length;
  assert.equal(anchors(),1);
  // Horizontal progress and elevator boarding re-render with the same confirmation: nothing restarts.
  [session,key,context]=render(1);key();context();
  assert.equal(anchors(),1);
  assert.equal(started,1);
  // Backgrounding stops the subscription; returning resumes the same baseline without a new anchor.
  app.currentState='background';background('background');cleanup();
  assert.equal(listener,undefined);
  app.currentState='active';
  [session,key,context]=render(1);cleanup=session();key();context();await wait();
  assert.equal(started,2);
  assert.equal(anchors(),1);
  assert.ok(records.some(r=>r.channel==='pressure-session'&&r.phase==='resumed'));
  assert.ok(records.some(r=>r.channel==='pressure-session'&&r.phase==='stopped'&&r.reason==='app background'));
  // A confirmed floor change re-anchors inside the running session without resubscribing.
  [session,key,context]=render(2,'4');key();context();
  assert.equal(anchors(),2);
  assert.equal(started,2);
  cleanup();
});

test('a replacement route resets the previous vertical trip while keeping a floor-calibrated pressure baseline', async () => {
  const source=fs.readFileSync(path.join(__dirname,'../src/hooks/use-indoor-floor-detection.ts'),'utf8');
  const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText;
  const exports={}, effects=[], refs=[];
  let refIndex=0, listener, now=1000;
  const app={currentState:'active',addEventListener:()=>({remove(){}})};
  const deps={
    'expo-sensors':{Barometer:{isAvailableAsync:async()=>true,setUpdateInterval(){},
      addListener:callback=>{listener=callback;return {remove(){listener=undefined;}};}}},
    'react':{useEffect:fn=>effects.push(fn),useRef:current=>(refs[refIndex]??={current},refs[refIndex++]),useState:value=>[value,()=>{}]},
    'react-native':{AppState:app,Share:{}},
    '../indoor/indoor-floor-detection':loadIndoor('indoor-floor-detection'),
    '../indoor/automation-session':{recordAutomation(){}},
  };
  vm.runInNewContext(js,{exports,require:name=>deps[name],performance:{now:()=>now},setInterval:()=>1,clearInterval(){}});
  const first={}, replacement={};
  const reference={buildingId:'synthetic',revision:'demo',floorId:'1',pressure:978,at:Date.now()};
  const render=(scope,floorId)=>{
    refIndex=0;
    exports.useIndoorFloorDetection({active:true,profile,scope,floorId,confirmation:1,context:'ordinary',pressureReference:reference});
    return effects.splice(0);
  };
  const wait=()=>new Promise(resolve=>setImmediate(resolve));
  let [session,key,context]=render(first,'1');
  let cleanup=session();key();context();await wait();
  for(let i=0;i<30;i++) {
    now+=500;
    listener({timestamp:now/1000,pressure:978*Math.exp(-(i/29)*.95/1000)});
  }
  assert.ok(refs[2].current.tripAt!==undefined,'the first route detected vertical movement');
  cleanup();
  // The monitor keeps the entrance floor as the pressure anchor even when the replacement route starts on floor 3.
  [session,key,context]=render(replacement,'1');
  cleanup=session();key();context();await wait();
  const next=refs[2].current;
  assert.equal(next.tripAt,undefined,'the replacement route must not inherit the old trip');
  assert.equal(next.anchorFloor,'1');
  assert.ok(Math.abs(next.baseline?.pressure-978)<.001,'the original entrance reference is retained');
  cleanup();
});
