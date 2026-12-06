const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { test } = require('node:test');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { replayPositioning } = require('./replay-indoor-positioning.cjs');
const { fromLocal } = loadIndoor('plan-alignment');
const { positioningFeatures } = loadIndoor('review-layers');
const {
  positioningGraph, startingDoors, initialPosition, updatePosition, headingDelta, recordPosition, POSITIONING, POSITION_TRACE_LIMIT,
} = loadIndoor('indoor-positioning');

const policy = { mode: 'avoid-stairs', allowUnverified: false };
const node = (id, x, y, kind = 'hallway', floor = '1') => ({
  id, floor, kind, access: 'public', ...fromLocal({ lat0: 42, lng0: -71 }, { x, y }),
});
const edge = (from, to, overrides = {}) => ({ from, to, kind: 'walk', access: 'public', accessibility: 'accessible', ...overrides });
const fixture = (nodes, edges) => ({
  buildingId: 'synthetic', revision: 'position-test', mapping: { status: 'preliminary' },
  floors: [{ id: '1' }, { id: '2' }], rooms: [], nodes, edges,
});
const straight = () => fixture([node('a', 0, 0, 'entrance'), node('b', 0, 100)], [edge('a', 'b')]);
const sample = (at, overrides = {}) => ({
  type: 'motion', at, sensorAt: at, yaw: 0, pitch: 0, roll: 0, orientation: 0, acceleration: 1.1, rotationRate: 0, ...overrides,
});
function tracker(pkg, opts = policy, config = POSITIONING) {
  let floor = '1';
  let graph = positioningGraph(pkg, floor, opts);
  let state = initialPosition();
  const trace = { format: 'mapqp-position-trace-1', buildingId: pkg.buildingId, revision: pkg.revision,
    config, policy: opts, initial: state, limited: false, entries: [] };
  const put = (event) => {
    state = updatePosition(graph, state, event, config);
    recordPosition(trace, floor, event, state);
    return state;
  };
  return { put, trace, state: () => state, graph: () => graph, floor: id => { floor = id; graph = positioningGraph(pkg, floor, opts); },
    anchor: (nodeId, at = 0, extra = {}) => put({ type: 'anchor', at, anchor: { nodeId, ...extra } }),
    step: (start, total, overrides = {}) => {
      for (const offset of [0, 100, 200, 300]) put(sample(start + offset, overrides));
      return put({ type: 'steps', at: start + 310, total });
    } };
}

test('a confirmed entrance with one inward edge estimates a straight walk with a floor-filtered span', () => {
  const t = tracker(straight());
  assert.equal(t.anchor('a').status, 'waiting-motion');
  const state = t.step(10, 1);
  assert.equal(state.status, 'estimated');
  assert.equal(state.candidates[0].offset, POSITIONING.stepMeters);
  assert.equal(state.estimate.floorId, '1');
  assert.ok(state.uncertaintyMeters > POSITIONING.preliminaryMapMeters);
  assert.ok(Math.abs(state.estimate.heading) < .001);
  assert.equal(positioningFeatures('2', state.estimate).length, 0);
  assert.deepEqual(positioningFeatures('1', state.estimate).map(item => item.type), ['line', 'line', 'point']);
});

test('a fresh location can correct the actual corridor estimate without inventing walked steps', () => {
  const t = tracker(straight());
  t.anchor('a');
  const before = t.step(10, 1);
  const at = before.lastMoveAt + 100;
  const fix = fromLocal({lat0: 42, lng0: -71}, {x: 0, y: 5});
  const after = t.put({type:'location', at, point:fix, accuracyMeters:2});
  assert.ok(after.candidates[0].offset > before.candidates[0].offset);
  assert.ok(after.candidates[0].offset - before.candidates[0].offset <= 1);
  assert.equal(after.traveled, before.traveled);
  assert.equal(after.lastMoveAt, before.lastMoveAt);
  assert.deepEqual(after.candidates[0].spans, before.candidates[0].spans);
  assert.ok(after.uncertaintyMeters >= before.uncertaintyMeters);
  assert.equal(after.lastLocationCorrection.from, before.candidates[0].offset);
  const repeated = t.put({type:'location', at:at + 1000, point:fix, accuracyMeters:2});
  assert.equal(repeated.candidates[0].offset, after.candidates[0].offset);
});

