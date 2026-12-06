const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadIndoor } = require('./load-indoor-modules.cjs');

const { indoorMapPosition } = loadIndoor('indoor-map-position');

const estimate = { floorId: '2', point: { lat: 42.274, lng: -71.807 }, spans: [] };
const reliable = { status: 'estimated', needsAnchor: false, uncertaintyMeters: 4.5, estimate, candidates: [{ arcId: '17:f' }] };
const mapPosition = { latitude: estimate.point.lat, longitude: estimate.point.lng, accuracy: 4.5, edgeIndex: 17 };

test('uses a live indoor estimate and preserves its uncertainty for the map', () => {
  assert.deepEqual(indoorMapPosition(reliable, 'active', '2', true), mapPosition);
  assert.deepEqual(indoorMapPosition({ ...reliable, estimate: { ...estimate, point: { lat: 42.275, lng: -71.806 } } },
    'active', '2', true), { latitude: 42.275, longitude: -71.806, accuracy: 4.5, edgeIndex: 17 });
});

test('uses the same mapped edge when the tracker is moving in reverse', () => {
  assert.deepEqual(indoorMapPosition({ ...reliable, candidates: [{ arcId: '17:r' }] }, 'active', '2', true), mapPosition);
});

test('outdoor mode and route cancellation release the indoor map position', () => {
  assert.equal(indoorMapPosition(reliable, 'active', '2', false), undefined);
  assert.equal(indoorMapPosition(undefined, 'idle', undefined, false), undefined);
});

test('unavailable or inactive sensors cannot publish a stale estimate', () => {
  for (const sensor of ['idle', 'starting', 'unavailable', 'denied']) {
    assert.equal(indoorMapPosition(reliable, sensor, '2', true), undefined, sensor);
  }
  assert.equal(indoorMapPosition(undefined, 'active', '2', true), undefined);
});

test('ambiguous, suspended, or otherwise unresolved tracker states cannot move the map or route', () => {
  for (const status of ['waiting-anchor', 'waiting-motion', 'ambiguous', 'withheld', 'paused', 'unavailable',
    'movement-unresolved', 'uncertain']) {
    assert.equal(indoorMapPosition({ ...reliable, status }, 'active', '2', true), undefined, status);
  }
  assert.equal(indoorMapPosition({ ...reliable, needsAnchor: true }, 'active', '2', true), undefined);
  assert.equal(indoorMapPosition({ ...reliable, estimate: undefined }, 'active', '2', true), undefined);
});

test('does not place the user on the wrong or unknown floor', () => {
  assert.equal(indoorMapPosition(reliable, 'active', '1', true), undefined);
  assert.equal(indoorMapPosition(reliable, 'active', undefined, true), undefined);
});

test('rejects invalid coordinates or uncertainty instead of forwarding an invalid fix', () => {
  for (const value of [NaN, Infinity, -Infinity]) {
    assert.equal(indoorMapPosition({ ...reliable, estimate: { ...estimate, point: { lat: value, lng: -71 } } },
      'active', '2', true), undefined);
    assert.equal(indoorMapPosition({ ...reliable, estimate: { ...estimate, point: { lat: 42, lng: value } } },
      'active', '2', true), undefined);
    assert.equal(indoorMapPosition({ ...reliable, uncertaintyMeters: value }, 'active', '2', true), undefined);
  }
  assert.equal(indoorMapPosition({ ...reliable, uncertaintyMeters: -1 }, 'active', '2', true), undefined);
});
