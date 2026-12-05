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
  const packageFile = path.join(__dirname, '../private/packages/unity-hall.json');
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

test('barometer lifecycle skips unconfirmed sessions and cleans up even when startup resolves after backgrounding', async () => {
  const source=fs.readFileSync(path.join(__dirname,'../src/hooks/use-indoor-floor-detection.ts'),'utf8');
  const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText;
  const exports={}, effects=[];
  const counts={availability:0,started:0,removed:0};
  let reachability, background, now=0;
  const app={currentState:'active',addEventListener:(_,callback)=>{background=callback;return {remove(){}};}};
  const deps={
    'expo-constants':{__esModule:true,default:{executionEnvironment:'storeClient'},ExecutionEnvironment:{StoreClient:'storeClient'}},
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
