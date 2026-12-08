const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function createMap() {
  const html = fs.readFileSync(path.join(__dirname, '../src/components/leaflet.html'), 'utf8');
  const source = html.slice(html.indexOf('    function getClosestPointOnSegment'), html.indexOf('    // Camera-only commands'));
  const tilePane = { style: {} };
  const messages = [];
  const map = {
    fits: 0, zoom: 16, minZoom: 0, maxZoom: 19,
    getPane: () => tilePane, getPanes: () => ({ overlayPane: {} }),
    on() {}, off() {}, removeLayer(layer) { layer.onRemove(this); },
    distanceMeters: 0, distance(from, to) { this.distanceTo = to; return this.distanceMeters; }, fitBounds() { this.fits++; },
    getZoom() { return this.zoom; },
    setMinZoom(value) { this.minZoom = value; this.zoom = Math.max(this.zoom, value); },
    setMaxZoom(value) { this.maxZoom = value; this.zoom = Math.min(this.zoom, value); },
    latLngToLayerPoint: ({ lat, lng }) => ({ x: lng * 100, y: -lat * 100 }),
    layerPointToLatLng: ({ x, y }) => ({ lat: -y / 100, lng: x / 100 }),
  };
  const L = {
    Layer: { extend(methods) {
      function Layer(...args) { methods.initialize.apply(this, args); }
      Object.assign(Layer.prototype, methods, { addTo(target) { this.onAdd(target); return this; } });
      return Layer;
    } },
    DomUtil: { create: () => ({ style: {} }), remove() {} },
    latLng: (lat, lng) => ({ lat, lng }), latLngBounds: (points) => points,
    point: (x, y) => ({ x, y }),
    divIcon: (options) => options,
    marker: (position, options) => {
      const label = { textContent: '' };
      const element = { attributes: {}, setAttribute(name, value) { this.attributes[name] = value; },
        querySelector: () => label };
      return { position, options, label, element, addTo() { return this; },
        getElement() { return element; }, setLatLng(value) { this.position = value; }, onRemove() {} };
    },
    polyline: (geometry, style) => ({ geometry, style, addTo() { return this; }, onRemove() {} }),
    circleMarker: (geometry, style) => ({ geometry, style, addTo() { return this; }, onRemove() {} }),
  };
  const context = {
    L, map, marker: { getLatLng: () => ({ lat: 1, lng: 1 }) },
    window: { ReactNativeWebView: { postMessage(message) { messages.push(message); } }, reduceMotionEnabled: true },
    console: { error() {} },
    routeData: null, indoorRouteData: null, indoorPlanUris: {}, indoorOverlay: null,
    indoorRouteLines: [], indoorRouteOutlines: [], indoorTraversedLines: [],
    indoorRouteKey: null, indoorFloorId: null, indoorOverlayActivated: false,
    indoorInitialFitPending: false, indoorZoomActive: false,
    floorLabelFontScale: 1,
    OUTDOOR_MIN_ZOOM: 0, OUTDOOR_MAX_ZOOM: 19, INDOOR_MIN_ZOOM: 18, INDOOR_MAX_ZOOM: 22,
    reportCamera() { context.cameraUpdates++; }, cameraUpdates: 0,
    remainingPolyline: null, remainingOutline: null,
    traversedPolyline: null, destMarker: null,
    routeColor: '#123456',
  };
  vm.runInNewContext(source, context);
  const route = {
    buildingId: 'building', roomId: 'room', entryNodeId: 'entry', entryFloorId: '1',
    destinationFloorId: '1', entryPoint: { latitude: 1, longitude: 1 },
    floors: [{ id: '1', label: 'Floor 1', plan: { widthPx: 100, heightPx: 100, placement: {
      topLeft: { lat: 1, lng: 1 }, topRight: { lat: 1, lng: 2 }, bottomLeft: { lat: 0, lng: 1 },
    } } }], floorGeometry: [],
  };
  return { context, map, route, tilePane, messages };
}

test('a route starting indoors opens the chosen floor without approaching an entrance', () => {
  const { context, map, route, messages } = createMap();
  map.distanceMeters = 100;
  route.floors.push({ ...route.floors[0], id: '4', label: 'Floor 4' });
  route.requiresEntry = false;
  route.startFloorId = '4';
  context.window.setIndoorNavigation(route, { 1: 'floor-1', 4: 'floor-4' });
  assert.equal(context.indoorOverlayActivated, true);
  assert.equal(context.indoorFloorId, '4');
  assert.ok(messages.includes('INDOOR_ROUTE_ACTIVE'));
});

