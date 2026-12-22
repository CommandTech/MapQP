const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

let online = true, token = 'token', calls = [], reply;
const context = {
  exports: {}, process: { env: {} },
  require(name) {
    if (name === 'expo-constants') return { __esModule: true, default: { expoConfig: { extra: { SERVER_IP: 'localhost', PORT: 8000 } } } };
    if (name === 'expo-secure-store') return { getItemAsync: async () => token };
    if (name === './server-status') return { isServerOnline: () => online };
    throw Error(name);
  },
  fetch: async (url, options) => { calls.push({ url, options }); return { ok: true, json: async () => reply }; },
};
const source = fs.readFileSync(path.join(__dirname, '../src/utils/indoor-floor-download.ts'), 'utf8');
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, context);
const { shouldDownloadIndoorFloor, downloadIndoorFloor, isNearIndoorFloor } = context.exports;

test('proximity is measured from the floor plan perimeter', () => {
  const placement = { topLeft: { lat: 0.001, lng: 0 }, topRight: { lat: 0.001, lng: 0.001 }, bottomLeft: { lat: 0, lng: 0 } };
  assert.equal(isNearIndoorFloor(0.0005, 0.0005, placement), true);
  assert.equal(isNearIndoorFloor(0.0005, 0.0011, placement), true);
  assert.equal(isNearIndoorFloor(0.0005, 0.002, placement), false);
  assert.equal(isNearIndoorFloor(undefined, 0, placement), false);
});

test('requires an online server, active matching indoor route, current floor and proximity', () => {
  const ready = { online: true, routeKey: 'a', activeRouteKey: 'a', floorId: 'floor-2', nearBuilding: true };
  assert.equal(shouldDownloadIndoorFloor(ready), true);
  for (const change of [{ online: false }, { nearBuilding: false }, { routeKey: null },
    { activeRouteKey: 'other' }, { floorId: undefined }]) {
    assert.equal(shouldDownloadIndoorFloor({ ...ready, ...change }), false);
  }
});

test('requests only the current floor and rejects offline, cancelled, or mismatched responses', async () => {
  const controller = new AbortController();
  calls = []; online = false;
  assert.equal(await downloadIndoorFloor('unity-hall', 'floor-2', controller.signal), null);
  assert.equal(calls.length, 0);
  online = true; token = 'token';
  reply = { building_id: 'unity-hall', floor: { id: 'floor-2' }, plan_data_uri: 'data:image/webp;base64,AA==', routing: { nodes: [], connections: {} } };
  assert.ok(await downloadIndoorFloor('unity-hall', 'floor-2', controller.signal));
  assert.equal(calls[0].url, 'http://localhost:8000/buildings/unity-hall/floors/floor-2');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer token');
  reply.floor.id = 'floor-3';
  assert.equal(await downloadIndoorFloor('unity-hall', 'floor-2', controller.signal), null);
  controller.abort();
  await downloadIndoorFloor('unity-hall', 'floor-2', controller.signal);
  assert.equal(calls.length, 2);
});
