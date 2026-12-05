const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { stablePressure, estimateFloorFromPressure } = loadIndoor('pressure-floor-reference');
const now = 10000;
const profile = { buildingId: 'hall', mappingRevision: 'r1', floors: [
  { floorId: '1', relativePressureHpa: 0 }, { floorId: '2', relativePressureHpa: 0.5 }, { floorId: '3', relativePressureHpa: 1 },
] };
const reference = { buildingId: 'hall', revision: 'r1', floorId: '1', pressure: 1000, at: 1000 };
const samples = (values) => values.map((pressure, i) => ({ pressure, at: 3000 + i * 1000 }));

test('stable pressure requires enough recent, consistent readings', () => {
  assert.equal(stablePressure(samples([1000, 1000, 1000, 1000, 1000, 1000, 1000]), now), 1000);
  assert.equal(stablePressure(samples([1000, 1000, 1000]), now), undefined);
  assert.equal(stablePressure(samples([1000, 1000, 1000, 1000.2, 1000, 1000, 1000]), now), undefined);
});
test('floor estimate requires a matching, recent reference and an unambiguous pressure match', () => {
  assert.equal(estimateFloorFromPressure(profile, reference, 1000 * Math.exp(-0.5 / 1000), now), '2');
  assert.equal(estimateFloorFromPressure(profile, undefined, 999.5, now), undefined);
  assert.equal(estimateFloorFromPressure(profile, { ...reference, revision: 'old' }, 999.5, now), undefined);
  assert.equal(estimateFloorFromPressure(profile, reference, 999.5, reference.at + 900001), undefined);
  assert.equal(estimateFloorFromPressure(profile, reference, 1000 * Math.exp(-0.25 / 1000), now), undefined);
});