test('reports only loaded floor plans and clears the indicator when they disappear', () => {
  const { context, route, messages } = createMap();
  route.floors.push({ ...route.floors[0], id: '2' });
  const reports = () => messages.filter((message) => message.startsWith('{'))
    .map((message) => JSON.parse(message)).filter((message) => message.type === 'INDOOR_FLOOR_VISIBLE');
  context.window.setIndoorNavigation(route, {});
  context.refreshIndoorOverlay(1, 1);
  assert.equal(reports().length, 0);
  context.window.setIndoorNavigation(route, { 1: 'floor-1', 2: 'floor-2' });
  const firstImage = context.indoorOverlay._image;
  assert.equal(reports().length, 0);
  assert.equal(context.indoorOverlay._labelMarker, undefined);
  firstImage.onload();
  assert.deepEqual(reports().at(-1), { type: 'INDOOR_FLOOR_VISIBLE', floorId: '1', routeKey: 'building|room|entry' });
  assert.equal(context.indoorOverlay._labelMarker.label.textContent, 'Floor 1');
  assert.equal(context.indoorOverlay._labelMarker.element.attributes['aria-hidden'], 'true');
  firstImage.onload();
  assert.equal(reports().length, 1);
  context.window.setIndoorFloor('2');
  assert.equal(reports().at(-1).floorId, null);
  const secondImage = context.indoorOverlay._image;
  firstImage.onload();
  firstImage.onerror();
  assert.equal(reports().at(-1).floorId, null);
  secondImage.onload();
  assert.equal(reports().at(-1).floorId, '2');
  context.window.setIndoorNavigation(route, { 1: 'floor-1' });
  assert.equal(reports().at(-1).floorId, null);
  secondImage.onload();
  assert.equal(reports().at(-1).floorId, null);
  context.window.setIndoorNavigation(route, { 1: 'floor-1', 2: 'floor-2' });
  const recoveredImage = context.indoorOverlay._image;
  recoveredImage.onload();
  assert.equal(reports().at(-1).floorId, '2');
  recoveredImage.onerror();
  assert.equal(reports().at(-1).floorId, null);
  context.window.setIndoorFloor('1');
  context.indoorOverlay._image.onload();
  assert.equal(reports().at(-1).floorId, '1');
  context.window.setIndoorNavigation(null, {});
  assert.equal(reports().at(-1).floorId, null);
  const count = reports().length;
  context.refreshIndoorOverlay(1, 1);
  assert.equal(reports().length, count);
  recoveredImage.onload();
  assert.equal(reports().length, count);
});

test('floor label follows the geographic south edge and is removed when the image fails', () => {
  const { context, route } = createMap();
  route.floors[0].plan.placement = {
    topLeft: { lat: 0, lng: 0 }, topRight: { lat: 0, lng: 2 }, bottomLeft: { lat: 1, lng: 0 },
  };
  context.window.setIndoorNavigation(route, { 1: 'floor-1' });
  const overlay = context.indoorOverlay;
  overlay._image.onload();
  assert.ok(overlay._labelMarker.position.lat < 0, 'label is south of the image');
  assert.equal(overlay._labelMarker.position.lng, 1, 'label is centered on the south edge');
  overlay._image.onerror();
  assert.equal(overlay._labelMarker, null);
});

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

test('replanning the same indoor journey keeps the detected floor and updates its path', () => {
  const { context, route } = createMap();
  route.floors.push({ ...route.floors[0], id: '2' });
  context.window.setIndoorNavigation(route, { 1: 'floor-1', 2: 'floor-2' });
  context.window.setIndoorFloor('2');
  const updated = { ...route, requiresEntry: false,
    floorGeometry: [{ floorId: '2', segments: [[[1, 1], [1.001, 1.001]]] }] };
  context.window.setIndoorNavigation(updated, { 1: 'floor-1', 2: 'floor-2' });
  assert.equal(context.indoorOverlayActivated, true);
  assert.equal(context.indoorFloorId, '2');
  assert.equal(context.indoorOverlay._image.src, 'floor-2');
  assert.equal(context.indoorRouteLines.length, 1);
});

test('hybrid map draws outdoors only to the chosen entrance and switches the marker indoors', () => {
  const { context, map, route } = createMap();
  route.floorGeometry = [{ floorId: '1', segments: [[[1, 1], [1.001, 1.001]]] }];
  context.routeData = {
    geometry: [[0, 0], [2, 2], [1, 1], [1.001, 1.001]],
    destination: { latitude: 1.001, longitude: 1.001 },
    indoor: { entryPointIndex: 1 },
  };
  const positions = [];
  context.destMarker = {
    position: { lat: 2, lng: 2 }, opacity: 1,
    getLatLng() { return this.position; },
    setLatLng(coords) { positions.push(coords); this.position = { lat: coords[0], lng: coords[1] }; },
    setOpacity(value) { this.opacity = value; },
  };
  assert.deepEqual(JSON.parse(JSON.stringify(context.outdoorRouteGeometry(context.routeData))), [[0, 0], [2, 2]]);
  map.distanceMeters = 16;
  context.window.setIndoorNavigation(route, { 1: 'floor-1' });
  assert.deepEqual(JSON.parse(JSON.stringify(map.distanceTo)), [2, 2]);
  assert.deepEqual(context.destMarker.position, { lat: 2, lng: 2 });
  map.distanceMeters = 15;
  context.refreshIndoorOverlay(2, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(positions)), [[1.001, 1.001]]);
  assert.equal(context.destMarker.opacity, 1);
  assert.equal(context.indoorRouteLines.length, 1);
  assert.equal(context.indoorRouteLines[0].geometry.length, 2);
  context.indoorOverlay._image.onerror();
  assert.deepEqual(context.destMarker.position, { lat: 2, lng: 2 });
});

test('a position far from an indoor route does not mark its continuation as travelled', () => {
  const { context } = createMap();
  context.renderIndoorFloorRoute({ segments: [[[1, 1], [1.001, 1.001]]] }, 2, 2);
  assert.equal(context.indoorTraversedLines.length, 0);
  assert.equal(context.indoorRouteLines.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(context.indoorRouteLines[0].geometry)), [[1, 1], [1.001, 1.001]]);
});
