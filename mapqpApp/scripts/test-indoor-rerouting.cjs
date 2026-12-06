const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const { coordinateAutomation, initialAutomation } = loadIndoor('indoor-automation');
const { automationStep, calculateRecovery, initialAutomationMemory } = loadIndoor('indoor-pipeline');
const { deviationObservation } = loadIndoor('indoor-deviation');
const { generateIndoorInstructions } = loadIndoor('indoor-instructions');
const { initialIndoorProgress, updateIndoorProgress } = loadIndoor('indoor-progress');
const { positioningGraph } = loadIndoor('indoor-positioning');
const { routeIndoors } = loadIndoor('indoor-routing');
const { fromLocal } = loadIndoor('plan-alignment');
const { captureConnectorApproach, landingFromConnectorApproach } = loadIndoor('indoor-vertical-reroute');

function positionAtNode(graph,node) {
  const arc=[...graph.arcs.values()].find(item=>item.from.id===node.id || item.to.id===node.id);
  assert.ok(arc,`no corridor connects to ${node.id}`);
  return {status:'estimated',needsAnchor:false,
    candidates:[{arcId:arc.id,offset:arc.from.id===node.id?0:arc.meters}],
    lastMoveAt:1000,uncertaintyMeters:1,estimate:{floorId:node.floor,point:node}};
}

function fixture() {
  const geo = (x, y) => fromLocal({lat0: 42, lng0: -71}, {x, y});
  const node = (id, x, y, kind = 'hallway') => ({id, floor:'1', kind, access:'public', ...geo(x,y)});
  const nodes = [node('start',0,0), node('turn',10,0), node('door',20,0,'door'), node('wrong',0,25)];
  const edge = (from, to) => ({from, to, kind:'walk', access:'public', accessibility:'accessible'});
  const pkg = {schemaVersion:1, buildingId:'reroute-fixture', revision:'rev1', name:'Fixture', outdoorBuildingName:'Fixture',
    mapping:{status:'preliminary'}, floors:[{id:'1', ordinal:1, label:'Floor 1'}], nodes,
    edges:[edge('start','turn'), edge('start','wrong'), edge('turn','door')], entrances:[],
    rooms:[{id:'target', number:'100', name:'Target', floor:'1', doors:['door']}]};
  const destination = {kind:'room', buildingId:pkg.buildingId, roomId:'target'};
  const options = {mode:'shortest-time', allowUnverified:true, elevatorWaitSeconds:30};
  const origin = {kind:'node', buildingId:pkg.buildingId, revision:pkg.revision, floorId:'1', nodeId:'start'};
  const route = routeIndoors(pkg, {origin, destination, options});
  assert.equal(route.status,'route',JSON.stringify(route));
  const progress = updateIndoorProgress(initialIndoorProgress(destination),
    {type:'route', route, instructions:generateIndoorInstructions(route,pkg.floors)});
  return {pkg, destination, options, route, progress, graph:positioningGraph(pkg,'1',options,'target')};
}

function wrongHallPosition(at, traveled, changes={}) {
  return {status:'estimated', estimate:{floorId:'1'}, anchor:{nodeId:'start'}, lastMoveAt:at,
    traveled, uncertaintyMeters:1, needsAnchor:false,
    candidates:[{arcId:'1:f', offset:traveled+2, spans:[{arcId:'1:f',from:traveled+1,to:traveled+2}]}], ...changes};
}

function runObservation(f, memory, at, traveled, changes={}) {
  const journey = f.progress.journey;
  const position = wrongHallPosition(at, traveled, changes);
  const observation = deviationObservation(f.graph, position, journey, at);
  return automationStep(memory, {automatic:true, automaticConflict:false, journey,
    step:journey.instructions[journey.next], graph:f.graph,
    evidenceRoute:loadIndoor('automation-evidence').automationRoute(f.pkg,f.graph,journey),
    active:true, arrived:false, reviewing:false, focused:true, foreground:true, journeyCurrent:true,
    hasAnchor:true, position, observation, scope:'test', now:at, changingFloors:false,
    suspendPosition:false, announced:'', pkg:f.pkg});
}

