// SYNTHETIC: NOT FIELD VALIDATION. A generic synthetic building for the simulator. It is not a real building.
// Coordinates are local metres (x east, y north) from FRAME; the package stores latitude/longitude as the app does.
//
//   Floor 1, main corridor along y = 0 from the West entrance (0, 0) to the fork (50, 0):
//     doors D5, D10, D20 on the north side at x = 5, 10, 20; adjacent doors D40 and D41 at x = 40 and 41.5;
//     L branch north at x = 15 to (15, 20), door DL; early branch south at x = 5 to (5,-15), door DK; three-turn branch south at x = 20: (20,-10) -> (35,-10) -> (35,-20), door DS;
//     jog branch north at x = 30: (30, 6) -> (32.5, 6) -> (32.5, 25), door DJ (a 2.5 m hallway jog);
//     Y fork at (50, 0): two 20 m branches at bearings 78 and 102 degrees (24 degrees apart), doors DFA and DFB;
//     elevator lobby south of x = 10 at (10, -3). Floors 2 and 3: elevator (10, -3), corridor (10, 0) -> (30, 0), door at x = 30.
const { modules } = require('./core.cjs');
const { fromLocal } = modules.alignment;

const FRAME = { lat0: 42.0, lng0: -71.0 };
const FLOOR_HEIGHT = 4.2;

function syntheticHall({ status = 'field-verified', distortion } = {}) {
  const field = { source: 'field-verified', reference: 'Synthetic building' };
  const points = new Map();
  const nodes = [];
  // `distortion` moves the mapped geometry away from the truth geometry (map error scenarios).
  const mapped = p => distortion ? distortion(p) : p;
  const node = (id, floor, x, y, kind = 'hallway', extra = {}) => {
    points.set(id, { x, y, floor });
    nodes.push({ id, floor, kind, access: 'public', evidence: { access: field, accessibility: field }, ...extra,
      ...fromLocal(FRAME, mapped({ x, y })) });
  };
  const edges = [];
  const walk = (from, to) => edges.push({ from, to, kind: 'walk', access: 'public', accessibility: 'accessible',
    evidence: { access: field, accessibility: field } });
  const chain = (...ids) => ids.slice(1).forEach((id, i) => walk(ids[i], id));
  node('W', '1', 0, 0, 'entrance');
  for (const x of [5, 10, 15, 20, 30, 40, 41.5]) node(`c${x}`, '1', x, 0);
  node('fork', '1', 50, 0, 'junction');
  chain('W', 'c5', 'c10', 'c15', 'c20', 'c30', 'c40', 'c41.5', 'fork');
  const door = (id, at, x, y) => { node(id, '1', x, y, 'door'); walk(at, id); };
  door('D5', 'c5', 5, 1.5); door('D10', 'c10', 10, 1.5); door('D20', 'c20', 20, 1.5);
  door('D40', 'c40', 40, 1.5); door('D41', 'c41.5', 41.5, 1.5);
  node('l1', '1', 15, 20); walk('c15', 'l1'); door('DL', 'l1', 16.5, 20);
  node('k1', '1', 5, -15); walk('c5', 'k1'); door('DK', 'k1', 6.5, -15);
  node('s1', '1', 20, -10); node('s2', '1', 35, -10); node('s3', '1', 35, -20);
  chain('c20', 's1', 's2', 's3'); door('DS', 's3', 36.5, -20);
  node('n1', '1', 30, 6); node('n2', '1', 32.5, 6); node('n3', '1', 32.5, 25);
  chain('c30', 'n1', 'n2', 'n3'); door('DJ', 'n3', 34, 25);
  node('parallel-east', '1', 40, -3); node('parallel-west', '1', 30, -3);
  chain('c40', 'parallel-east', 'parallel-west');
  node('staff', '1', 41.5, -6);
  edges.push({ from: 'c41.5', to: 'staff', kind: 'walk', access: 'restricted', accessibility: 'accessible',
    evidence: { access: field, accessibility: field } });
  const branch = (bearing, meters) => ({ x: 50 + meters * Math.sin(bearing * Math.PI / 180), y: meters * Math.cos(bearing * Math.PI / 180) });
  const a = branch(78, 20), b = branch(102, 20);
  node('fa', '1', a.x, a.y); node('fb', '1', b.x, b.y); walk('fork', 'fa'); walk('fork', 'fb');
  door('DFA', 'fa', a.x, a.y + 1.5); door('DFB', 'fb', b.x, b.y - 1.5);
  node('E1', '1', 10, -3, 'elevator'); walk('c10', 'E1');
  for (const floor of ['2', '3']) {
    node(`E${floor}`, floor, 10, -3, 'elevator'); node(`f${floor}c10`, floor, 10, 0); node(`f${floor}c30`, floor, 30, 0);
    chain(`E${floor}`, `f${floor}c10`, `f${floor}c30`);
    node(`D${floor}30`, floor, 30, 1.5, 'door'); walk(`f${floor}c30`, `D${floor}30`);
  }
  for (const [from, to] of [['E1', 'E2'], ['E2', 'E3']]) {
    edges.push({ from, to, kind: 'elevator', access: 'public', accessibility: 'accessible', seconds: 12,
      timing: { basis: 'estimated', reference: 'Synthetic' }, evidence: { access: field, accessibility: field } });
  }
  const rooms = nodes.filter(item => item.kind === 'door').map(item => ({ id: item.id, name: `Room ${item.id}`, number: item.id,
    floor: item.floor, doors: [item.id] }));
  const pkg = { schemaVersion: 1, buildingId: 'synthetic-sim-hall', name: 'Synthetic Simulation Hall', revision: `sim-${status}`,
    outdoorBuildingName: 'Synthetic Simulation Hall', mapping: { status, unresolved: [] },
    floors: ['1', '2', '3'].map((id, i) => ({ id, ordinal: i + 1, label: id })), nodes, edges, rooms,
    entrances: [{ id: 'west', outdoorEntranceName: 'West Entrance', node: 'W', accessibility: 'accessible', alignment: 'verified' }] };
  const west = fromLocal(FRAME, { x: -1, y: 0 });
  const outdoor = [{ name: pkg.outdoorBuildingName, entrances: [{ name: 'West Entrance', latitude: west.lat, longitude: west.lng,
    floor: 1, accessibility: true }] }];
  return { pkg, points, frame: FRAME, outdoor };
}

