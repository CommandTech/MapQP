// A synthetic two-floor building for indoor package tests. Not a real building: every coordinate is generated from a
// known ground-truth plan transform, so tests can check that alignment recovers it.
//
//   Floor 1 (plan 1000 x 500 px, 0.05 m/px, image "up" bearing 30°):
//     West entrance - hall A - hall B - hall S - hall C - East entrance
//                      |        |        |        |
//                    door 101  door 102 stairs   elevator
//   Floor 2: stairs - hall S - hall B - door 201, and elevator - hall C - hall S.

const EARTH_RADIUS_METERS = 6_371_008.8;
const RAD = Math.PI / 180;
const ORIGIN = { lat: 42.27, lng: -71.8 };
const TRUTH = { metersPerPixel: 0.05, bearingDegrees: 30, offset: { x: -20, y: 10 } };

// Ground truth: pixel -> local metres (uniform scale, rotation, no mirroring) -> lat/lng.
function truthPixelToLatLng([u, v], truth = TRUTH) {
  const phi = -truth.bearingDegrees * RAD;
  const scaleX = truth.metersPerPixelX ?? truth.metersPerPixel;
  const scaleY = truth.metersPerPixelY ?? truth.metersPerPixel;
  const wx = u * scaleX, wy = -v * scaleY;
  const x = wx * Math.cos(phi) - wy * Math.sin(phi) + truth.offset.x;
  const y = wx * Math.sin(phi) + wy * Math.cos(phi) + truth.offset.y;
  return {
    lat: ORIGIN.lat + y / EARTH_RADIUS_METERS / RAD,
    lng: ORIGIN.lng + x / (EARTH_RADIUS_METERS * Math.cos(ORIGIN.lat * RAD)) / RAD,
  };
}

function plan(asset, truth = TRUTH) {
  const corners = { nw: [0, 0], ne: [1000, 0], se: [1000, 500], sw: [0, 500] };
  return {
    asset, widthPx: 1000, heightPx: 500,
    calibration: {
      status: 'preliminary',
      referencePoints: Object.entries(corners).map(([id, px]) => ({
        id, px, ...truthPixelToLatLng(px, truth), source: 'satellite', accuracyMeters: 1.5, note: `${id} exterior corner`,
      })),
      checkDistances: [{ fromPx: [200, 250], toPx: [800, 250], meters: 30.1, accuracyMeters: 0.1, note: 'main corridor' }],
    },
  };
}

function syntheticBuilding() {
  const node = (id, floor, kind, px) => ({ id, floor, kind, access: "public", ...truthPixelToLatLng(px) });
  const walk = (from, to, kind = 'walk', accessibility = 'accessible') => ({ from, to, kind, accessibility, access: "public" });
  const nodes = [
    node('f1-entr-w', '1', 'entrance', [50, 250]), node('f1-hall-a', '1', 'hallway', [200, 250]),
    node('f1-hall-b', '1', 'hallway', [500, 250]), node('f1-hall-s', '1', 'junction', [600, 250]),
    node('f1-hall-c', '1', 'hallway', [800, 250]), node('f1-entr-e', '1', 'entrance', [950, 250]),
    node('f1-door-101', '1', 'door', [200, 150]), node('f1-door-102', '1', 'door', [500, 350]),
    node('f1-stairs', '1', 'stairs', [600, 150]), node('f1-elev', '1', 'elevator', [800, 150]),
    node('f2-hall-b', '2', 'hallway', [500, 250]), node('f2-hall-s', '2', 'junction', [600, 250]),
    node('f2-hall-c', '2', 'hallway', [800, 250]), node('f2-door-201', '2', 'door', [500, 350]),
    node('f2-stairs', '2', 'stairs', [600, 150]), node('f2-elev', '2', 'elevator', [800, 150]),
  ];
  const edges = [
    walk('f1-entr-w', 'f1-hall-a'), walk('f1-hall-a', 'f1-hall-b'), walk('f1-hall-b', 'f1-hall-s'),
    walk('f1-hall-s', 'f1-hall-c'), walk('f1-hall-c', 'f1-entr-e'),
    walk('f1-hall-a', 'f1-door-101', 'door'), walk('f1-hall-b', 'f1-door-102', 'door'),
    walk('f1-hall-s', 'f1-stairs'), walk('f1-hall-c', 'f1-elev'),
    walk('f2-hall-b', 'f2-hall-s'), walk('f2-hall-s', 'f2-hall-c'), walk('f2-hall-b', 'f2-door-201', 'door'),
    walk('f2-hall-s', 'f2-stairs'), walk('f2-hall-c', 'f2-elev'),
    { from: 'f1-elev', to: 'f2-elev', kind: 'elevator', access: 'public', accessibility: 'accessible', seconds: 40 },
    { from: 'f1-stairs', to: 'f2-stairs', kind: 'stairs', access: 'public', accessibility: 'inaccessible', seconds: 20 },
  ];
  const west = truthPixelToLatLng([50, 250]);
  const east = truthPixelToLatLng([950, 250]);
  // Outdoor entrance points 3 m north of the indoor nodes, as preliminary data often is.
  const north = (point) => ({ latitude: point.lat + 3 / EARTH_RADIUS_METERS / RAD, longitude: point.lng });
  return {
    pkg: {
      schemaVersion: 1, buildingId: 'synthetic-hall', revision: 'test-1', name: 'Synthetic Hall',
      outdoorBuildingName: 'Synthetic Hall',
      floors: [
        { id: '1', ordinal: 1, label: '1', plan: plan('synthetic-hall/floor-1') },
        { id: '2', ordinal: 2, label: '2', plan: plan('synthetic-hall/floor-2') },
      ],
      nodes, edges,
      rooms: [
        { id: '101', number: '101', name: 'Room 101', floor: '1', doors: ['f1-door-101'] },
        { id: '102', number: '102', name: 'Room 102', floor: '1', doors: ['f1-door-102'] },
        { id: '201', number: '201', name: 'Room 201', floor: '2', doors: ['f2-door-201'] },
      ],
      entrances: [
        { id: 'west', outdoorEntranceName: 'West Entrance', node: 'f1-entr-w', accessibility: 'accessible', alignment: 'preliminary' },
        { id: 'east', outdoorEntranceName: 'East Entrance', node: 'f1-entr-e', accessibility: 'accessible', alignment: 'preliminary' },
      ],
    },
    outdoor: [{
      name: 'Synthetic Hall',
      entrances: [
        { ...north(west), name: 'West Entrance', floor: 1, accessibility: true },
        { ...north(east), name: 'East Entrance', floor: 1, accessibility: true },
      ],
    }],
  };
}

module.exports = { syntheticBuilding, truthPixelToLatLng, plan, TRUTH };
