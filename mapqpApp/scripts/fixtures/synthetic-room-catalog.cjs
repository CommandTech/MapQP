const floor = { id: 'floor-2', ordinal: 2, label: '2' };
const provenance = { source: 'legacy-catalog', reference: 'Synthetic legacy catalog' };
const room = (number, name = `Room ${number}`, doors = [], aliases) => ({
  id: `room-${number}`, number, name, floor: floor.id, doors, aliases, nameEvidence: provenance,
});
const building = (buildingId, name, rooms) => ({
  buildingId, name, revision: 'synthetic', schemaVersion: 1, outdoorBuildingName: name,
  floors: [floor], rooms, edges: [], entrances: [], mapping: { status: 'preliminary', unresolved: [] },
  nodes: [
    { id: 'door', floor: floor.id, kind: 'door', lat: 1, lng: 2, access: 'unknown' },
    { id: 'restricted', floor: floor.id, kind: 'door', lat: 1, lng: 2, access: 'restricted' },
    { id: 'wrong-floor', floor: 'floor-3', kind: 'door', lat: 1, lng: 2 },
  ],
});

function syntheticRoomPackages() {
  return [
    building('unity', 'Unity Hall', [
      room('235A', 'Room 235A', ['restricted']),
      room('235', 'Studio', ['door', 'door', 'unknown', 'wrong-floor'], ['Design Lab', 'Design Workshop']),
      room('241', 'Unity Hall 241'),
      ...Array.from({ length: 15 }, (_, index) => room(String(260 + index))),
    ]),
    building('union', 'Union House', [room('235', 'Room 235', ['door'])]),
    building('library', 'Campus Library', [room('235')]),
  ];
}

module.exports = { syntheticRoomPackages };