// Truth paths are sequences of node ids (the truth walks the true geometry between them, which equals the mapped
// geometry unless a distortion is applied). `route` names the planned destination for guidance runs; it is never
// given to the estimator.
const GENERIC_SCENARIOS = [
  { id: 'straight-5', group: 'straight', path: ['W', 'c5', 'D5'], destination: 'D5' },
  { id: 'straight-10', group: 'straight', path: ['W', 'c5', 'c10', 'D10'], destination: 'D10' },
  { id: 'straight-20', group: 'straight', path: ['W', 'c5', 'c10', 'c15', 'c20', 'D20'], destination: 'D20' },
  { id: 'straight-40', group: 'straight', path: ['W', 'c5', 'c10', 'c15', 'c20', 'c30', 'c40', 'D40'], destination: 'D40' },
  { id: 'standing-with-phone-handling', group: 'stationary', path: ['W'], destination: 'D5', handlePhone: true },
  { id: 'l-turn', group: 'turns', path: ['W', 'c5', 'c10', 'c15', 'l1', 'DL'], destination: 'DL' },
  // A turn 5 m from the anchor: the only boundary close enough for automatic advance under the current model.
  { id: 'early-turn', group: 'turns', path: ['W', 'c5', 'k1', 'DK'], destination: 'DK' },
  { id: 'three-turns', group: 'turns', path: ['W', 'c5', 'c10', 'c15', 'c20', 's1', 's2', 's3', 'DS'], destination: 'DS' },
  { id: 'jog-centreline', group: 'jog', path: ['W', 'c5', 'c10', 'c15', 'c20', 'c30', 'n1', 'n2', 'n3', 'DJ'], destination: 'DJ' },
  // The person cuts the 2.5 m jog diagonally, as people do in a hallway.
  { id: 'jog-cut', group: 'jog', path: ['W', 'c5', 'c10', 'c15', 'c20', 'c30', 'n1', 'n2', 'n3', 'DJ'], destination: 'DJ',
    cutCorners: ['n1', 'n2'] },
  { id: 'fork-a', group: 'ambiguous', path: ['W', 'c5', 'c10', 'c15', 'c20', 'c30', 'c40', 'c41.5', 'fork', 'fa', 'DFA'], destination: 'DFA' },
  { id: 'adjacent-doors', group: 'arrival', path: ['W', 'c5', 'c10', 'c15', 'c20', 'c30', 'c40', 'c41.5', 'D41'], destination: 'D41' },
  // Deviations: the planned route turns north at x = 15; the person continues east (missed turn).
  { id: 'missed-turn', group: 'deviation', path: ['W', 'c5', 'c10', 'c15', 'c20', 'c30', 'c40'], destination: 'DL', deviates: 'c15' },
  // The planned route turns south at x = 5; the person continues east.
  { id: 'missed-early-turn', group: 'deviation', path: ['W', 'c5', 'c10', 'c15', 'c20', 'c30'], destination: 'DK', deviates: 'c5' },
  // The planned route continues east; the person turns north at x = 15 (wrong turn).
  { id: 'wrong-turn', group: 'deviation', path: ['W', 'c5', 'c10', 'c15', 'l1'], destination: 'D40', deviates: 'c15' },
  { id: 'u-turn', group: 'deviation', path: ['W', 'c5', 'c10', 'c15', 'c10', 'c5'], destination: 'D40', deviates: 'c15' },
  { id: 'overshoot-door', group: 'deviation', path: ['W', 'c5', 'c10', 'c15', 'c20'], destination: 'D10', deviates: 'c10' },
  { id: 'parallel-corridor', group: 'ambiguous', path: ['W', 'c5', 'c10', 'c15', 'c20', 'c30', 'c40', 'parallel-east', 'parallel-west'],
    destination: 'D41', deviates: 'c40' },
  { id: 'restricted-corridor', group: 'deviation', path: ['W', 'c5', 'c10', 'c15', 'c20', 'c30', 'c40', 'c41.5', 'staff'],
    destination: 'D41', deviates: 'c41.5' },
];