test('location corrections abstain for poor, implausible, stale or ambiguous positions', () => {
  const t = tracker(straight());
  t.anchor('a');
  const before = t.step(10, 1);
  const fix = fromLocal({lat0: 42, lng0: -71}, {x: 0, y: 5});
  for (const event of [
    {type:'location',at:400,point:fix,accuracyMeters:20},
    {type:'location',at:500,point:fromLocal({lat0:42,lng0:-71},{x:100,y:100}),accuracyMeters:2},
    {type:'location',at:5000,point:fix,accuracyMeters:2},
  ]) {
    const next = t.put(event);
    assert.equal(next.candidates[0].offset, before.candidates[0].offset);
    assert.equal(next.lastLocationCorrection, undefined);
  }
  const p=fixture([node('a',0,0),node('b',0,100)], [edge('a','b')]);
  const ambiguous=tracker(p);
  ambiguous.anchor('a',0,{edge:{edgeIndex:0,offsetMeters:30}});
  const state=ambiguous.put({type:'location',at:100,point:fix,accuracyMeters:2});
  assert.equal(state.status,'ambiguous');
  assert.equal(state.lastLocationCorrection,undefined);
});

test('an estimated edge origin keeps both directions and its existing uncertainty', () => {
  const t = tracker(straight());
  const state = t.anchor('a', 0, { edge: { edgeIndex: 0, offsetMeters: 30 }, uncertaintyMeters: 6 });
  assert.equal(state.status, 'ambiguous');
  assert.equal(state.needsAnchor, false);
  assert.equal(state.uncertaintyMeters, 6);
  assert.deepEqual(state.candidates.map(candidate => candidate.arcId).sort(), ['0:f', '0:r']);
  const forward = state.candidates.find(candidate => candidate.arcId === '0:f');
  const reverse = state.candidates.find(candidate => candidate.arcId === '0:r');
  assert.equal(forward.offset, 30);
  assert.ok(Math.abs(reverse.offset - (t.graph().arcs.get('0:r').meters - 30)) < .001);
  assert.equal(state.estimate, undefined);
  const walking = t.step(10, 1);
  // A straight walk alone cannot establish which way the person faced when positioning restarted.
  assert.equal(walking.status, 'ambiguous');
  assert.equal(walking.candidates.length, 2);
  assert.ok(walking.uncertaintyMeters >= 6);
});

test('edge anchors respect one-way policy and reject invalid locations', () => {
  const p = fixture([node('a', 0, 0), node('b', 0, 100)], [edge('a', 'b', { oneWay: true })]);
  const t = tracker(p);
  const valid = t.anchor('a', 0, { edge: { edgeIndex: 0, offsetMeters: 30 } });
  assert.deepEqual(valid.candidates.map(candidate => candidate.arcId), ['0:f']);
  const invalid = t.anchor('a', 1, { edge: { edgeIndex: 0, offsetMeters: 101 } });
  assert.equal(invalid.status, 'unavailable');
  assert.equal(invalid.needsAnchor, true);
  const wrongNode = t.anchor('b', 2, { edge: { edgeIndex: 0, offsetMeters: 30 } });
  assert.equal(wrongNode.status, 'unavailable');
});

test('similar branches stay ambiguous and a parallel corridor is never a snap target', () => {
  const p = fixture([
    node('a',0,0,'entrance'),node('junction',0,.65),node('left',-1,4),node('right',1,4),
    node('parallelStart',.5,0),node('parallelEnd',.5,4),
  ],[edge('a','junction'),edge('junction','left'),edge('junction','right'),edge('parallelStart','parallelEnd')]);
  const t = tracker(p);
  t.anchor('a'); t.step(10,1);
  const state = t.step(400,2);
  assert.equal(state.status,'ambiguous');
  assert.equal(state.estimate,undefined);
  assert.deepEqual(state.candidates.map(c => c.arcId).sort(),['1:f','2:f']);
});

function turnFixture(restricted = false) {
  return fixture([node('a',0,0,'entrance'),node('j',0,1.3),node('planned',0,8),node('side',6,1.3),
    node('nearbyPermitted',6,3.2)],
  [edge('a','j'),edge('j','planned'),edge('j','side',restricted ? {access:'restricted'} : {}),
    ...(restricted ? [edge('j','nearbyPermitted')] : [])]);
}
function walkIntoSide(t) {
  t.anchor('a'); t.step(10,1); t.step(400,2);
  t.put(sample(800,{ yaw: 30, rotationRate: 300 }));
  t.put(sample(900,{ yaw: 60, rotationRate: 300 }));
  return t.step(1000,3,{ yaw: 90, rotationRate: 300 });
}

test('a turn follows a connected side hallway independently of any planned leg', () => {
  const state = walkIntoSide(tracker(turnFixture()));
  assert.equal(state.status,'estimated');
  assert.equal(state.candidates[0].arcId,'2:f');
});

