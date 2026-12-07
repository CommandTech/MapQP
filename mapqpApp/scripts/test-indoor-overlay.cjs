const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function createMap() {
  const html = fs.readFileSync(path.join(__dirname, '../src/components/leaflet.html'), 'utf8');
  const source = html.slice(html.indexOf('    var GeoreferencedFloorPlan'), html.indexOf('    // Camera-only commands'));
  const tilePane = { style: {} };
  const map = {
    fits: 0, zoom: 16, minZoom: 0, maxZoom: 19,
    getPane: () => tilePane, getPanes: () => ({ overlayPane: {} }),
    on() {}, off() {}, removeLayer(layer) { layer.onRemove(this); },
    distanceMeters: 0, distance() { return this.distanceMeters; }, fitBounds() { this.fits++; },
    getZoom() { return this.zoom; },
    setMinZoom(value) { this.minZoom = value; this.zoom = Math.max(this.zoom, value); },
    setMaxZoom(value) { this.maxZoom = value; this.zoom = Math.min(this.zoom, value); },
    latLngToLayerPoint: ({ lat, lng }) => ({ x: lng * 100, y: -lat * 100 }),
  };
  const L = {
    Layer: { extend(methods) {
      function Layer(...args) { methods.initialize.apply(this, args); }
      Object.assign(Layer.prototype, methods, { addTo(target) { this.onAdd(target); return this; } });
      return Layer;
    } },
    DomUtil: { create: () => ({ style: {} }), remove() {} },
    latLng: (lat, lng) => ({ lat, lng }), latLngBounds: (points) => points,
  };
  const context = {
    L, map, marker: { getLatLng: () => ({ lat: 1, lng: 1 }) },
    window: { ReactNativeWebView: { postMessage() {} }, reduceMotionEnabled: true },
    console: { error() {} },
    indoorRouteData: null, indoorPlanUris: {}, indoorOverlay: null,
    indoorRouteLines: [], indoorRouteOutlines: [], indoorTraversedLines: [],
    indoorRouteKey: null, indoorFloorId: null, indoorOverlayActivated: false,
    indoorInitialFitPending: false, indoorZoomActive: false,
    OUTDOOR_MIN_ZOOM: 0, OUTDOOR_MAX_ZOOM: 19, INDOOR_MIN_ZOOM: 18, INDOOR_MAX_ZOOM: 22,
    reportCamera() { context.cameraUpdates++; }, cameraUpdates: 0,
    remainingPolyline: null, remainingOutline: null,
    traversedPolyline: null, destMarker: null,
  };
  vm.runInNewContext(source, context);
  const route = {
    buildingId: 'building', roomId: 'room', entryNodeId: 'entry', entryFloorId: '1',
    destinationFloorId: '1', entryPoint: { latitude: 1, longitude: 1 },
    floors: [{ id: '1', plan: { widthPx: 100, heightPx: 100, placement: {
      topLeft: { lat: 1, lng: 1 }, topRight: { lat: 1, lng: 2 }, bottomLeft: { lat: 0, lng: 1 },
    } } }], floorGeometry: [],
  };
  return { context, map, route, tilePane };
}

test('a floor plan arriving after indoor activation is displayed and fitted', () => {
  const { context, map, route, tilePane } = createMap();
  context.window.setIndoorNavigation(route, {});
  assert.equal(context.indoorOverlay, null);
  assert.notEqual(tilePane.style.opacity, '0.7');
  assert.deepEqual([map.minZoom, map.maxZoom], [0, 19]);
  assert.equal(map.fits, 0);
  context.window.setIndoorNavigation(route, { 1: 'data:image/webp;base64,AAAA' });
  assert.equal(context.indoorOverlay._image.src, 'data:image/webp;base64,AAAA');
  assert.match(context.indoorOverlay._image.style.transform, /^matrix\(/);
  assert.equal(tilePane.style.opacity, '0.7');
  assert.equal(map.fits, 1);
  assert.deepEqual([map.minZoom, map.maxZoom], [18, 22]);
  assert.equal(context.cameraUpdates, 1);
  map.zoom = 21;
  assert.equal(context.navigationFocusZoom(), 21);
  context.window.setIndoorNavigation(null, {});
  assert.deepEqual([map.minZoom, map.maxZoom, map.zoom], [0, 19, 19]);
  assert.equal(context.cameraUpdates, 2);
});

test('the floor plan appears only near the entrance and stays active after entry', () => {
  const { context, map, route } = createMap();
  map.distanceMeters = 16;
  context.window.setIndoorNavigation(route, { 1: 'floor-1' });
  assert.equal(context.indoorOverlay, null);
  assert.equal(context.indoorOverlayActivated, false);
  map.distanceMeters = 15;
  context.refreshIndoorOverlay(1, 1);
  assert.equal(context.indoorOverlay._image.src, 'floor-1');
  map.distanceMeters = 25;
  context.refreshIndoorOverlay(1, 1);
  assert.equal(context.indoorOverlayActivated, true);
  assert.equal(context.indoorOverlay._image.src, 'floor-1');
});

test('an image error restores the outdoor zoom range and untinted base map', () => {
  const { context, map, route, tilePane } = createMap();
  context.window.setIndoorNavigation(route, { 1: 'broken' });
  assert.deepEqual([map.minZoom, map.maxZoom], [18, 22]);
  context.indoorOverlay._image.onerror();
  assert.deepEqual([map.minZoom, map.maxZoom], [0, 19]);
  assert.equal(tilePane.style.opacity, '');
  assert.equal(context.indoorOverlay._failed, true);
  context.refreshIndoorOverlay(1, 1);
  assert.equal(tilePane.style.opacity, '');
});

test('changing floors preserves the indoor zoom until the plan is unavailable', () => {
  const { context, map, route } = createMap();
  route.floors.push({ ...route.floors[0], id: '2' });
  context.window.setIndoorNavigation(route, { 1: 'floor-1', 2: 'floor-2' });
  map.zoom = 21;
  context.window.setIndoorFloor('2');
  assert.equal(context.indoorOverlay._image.src, 'floor-2');
  assert.deepEqual([map.minZoom, map.maxZoom, map.zoom], [18, 22, 21]);
  context.window.setIndoorNavigation(route, { 1: 'floor-1' });
  assert.equal(context.indoorOverlay, null);
  assert.deepEqual([map.minZoom, map.maxZoom, map.zoom], [0, 19, 19]);
});