test('sustained wrong-hall movement replaces the route from the estimated position and can turn back', () => {
  const f = fixture();
  let memory = initialAutomationMemory(), result;
  for (let i=0; i<5; i++) {
    result = runObservation(f, memory, 1000+2000*i, 3*i);
    memory = result.memory;
    if (i<4) assert.ok(!result.commands.some(command => command.action?.type === 'automatic-recalculate'));
  }
  const requested = result.commands.find(command => command.action?.type === 'automatic-recalculate')?.action;
  assert.ok(requested, 'consistent off-route movement requests a replacement');
  assert.equal(requested.location.endpoint.direction, undefined, 'previous heading does not prevent turning around');
  const pending = updateIndoorProgress(f.progress, requested);
  assert.equal(pending.journey, undefined, 'obsolete directions are removed during recalculation');
  const calculation = calculateRecovery(f.pkg,pending.recovery,f.destination,undefined,()=>true,()=>9000);
  const updated = updateIndoorProgress(pending,calculation.action);
  assert.ok(updated.journey);
  assert.equal(updated.journey.route.legs[0].traversals[0].edgeIndex,1);
  assert.equal(updated.journey.route.legs[0].traversals[0].reversed,true);
  assert.equal(updated.journey.route.destination.requested.roomId,'target');
  assert.equal(updated.journey.route.options.mode,'shortest-time');
  assert.equal(updated.journey.lastManual.id,'start', 'an estimated reroute does not claim a new confirmed waypoint');
  const newJourney=updated.journey;
  const matched=loadIndoor('automation-evidence').automationRoute(f.pkg,f.graph,newJourney);
  const arc=f.graph.arcs.get('1:r');
  assert.equal(matched.legs[0].arcId,'1:r');
  assert.ok(Math.abs(matched.legs[0].from-(arc.meters-14))<.0001);
  const returnPosition={...wrongHallPosition(10000,1), anchor:newJourney.inferredStart,
    candidates:[{arcId:'1:r',offset:matched.legs[0].from+1,
      spans:[{arcId:'1:r',from:matched.legs[0].from,to:matched.legs[0].from+1}]}]};
  assert.equal(deviationObservation(f.graph,returnPosition,newJourney,10000)?.onRoute,true,
    'the route and tracker agree after turning back from an inferred edge origin');
});

test('ambiguous movement can resolve before rerouting but uncertain observations do not trigger it', () => {
  const f = fixture();
  let result = runObservation(f, initialAutomationMemory(), 500, 0,
    {status:'ambiguous', candidates:[{arcId:'1:f',offset:2},{arcId:'0:f',offset:2}]});
  let memory = result.memory;
  for (let i=0; i<5; i++) {
    result = runObservation(f, memory,1000+2000*i,3*i);
    memory = result.memory;
  }
  assert.ok(result.commands.some(command => command.action?.type === 'automatic-recalculate'));
  memory = initialAutomationMemory();
  for (let i=0; i<8; i++) {
    result = runObservation(f,memory,1000+2000*i,3*i,{uncertaintyMeters:9});
    memory = result.memory;
    assert.ok(!result.commands.some(command => command.action?.type === 'automatic-recalculate'));
  }
});

test('wrong-hall evidence reroutes even when the current instruction is to board a connector', () => {
  let state = initialAutomation(), result;
  for (let i=0; i<5; i++) {
    const at=1000+2000*i;
    result = coordinateAutomation(state,{scope:'board',now:at,instruction:4,boundary:1,kind:'board',
      legs:[{arcId:'0:f',from:0,to:10}],eligible:true,
      observation:{at,uncertainty:1,traveled:3*i,onRoute:false,spans:[{arcId:'1:f',from:3*i,to:3*i+1}]}});
    state = result.state;
  }
  assert.equal(result.action?.kind,'reroute');
});

test('returning to the route, stale gaps, or a new journey scope do not inherit an earlier off-route streak', () => {
  function observe(state, at, traveled, scope='route-a', overrides={}) {
    return coordinateAutomation(state,{scope,now:at,instruction:0,boundary:1,kind:'horizontal',
      legs:[{arcId:'0:f',from:0,to:10}],eligible:true,
      observation:{at,uncertainty:1,traveled,onRoute:false,spans:[{arcId:'1:f',from:0,to:1}],...overrides}});
  }
  for(const reset of ['on-route','gap','scope']) {
    let state=initialAutomation(), result;
    for(let i=0;i<4;i++) { result=observe(state,1000+2000*i,3*i); state=result.state; }
    if(reset==='on-route') result=observe(state,9000,12,'route-a',{onRoute:true,spans:[]});
    else if(reset==='gap') result=observe(state,15000,12);
    else result=observe(state,9000,12,'route-b');
    assert.equal(result.action,undefined,reset);
    result=observe(result.state,reset==='gap'?17000:11000,15,reset==='scope'?'route-b':'route-a');
    assert.equal(result.action,undefined,reset);
  }
});

test('a cancelled or stale recovery cannot install an obsolete replacement route', () => {
  const f=fixture();
  let memory=initialAutomationMemory(), result;
  for(let i=0; i<5; i++) { result=runObservation(f,memory,1000+2000*i,3*i); memory=result.memory; }
  const action=result.commands.find(command=>command.action?.type==='automatic-recalculate').action;
  const pending=updateIndoorProgress(f.progress,action);
  const cancelled=updateIndoorProgress(pending,{type:'end'});
  const calculated=calculateRecovery(f.pkg,pending.recovery,f.destination,undefined,()=>true,()=>9000);
  assert.equal(updateIndoorProgress(cancelled,calculated.action),cancelled);
  const stale=calculateRecovery(f.pkg,pending.recovery,f.destination,undefined,()=>false,()=>9000);
  assert.equal(stale.record.committable,false);
  const invalid=updateIndoorProgress(pending,stale.action);
  assert.equal(invalid.journey,undefined);
});