test('movement toward a restricted edge is withheld even when a nearby permitted edge also fits', () => {
  const t = tracker(turnFixture(true), { ...policy, allowUnverified: true });
  assert.ok(!t.graph().arcs.has('2:f'));
  const state = walkIntoSide(t);
  assert.equal(state.status,'movement-unresolved');
  assert.match(state.reason,/excluded connection/);
  assert.equal(state.estimate,undefined);
});

test('unknown access, inaccessible steps, one-way and room scopes apply to positioning candidates', () => {
  const p = fixture([node('a',0,0,'door'),node('b',0,2),node('c',0,4),node('d',0,6),node('e',0,8)],
    [edge('a','b',{destinationRooms:['room'],oneWay:true}),edge('b','c',{access:'unknown'}),
      edge('c','d',{accessibility:'inaccessible'}),edge('d','e',{destinationRooms:['other']})]);
  const t = tracker(p);
  assert.equal(t.anchor('a').status,'unavailable');
  assert.equal(t.anchor('a',1,{originRoom:'room'}).status,'waiting-motion');
  assert.ok(!t.graph().arcs.has('0:r'));
  assert.ok(!t.graph().arcs.has('1:f'));
  const preview = tracker(p,{ ...policy,allowUnverified:true });
  assert.ok(preview.graph().arcs.has('1:f'));
  assert.ok(!preview.graph().arcs.has('2:f'));
  assert.equal(preview.anchor('d').status,'unavailable');
  assert.equal(tracker(p,{mode:'confirmed-accessible',allowUnverified:true}).graph().arcs.size,0);
});

test('stationary rotation cannot move the marker, and repositioning requires a new anchor', () => {
  const t=tracker(straight());
  t.anchor('a'); t.step(10,1);
  t.put(sample(420,{yaw:5,rotationRate:80,acceleration:0}));
  assert.equal(t.state().traveled,POSITIONING.stepMeters);
  assert.equal(t.put(sample(520,{pitch:40})).reason,'phone repositioned');
  assert.equal(t.state().estimate,undefined);
  assert.equal(t.state().needsAnchor,true);
});

test('a gradual phone reposition cannot masquerade as a walking turn', () => {
  const t = tracker(straight());
  t.anchor('a');
  t.step(10, 1);
  // Every adjacent tilt change is small, but together they indicate the phone was put away or picked up.
  for (const [at, pitch] of [[420, 5], [520, 11], [620, 17], [720, 23]]) {
    assert.equal(t.put(sample(at, { pitch })).needsAnchor, false);
  }
  const changed = t.put(sample(820, { pitch: 29 }));
  assert.equal(changed.reason, 'phone repositioned');
  assert.equal(changed.needsAnchor, true);
  assert.equal(changed.estimate, undefined);
  const steps = t.put({ type: 'steps', at: 830, total: 2 });
  assert.equal(steps.traveled, POSITIONING.stepMeters);
  assert.equal(steps.estimate, undefined);
});

test('normal small tilts and samples before a new anchor do not falsely indicate a carry change', () => {
  const t = tracker(straight());
  t.put(sample(10, { pitch: -30 }));
  t.put(sample(50));
  t.anchor('a', 100);
  for (const [at, pitch] of [[110, 0], [210, 6], [310, -5], [410, 7]]) {
    assert.equal(t.put(sample(at, { pitch })).needsAnchor, false);
  }
  assert.equal(t.put({ type: 'steps', at: 420, total: 1 }).status, 'estimated');
});

test('an attitude jump without gyroscope support is excluded from heading instead of being applied as a turn', () => {
  // Recorded iOS pattern: yaw changed 26.6 degrees in 80 ms while the rotation rate was 50 and 27 deg/s.
  const t=tracker(straight());
  t.anchor('a'); t.step(10,1);
  t.put(sample(420,{rotationRate:50}));
  const jumped=t.put(sample(500,{yaw:26.6,rotationRate:27}));
  assert.equal(jumped.reason,'unsupported attitude jump excluded from heading');
  assert.equal(jumped.needsAnchor,false);
  assert.equal(jumped.attitudeJumps,1);
  assert.equal(jumped.turn,0);
  assert.ok(Math.abs(jumped.lastAttitudeJump.turn-26.6)<1e-9);
  assert.ok(Math.abs(jumped.lastAttitudeJump.supported-.08*50)<1e-9);
  // Later samples continue in the shifted frame: the straight walk still fits and carries the allowance.
  const before=jumped.uncertaintyMeters;
  const next=t.step(600,2,{yaw:26.6,rotationRate:5});
  assert.equal(next.status,'estimated');
  assert.equal(next.traveled,2*POSITIONING.stepMeters);
  assert.ok(next.uncertaintyMeters>before+POSITIONING.stepErrorMeters+POSITIONING.stepMeters*POSITIONING.headingDriftPerMeter);
  assert.equal(next.turnAllowance,0);
  // A supported turn of the same size is a real turn.
  const supported=tracker(straight());
  supported.anchor('a'); supported.step(10,1);
  supported.put(sample(420,{rotationRate:300}));
  assert.ok(Math.abs(supported.put(sample(500,{yaw:26.6,rotationRate:300})).turn-26.6)<1e-9);
  // Repeated unsupported jumps make the reference unusable.
  let state;
  for(let i=1;i<=POSITIONING.maxAttitudeJumps+1;i++) state=t.put(sample(1000+i*80,{yaw:26.6+i*30,rotationRate:5}));
  assert.equal(state.reason,'attitude reference unstable');
  assert.equal(state.needsAnchor,true);
});

