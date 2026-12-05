const assert=require('node:assert/strict');
const {test}=require('node:test');
const {loadIndoor}=require('./load-indoor-modules.cjs');
const {deviationObservation,initialDeviation,updateDeviation}=loadIndoor('indoor-deviation');

const graph={revision:'m1',floorId:'1',arcs:new Map([['0:f',{meters:10}],['0:r',{meters:10}],
  ['1:f',{meters:10}],['2:f',{meters:10}]])};
const from={id:'start',floor:'1'};
const to={id:'next',floor:'1'};
const step=(edgeIndex,reversed=false)=>({edgeIndex,reversed,from,to,horizontalMeters:10});
const journey=(steps,completedTraversals=0)=>({confirmed:from,route:{revision:'m1',legs:[{traversals:steps}]},completedTraversals});
const position=(arcId,props={})=>({status:'estimated',estimate:{floorId:'1'},anchor:{nodeId:'start'},lastMoveAt:100,
  traveled:3,uncertaintyMeters:3,candidates:[{arcId,offset:2}],...props});
const observation=(route,arcId,props)=>deviationObservation(graph,position(arcId,props),route,150);

test('wrong halls, passed turns, and completed edges use graph identity and remaining progress',()=>{
  const route=journey([step(0),step(1)],1);
  assert.equal(observation(route,'1:f').onRoute,true);
  assert.equal(observation(route,'0:f').onRoute,false);
  assert.equal(observation(route,'2:f').onRoute,false);
});

test('overlapping repeated edges and planned reversals within reach remain valid',()=>{
  const reversal=journey([step(0),step(0,true)]);
  assert.equal(observation(reversal,'0:r').onRoute,true);
  assert.equal(observation(journey([step(0),step(1),step(0,true)]),'0:r').onRoute,false);
  assert.equal(observation(journey([step(0)]),'0:r').onRoute,false);
  assert.equal(observation(journey([step(0),step(1),step(0)],2),'0:f').onRoute,true);
});

test('ambiguous, stale, wrong-floor, interrupted and high-uncertainty estimates produce no observation',()=>{
  const route=journey([step(1)]);
  for(const props of [{status:'ambiguous'},{lastMoveAt:-4000},{uncertaintyMeters:6},{estimate:{floorId:'2'}},
    {anchor:{nodeId:'other'}},{candidates:[]}]){
    assert.equal(observation(route,'1:f',props),undefined);
  }
});

test('sustained movement is required, duplicates are ignored, and dismissal is held until returning to the route',()=>{
  const obs=(at,traveled,onRoute=false)=>({at,traveled,uncertainty:4.5,onRoute});
  let state=updateDeviation(initialDeviation(),obs(100,0));
  assert.equal(updateDeviation(state,obs(100,20)),state);
  state=updateDeviation(state,obs(2100,2));
  state=updateDeviation(state,obs(4200,4));
  assert.equal(state.prompt,false);
  state=updateDeviation(state,obs(4700,5));
  assert.equal(state.prompt,true);
  state=updateDeviation({...state,dismissed:true,prompt:false},obs(40000,20));
  assert.equal(state.prompt,false);
  state=updateDeviation(state,obs(42000,21,true));
  assert.equal(state.dismissed,false);
  state=updateDeviation(state,obs(43000,22));
  assert.equal(updateDeviation(state,undefined).count,0);
});

test('confirmations ahead of the person compare movement with the route from the positioning anchor',()=>{
  // The person is still on the first edge, but two instructions were confirmed in quick succession.
  const route={revision:'m1',legs:[{traversals:[step(0),step(1),step(2)]}]};
  const ahead={...journey([step(0),step(1),step(2)],2),route,anchorTraversal:0,anchorNode:from};
  assert.equal(deviationObservation(graph,position('0:f'),ahead,150).onRoute,true);
  // Without an anchor that predates the confirmations, the same movement would look off the route.
  const unanchored={...journey([step(0),step(1),step(2)],2),route};
  assert.equal(deviationObservation(graph,position('0:f'),unanchored,150).onRoute,false);
});
