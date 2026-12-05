const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { syntheticRoomPackages } = require('./fixtures/synthetic-room-catalog.cjs');

const { buildRoomCatalog, searchRooms, isRecognizedRoomNumber } = loadIndoor('destination-search');
const catalog = buildRoomCatalog(syntheticRoomPackages());
const numbers = (query) => searchRooms(query, catalog).map(({ room }) => room.number);
const buildingIds = (query) => searchRooms(query, catalog).map(({ destination }) => destination.buildingId);

test('exact room numbers precede prefixes and partials, and letter suffixes remain distinct', () => {
  assert.deepEqual(numbers('  ROOM   235 '), ['235', '235', '235', '235A']);
  assert.deepEqual(numbers('235a'), ['235A']);
  assert.deepEqual(numbers('35'), ['235', '235', '235', '235A']);
});

test('full building names and initialisms qualify rooms without merging duplicates', () => {
  assert.deepEqual(buildingIds('235'), ['library', 'union', 'unity', 'unity']);
  assert.deepEqual(buildingIds('Room Unity Hall 235A'), ['unity']);
  assert.deepEqual(buildingIds('  UH   Room 235 '), ['union', 'unity', 'unity']);
  for (const query of ['', 'room', 'Unity Hall', 'UH', 'Unity Hall Room']) {
    assert.deepEqual(numbers(query), []);
  }
});

test('meaningful names and aliases support partial queries and can be building-qualified', () => {
  for (const query of ['studio', 'Unity Hall DESIGN LAB', 'UH design work', 'stu']) {
    assert.deepEqual(numbers(query), ['235']);
  }
  assert.equal(searchRooms('241', catalog)[0].meaningfulName, undefined);
});

test('search retains doorway IDs, provenance, access uncertainty, and unmapped rooms', () => {
  const [mapped] = searchRooms('Unity Hall 235', catalog);
  assert.deepEqual(mapped.destination, {
    kind: 'room', buildingId: 'unity', roomId: 'room-235', floorId: 'floor-2', doorwayIds: ['door'],
  });
  assert.equal(mapped.doorwayAccess, 'unknown');
  assert.equal(mapped.mapping, 'preliminary');
  assert.equal(mapped.room.nameEvidence.source, 'legacy-catalog');
  assert.equal(searchRooms('235A', catalog)[0].doorwayAccess, 'restricted');
  const [unmapped] = searchRooms('241', catalog);
  assert.equal(unmapped.mapping, 'unmapped');
  assert.deepEqual(unmapped.destination.doorwayIds, []);
});

test('voice guard matches literal known numbers only, and an empty catalog is inert', () => {
  for (const query of ['235', 'Room 235.', 'UH 235', 'Unity Hall room 235a?']) {
    assert.equal(isRecognizedRoomNumber(query, catalog), true);
  }
  for (const query of ['Unity Hall', 'Campus Library', 'Unity Hall 23', 'Room 999', 'Studio', 'two thirty five']) {
    assert.equal(isRecognizedRoomNumber(query, catalog), false);
  }
  const empty = buildRoomCatalog([]);
  assert.deepEqual(searchRooms('235', empty), []);
  assert.equal(isRecognizedRoomNumber('UH 235', empty), false);
  assert.equal(searchRooms('2', catalog).length, 20);
});
test('entrance connectivity respects one-way, restricted and room-scoped links', () => {
  const [pkg] = syntheticRoomPackages();
  pkg.entrances = [{ node: 'entry' }];
  pkg.nodes.push({ id: 'entry', floor: 'floor-2', kind: 'entrance', lat: 1, lng: 2, access: 'public' });
  pkg.edges = [{ from: 'entry', to: 'door', kind: 'walk', access: 'public', oneWay: true, destinationRooms: ['room-235'] }];
  let rooms = buildRoomCatalog([pkg])[0].rooms;
  assert.equal(rooms.find(entry => entry.room.id === 'room-235').entranceRouteMapped, true);
  assert.equal(rooms.find(entry => entry.room.id === 'room-241').entranceRouteMapped, false);
  assert.equal(rooms.find(entry => entry.room.id === 'room-235A').entranceRouteMapped, false);
  pkg.edges[0].destinationRooms = ['room-other'];
  rooms = buildRoomCatalog([pkg])[0].rooms;
  assert.equal(rooms.find(entry => entry.room.id === 'room-235').entranceRouteMapped, false);
  pkg.edges[0] = { ...pkg.edges[0], from: 'door', to: 'entry', destinationRooms: undefined };
  assert.equal(buildRoomCatalog([pkg])[0].rooms.find(entry => entry.room.id === 'room-235').entranceRouteMapped, false);
});