test('heading wraparound, stale and delayed motion, and missing sensors do not create synthetic steps', () => {
  assert.equal(headingDelta(359,1),2);
  const t=tracker(straight());
  t.anchor('a'); t.put(sample(10,{yaw:359}));
  assert.equal(t.step(110,1,{yaw:1}).status,'estimated');
  const old=t.put(sample(50));
  assert.equal(old.reason,'out-of-order event');
  assert.equal(old.traveled,POSITIONING.stepMeters);
  assert.equal(t.put({type:'steps',at:3200,total:7}).status,'uncertain');
  assert.equal(t.state().estimate,undefined);
  assert.equal(t.state().traveled,POSITIONING.stepMeters);
  t.anchor('a',3300);
  assert.equal(t.put({type:'unavailable',at:3400}).status,'unavailable');
});

test('a turn inside one batch must fit a connected corridor, and stale estimates require correction', () => {
  const t=tracker(straight());
  t.anchor('a');
  for(const i of [0,1,2,3,4,5])t.put(sample(10+i*100,{yaw:i*10,rotationRate:120}));
  // A 50 degree turn has no corridor on a straight hallway.
  assert.equal(t.put({type:'steps',at:515,total:2}).status,'movement-unresolved');
  const side=tracker(turnFixture());
  side.anchor('a');
  for(let i=0;i<=6;i++) side.put(sample(10+i*100,{yaw:Math.min(90,i*30),rotationRate:300}));
  // One callback with three steps: one step along the entrance hall, then the turn into the side hall.
  const turned=side.put({type:'steps',at:620,total:3});
  assert.equal(turned.status,'estimated');
  assert.equal(turned.candidates[0].arcId,'2:f');
  assert.deepEqual(turned.candidates[0].spans.map(span=>span.arcId),['0:f','2:f']);
  const stale=tracker(straight());
  stale.anchor('a'); stale.step(10,1);
  assert.equal(stale.put({type:'tick',at:11000}).status,'uncertain');
  assert.equal(stale.state().estimate,undefined);
});

test('drift expires a long estimate and manual correction resets candidates, references, and uncertainty', () => {
  const t=tracker(straight());
  t.anchor('a');
  for(let i=1;i<=36;i++) t.step(400*i,i);
  assert.equal(t.state().status,'uncertain');
  assert.equal(t.state().estimate,undefined);
  const corrected=t.anchor('a',15000);
  assert.equal(corrected.uncertaintyMeters,POSITIONING.preliminaryMapMeters);
  assert.equal(corrected.traveled,0);
  assert.deepEqual(corrected.steps,{observed:0,admitted:0,placed:0,unattributed:0,latched:0,beforeAnchor:0,batches:0,admittedBatches:0,placedBatches:0});
  // The anchor does not restart the sensor session: the cumulative counter continues.
  assert.equal(corrected.total,36);
  assert.ok(corrected.motion.length>0);
  // A repeated total after the anchor starts the next counting interval.
  t.put({type:'steps',at:15050,total:36});
  assert.equal(t.step(15100,37).status,'estimated');
});

test('several doorways require explicit selection, without inferring one from the route', () => {
  const p=fixture([node('first',0,0,'door'),node('second',3,0,'door'),node('h',3,5)],
    [edge('first','h'),edge('second','h')]);
  p.rooms=[{id:'room',floor:'1',doors:['first','second']}];
  assert.deepEqual(startingDoors(p,'room').map(n=>n.id),['first','second']);
  const t=tracker(p);
  assert.equal(t.step(10,1).status,'waiting-anchor');
  t.anchor('second',400,{originRoom:'room'});
  assert.equal(t.step(410,1).candidates[0].arcId,'1:f');
});

