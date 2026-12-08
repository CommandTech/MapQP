const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const Module = require('node:module');

const source = fs.readFileSync('src/utils/destination-search.ts', 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const loaded = new Module('destination-search');
loaded._compile(compiled, 'destination-search.js');
const { searchDestinations } = loaded.exports;
const destinations = [
  { id: 'unity-hall', name: 'Unity Hall' },
  { id: '454', name: 'Unity Hall 454', indoorBuildingId: 'unity-hall', indoorRoomId: '454', indoorFloor: 'Floor 4' },
  { id: 'bathroom', name: 'Accessible Bathroom 415', indoorBuildingId: 'unity-hall', indoorRoomId: '415', indoorFloor: 'Floor 4' },
  { id: 'other', name: 'Other Building' },
  { id: 'other454', name: 'Other Building 454', indoorBuildingId: 'other', indoorRoomId: 'other454' },
];
for (const query of ['454', 'room 454', 'unity hall room 454', 'room four fifty four in unity hall', 'unity hall four hundred fifty four']) {
  assert.ok(searchDestinations(destinations, query).some((item) => item.id === '454'), query);
}
assert.deepEqual(searchDestinations(destinations, '454').map((item) => item.id), ['454', 'other454']);
assert.deepEqual(searchDestinations(destinations, 'unity hall bathroom').map((item) => item.id), ['bathroom']);
assert.deepEqual(searchDestinations(destinations, 'room 999'), []);
console.log('Destination search tests passed.');
