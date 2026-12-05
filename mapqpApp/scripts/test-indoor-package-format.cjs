const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { encodeIndoorPackage, decodeIndoorPackage } = loadIndoor('package-format');
const { syntheticBuilding } = require('./fixtures/synthetic-building.cjs');
const { formatIndoorPackage } = require('./format-indoor-package.cjs');

test('indoor package route-points format round-trips metadata and edge order', () => {
  const original = syntheticBuilding().pkg;
  original.pressureProfile = { format: 'mapqp-private-pressure-profile-1', buildingId: original.buildingId,
    mappingRevision: original.revision, profileRevision: 'test',
    floors: original.floors.map((floor, i) => ({ floorId: floor.id, relativePressureHpa: i * .5 })) };
  const encoded = encodeIndoorPackage(original);
  assert.ok(encoded.nodes.every(node => Array.isArray(node) && node.length === 3));
  assert.ok(Object.values(encoded.connections).every(links => links.every(link => typeof link.to === 'string')));
  assert.deepEqual(decodeIndoorPackage(encoded), original);
  assert.equal(decodeIndoorPackage(original), original);
  const bad = structuredClone(encoded);
  const edge = Object.values(bad.connections).flat()[0];
  if (edge) {
    edge.edgeIndex = 999;
    assert.equal(decodeIndoorPackage(bad).edges.length, original.edges.length);
    const other = Object.values(bad.connections).flat()[1];
    if (other) { other.edgeIndex = 999; assert.throws(() => decodeIndoorPackage(bad), /indices/); }
  }
});

test('Unity Hall uses route-points graph layout and preserves the original graph', () => {
  const file = 'private/packages/unity-hall.json';
  if (!fs.existsSync(file)) return;
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.version, '1.0');
  assert.ok(stored.nodes.every(node => Array.isArray(node) && node.length === 3));
  const ids = new Set(stored.nodes.map(node => node[0]));
  for (const [from, links] of Object.entries(stored.connections)) {
    assert.ok(ids.has(from));
    assert.ok(links.every(link => ids.has(link.to)));
  }
  assert.deepEqual(JSON.parse(JSON.stringify(encodeIndoorPackage(decodeIndoorPackage(stored)))), stored);
});


test('shared metadata round-trips without sharing mutable nested objects', () => {
  const original = syntheticBuilding().pkg;
  for (const node of original.nodes) node.evidence = { geometry: { source: 'plan-inferred', reference: 'shared' } };
  const stored = encodeIndoorPackage(original);
  assert.ok(stored.defaults.nodes.evidence);
  const restored = decodeIndoorPackage(stored);
  assert.deepEqual(restored, original);
  restored.nodes[0].evidence.geometry.reference = 'changed';
  assert.equal(restored.nodes[1].evidence.geometry.reference, 'shared');
  delete original.nodes[0].evidence;
  const partial = encodeIndoorPackage(original);
  assert.equal(partial.defaults?.nodes?.evidence, undefined);
  assert.deepEqual(decodeIndoorPackage(partial), original);
});

test('readable package formatting preserves data and uses inline node tuples', () => {
  const encoded = encodeIndoorPackage(syntheticBuilding().pkg);
  const formatted = formatIndoorPackage(encoded);
  assert.deepEqual(JSON.parse(formatted), JSON.parse(JSON.stringify(encoded)));
  assert.ok(formatted.includes(`    [${encoded.nodes[0].map(item => JSON.stringify(item)).join(', ')}]`));
  assert.equal(formatIndoorPackage(JSON.parse(formatted)), formatted);
});