test('rerouting after starting partway along a corridor survives routine confirmation and obeys one-way edges', () => {
  for (const oneWay of [false, true]) {
    const f=fixture();
    f.pkg.edges[1].oneWay=oneWay;
    const partial={kind:'edge', buildingId:f.pkg.buildingId, revision:f.pkg.revision,
      floorId:'1', edgeIndex:0, offsetMeters:2};
    const route=routeIndoors(f.pkg,{origin:partial,destination:f.destination,options:f.options});
    assert.equal(route.status,'route');
    f.progress=updateIndoorProgress(initialIndoorProgress(f.destination),{type:'route',route,
      instructions:generateIndoorInstructions(route,f.pkg.floors),
      inferredStart:{nodeId:'start',edge:{edgeIndex:0,offsetMeters:2},uncertaintyMeters:1}});
    let journey=f.progress.journey;
    assert.notEqual(journey.anchorNode.id,'start', 'the route starts at a virtual point on the corridor');
    const first=journey.instructions[journey.next];
    assert.notEqual(first.kind,'floor');
    f.progress=updateIndoorProgress(f.progress,{type:'confirm',generation:journey.generation,
      instructionId:first.id,nodeId:first.to.id});
    journey=f.progress.journey;
    assert.equal(journey.inferredStart.nodeId,'start');
    let memory=initialAutomationMemory(), result;
    for(let i=0;i<5;i++) { result=runObservation(f,memory,1000+2000*i,3*i); memory=result.memory; }
    const action=result.commands.find(command=>command.action?.type==='automatic-recalculate')?.action;
    assert.ok(action, 'the real positioning anchor matches the route start after a confirmation');
    const pending=updateIndoorProgress(f.progress,action);
    const calculated=calculateRecovery(f.pkg,pending.recovery,f.destination,undefined,()=>true,()=>9000);
    const updated=updateIndoorProgress(pending,calculated.action);
    if(oneWay) {
      assert.equal(updated.journey,undefined);
      assert.ok(updated.failure, 'a one-way corridor cannot be reversed');
    } else {
      assert.equal(updated.journey.route.legs[0].traversals[0].reversed,true);
    }
  }
});

test('a unique Unity stair approach can start a new route on the detected floor', () => {
  const pkg=loadIndoor('package-format').decodeIndoorPackage(require('../src/data/unity-hall.json'));
  const graph=positioningGraph(pkg,'floor-1',{mode:'shortest-time',allowUnverified:true});
  const stairs=pkg.nodes.find(node=>node.id==='floor-1-stop-a');
  const position=positionAtNode(graph,stairs);
  const approach=captureConnectorApproach(pkg,graph,position,'journey-a',1000);
  assert.equal(approach.source,stairs.id);
  const landing=landingFromConnectorApproach(pkg,approach,'journey-a','floor-3',20000);
  assert.equal(landing.node.id,'floor-3-stop-a');
  assert.equal(landing.endpoint.uncertaintyMeters,3);
  const target=pkg.rooms.find(room=>room.number==='520');
  assert.ok(target);
  const replacement=routeIndoors(pkg,{origin:landing.endpoint,
    destination:{kind:'room',buildingId:pkg.buildingId,roomId:target.id},
    options:{mode:'shortest-time',allowUnverified:true,elevatorWaitSeconds:30}});
  assert.equal(replacement.status,'route');
  assert.equal(replacement.origin.node.id,'floor-3-stop-a');
  assert.equal(replacement.destination.requested.roomId,target.id);
});