// Floor change scenarios for pressure-only floor detection (no horizontal positioning across floors).
const FLOOR_SCENARIOS = [
  { id: 'elevator-1-to-3', group: 'floors', stops: [{ floor: '3', exit: true }] },
  { id: 'elevator-stop-without-exit', group: 'floors', stops: [{ floor: '2', exit: false, dwellMs: 8000 }, { floor: '3', exit: true }] },
  { id: 'elevator-stationary', group: 'floors', stops: [] },
  { id: 'stairs-1-to-2', group: 'floors', mode: 'stairs', stops: [{ floor: '2', exit: true }] },
  { id: 'elevator-interrupted', group: 'floors', gap: [12500, 23500], stops: [{ floor: '3', exit: true }] },
];

// Outdoor-to-indoor journeys: an outdoor approach (local metres) to the West entrance, then indoor guidance to a room.
const JOURNEY_SCENARIOS = [
  { id: 'journey-straight-in', group: 'journey', outdoor: [{ x: -250, y: -40 }, { x: -130, y: -40 }, { x: -12, y: 0 }], path: ['W', 'c5', 'c10', 'c15', 'c20', 'D20'],
    destination: 'D20' },
  // The person walks along the facade past the entrance and away: no entry should be proposed.
  { id: 'walk-past-entrance', group: 'journey', outdoor: [{ x: -4, y: -40 }, { x: -4, y: 40 }], path: [], destination: 'D20', passOnly: true },
];

module.exports = { syntheticHall, GENERIC_SCENARIOS, FLOOR_SCENARIOS, JOURNEY_SCENARIOS, FRAME, FLOOR_HEIGHT };
