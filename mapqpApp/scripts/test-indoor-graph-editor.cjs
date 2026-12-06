const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { loadIndoor } = require('./load-indoor-modules.cjs');

const html = fs.readFileSync(path.join(__dirname, '../tools/indoor-graph-editor/index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const source = JSON.parse(fs.readFileSync(path.join(__dirname, '../src/data/unity-hall.json'), 'utf8'));
const { decodeIndoorPackage } = loadIndoor('package-format');
const { buildRoomCatalog } = loadIndoor('destination-search');
const { getPlanAlignment } = loadIndoor('plan-alignment');
const { validateBuildingPackage } = loadIndoor('validate-building');
const { pressureProfileForPackage } = loadIndoor('indoor-floor-detection');

function environment() {
  const elements = new Map();
  function element() { return { value: '', checked: false, disabled: false, textContent: '', style: {}, childElementCount: 0,
    classList: { toggle() {} }, append() {}, replaceChildren() {}, addEventListener() {}, setAttribute() {} }; }
  const document = { getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); },
    createElement: element, createElementNS: element };
  const context = vm.createContext({ document, window: { addEventListener() {} }, console, confirm: () => true, setTimeout, URL, Blob });
  vm.runInContext(script, context);
  context.input = source;
  vm.runInContext('pkg = decode(input); floorId = pkg.floors[0].id', context);
  return { context, elements, run: code => vm.runInContext(code, context) };
}
const plain = value => JSON.parse(JSON.stringify(value));

test('export preserves graph semantics, defaults and indexed edge order', () => {
  const { run } = environment();
  const original = decodeIndoorPackage(source);
  const output = plain(run('encode(pkg)'));
  assert.deepEqual(output.defaults, source.defaults);
  assert.deepEqual(decodeIndoorPackage(output), original);
  assert.ok(JSON.stringify(output).length <= JSON.stringify(source).length + 100);
  assert.equal(validateBuildingPackage(decodeIndoorPackage(output)).errors.length, validateBuildingPackage(original).errors.length);
});

test('a new graph revision retains the matching pressure profile', () => {
  const { run } = environment();
  const output = plain(run('prepareExport(pkg, "graph-edited")'));
  assert.equal(output.revision, 'graph-edited');
  assert.equal(output.pressureProfile.mappingRevision, 'graph-edited');
  assert.ok(pressureProfileForPackage(decodeIndoorPackage(output)));
  assert.equal(run('pkg.pressureProfile.mappingRevision'), source.revision);
  assert.equal(JSON.parse(run('format(prepareExport(pkg, "graph-edited"))')).revision, 'graph-edited');
});

test('plan coordinates match the app alignment on every floor', () => {
  const { context, run } = environment();
  for (const floor of source.floors) {
    context.plan = floor.plan;
    const alignment = getPlanAlignment(floor.plan);
    for (const [x, y] of [[0, 0], [floor.plan.widthPx / 2, floor.plan.heightPx / 2], [floor.plan.widthPx, floor.plan.heightPx]]) {
      context.x = x; context.y = y;
      const point = run('toGeo(plan, x, y)');
      const expected = alignment.pixelToLatLng([x, y]);
      assert.ok(Math.abs(point.lat - expected.lat) < 1e-12);
      assert.ok(Math.abs(point.lng - expected.lng) < 1e-12);
      context.point = point;
      const pixel = run('toPixel(plan, point)');
      assert.ok(Math.abs(pixel.x - x) < 1e-6 && Math.abs(pixel.y - y) < 1e-6);
    }
  }
});

test('room route indicators match the app for every Unity room', () => {
  const { context, run } = environment();
  const rooms = buildRoomCatalog([decodeIndoorPackage(source)])[0].rooms;
  for (const room of rooms) {
    context.roomId = room.room.id;
    assert.equal(run('hasRoute(pkg.rooms.find(r => r.id === roomId))'), room.entranceRouteMapped, room.room.id);
  }
});

test('deleting and adding links preserves old indices and appends new links', () => {
  const { run } = environment();
  run('pkg.edges.splice(0, 1); pkg.edges.push({from: pkg.nodes[0].id, to: pkg.nodes[1].id, kind:"walk", access:"unknown", accessibility:"unknown"})');
  const output = plain(run('encode(pkg)'));
  const indices = Object.values(output.connections).flat().map(edge => edge.edgeIndex).sort((a, b) => a - b);
  assert.equal(indices[0], 1);
  assert.equal(indices.at(-1), Object.values(source.connections).flat().length);
  assert.equal(new Set(indices).size, indices.length);
  assert.equal(decodeIndoorPackage(output).edges.length, decodeIndoorPackage(source).edges.length);
});

test('node and door edits survive app decoding and validation', () => {
  const { run } = environment();
  run(`const targetRoom = pkg.rooms.find(r => !r.doors.length);
    const neighbor = pkg.nodes.find(n => n.floor === targetRoom.floor && n.kind === 'hallway');
    const door = { id:'test-editor-door', floor:targetRoom.floor, kind:'door', lat:neighbor.lat + 0.00001, lng:neighbor.lng, access:'unknown' };
    pkg.nodes.push(door); pkg.edges.push({from:door.id,to:neighbor.id,kind:'door',access:'unknown',accessibility:'unknown'});
    targetRoom.doors.push(door.id); delete targetRoom.unmappedReason;`);
  const edited = decodeIndoorPackage(plain(run('encode(pkg)')));
  const room = edited.rooms.find(r => r.doors.includes('test-editor-door'));
  assert.ok(room);
  assert.equal(edited.edges.at(-1).from, 'test-editor-door');
  const initial = validateBuildingPackage(decodeIndoorPackage(source));
  const after = validateBuildingPackage(edited);
  assert.deepEqual(after.errors, initial.errors);
});

test('vertical connections require matching connector IDs and keep stairs inaccessible', () => {
  const { run, elements, context } = environment();
  context.document.getElementById('edgeKind').value = 'stairs';
  context.document.getElementById('seconds').value = '20';
  context.document.getElementById('accessibility').value = 'accessible';
  context.document.getElementById('access').value = 'unknown';
  const length = run('pkg.edges.length');
  run(`mode='connect'; clickNode('floor-1-stop-a'); clickNode('floor-5-stop-b')`);
  assert.equal(run('pkg.edges.length'), length);
  assert.match(elements.get('message').textContent, /same stair\/elevator ID/);
  run(`firstNode=undefined; clickNode('floor-1-stop-a'); clickNode('floor-5-stop-a')`);
  assert.equal(run('pkg.edges.length'), length + 1);
  assert.equal(run('pkg.edges.at(-1).accessibility'), 'inaccessible');
  assert.equal(run('pkg.edges.at(-1).seconds'), 20);
});
