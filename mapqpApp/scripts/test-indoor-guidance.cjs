const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { compile: compileIndoor, loadIndoor } = require('./load-indoor-modules.cjs');
// The shared indoor pipeline compiled against a substitute routing module (other modules are the shared copies).
function pipelineWith(routing) {
  const exports = {};
  new Function('exports', 'require', compileIndoor('src/indoor/indoor-pipeline.ts', ts.ModuleKind.CommonJS))(exports,
    request => request === './indoor-routing' ? routing : loadIndoor(request.replace(/^\.\//, '')));
  return exports;
}

const { generateIndoorInstructions } = loadIndoor('indoor-instructions');
const { indoorInstructionText } = loadIndoor('indoor-presentation');
const { initialIndoorProgress, updateIndoorProgress } = loadIndoor('indoor-progress');
const { floorRouteFeatures } = loadIndoor('review-layers');
const { prepareIndoorLaunch, readIndoorLaunch, clearIndoorLaunch } = loadIndoor('indoor-launch');
const { routeIndoors } = loadIndoor('indoor-routing');
const { fromLocal } = loadIndoor('plan-alignment');
const floors = [1, 2, 3].map((ordinal) => ({ id: String(ordinal), ordinal, label: String(ordinal) }));
const room = (roomId, buildingId = 'test-hall') => ({ kind: 'room', roomId, buildingId });
function waypoint(id, x, y, floor = '1', kind = 'hallway', name) {
  return { id, floor, kind, name, ...fromLocal({ lat0: 42, lng0: -71 }, {x,y}) };
}
function walk(from,to,kind='walk') {
  return { from, to, edge: {kind}, horizontalMeters: from.floor===to.floor ? 5 : 0 };
}
function route(legs, origin = room('start'), destination = room('finish')) {
  return {status:'route',buildingId:'test-hall',revision:'manual-1',legs,warnings:[],
    options:{mode:'avoid-stairs',allowUnverified:true,elevatorWaitSeconds:30},
    origin:{requested:origin,node:legs[0].traversals[0].from},
    destination:{requested:destination,node:legs.at(-1).traversals.at(-1).to}};
}
const leg = (floorId, ...traversals) => ({kind:'floor',floorId,traversals});
const connector = (connectorKind, ...traversals) => ({kind:'transition',connectorKind,
  fromFloorId:traversals[0].from.floor,toFloorId:traversals.at(-1).to.floor,traversals});

function same() {
  const a=waypoint('a',0,0), b=waypoint('b',5,0.1), c=waypoint('c',10,0), d=waypoint('d',10,5),
    e=waypoint('e',15,5), door=waypoint('end',17,5,'1','door');
  return route([leg('1',walk(a,b),walk(b,c),walk(c,d),walk(d,e),walk(e,door,'door'))]);
}

function elevatorRoute() {
  const from=waypoint('a',0,0), e1=waypoint('e1',5,0,'1','elevator','Elevator E2');
  const e2=waypoint('e2',5,0,'2','elevator','Elevator E2'), e3=waypoint('e3',5,0,'3','elevator','Elevator E2');
  const to=waypoint('end',10,0,'3','door');
  return route([leg('1',walk(from,e1)),connector('elevator',walk(e1,e2,'elevator'),walk(e2,e3,'elevator')),
    leg('3',walk(e3,to,'door'))]);
}

test('walk instructions use actual geometry, skip minor vertices, preserve turns, and approach doors', () => {
  const r=same();
  const steps=generateIndoorInstructions(r,floors);
  assert.deepEqual(steps.map(({kind})=>kind),['walk','walk','walk','door','arrive']);
  assert.equal(steps[0].direction,'Follow the route');
  assert.equal(steps[0].meters,10);
  assert.equal(steps[0].to.id,'c');
  assert.equal(steps[1].direction,'Turn left');
  assert.equal(steps[2].direction,'Turn right');
  assert.equal(indoorInstructionText(steps[1],'imperial','degrees'),'Turn left 91 degrees and continue for about 16 feet.');
  assert.equal(indoorInstructionText(steps[2],'metric','natural'),'Turn right and continue for about 5 metres to the doorway.');
  assert.equal(indoorInstructionText(steps[3],'imperial','natural'),'Go through the doorway.');
  assert.equal(steps.at(-1).confirmLabel,'Confirm arrival');
  assert.deepEqual(generateIndoorInstructions({...r,bearing:135},floors),steps);
});

test('short parallel hallway offsets stay in one confirmation with all traversals and map vertices', () => {
  const a=waypoint('a',0,0), b=waypoint('b',5,0), c=waypoint('c',5,0.45), d=waypoint('d',10,0.45);
  const offset={...walk(b,c),horizontalMeters:0.45};
  const r=route([leg('1',walk(a,b),offset,walk(c,d))]);
  const steps=generateIndoorInstructions(r,floors);
  assert.deepEqual(steps.map(({kind})=>kind),['walk','arrive']);
  assert.equal(steps[0].completedTraversals,3);
  assert.equal(steps[0].to,d);
  assert.equal(steps[0].meters,10.45);
  const state=advance(updateIndoorProgress(initialIndoorProgress(r.destination.requested),{type:'route',route:r,instructions:steps}));
  assert.equal(state.journey.confirmed,d);
  assert.equal(state.journey.completedTraversals,3);
  assert.deepEqual(floorRouteFeatures(r,'1',state.journey).find(feature=>feature.completed).points,
    [a,b,c,d].map(({lat,lng})=>({lat,lng})));
});

test('short genuine turns, reversals and ramp actions stay explicit', () => {
  const a=waypoint('a',0,0), b=waypoint('b',5,0), c=waypoint('c',5,0.45), d=waypoint('d',0,0.45);
  const e=waypoint('e',6,0.45), f=waypoint('f',10,0.45);
  const r=route([leg('1',walk(a,b),{...walk(b,c),horizontalMeters:0.45},walk(c,d),walk(d,e),walk(e,f,'ramp'))]);
  const steps=generateIndoorInstructions(r,floors);
  assert.deepEqual(steps.map(({kind})=>kind),['walk','walk','walk','walk','ramp','arrive']);
  assert.equal(indoorInstructionText(steps[1],'imperial','natural'),'Turn left.');
  assert.equal(steps[3].direction,'Turn around');
  assert.equal(indoorInstructionText(steps[4],'imperial','natural'),'Continue along the ramp.');
  assert.deepEqual(steps.map(({completedTraversals})=>completedTraversals),[1,2,3,4,5,5]);
});

test('one continuous elevator ride has one boarding and one confirmation of the actual exit floor', () => {
  const instructions=generateIndoorInstructions(elevatorRoute(),floors);
  assert.deepEqual(instructions.map(({kind})=>kind),['walk','board','floor','door','arrive']);
  assert.equal(instructions[1].direction,'Enter Elevator E2');
  assert.equal(instructions[2].direction,'Take Elevator E2 to Floor 3, then exit');
  assert.equal(instructions[2].confirmLabel,"I'm on Floor 3");
  assert.equal(instructions[2].completedTraversals,3);
});

test('stairs describe up or down using floor ordinal and keep the connector name', () => {
  const low=waypoint('s1',0,0,'1','stairs','Stair A'), high=waypoint('s3',0,0,'3','stairs','Stair A');
  const up=generateIndoorInstructions(route([connector('stairs',walk(low,high,'stairs'))]),floors);
  const down=generateIndoorInstructions(route([connector('stairs',walk(high,low,'stairs'))]),floors);
  assert.equal(up[0].direction,'Take Stair A up to Floor 3');
  assert.equal(down[0].direction,'Take Stair A down to Floor 1');
});

const starting = () => {
  const r=elevatorRoute();
  return updateIndoorProgress(initialIndoorProgress(r.destination.requested),
    {type:'route',route:r,instructions:generateIndoorInstructions(r,floors)});
};
const currentToken = (state) => {
  const j=state.journey;
  const s=j.instructions[j.next];
  return {type:'confirm',generation:j.generation,instructionId:s.id,nodeId:s.to.id};
};
const advance = (state) => updateIndoorProgress(state,currentToken(state));

test('viewing a floor or reviewing history leaves confirmation intact and cannot advance guidance', () => {
  let state=advance(starting());
  const token=currentToken(state);
  const relative=updateIndoorProgress(state,{type:'floor',floor:'3'});
  assert.equal(relative.journey.viewedFloor,'3');
  assert.equal(relative.journey.confirmed.floor,'1');
  const review=updateIndoorProgress(relative,{type:'review',index:0});
  assert.equal(updateIndoorProgress(review,token),review);
  state=updateIndoorProgress(review,{type:'review'});
  state=advance(state); // request boarding, no floor change
  assert.equal(state.journey.confirmed.floor,'1');
  state=advance(state); // confirm elevator exit
  assert.equal(state.journey.confirmed.floor,'3');
  assert.equal(state.journey.viewedFloor,'3');
  const browsed=updateIndoorProgress(state,{type:'floor',floor:'2'});
  assert.equal(updateIndoorProgress(browsed,{type:'recenter'}).journey.viewedFloor,'3');
});

test('manual confirmation requires the expected waypoint, rejects repeated actions, and confirms arrival explicitly', () => {
  let state=starting();
  const token=currentToken(state);
  assert.equal(updateIndoorProgress(state,{...token,nodeId:'unrelated'}),state);
  state=updateIndoorProgress(state,token);
  assert.equal(updateIndoorProgress(state,token),state);
  for(let i=0;i<3;i++)state=advance(state);
  assert.equal(state.journey.confirmed.id,'end');
  assert.equal(state.journey.arrived,false);
  state=advance(state);
  assert.equal(state.journey.arrived,true);
  assert.equal(updateIndoorProgress(state,token),state);
  const ended=updateIndoorProgress(state,{type:'end'});
  assert.equal(ended.journey,undefined);
});

test('manual correction freezes progress, preserves the original destination and rejects stale confirmations', () => {
  const initial=starting();
  const token=currentToken(initial);
  const paused=updateIndoorProgress(initial,{type:'correct'});
  assert.equal(updateIndoorProgress(paused,token),paused);
  const resumed=updateIndoorProgress(paused,{type:'back-from-correction'});
  assert.equal(updateIndoorProgress(resumed,token),resumed);
  const failed=updateIndoorProgress(paused,{type:'failure',failure:{status:'no-permitted-route'}});
  assert.equal(failed.journey,undefined);
  assert.equal(failed.correcting,true);
  assert.equal(updateIndoorProgress(failed,{type:'back-from-correction'}),failed);
  const other=same();
  assert.equal(updateIndoorProgress(failed,{type:'route',route:route(other.legs,room('elsewhere'),room('other')),
    instructions:generateIndoorInstructions(other,floors)}),failed);
  const replacement=updateIndoorProgress(failed,{type:'route',route:other,instructions:generateIndoorInstructions(other,floors)});
  assert.equal(replacement.destination,initial.destination);
  assert.equal(replacement.journey.confirmed.id,'a');
  assert.equal(replacement.correcting,false);
  assert.equal(updateIndoorProgress(replacement,token),replacement);
});

test('the manual map splits completed and remaining geometry at the confirmed graph vertex', () => {
  const r=same();
  const state=advance(updateIndoorProgress(initialIndoorProgress(r.destination.requested),
    {type:'route',route:r,instructions:generateIndoorInstructions(r,floors)}));
  const features=floorRouteFeatures(r,'1',state.journey);
  const [completed,remaining]=features.filter(({type})=>type==='line');
  assert.equal(completed.completed,true);
  assert.equal(remaining.completed,undefined);
  assert.deepEqual(completed.points.at(-1),remaining.points[0]);
  assert.equal(features.find(f=>f.routeMarker==='confirmed').label,'Last manually confirmed location');
  assert.deepEqual(floorRouteFeatures(r,'2',state.journey),[]);
});

test('both map modes can hand off indoor room IDs while active outdoor routes and production are excluded', () => {
  for(const mode of ['standard','accessibility']){
    const launch={mode,destination:{...room('finish'),floorId:'1',doorwayIds:['end']}};
    assert.equal(prepareIndoorLaunch(launch,'outdoor-destination',true),false);
    assert.equal(prepareIndoorLaunch(launch,'',false),false);
    assert.equal(prepareIndoorLaunch(launch,'',true),true);
    assert.equal(readIndoorLaunch(false),undefined);
    assert.equal(readIndoorLaunch(true),launch);
    clearIndoorLaunch(launch);
    assert.equal(readIndoorLaunch(true),undefined);
  }
});

const pkgPath=path.join(__dirname,'../private/packages/unity-hall.json');
test('Unity Hall manual recovery uses the same policy and keeps a cross-floor destination', {skip:!fs.existsSync(pkgPath)}, () => {
  const pkg=require('./load-indoor-modules.cjs').loadIndoor('package-format').decodeIndoorPackage(JSON.parse(fs.readFileSync(pkgPath,'utf8')));
  const location=(number)=>room(pkg.rooms.find(r=>r.number===number).id,pkg.buildingId);
  const destination=location('441');
  const options={mode:'avoid-stairs',allowUnverified:true,elevatorWaitSeconds:30};
  const first=routeIndoors(pkg,{origin:location('235'),destination,options});
  assert.equal(first.status,'route');
  const initial=updateIndoorProgress(initialIndoorProgress(destination),{type:'route',route:first,
    instructions:generateIndoorInstructions(first,pkg.floors)});
  const correcting=updateIndoorProgress(initial,{type:'correct'});
  const unmapped=routeIndoors(pkg,{origin:location('367'),destination,options});
  assert.equal(unmapped.status,'unmapped-room');
  const failed=updateIndoorProgress(correcting,{type:'failure',failure:unmapped});
  assert.equal(failed.journey,undefined);
  const replacement=routeIndoors(pkg,{origin:location('288'),destination,options});
  assert.equal(replacement.status,'route');
  const updated=updateIndoorProgress(failed,{type:'route',route:replacement,
    instructions:generateIndoorInstructions(replacement,pkg.floors)});
  assert.equal(updated.destination,destination);
  assert.deepEqual(updated.journey.route.options,options);
  assert.equal(updated.journey.confirmed.id,replacement.origin.node.id);
  assert.equal(updated.journey.instructions.filter(s=>s.kind==='board').length,1);
  assert.equal(routeIndoors(pkg,{origin:location('288'),destination,options:{...options,allowUnverified:false}}).status,'no-permitted-route');
});

test('Unity Hall route text groups the hallway jog and follows the corrected Floor 2 junctions', {skip:!fs.existsSync(pkgPath)}, () => {
  const pkg=require('./load-indoor-modules.cjs').loadIndoor('package-format').decodeIndoorPackage(JSON.parse(fs.readFileSync(pkgPath,'utf8')));
  const location=(number)=>room(pkg.rooms.find(r=>r.number===number).id,pkg.buildingId);
  for(const destination of ['235A','288','441']){
    const r=routeIndoors(pkg,{origin:location('235'),destination:location(destination),
      options:{mode:'avoid-stairs',allowUnverified:true,elevatorWaitSeconds:30}});
    assert.equal(r.status,'route');
    const steps=generateIndoorInstructions(r,pkg.floors);
    assert.equal(indoorInstructionText(steps[0],'imperial','natural'),'Exit the room and continue into the hallway.');
    assert.ok(steps.filter(s=>s.kind==='door').every(s=>!indoorInstructionText(s,'imperial','natural').includes('for about')));
    const traversals=r.legs.flatMap(l=>l.traversals);
    const state=steps.reduce((state,step)=>{
      const next=advance(state);
      assert.equal(next.journey.completedTraversals,step.completedTraversals);
      if(step.completedTraversals) assert.equal(next.journey.confirmed,traversals[step.completedTraversals-1].to);
      return next;
    },updateIndoorProgress(initialIndoorProgress(r.destination.requested),{type:'route',route:r,instructions:steps}));
    assert.equal(state.journey.completedTraversals,traversals.length);
    if(destination==='441'){
      // Before the 2026-12-04 Floor 2 junction corrections this route backtracked; turns are still narrated as mapped.
      assert.ok(!steps.some(s=>s.direction==='Turn around'));
      assert.ok(steps.some(s=>/^Take Elevator .+ to Floor 4/.test(s.direction)));
      assert.ok(!steps.some(s=>s.turn!==undefined&&s.kind==='walk'&&s.meters<0.5));
    }
  }
});

function compile(relative, dependencies, globals = {}) {
  const exports={};
  const source=fs.readFileSync(path.join(__dirname,'../src',relative),'utf8');
  vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText,
    {exports,console,require(name){assert.ok(name in dependencies,name);return dependencies[name];},...globals});
  return exports;
}

test('production screen redirects without asking for local private data', () => {
  const dependencies=Object.fromEntries(['expo-asset','expo-file-system','react-native','react-native-safe-area-context',
    '../components/floor-selector','../components/indoor-positioning-panel','../components/location-map','../components/indoor-guidance-map','../components/navigation-announcements','../context/settings-context',
    '../components/navigation-keep-awake','../components/automatic-navigation-control',
    '../hooks/use-accessibility-preferences','../hooks/use-app-theme','../hooks/use-indoor-guidance-speech','../hooks/use-indoor-positioning','../hooks/use-navigation-start-focus',
    '../indoor/destination-search','../indoor/combined-journey','../indoor/indoor-instructions','../indoor/indoor-presentation','../indoor/indoor-progress',
    '../indoor/indoor-positioning','../indoor/indoor-routing','../indoor/indoor-correction','../indoor/indoor-deviation',
    '../indoor/review-layers','../theme/color-vision-palettes','../indoor/automation-session','../indoor/indoor-automation',
    '../indoor/automation-evidence','../indoor/entrance-detection','../indoor/outdoor-calibration','../indoor/indoor-pipeline',
    '../hooks/use-indoor-gps-diagnostics'].map(name=>[name,{}]));
  Object.assign(dependencies,{
    'expo-router':{Redirect:'Redirect'},
    react:{useState:init=>[init()],useEffect:()=>{}},
    'react/jsx-runtime':{jsx:(tag,props)=>({tag,props})},
    'react-native':{StyleSheet:{create:styles=>styles}},
    '../indoor/indoor-launch':{readIndoorLaunch},
    '../indoor/private-data':{loadPrivateIndoorData(){throw Error('Private data must not be loaded in production');}},
  });
  const screen=compile('app/indoor-guidance.tsx',dependencies,{__DEV__:false}).default;
  assert.equal(screen().tag,'Redirect');
  assert.equal(screen().props.href,'/');
});

function speechHarness(reader) {
  const delivered=[], announcements=[], stops=[], effects=[], slots=[];
  let index=0;
  let focus, cleanup;
  const engine={
    speak(text,options){delivered.push({text,options});},
    async stop(){stops.push('stop');},
  };
  const native={
    AccessibilityInfo:{addEventListener:()=>({remove(){}}),announceForAccessibilityWithOptions:text=>announcements.push(text)},
    AppState:{currentState:'active',addEventListener:()=>({remove(){}})},Platform:{OS:'ios'},
  };
  const speechModule=compile('utils/navigation-speech.ts',{'react-native':native});
  const changed=(deps, previous)=>!previous||deps.some((dep,i)=>dep!==previous[i]);
  const react={
    useState(initial){
      const key=index++;
      if (!(key in slots))slots[key]=initial;
      return [slots[key],(next)=>{slots[key]=typeof next==='function'?next(slots[key]):next;}];
    },
    useRef(initial){return slots[index++]??={current:initial};},
    useMemo(make,deps){
      const key=index++;
      if(changed(deps,slots[key]?.deps))slots[key]={deps,value:make()};
      return slots[key].value;
    },
    useEffect(fn,deps){
      const key=index++;
      if(changed(deps,slots[key]?.deps)){
        effects.push(()=>{slots[key]?.cleanup?.(); slots[key]={deps,cleanup:fn()};});
      }
    },
    useCallback:callback=>callback,
  };
  const settings={guidanceRate:1,guidanceVolume:1,guidanceVoice:'',manageSpeechAudio:false,
    arrivalSpeech:true,repeatGuidanceEnabled:false,repeatGuidanceSeconds:10,
    deviceAccessibility:{screenReaderEnabled:reader,detectionStatus:{screenReaderEnabled:'available'}}};
  const {useIndoorGuidanceSpeech}=compile('hooks/use-indoor-guidance-speech.ts',{
    'expo-speech':engine,'expo-router':{useFocusEffect(fn){focus=fn;}},react,'react-native':native,
    '../indoor/automation-session':loadIndoor('automation-session'),
    '../context/settings-context':{useSettings:()=>settings},'../utils/navigation-speech':speechModule,
  },{setInterval,clearInterval});
  function render(cue){
    index=0;
    const result=useIndoorGuidanceSpeech(cue,false,false);
    while(effects.length)effects.shift()();
    return result;
  }
  return {render,deliveries:delivered,announcements,stops,
    focus(){cleanup=focus();},
    blur(){cleanup?.();},
    outdoor:new speechModule.NavigationSpeech(engine)};
}

test('outdoor blur releases audio ownership and replacing the indoor route drops stale guidance', async () => {
  const h=speechHarness(false);
  const drain=async()=>{for(let i=0;i<20;i++)await Promise.resolve();};
  h.outdoor.setMode('tts');
  h.outdoor.setEnabled(true);
  h.outdoor.request('Outdoor guidance','startup');
  await drain();
  assert.deepEqual(h.deliveries.map(({text})=>text),['Outdoor guidance']);
  h.outdoor.setEnabled(false);
  h.render(undefined);
  h.focus();
  const old=h.render({key:'1:0',text:'Old route step'});
  old.speech.cancel();
  h.render(undefined);
  const current=h.render({key:'2:0',text:'Replacement route step'});
  await drain();
  assert.deepEqual(h.deliveries.map(({text})=>text),['Outdoor guidance','Replacement route step']);
  assert.ok(h.stops.length>=1);
  h.deliveries[0].options.onStopped();
  current.repeatInstruction();
  await drain();
  assert.equal(h.deliveries.length,2);
  h.blur();
  current.repeatInstruction();
  await drain();
  assert.equal(h.deliveries.length,2);
});

test('screen-reader startup and progression use focus only, with explicit repeat routed once to the reader', async () => {
  const h=speechHarness(true);
  h.render(undefined);
  h.focus();
  h.render({key:'1:0',text:'Walk to the elevator'});
  const current=h.render({key:'1:1',text:'Enter the elevator'});
  for(let i=0;i<15;i++)await Promise.resolve();
  assert.deepEqual(h.deliveries,[]);
  assert.deepEqual(h.announcements,[]);
  current.repeatInstruction();
  for(let i=0;i<15;i++)await Promise.resolve();
  assert.deepEqual(h.announcements,['Enter the elevator']);
  h.blur();
});

test('both modes allow selecting preferences before, during and after starting location search', () => {
  for(const mode of ['standard','accessibility']){
    const screen=guidanceScreenHarness(mode);
    assert.equal(screen.checked(),'Shortest estimated time');
    assert.equal(screen.selectedStyle().backgroundColor,'#741B2B');
    screen.press('Avoid stairs');
    assert.equal(screen.checked(),'Avoid stairs');
    screen.togglePreview();
    screen.press('Choose starting location');
    assert.ok(screen.nodes().some(n=>n.tag==='TextInput'));
    screen.press('Confirmed accessible');
    assert.equal(screen.checked(),'Confirmed accessible');
    assert.equal(screen.preview().disabled,true);
    assert.equal(screen.preview().value,false);
    assert.equal(screen.keyboardDismissals(),1);
    screen.press('Close search');
    screen.press('Shortest estimated time');
    assert.equal(screen.checked(),'Shortest estimated time');
    assert.equal(screen.preview().disabled,false);
    assert.equal(screen.preview().value,false);
  }
});

function visit(n){
  if(Array.isArray(n))return n.flatMap(visit);
  return n?.props?[n,...visit(n.props.children)]:[];
}
function renderedText(n){
  if(Array.isArray(n))return n.map(renderedText).join('');
  if(typeof n==='string'||typeof n==='number')return String(n);
  return n?.props?renderedText(n.props.children):'';
}
function guidanceScreenHarness(mode, initial, options = {}) {
  const r=options.route ?? elevatorRoute();
  const traversals=r.legs.flatMap(leg=>leg.traversals);
  const pkg={buildingId:r.buildingId,revision:r.revision,name:'Test Hall',floors,
    rooms:[{id:'finish',number:'301',name:'Room 301',floor:'3',doors:['end']}],
    nodes:[...new Map(traversals.flatMap(({from,to})=>[[from.id,from],[to.id,to]])).values()],entrances:[],
    edges:traversals.map(({edge,from,to})=>({...edge,from:from.id,to:to.id}))};
    const launch={mode,destination:{...room('finish'),floorId:'3',doorwayIds:['end']}};
    if(!options.journey) prepareIndoorLaunch(launch,'',true);
    const stopped=[],back=[],actions=[],slots=[],refs=[];
    let cursor=0, refCursor=0, calls=0, cue, repeat, positionInput;
    const settings={fontSize:2,distanceUnits:'metric',directionStyle:'natural',navigationMode:mode,avoidStairs:false};
    let guidance=initial ?? initialIndoorProgress(launch.destination);
    const native=Object.fromEntries(['Pressable','ScrollView','Switch','Text','TextInput','View'].map(k=>[k,k]));
    const dependencies={
      'expo-asset':{},'expo-file-system':{},'expo-router':{router:{canGoBack:()=>true,back:()=>back.push(mode),
        dismissTo:href=>back.push(href)}},
      react:{useState:init=>{
        const i=cursor++;
        if(!(i in slots)) slots[i]=typeof init==='function'?init():init;
        return [slots[i],value=>{slots[i]=typeof value==='function'?value(slots[i]):value;}];
      },useRef:current=>{
        if(!options.journey) return {current};
        const i=refCursor++;
        if(!(i in refs)) refs[i]={current};
        return refs[i];
      },useMemo:factory=>factory(),useEffect:effect=>effect(),useSyncExternalStore:(_subscribe,get)=>get(),
        useReducer:()=>[guidance,action=>{actions.push(action); guidance=updateIndoorProgress(guidance,action);}]},
      'react-native':{...native, Keyboard:{dismiss:()=>calls++}, useWindowDimensions:()=>({height:852,width:390}),
        StyleSheet:{create:styles=>styles}},
      'react-native-safe-area-context':{SafeAreaView:'SafeAreaView'},
      'react/jsx-runtime':{jsx:(tag,props)=>({tag,props}),jsxs:(tag,props)=>({tag,props}),Fragment:'Fragment'},
      '../components/floor-selector':{default:'FloorSelector'},'../components/indoor-positioning-panel':{default:'PositioningPanel'},
      '../components/location-map':{},'../components/indoor-guidance-map':{default:'IndoorGuidanceMap'},'../components/navigation-announcements':{},
      '../components/automatic-navigation-control':{default:'AutomaticNavigationControl'},
      '../components/navigation-keep-awake':{NavigationKeepAwake:'NavigationKeepAwake'},
      '../context/settings-context':{useSettings:()=>settings},
      '../hooks/use-accessibility-preferences':{useAccessibilityPreferences:()=>({boldTextEnabled:true})},
      '../hooks/use-app-theme':{useAppTheme:()=>({preset:'default',dark:false})},
      '../hooks/use-indoor-positioning':{useIndoorPositioning:input=>{
        positionInput=input;return {state:options.positionState,traceInfo:{count:0,recording:false}};
      }},
      '../hooks/use-indoor-gps-diagnostics':{useIndoorGpsDiagnostics:()=>({status:'off',counts:{received:0,usable:0}})},
      '../hooks/use-indoor-guidance-speech':{useIndoorGuidanceSpeech:(message,muted,repeats)=>{
        cue=message; repeat=repeats;
        return {speech:{cancel:()=>stopped.push(mode)},reader:true,focused:true,foreground:true};
      }},
      '../hooks/use-navigation-start-focus':{useNavigationStartFocus:(session,ready)=>{
        assert.ok(session.key); assert.equal(typeof ready,'boolean'); return {};
      }},
      '../indoor/private-data':{loadPrivateIndoorData:()=>({packages:[pkg],floorPlanImages:{},
        pressureProfiles:options.floorDetection ? [{buildingId:pkg.buildingId,mappingRevision:pkg.revision}] : [],
        FloorDetectionPanel:options.floorDetection ? 'FloorDetectionPanel' : undefined})},
      '../theme/color-vision-palettes':{COLOR_VISION_PALETTES:{default:{text:'#111',background:'#fff',outline:'#444',
        surface:'#fff',onPrimary:'#fff'}}},
    };
    for(const file of ['destination-search','combined-journey','indoor-launch','indoor-instructions','indoor-progress','indoor-presentation',
      'indoor-positioning','indoor-routing','indoor-correction','indoor-deviation','review-layers','automation-session','indoor-automation',
      'automation-evidence','entrance-detection','outdoor-calibration']){
      dependencies['../indoor/'+file]=loadIndoor(file);
    }
    if(options.calculate) dependencies['../indoor/indoor-routing']={...dependencies['../indoor/indoor-routing'],routeIndoors:options.calculate};
    // The shared pipeline calculates replacement routes: give it the same routing module as the screen.
    dependencies['../indoor/indoor-pipeline']=options.calculate?pipelineWith(dependencies['../indoor/indoor-routing']):loadIndoor('indoor-pipeline');
    const timers=[];
    const screen=compile('app/indoor-guidance.tsx',dependencies,{__DEV__:true,performance:{now:()=>0},
      setTimeout:callback=>timers.push(callback),clearTimeout:()=>{}}).default;
    // This component owns the real setup and guidance handlers from both launch points.
    const root=screen();
    // The screen wrapper owns two state slots (manual launch and combined-journey hand-off).
    const render=()=>{cursor=2; refCursor=0; return root.tag(root.props);};
    const nodes=()=>visit(render());
    const checked=()=>nodes().find(n=>n.props.accessibilityState?.checked);
    const preview=()=>nodes().find(n=>n.tag==='Switch').props;
    return {render,nodes,stopped,back,actions,preview,togglePreview:()=>preview().onValueChange(true),
      checked:()=>checked().props.accessibilityLabel,
      selectedStyle:()=>checked().props.style({pressed:false})[1],
      press:label=>nodes().find(n=>n.tag==='Pressable'&&n.props.accessibilityLabel===label).props.onPress(),
      keyboardDismissals:()=>calls, cue:()=>cue, repeat:()=>repeat, settings, guidance:()=>guidance,
      root, texts:()=>nodes().filter(n=>n.tag==='Text').map(n=>renderedText(n.props.children)),
      positioning:()=>{render();return positionInput;},
      positionPanel:()=>nodes().find(n=>n.props.tracker && n.props.setAnchor).props,
      floorPanel:()=>nodes().find(n=>n.tag==='FloorDetectionPanel')?.props,
      selectFloor:id=>nodes().find(n=>n.props.compact && n.props.onSelect).props.onSelect(id),
      flushCalculation:()=>{render();for(const run of timers.splice(0))run();render();}};
}

test('floor suggestions work independently of Phase 9 and do not alter route, floor browsing or arrival', () => {
  for(const mode of ['standard','accessibility']){
    const screen=guidanceScreenHarness(mode,starting(),{floorDetection:true});
    const original=screen.guidance().journey;
    const panel=screen.floorPanel();
    assert.equal(panel.active,true);
    assert.equal(panel.context,'ordinary');
    assert.equal(panel.floorId,'1');
    assert.equal(screen.positioning().active,false);
    panel.report({scope:panel.scope,anchorFloor:'1',status:'possible',estimate:'2',verticalMovement:true});
    assert.ok(screen.texts().some(label=>label.includes('Possible Floor 2')));
    assert.ok(screen.texts().some(label=>label.includes('Update my location')));
    assert.equal(screen.actions.length,0);
    screen.selectFloor('3');
    assert.equal(screen.floorPanel().floorId,'1');
    assert.equal(screen.guidance().journey.confirmed,original.confirmed);
    assert.equal(screen.guidance().journey.route,original.route);
    assert.equal(screen.guidance().journey.next,0);
    assert.equal(screen.guidance().journey.arrived,false);
    screen.positionPanel().setEnabled(true);
    // Vertical movement suspends estimation; the sensor session itself continues.
    assert.equal(screen.positioning().active,true);
    assert.equal(screen.positioning().suspended,true);
    panel.report({scope:panel.scope,anchorFloor:'1',status:'ready',verticalMovement:false});
    assert.equal(screen.positioning().active,true);
    assert.equal(screen.positioning().suspended,false);
    screen.press(original.instructions[0].confirmLabel);
    assert.equal(screen.floorPanel().context,'elevator');
    screen.press(original.instructions[1].confirmLabel);
    screen.press(original.instructions[2].confirmLabel);
    assert.equal(screen.floorPanel().floorId,'3');
    panel.report({scope:panel.scope,anchorFloor:'1',status:'possible',estimate:'2',verticalMovement:true});
    assert.ok(!screen.texts().some(label=>label.includes('Possible Floor 2')));
    assert.equal(screen.guidance().journey.arrived,false);
  }
});

test('horizontal and floor diagnostics share one expanded region after manual controls', () => {
  const screen=guidanceScreenHarness('accessibility',starting(),{floorDetection:true});
  screen.positionPanel().toggleDiagnostics();
  assert.equal(screen.positionPanel().expanded,true);
  assert.equal(screen.floorPanel().expanded,false);
  screen.floorPanel().toggleDiagnostics();
  assert.equal(screen.positionPanel().expanded,false);
  assert.equal(screen.floorPanel().expanded,true);
  const nodes=screen.nodes();
  const correction=nodes.findIndex(node=>node.props.accessibilityLabel==='Update my location');
  const floorPanel=nodes.findIndex(node=>node.tag==='FloorDetectionPanel');
  assert.ok(correction>=0 && floorPanel>correction);
});

test('both modes isolate positioning, floor browsing, landmark correction and vertical pauses from route progress', () => {
  const point={lat:42,lng:-71};
  for(const mode of ['standard','accessibility']){
    const screen=guidanceScreenHarness(mode,starting(),{positionState:{estimate:{floorId:'1',point}}});
    assert.equal(screen.positioning().active,false);
    screen.positionPanel().setEnabled(true);
    assert.equal(screen.positioning().active,true);
    const before=screen.guidance().journey;
    screen.selectFloor('3');
    assert.equal(screen.positioning().graph.floorId,'1');
    assert.equal(screen.guidance().journey.confirmed,before.confirmed);
    screen.positionPanel().recenter();
    assert.equal(screen.guidance().journey.viewedFloor,'1');
    screen.positionPanel().setAnchor({nodeId:'test-landmark'});
    assert.equal(screen.positioning().anchor.nodeId,'test-landmark');
    assert.equal(screen.guidance().journey.next,before.next);
    assert.equal(screen.guidance().journey.route,before.route);
    assert.equal(screen.guidance().journey.arrived,false);
    const anchorKey=screen.positioning().anchorKey;
    screen.press(before.instructions[0].confirmLabel);
    assert.equal(screen.positioning().suspended,true);
    assert.equal(screen.positioning().active,true);
    // Boarding is a routine confirmation: the anchor identity is unchanged.
    assert.equal(screen.positioning().anchorKey,anchorKey);
    screen.press(before.instructions[1].confirmLabel);
    assert.equal(screen.positioning().suspended,true);
    screen.press(before.instructions[2].confirmLabel);
    assert.equal(screen.positioning().active,true);
    assert.equal(screen.positioning().suspended,false);
    // The confirmed floor change re-anchors at the landing.
    assert.notEqual(screen.positioning().anchorKey,anchorKey);
    assert.equal(screen.positioning().anchor.nodeId,before.instructions[2].to.id);
    assert.equal(screen.positioning().graph.floorId,'3');
    assert.equal(screen.guidance().journey.arrived,false);
  }
});

test('shared screen puts instruction and confirmation before secondary controls at larger text sizes', () => {
  for(const mode of ['standard','accessibility']){
    const guidance=starting();
    const screen=guidanceScreenHarness(mode,guidance);
    const rendered=screen.nodes();
    const step=guidance.journey.instructions[0];
    const labels=rendered.map(n=>n.props.accessibilityLabel??renderedText(n));
    assert.ok(rendered.some(n=>n.tag==='Text'&&Array.isArray(n.props.style)&&
      n.props.style.some(style=>style?.fontSize===44)&&renderedText(n)===screen.cue().text));
    assert.ok(labels.indexOf(step.confirmLabel)<labels.indexOf('Repeat instruction'));
    assert.ok(labels.indexOf('Repeat instruction')<labels.indexOf('Destination: Room 301, Floor 3'));
    screen.press(step.confirmLabel);
    assert.equal(screen.actions[0].type,'confirm');
    screen.press('End guidance');
    assert.deepEqual(screen.stopped,[mode]);
    assert.deepEqual(screen.back,[mode]);
    assert.equal(screen.actions[1].type,'end');
  }
});

test('compact indoor maps keep the full native control panel without changing outdoor clearances', () => {
  const renderElement=(tag,props)=>({tag,props});
  let mapHeight=240;
  let webControlLayout;
  let occupiedTop;
  const reportOccupiedTop = value => { occupiedTop = value; };
  const map=compile('components/location-map.tsx',{
    'expo-router':{useFocusEffect:()=>{}},'expo-asset':{},
    react:{useState:initial=>[initial===0?mapHeight:initial===''?'local-map':initial===null?webControlLayout:initial,value=>{
      if(initial===0)mapHeight=value;
      if(initial===null && value?.type==='MAP_CONTROLS_LAYOUT')webControlLayout=value;
    }],useCallback:fn=>fn,useEffect:(effect,deps)=>{if(deps?.[0]===reportOccupiedTop)effect();},useImperativeHandle:()=>{},
    useMemo:fn=>fn(),useRef:current=>({current})},
    'react/jsx-runtime':{jsx:renderElement,jsxs:renderElement},
    'react-native':{AppState:{currentState:'active'},View:'View',ScrollView:'ScrollView',StyleSheet:{create:styles=>styles}},
    'react-native-safe-area-context':{useSafeAreaInsets:()=>({top:48,bottom:34,left:0})},
    'react-native-webview':{default:'WebView'},
    './map-controls':{default:'MapControls',MAP_CONTROLS_HEIGHT:112,MAP_CONTROLS_WIDTH:164,MAP_ZOOM_CONTROLS_WIDTH:60},
    '../utils/position-interpolation':{},
    '../context/settings-context':{useSettings:()=>({deviceAccessibility:{},customAccessibilityPreferences:{}})},
    '../hooks/use-app-theme':{useAppTheme:()=>({preset:'default'})},
    '../theme/navigation-theme':{navigationPresentation:()=>({mapUI:{}})},
    '../theme/color-vision-palettes':{COLOR_VISION_PALETTES:{default:{}}},
    '../hooks/use-accessibility-preferences':{useAccessibilityPreferences:()=>({})},
  }).default;
  for(const accessibilityMode of [false,true]){
    for(const height of [240,380,520]){
      mapHeight=height;
      const tree=map({latitude:42,longitude:-71,accuracy:0,manualIndoor:true,accessibilityMode});
      const panel=visit(tree).find(n=>n.props.pointerEvents==='box-none');
      const position=panel.props.style[1];
      assert.equal(position.height,112);
      assert.equal(position.bottom,12);
      assert.ok(position.height+position.bottom<=height);
      assert.equal(panel.props.children.props.scrollEnabled,false);
      assert.equal(panel.props.children.props.children.props.accessibilityMode,accessibilityMode);
    }
  }
  mapHeight=380;
  const outdoor=map({latitude:42,longitude:-71,accuracy:0});
  const panel=visit(outdoor).find(n=>n.props.pointerEvents==='box-none');
  assert.equal(panel.props.style[1].height,88);
  assert.equal(panel.props.style[1].bottom,160);
  assert.equal(panel.props.children.props.scrollEnabled,true);

  // The native zoom viewport starts below the WebView's Settings button, not just below the instruction card.
  mapHeight=850;
  const { combinedPlannerMaxHeight } = loadIndoor('journey-panel-layout');
  const routeProps={latitude:42,longitude:-71,accuracy:0,route:{geometry:[]},controlsTop:432,
    onControlsTopOccupiedChange:reportOccupiedTop};
  const rendered=map(routeProps);
  const webView=visit(rendered).find(node=>typeof node.props.onMessage==='function');
  assert.equal(occupiedTop,432);
  webView.props.onMessage({nativeEvent:{data:JSON.stringify({
    type:'MAP_CONTROLS_LAYOUT',hasRoute:true,expanded:false,clearance:432,top:432,leftBottom:482,
  })}});
  const oldBottom=combinedPlannerMaxHeight(850,420,0,65,112)+65;
  const clipped=visit(map({...routeProps,controlsBottom:oldBottom})).find(node=>node.props.pointerEvents==='box-none');
  assert.equal(occupiedTop,490);
  assert.equal(clipped.props.style[1].height,54);
  const newBottom=combinedPlannerMaxHeight(850,420,0,65,112,occupiedTop)+65;
  const corrected=visit(map({...routeProps,controlsBottom:newBottom})).find(node=>node.props.pointerEvents==='box-none');
  assert.equal(corrected.props.style[1].height,112);
  assert.equal(corrected.props.children.props.scrollEnabled,false);
});

// ---- Phase 7: hand-off from a combined journey ---------------------------------------------------------------------
const journeys = loadIndoor('combined-journey');
function handedOver(mode, routeOverride, screenOptions={}) {
  journeys.journeyStore.reset();
  const r = routeOverride ?? elevatorRoute();
  const destination = { ...room('finish'), floorId: '3', doorwayIds: ['end'] };
  const policy = { outdoor: { avoidStairs: false, avoidIndoorRoutes: false, avoidInaccessibleCrosswalks: false },
    indoor: { mode: 'shortest-time', allowUnverified: true, elevatorWaitSeconds: 30 } };
  journeys.journeyStore.dispatch({ type: 'start', destination, owner: 'map', requested: policy,
    labels: { room: 'Room 301', building: 'Test Hall', floor: '3' } });
  const id = journeys.journeyStore.get().id;
  journeys.journeyStore.dispatch({ type: 'planned', id, outdoorBuildingId: 'test-hall', policy,
    choice: { entrance: { id: 'e1', outdoorEntranceName: 'Main Door' }, outdoor: { name: 'Main Door', latitude: 42, longitude: -71 },
      indoorRoute: r, outdoorSeconds: 10, outdoorMeters: 14, totalSeconds: 40 } });
  journeys.journeyStore.dispatch({ type: 'handoff', id, indoorRoute: r, packageRevision: r.revision });
  return { id, screen: guidanceScreenHarness(mode, undefined, { journey: true, route: r, ...screenOptions }) };
}

test('both modes can cancel an unconfirmed correction and keep a failed confirmed location with sensors off',()=>{
  for(const mode of ['standard','accessibility']){
    const screen=guidanceScreenHarness(mode,starting(),{calculate:()=>({status:'no-permitted-route'})});
    const current=screen.guidance().journey;
    screen.press('Update my location');
    screen.press('Return to guidance');
    assert.equal(screen.guidance().journey.route,current.route);
    screen.press('Update my location');
    screen.press('Room 301 doorway, Floor 3');
    assert.equal(screen.guidance().journey.route,current.route);
    screen.press('Confirm location and recalculate');
    assert.equal(screen.guidance().journey,undefined);
    assert.equal(screen.positioning().active,false);
    screen.flushCalculation();
    assert.equal(screen.guidance().recovery.location.node.id,'end');
    assert.equal(screen.guidance().recovery.location.node.floor,'3');
    assert.deepEqual(screen.guidance().acceptedPolicy,current.route.options);
    assert.ok(screen.texts().some(label=>label.includes('Confirmed location: Room 301 doorway')));
    assert.ok(!screen.cue());
    screen.press('Retry');
    assert.ok(screen.guidance().recovery.pending);
    screen.press('End guidance');
    screen.flushCalculation();
    assert.equal(screen.guidance().recovery,undefined);
  }
});

test('a failed proposed policy remains separate and a corrected doorway arrival preserves the combined survey exactly once',()=>{
  let fail=true;
  const {screen,id}=handedOver('standard',undefined,{calculate:()=>({status:fail?'no-permitted-route':'already-there'})});
  screen.render();
  assert.equal(screen.guidance().acceptedPolicy.mode,'avoid-stairs');
  screen.press('Recalculate with new preferences');
  screen.press('Room 301 doorway, Floor 3');
  screen.press('Confirm location and use Shortest estimated time');
  screen.flushCalculation();
  assert.equal(screen.guidance().acceptedPolicy.mode,'avoid-stairs');
  assert.equal(screen.guidance().recovery.policy.mode,'shortest-time');
  assert.equal(journeys.journeyStore.get().phase,'indoor');
  fail=false;
  screen.press('Update my location');
  screen.press('Room 301 doorway, Floor 3');
  screen.press('Confirm location and recalculate');
  screen.flushCalculation();
  assert.equal(screen.guidance().recovery.policy.mode,'avoid-stairs');
  assert.equal(journeys.journeyStore.get().phase,'indoor');
  screen.press('Confirm arrival');
  screen.render();
  assert.equal(journeys.journeyStore.get().id,id);
  assert.equal(journeys.journeyStore.get().phase,'arrived');
  assert.equal(journeys.journeyStore.get().surveyPending,true);
  journeys.journeyStore.dispatch({type:'survey-shown',id});
  screen.render();
  assert.equal(journeys.journeyStore.get().surveyPending,false);
  screen.press('Done');
  assert.equal(journeys.journeyStore.get().phase,'arrived');
});

test('a successful indoor policy change replaces guidance and sensor scope without restarting the combined trip',()=>{
  const r=elevatorRoute();
  const landing=r.legs[1].traversals[0].from;
  const rerouted=route(r.legs.slice(1));
  const {screen,id}=handedOver('standard',r,{floorDetection:true,calculate:(_,request)=>({
    ...rerouted,origin:{requested:request.origin,node:landing},options:request.options,
  })});
  screen.render();
  screen.positionPanel().setEnabled(true);
  const oldEpoch=screen.positioning().anchorKey;
  const oldScope=screen.floorPanel().scope;
  screen.press('Recalculate with new preferences');
  screen.press('Elevator E2, Floor 1');
  screen.press('Confirm location and use Shortest estimated time');
  assert.equal(screen.positioning().active,false);
  assert.equal(screen.floorPanel().active,false);
  screen.flushCalculation();
  assert.equal(screen.guidance().acceptedPolicy.mode,'shortest-time');
  assert.equal(screen.guidance().acceptedPolicy.allowUnverified,true);
  assert.equal(screen.guidance().acceptedPolicy.elevatorWaitSeconds,30);
  assert.equal(screen.guidance().journey.confirmed.id,landing.id);
  assert.equal(screen.guidance().journey.next,0);
  assert.notEqual(screen.positioning().anchorKey,oldEpoch);
  assert.notEqual(screen.floorPanel().scope,oldScope);
  assert.ok(!screen.nodes().some(node=>node.props.accessibilityLabel==='Recalculate with new preferences'));
  assert.equal(journeys.journeyStore.get().id,id);
  assert.equal(journeys.journeyStore.get().phase,'indoor');
});

test('superseding and cancelling corrections ignore stale completion tokens',()=>{
  const initial=starting();
  const draft=updateIndoorProgress(initial,{type:'correct'});
  const location={node:initial.journey.route.destination.node,label:'Room 301',
    endpoint:{kind:'node',buildingId:'test-hall',revision:'manual-1',floorId:'3',nodeId:'end'}};
  const request={type:'recalculate',scope:'one journey',revision:'manual-1',location,policy:initial.journey.route.options};
  const first=updateIndoorProgress(draft,request);
  const second=updateIndoorProgress(first,request);
  const old={type:'recalculated',request:first.recovery,outcome:{failure:{status:'disconnected'}}};
  assert.equal(updateIndoorProgress(second,old),second);
  const interrupted=updateIndoorProgress(second,{type:'correct'});
  assert.equal(interrupted.recovery.pending,false);
  assert.equal(updateIndoorProgress(interrupted,{...old,request:second.recovery}),interrupted);
  const cancelled=updateIndoorProgress(second,{type:'end'});
  assert.equal(updateIndoorProgress(cancelled,{...old,request:second.recovery}),cancelled);
});

test('a combined journey starts indoor guidance at the entrance without the setup screen', () => {
  for (const mode of ['standard', 'accessibility']) {
    const { id, screen } = handedOver(mode);
    screen.render();
    assert.equal(journeys.journeyStore.get().phase, 'indoor');
    assert.equal(journeys.journeyStore.get().id, id);
    assert.ok(screen.guidance().journey, 'the validated route is active immediately');
    assert.ok(!screen.nodes().some((n) => n.props?.accessibilityLabel === 'Start indoor guidance'));
    assert.ok(screen.texts().some((t) => t.includes('Indoor part of your journey, from the Main Door')));
    screen.render();
    assert.equal(screen.actions.filter((action) => action.type === 'route').length, 1, 'started once');
  }
});

test('a failed indoor start after hand-off returns to the map with a recoverable journey', () => {
  const mismatch = route(elevatorRoute().legs, room('start'), room('elsewhere'));
  const { screen } = handedOver('standard', mismatch);
  screen.render();
  const state = journeys.journeyStore.get();
  assert.equal(state.phase, 'outdoor');
  assert.match(state.handoffFailure.message, /could not be prepared/);
  screen.press('Return to the map');
  assert.deepEqual(screen.back, ['/standard-navigation']);
});

test('indoor arrival is reported once; Done returns to the current mode without cancelling, ending early cancels', () => {
  const { screen } = handedOver('standard');
  screen.render();
  screen.settings.navigationMode = 'accessibility';
  screen.render();
  assert.equal(screen.repeat(), true, 'presentation follows the new navigation mode');
  assert.equal(screen.guidance().journey.generation, 1, 'progress is kept across the mode change');
  while (!screen.guidance().journey.arrived) {
    const step = screen.guidance().journey.instructions[screen.guidance().journey.next];
    screen.press(step.confirmLabel);
    screen.render();
  }
  screen.render();
  assert.equal(journeys.journeyStore.get().phase, 'arrived');
  assert.equal(journeys.journeyStore.get().surveyPending, true);
  screen.press('Done');
  assert.equal(journeys.journeyStore.get().phase, 'arrived', 'the map offers the survey once, then clears');
  assert.deepEqual(screen.back, ['/accessibility-navigation']);
  const early = handedOver('standard');
  early.screen.render();
  early.screen.press('End guidance');
  assert.equal(journeys.journeyStore.get().phase, 'idle');
  assert.deepEqual(early.screen.back, ['/standard-navigation']);
});