test('stairs or elevator suspension discards counts and resumes only at the manually confirmed landing', () => {
  for(const connector of ['stairs','elevator']){
    const p=fixture([node('a',0,0,'entrance'),node('landing',0,5,connector),node('exit',0,5,connector,'2'),
      node('h',0,10,'hallway','2')],[edge('a','landing'),edge('landing','exit',{kind:connector}),edge('exit','h')]);
    const t=tracker(p); t.anchor('a'); t.step(10,1);
    t.put({type:'pause',at:350});
    assert.equal(t.step(400,6).status,'paused');
    assert.equal(t.state().total,1);
    t.floor('2');
    t.put({type:'subscribed',at:990});
    t.anchor('exit',1000);
    // The first count of a new iOS step session may include steps from before it started.
    const startup=t.step(1010,1);
    assert.equal(startup.status,'withheld');
    assert.equal(startup.rejections['startup-batch'],1);
    assert.equal(startup.traveled,0);
    assert.equal(t.step(1400,2).estimate.floorId,'2');
  }
});

const privatePackage = path.join(__dirname, '../src/data/unity-hall.json');
test('private entrance anchors use the current package and keep preliminary edges behind the accepted preview policy',
  { skip: !fs.existsSync(privatePackage) }, () => {
    const pkg = require('./load-indoor-modules.cjs').loadIndoor('package-format').decodeIndoorPackage(JSON.parse(fs.readFileSync(privatePackage, 'utf8')));
    assert.equal(pkg.revision, 'phase-3-preliminary-5');
    const entrance = pkg.nodes.find(entry => entry.kind === 'entrance' && entry.floor === 'floor-2');
    const t = tracker(pkg, { ...policy, allowUnverified: true });
    t.floor(entrance.floor);
    assert.equal(t.anchor(entrance.id).candidates.length, 1);
    const firstStep = t.step(10, 1);
    assert.equal(firstStep.status, 'estimated');
    assert.equal(firstStep.estimate.floorId, entrance.floor);
    const strict = tracker(pkg);
    strict.floor(entrance.floor);
    assert.equal(strict.anchor(entrance.id).status, 'unavailable');
  });

test('versioned traces replay deterministically, including pause and re-anchor, with a hard buffer limit', () => {
  const p=straight(), t=tracker(p);
  t.anchor('a'); t.step(10,1);
  t.put({type:'pause',at:350}); t.put({type:'subscribed',at:390}); t.anchor('a',400);
  t.put({type:'steps',at:405,total:0}); t.step(410,1);
  const trace=JSON.parse(JSON.stringify(t.trace));
  assert.equal(replayPositioning(p,trace).at(-1).status,'estimated');
  assert.deepEqual(replayPositioning(p,trace),replayPositioning(p,trace));
  assert.throws(()=>replayPositioning({...p,revision:'new'},trace),/original building package/);
  for(let i=0;i<POSITION_TRACE_LIMIT;i++)t.put({type:'tick',at:1000+i});
  assert.equal(t.trace.entries.length,POSITION_TRACE_LIMIT);
  assert.equal(t.trace.limited,true);
});