test('connector approach and landing reject uncertain, stale, changed-scope or ambiguous evidence', () => {
  const pkg=loadIndoor('package-format').decodeIndoorPackage(require('../src/data/unity-hall.json'));
  const graph=positioningGraph(pkg,'floor-1',{mode:'shortest-time',allowUnverified:true});
  const stairs=pkg.nodes.find(node=>node.id==='floor-1-stop-a');
  const elevator=pkg.nodes.find(node=>node.id==='floor-1-stop-e1');
  const valid=positionAtNode(graph,stairs);
  const capture=position=>captureConnectorApproach(pkg,graph,position,'journey-a',1000);
  for(const invalid of [{status:'ambiguous'},{needsAnchor:true},{candidates:[]},{uncertaintyMeters:6},
    {lastMoveAt:-10000},{lastMoveAt:NaN},{estimate:{floorId:'floor-2',point:stairs}},
    {estimate:{floorId:'floor-1',point:undefined}},{estimate:{floorId:'floor-1',point:{lat:NaN,lng:0}}},
    {candidates:[{arcId:'missing:f',offset:0}]},
    {candidates:[{...valid.candidates[0],offset:NaN}]}]) assert.equal(capture({...valid,...invalid}),undefined);
  assert.equal(capture(positionAtNode(graph,elevator)),undefined,'nearby elevator landings cannot be distinguished');
  assert.equal(captureConnectorApproach(pkg,graph,valid,'journey-a',NaN),undefined);
  const approach=capture(valid);
  assert.equal(landingFromConnectorApproach(pkg,approach,'different','floor-3',20000),undefined);
  assert.equal(landingFromConnectorApproach(pkg,approach,'journey-a','floor-3',200000),undefined);
  assert.equal(landingFromConnectorApproach(pkg,approach,'journey-a','floor-1',20000),undefined);
  assert.equal(landingFromConnectorApproach({...pkg,revision:'new'},approach,'journey-a','floor-3',20000),undefined);
});

test('navigation panel retains the approach through pressure movement and invalidates it on cancellation, blur or scope change', () => {
  // Run the actual panel effect with controlled tracker and pressure snapshots, including its persistent refs.
  const source=fs.readFileSync(path.join(__dirname,'../src/components/indoor-navigation-panel.tsx'),'utf8').replace(/\r\n/g,'\n');
  const start='  useEffect(() => {\n    if (!active || arrived || reviewing || !journey || !step';
  const end='  }, [active, arrived, reviewing, journey, step, voice.focused';
  const a=source.indexOf(start), b=source.indexOf(end,a);
  assert.ok(a>=0 && b>a,'connector effect is present in the navigation panel');
  const body=source.slice(a+'  useEffect(() => {'.length,b);
  const names=['active','arrived','reviewing','journey','step','voice','combined','journeyStore','autoScope',
    'connectorApproach','connectorTrip','performance','suspendPosition','graph','tracker','pkg','floorSignal',
    'captureConnectorApproach','landingFromConnectorApproach','autoRerouteValidity','autoInvalidation','dispatch'];
  const compiled=new Function('env',`const {${names.join(',')}}=env; return (()=>{${
    ts.transpileModule(body,{compilerOptions:{target:ts.ScriptTarget.ES2020}}).outputText}})();`);
  const pkg=loadIndoor('package-format').decodeIndoorPackage(require('../src/data/unity-hall.json'));
  const graph=positioningGraph(pkg,'floor-1',{mode:'shortest-time',allowUnverified:true});
  const stairs=pkg.nodes.find(node=>node.id==='floor-1-stop-a');
  const make=()=> {
    const actions=[];
    const env={pkg,graph,active:true,arrived:false,reviewing:false,journey:{generation:4},step:{id:2},
      voice:{focused:true,foreground:true,speech:{cancel(){}}},combined:undefined,autoScope:'journey-a',
      connectorApproach:{current:undefined},connectorTrip:{current:undefined},autoRerouteValidity:{current:undefined},
      autoInvalidation:{current:0},suspendPosition:false,floorSignal:{verticalMovement:false},
      tracker:{sensor:'active',state:positionAtNode(graph,stairs)},
      now:1000,captureConnectorApproach,landingFromConnectorApproach,dispatch:action=>actions.push(action)};
    env.performance={now:()=>env.now};
    return {env,actions};
  };
  const drive=env=>{ compiled(env); env.now=2000; env.suspendPosition=true;
    env.floorSignal={verticalMovement:true,status:'moving'}; env.tracker={sensor:'active'}; compiled(env); };
  const ready=env=>{ env.now=10000; env.floorSignal={verticalMovement:true,status:'possible',estimate:'floor-3'}; compiled(env); };
  const good=make(); drive(good.env); ready(good.env);
  assert.equal(good.actions.length,1);
  assert.equal(good.actions[0].type,'automatic-recalculate');
  assert.equal(good.actions[0].location.endpoint.nodeId,'floor-3-stop-a');
  assert.equal(good.env.autoRerouteValidity.current.scope,'journey-a');
  for(const invalidation of ['cancel','blur','background','scope']) {
    const trial=make(); drive(trial.env);
    if(invalidation==='cancel') trial.env.active=false;
    if(invalidation==='blur') trial.env.voice.focused=false;
    if(invalidation==='background') trial.env.voice.foreground=false;
    if(invalidation==='scope') trial.env.autoScope='journey-b';
    compiled(trial.env);
    trial.env.active=true; trial.env.voice.focused=true; trial.env.voice.foreground=true;
    ready(trial.env);
    assert.equal(trial.actions.length,0,invalidation);
  }
});
