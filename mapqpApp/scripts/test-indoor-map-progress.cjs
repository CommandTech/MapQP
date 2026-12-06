// Run the production Leaflet script with a small map boundary to exercise indoor/outdoor transitions.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadIndoor } = require('./load-indoor-modules.cjs');

function harness() {
  const html = fs.readFileSync(path.join(__dirname, '../src/components/leaflet.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const positions = [];
  const splits = [];
  const context = vm.createContext({ window: { addEventListener() {} }, document: { querySelector: () => null, addEventListener() {} }, L: {
    polyline: () => ({ addTo() { return this; } }),
    divIcon: options => options,
    marker: coords => ({ addTo() { return this; }, getElement: () => ({ setAttribute() {} }),
      getLatLng: () => ({ lat: coords[0], lng: coords[1] }), setLatLng() {} }),
  } });
  vm.runInContext(script, context);
  context.map = { distance: (a, b) => Math.hypot((a[0] - b[0]) * 111320, (a[1] - b[1]) * 82700), removeLayer() {}, fitBounds() {} };
  context.marker = { setLatLng: point => positions.push(Array.from(point)) };
  context.circle = { setLatLng() {}, setRadius() {} };
  context.splitRouteAtUser = (lat, lng) => {
    splits.push([lat, lng]);
    return { traversed: [[42, -71], [lat, lng]], remaining: [[lat, lng], [42.001, -71]] };
  };
  const route = { route: [{ type: 'line', edgeIndexes: [17], points: [{ lat: 42, lng: -71 }, { lat: 42.001, lng: -71 }] }] };
  context.indoorSourceLayers = route;
  let rendered;
  context.window.setIndoorReviewLayers = layers => { rendered = context.trackedIndoorLayers(layers); };
  return { context, route, positions, splits, rendered: () => rendered };
}

test('only a reliable indoor position advances the indoor route and losing it clears the fix', () => {
  const h = harness();
  const w = h.context.window;
  w.setIndoorRouteTracking(true);
  w.updateMap(42.003, -71, 6, null); // An indoor GPS reading must not advance the route.
  assert.equal(h.rendered().route[0].completed, undefined);
  const sensor = { latitude: 42.0004, longitude: -71, accuracy: 4, edgeIndex: 17 };
  w.setIndoorRoutePosition(sensor);
  assert.equal(h.rendered().route[0].completed, true);
  assert.ok(Math.abs(h.rendered().route[0].points[1].lat - sensor.latitude) < 1e-9);
  const beforeGps = h.rendered();
  w.updateMap(42.004, -71, 5, null);
  assert.equal(h.rendered(), beforeGps, 'a later raw GPS fix must not replace the sensor estimate');
  w.setIndoorRoutePosition(null);
  assert.equal(h.rendered().route.length, 1);
  assert.equal(h.rendered().route[0].completed, undefined, 'stale estimated progress is cleared');
  assert.equal(h.context.indoorRouteFix, null);
});

test('canceling indoor tracking clears the indoor fix and leaves outdoor map updates functional', () => {
  const h = harness();
  const w = h.context.window;
  w.setIndoorRouteTracking(true);
  w.setIndoorRoutePosition({ latitude: 42.0004, longitude: -71, accuracy: 3, edgeIndex: 17 });
  w.setIndoorRouteTracking(false);
  assert.equal(h.context.indoorRouteFix, null);
  assert.equal(h.rendered().route[0].completed, undefined);
  w.updateMap(42.01, -71.01, 7, null);
  assert.deepEqual(h.positions.at(-1), [42.01, -71.01], 'outdoor marker follows GPS after cancellation');
  assert.equal(h.context.indoorRouteFix, null);
  const outdoorRoute = { geometry: [[42, -71], [42.1, -71]], destination: { latitude: 42.1, longitude: -71 } };
  w.updateMap(42.02, -71.01, 5, outdoorRoute);
  assert.deepEqual(h.splits.at(-1), [42.02, -71.01], 'outdoor route still uses GPS');
});

test('high uncertainty does not advance the route, and a mapped edge disambiguates parallel segments', () => {
  const h = harness();
  const w = h.context.window;
  w.setIndoorRouteTracking(true);
  w.setIndoorRoutePosition({ latitude: 42.0004, longitude: -71, accuracy: 9, edgeIndex: 17 });
  assert.equal(h.rendered().route[0].completed, undefined, 'an imprecise fix does not advance the route');
  h.context.indoorSourceLayers = { route: [{ type: 'line', edgeIndexes: [17, 18, 19], points: [
    { lat: 42, lng: -71 }, { lat: 42.001, lng: -71 },
    { lat: 42.001, lng: -70.99999 }, { lat: 42, lng: -70.99999 },
  ] }] };
  w.setIndoorRoutePosition({ latitude: 42.0004, longitude: -70.99999, accuracy: 3, edgeIndex: 17 });
  assert.equal(h.rendered().route[0].completed, true);
  assert.ok(Math.abs(h.rendered().route[0].points[1].lng - -71) < 1e-9,
    'the mapped edge wins over a nearer parallel segment');
});

test('the route advances only for a known uniquely matching graph edge', () => {
  const h = harness();
  const w = h.context.window;
  w.setIndoorRouteTracking(true);
  for (const edgeIndex of [undefined, 7]) {
    w.setIndoorRoutePosition({ latitude: 42.0004, longitude: -71, accuracy: 3, edgeIndex });
    assert.equal(h.rendered().route[0].completed, undefined, `no progress for edge ${edgeIndex}`);
  }
  h.context.indoorSourceLayers = { route: [{ type: 'line', edgeIndexes: [17, 18, 17], points: [
    { lat: 42, lng: -71 }, { lat: 42.001, lng: -71 },
    { lat: 42.001, lng: -70.9998 }, { lat: 42, lng: -70.9998 },
  ] }] };
  w.setIndoorRoutePosition({ latitude: 42.0004, longitude: -71, accuracy: 3, edgeIndex: 17 });
  assert.equal(h.rendered().route[0].completed, undefined, 'a repeated edge is ambiguous');
  h.context.indoorSourceLayers = { route: [
    { type: 'line', completed: true, edgeIndexes: [17], points: [{ lat: 42, lng: -71 }, { lat: 42.001, lng: -71 }] },
    { type: 'line', edgeIndexes: [17], points: [{ lat: 42.001, lng: -71 }, { lat: 42, lng: -71 }] },
  ] };
  w.setIndoorRoutePosition({ latitude: 42.0004, longitude: -71, accuracy: 3, edgeIndex: 17 });
  assert.equal(h.rendered().route.length, 2, 'an earlier completed traversal must also count as a repeat');
  assert.equal(h.rendered().route[1].completed, undefined);
});

test('floor route features preserve edge IDs in segment order across completed and remaining portions', () => {
  const { floorRouteFeatures } = loadIndoor('review-layers');
  const node = (id, lat) => ({ id, lat, lng: -71, floor: '1' });
  const first = node('a', 42), middle = node('b', 42.0002), last = node('c', 42.0004);
  const route = { destination: { node: last }, legs: [{ kind: 'floor', floorId: '1', traversals: [
    { edgeIndex: 17, from: first, to: middle }, { edgeIndex: 19, from: middle, to: last },
  ] }] };
  const lines = floorRouteFeatures(route, '1', { completedTraversals: 1 }).filter(feature => feature.type === 'line');
  assert.deepEqual(lines.map(line => line.edgeIndexes), [[17], [19]]);
  assert.equal(lines[0].completed, true);
  assert.equal(lines[1].completed, undefined);
});