function sensorHarness({ available=true, defer=false, platform='ios' }={}) {
  const source = fs.readFileSync(path.join(__dirname,'../src/hooks/use-indoor-positioning.ts'),'utf8');
  const js = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText;
  const exports={}, counts={motion:0,steps:0,removed:0,permission:0}, effects=[], writes=[];
  const events={};
  let clock=0, released;
  const timers=[];
  const appListeners = new Set();
  events.app = state => [...appListeners].forEach(listener => listener(state));
  const app={currentState:'active',addEventListener:(_,handler)=>{
    appListeners.add(handler);
    return {remove:()=>appListeners.delete(handler)};
  }};
  const dependencies={
    'expo-constants':{__esModule:true,default:{executionEnvironment:'storeClient'},ExecutionEnvironment:{StoreClient:'storeClient'}},
    'expo-sensors':{
      DeviceMotion:{isAvailableAsync:async()=>available,setUpdateInterval(){},addListener(handler){
        counts.motion++;events.motion=handler;return {remove(){counts.removed++;}};
      }},
      Pedometer:{isAvailableAsync:()=>defer?new Promise(resolve=>{released=resolve;}):Promise.resolve(available),
        getPermissionsAsync:async()=>{counts.permission++;return {granted:true};},watchStepCount(handler){
          counts.steps++;events.steps=handler;return {remove(){counts.removed++;}};
        }},
    },
    react:{useState:init=>[init,value=>writes.push(value)],useRef:current=>({current}),useEffect:effect=>effect && effects.push(effect)},
    'react-native':{AppState:app,Platform:{OS:platform},Share:{}},
    '../indoor/indoor-positioning':loadIndoor('indoor-positioning'),
    '../indoor/automation-session':loadIndoor('automation-session'),
    '../indoor/raw-location':loadIndoor('raw-location'),
    '../indoor/adaptive-stride':loadIndoor('adaptive-stride'),
  };
  // The real shared step session, on the mocked pedometer, with timers the test runs explicitly.
  const sessionJs = ts.transpileModule(fs.readFileSync(path.join(__dirname,'../src/indoor/step-session.ts'),'utf8'),
    {compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText;
  const stepSession={};
  vm.runInNewContext(sessionJs,{exports:stepSession,require:name=>dependencies[name],performance:{now:()=>++clock},
    setTimeout:(fn,ms)=>{const timer={fn,ms};timers.push(timer);return timer;},clearTimeout:timer=>{const i=timers.indexOf(timer);if(i>=0)timers.splice(i,1);}});
  stepSession.stepSessionInfo=stepSession.stepSessionInfo;
  dependencies['../indoor/step-session']=stepSession;
  vm.runInNewContext(js,{exports,require:name=>dependencies[name],performance:{now:()=>++clock},setInterval:()=>1,clearInterval(){}});
  return {counts,events,app,writes,rawFixes:dependencies['../indoor/raw-location'],advance:ms=>{clock+=ms;return clock;},stepSession,
    motionEvent:exports.motionEvent,runTimers:()=>{for(const timer of timers.splice(0))timer.fn();},release:()=>released(true),mount:(active)=>{
    exports.useIndoorPositioning({active,graph:positioningGraph(straight(),'1',policy),anchor:{nodeId:'a'},anchorKey:'a',
      frameKey:'1',buildingId:'synthetic',policy,stepMeters:POSITIONING.stepMeters});
    // The sensor session effect first, then the anchor effect.
    const [session,...rest]=effects.splice(0);
    const cleanup=session();
    for(const effect of rest) effect();
    return cleanup;
  }};
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('the live indoor sensor session consumes fresh raw fixes and unsubscribes on background', async () => {
  const h=sensorHarness();
  const cleanup=h.mount(true);
  await flush();
  h.events.steps({steps:0});
  for(let i=0;i<4;i++) {
    const time=h.advance(100);
    h.events.motion({rotation:{alpha:0,beta:0,gamma:0,timestamp:time/1000}, orientation:0,
      acceleration:{x:1,y:0,z:0},accelerationIncludingGravity:{x:1,y:0,z:10},
      rotationRate:{alpha:0,beta:0,gamma:0}});
  }
  h.events.steps({steps:1});
  const before=h.writes.filter(value=>value?.state).at(-1).state;
  assert.equal(before.status,'estimated');
  const fix=fromLocal({lat0:42,lng0:-71},{x:0,y:5});
  h.rawFixes.publishRawFix({coords:{latitude:fix.lat,longitude:fix.lng,accuracy:2},timestamp:Date.now()});
  const after=h.writes.filter(value=>value?.state).at(-1).state;
  assert.ok(after.candidates[0].offset>before.candidates[0].offset);
  assert.equal(after.traveled,before.traveled);
  h.events.app('background');
  const writes=h.writes.length;
  h.rawFixes.publishRawFix({coords:{latitude:fix.lat,longitude:fix.lng,accuracy:2},timestamp:Date.now()});
  assert.equal(h.writes.length,writes);
  cleanup();
});

test('standalone Android and iOS subscribe to available motion sensors and interpret gyro axes', async () => {
  for (const platform of ['android', 'ios']) {
    const h = sensorHarness({ platform });
    const cleanup = h.mount(true);
    await flush();
    assert.equal(h.counts.motion, 1);
    assert.equal(h.counts.steps, 1);
    const sample = h.motionEvent({ rotation: { alpha: 0, beta: 0, gamma: 0, timestamp: 1 },
      acceleration: { x: 0, y: 0, z: 0 }, accelerationIncludingGravity: { x: 0, y: 0, z: 10 },
      rotationRate: platform === 'android' ? { alpha: 1, beta: 2, gamma: 3 } : { alpha: 3, beta: 2, gamma: 1 },
      orientation: 0 }, 100);
    assert.equal(sample.verticalRate, 3);
    cleanup();
    h.runTimers();
  }
});

test('opt-out and missing sensors do not subscribe or request permission', async () => {
  for(const enabled of [false,true]){
    const h=sensorHarness({available:false});
    const cleanup=h.mount(enabled);
    await flush();
    assert.deepEqual(h.counts,{motion:0,steps:0,removed:0,permission:0});
    cleanup?.();
  }
});

test('sensor lifecycle removes both listeners on background and discards late starters on exit', async () => {
  const h=sensorHarness();
  const cleanup=h.mount(true);
  await flush();
  assert.equal(h.counts.motion,1);
  assert.equal(h.counts.steps,1);
  h.app.currentState='background';h.events.app('background');cleanup();
  // Backgrounding invalidates the retained counter immediately.
  assert.equal(h.counts.removed,2);
  assert.equal(h.stepSession.stepSessionInfo().listeners,0);
  assert.equal(h.stepSession.stepSessionInfo().closing,false);
  h.runTimers();
  assert.equal(h.counts.removed,2);
  assert.equal(h.stepSession.stepSessionInfo().active,false);
  const pending=sensorHarness({defer:true});
  const exit=pending.mount(true);exit();pending.release();
  await flush();
  assert.deepEqual(pending.counts,{motion:0,steps:0,removed:0,permission:0});
});

// Recorded iOS Expo Go pattern: CMPedometer totals every ~2.57 s with 4-6 steps, repeated totals while standing,
// and a first callback 0.4-0.7 s after subscribing that already contains several steps.
function walk(t, from, until, overrides = {}) {
  for (let at = from; at <= until; at += 50) t.put(sample(at, overrides));
}
function stand(t, from, until) {
  for (let at = from; at <= until; at += 50) t.put(sample(at, { acceleration: .05 }));
}

test('recorded iOS cadence: 2.57 s batches are admitted, repeated totals carry no movement, startup counts are not placed', () => {
  const t = tracker(straight());
  t.anchor('a', 0);
  t.put({ type: 'subscribed', at: 0 });
  walk(t, 0, 600);
  const startup = t.put({ type: 'steps', at: 600, total: 4 });
  assert.equal(startup.status, 'withheld');
  assert.equal(startup.lastRejection.reason, 'startup-batch');
  assert.equal(startup.traveled, 0);
  assert.equal(startup.candidates.length, 1);
  assert.ok(Math.abs(startup.uncertaintyMeters - (POSITIONING.preliminaryMapMeters + 4 * POSITIONING.stepMeters)) < 1e-9);
  walk(t, 650, 3170);
  const first = t.put({ type: 'steps', at: 3170, total: 8 });
  assert.equal(first.status, 'estimated');
  stand(t, 3220, 5740);
  const repeated = t.put({ type: 'steps', at: 5740, total: 8 });
  assert.equal(repeated.traveled, first.traveled);
  assert.equal(repeated.status, 'estimated');
  walk(t, 5790, 8310);
  const second = t.put({ type: 'steps', at: 8310, total: 13 });
  assert.equal(second.status, 'estimated');
  assert.deepEqual(second.steps, { observed: 13, admitted: 9, placed: 9, unattributed: 4, latched: 0, beforeAnchor: 0, batches: 3, admittedBatches: 2, placedBatches: 2 });
  assert.ok(Math.abs(second.traveled - 9 * POSITIONING.stepMeters) < 1e-9);
  assert.equal(second.rejections['startup-batch'], 1);
  // A repeated total is never counted twice, and observed totals are never fabricated into extra movement.
  assert.equal(t.put({ type: 'steps', at: 10880, total: 13 }).traveled, second.traveled);
});

test('counts spanning an anchor are charged unless continuous motion shows standing still before it', () => {
  const still = tracker(straight());
  still.put({ type: 'subscribed', at: 0 });
  stand(still, 0, 1000);
  still.put({ type: 'steps', at: 1000, total: 0 });
  stand(still, 1050, 1500);
  still.anchor('a', 1500);
  walk(still, 1550, 3570);
  const exempt = still.put({ type: 'steps', at: 3570, total: 4 });
  assert.equal(exempt.status, 'estimated');
  assert.equal(exempt.steps.admitted, 4);

  const moving = tracker(straight());
  moving.put({ type: 'subscribed', at: 0 });
  walk(moving, 0, 1000);
  moving.put({ type: 'steps', at: 1000, total: 0 });
  walk(moving, 1050, 1500);
  moving.anchor('a', 1500);
  walk(moving, 1550, 3570);
  const spans = moving.put({ type: 'steps', at: 3570, total: 4 });
  assert.equal(spans.status, 'withheld');
  assert.equal(spans.lastRejection.reason, 'spans-anchor');
  assert.equal(spans.steps.unattributed, 4);
  assert.equal(spans.traveled, 0);
  assert.equal(spans.needsAnchor, false);
});

test('late callbacks after a pause and counter restarts never move the estimate', () => {
  const t = tracker(straight());
  t.anchor('a', 0);
  t.put({ type: 'subscribed', at: 0 });
  walk(t, 0, 600);
  t.put({ type: 'steps', at: 600, total: 4 });
  t.put({ type: 'pause', at: 700 });
  const late = t.put({ type: 'steps', at: 800, total: 9 });
  assert.equal(late.reason, 'step update outside an active step session');
  assert.equal(late.total, 4);
  assert.equal(late.steps.observed, 4);
  t.put({ type: 'subscribed', at: 900 });
  assert.equal(t.state().total, 0);
  t.anchor('a', 950);
  walk(t, 950, 1500);
  t.put({ type: 'steps', at: 1500, total: 5 });
  walk(t, 1550, 4070);
  t.put({ type: 'steps', at: 4070, total: 9 });
  const restarted = t.put({ type: 'steps', at: 6640, total: 2 });
  assert.equal(restarted.reason, 'step counter restarted');
  assert.equal(restarted.needsAnchor, true);
  assert.equal(restarted.estimate, undefined);
  assert.equal(restarted.total, 2);
});

test('after unplaced startup steps, a turn is recovered within the unplaced distance without adding uncertainty', () => {
  // Recorded Floor 4 pattern: 6 startup steps unplaced on a 4.2 m approach, then a 4-step batch after a ~75 degree turn.
  const p = fixture([node('a', 0, 0, 'entrance'), node('j', 0, 4.2), node('east', 10, 4.2), node('north', 0, 20)],
    [edge('a', 'j'), edge('j', 'east'), edge('j', 'north')]);
  const t = tracker(p);
  t.anchor('a', 0);
  t.put({ type: 'subscribed', at: 0 });
  walk(t, 0, 600);
  const startup = t.put({ type: 'steps', at: 600, total: 4 });
  assert.equal(startup.status, 'withheld');
  const withheld = startup.uncertaintyMeters;
  // Physically consistent: keep walking north to the junction, turn there, then walk east.
  walk(t, 650, 1500);
  for (let i = 0; i <= 8; i++) t.put(sample(1550 + i * 50, { yaw: Math.min(90, i * 11.25), rotationRate: 230 }));
  walk(t, 2000, 3170, { yaw: 90 });
  const turned = t.put({ type: 'steps', at: 3170, total: 8 });
  assert.equal(turned.status, 'estimated');
  assert.equal(turned.candidates[0].arcId, '1:f');
  // Only the admitted batch adds model terms; the shifted distance is not reported as observed movement.
  assert.ok(Math.abs(turned.traveled - 4 * POSITIONING.stepMeters) < 1e-9);
  // The shift starts at the nearest point from which the whole batch fits (2.15 m of the 2.6 m unplaced); that part
  // of the range ahead is released, never counted twice. The mapping floor and the batch's own terms remain.
  assert.ok(Math.abs(turned.along.unobserved - 4 * POSITIONING.stepMeters) < 1e-9);
  assert.ok(turned.along.released > 2 && turned.along.released <= 4 * POSITIONING.stepMeters);
  assert.ok(turned.uncertaintyMeters < withheld);
  assert.equal(turned.uncertainty.mapping, POSITIONING.preliminaryMapMeters);
  assert.ok(turned.candidates[0].behind >= 4 * POSITIONING.stepErrorMeters - 1e-9);
  assert.ok(Math.abs(turned.uncertaintyMeters - Object.values(turned.uncertainty).reduce((a, b) => a + b, 0)) < 1e-9);
  // The batch's own travel crosses the junction; the shifted part before it is not drawn as observed.
  const spanned = turned.candidates[0].spans.reduce((sum, span) => sum + span.to - span.from, 0);
  assert.ok(Math.abs(spanned - 4 * POSITIONING.stepMeters) < 1e-6);
  assert.equal(turned.candidates[0].spans.at(-1).arcId, '1:f');
  // Without unplaced steps, the same turn from the anchor does not fit: slack is never invented.
  const fresh = tracker(p);
  fresh.anchor('a', 0);
  for (let i = 0; i <= 10; i++) fresh.put(sample(10 + i * 50, { yaw: Math.min(90, i * 9), rotationRate: 180 }));
  walk(fresh, 560, 2530, { yaw: 90 });
  assert.equal(fresh.put({ type: 'steps', at: 2530, total: 4 }).status, 'movement-unresolved');
});
