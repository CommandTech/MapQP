// Phase 2: private-data resolution, floor-plan overlay (the real block from leaflet.html), review overlay input, and
// the production export scanner. All data here is synthetic.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const { resolvePrivateData } = require('./private-data-resolver.cjs');
const { generatePrivateIndex, generateRuntimeIndex, listPrivateData } = require('./sync-private-data.cjs');
const { privateFingerprints, scanExport } = require('./check-private-data-export.cjs');
const { syntheticBuilding, plan } = require('./fixtures/synthetic-building.cjs');

const APP = path.join(__dirname, '..');
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mapqp-floor-plans-'));

// Loads src TypeScript modules (relative imports and JSON).
const modules = new Map();
function load(file) {
  const filename = path.resolve(APP, 'src', file);
  if (modules.has(filename)) return modules.get(filename);
  if (filename.endsWith('.json')) return JSON.parse(fs.readFileSync(filename, 'utf8'));
  const exports = {};
  modules.set(filename, exports);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename + (filename.endsWith('.ts') ? '' : '.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  new Function('exports', 'require', '__DEV__', outputText)(exports, (name) => {
    if (name === 'mapqp-private') return load('indoor/private-data-stub');
    const resolved = path.relative(path.join(APP, 'src'), path.resolve(path.dirname(filename), name)).replace(/\\/g, '/');
    return load(resolved);
  }, true);
  return exports;
}
const { fitPlanAlignment } = load('indoor/plan-alignment');

// The floor-plan block from leaflet.html, evaluated with a minimal Leaflet and map.
function floorPlanBlock() {
  const html = fs.readFileSync(path.join(APP, 'src/components/leaflet.html'), 'utf8');
  return html.slice(html.indexOf('/* indoor-floor-plan-layer:start'), html.indexOf('/* indoor-floor-plan-layer:end */'));
}
function fakeLeaflet() {
  const events = [];
  const layer = (kind) => ({ kind, addTo(target) { (target.layers ?? (target.layers = [])).push(this); return this; },
    bindTooltip(text) { this.tooltip = text; return this; } });
  const L = {
    Browser: { any3d: true },
    Util: { extend: Object.assign },
    latLng: (value) => (Array.isArray(value) ? { lat: value[0], lng: value[1] } : { lat: value.lat, lng: value.lng }),
    latLngBounds: (points) => ({ points }),
    layerGroup: () => layer('group'),
    polyline: (latlngs, options) => ({ ...layer('polyline'), latlngs, options }),
    polygon: (latlngs, options) => ({ ...layer('polygon'), latlngs, options }),
    circleMarker: (latlng, options) => ({ ...layer('circle'), latlng, options }),
    DomUtil: {
      create: (tag, className) => ({ tag, className, style: {}, classes: className.split(' ') }),
      addClass: (element, name) => element.classes.push(name),
      remove: (element) => { element.removed = true; },
    },
    Layer: { extend(proto) {
      function Layer(...args) { this.initialize(...args); }
      Object.assign(Layer.prototype, proto, { addTo(map) { this._map = map; map.layers.push(this); this.onAdd(map); return this; } });
      return Layer;
    } },
  };
  // A simple linear projection: 100,000 px per degree, y down.
  const project = (latlng, scale = 1e5) => ({ x: latlng.lng * scale, y: -latlng.lat * scale });
  const mapPane = {};
  const rotatePane = { parentElement: mapPane };
  const pane = { children: [], insertBefore(node, before) { this.children.splice(before ? this.children.indexOf(before) : 0, 0, node); },
    get firstChild() { return this.children[0]; }, parentElement: rotatePane };
  const handlers = {};
  const panes = { overlayPane: pane };
  const map = {
    layers: [], options: { maxZoom: undefined, zoomAnimation: true }, zoom: 18,
    getPane: (name) => panes[name],
    createPane(name, parentElement = mapPane) { return panes[name] = { style: {}, parentElement }; },
    latLngToLayerPoint: (latlng) => project(latlng),
    _latLngToNewLayerPoint: (latlng, zoom) => project(latlng, 1e5 * 2 ** (zoom - 18)),
    on(names, fn, ctx) { for (const name of names.split(' ')) (handlers[name] ??= []).push(fn.bind(ctx)); },
    off(names) { for (const name of names.split(' ')) delete handlers[name]; },
    removeLayer(target) { this.layers = this.layers.filter((entry) => entry !== target); target.onRemove?.(this); },
    getMaxZoom() { return this.options.maxZoom ?? 19; },
    setMaxZoom(zoom) { this.options.maxZoom = zoom; },
    getZoom() { return this.zoom; },
    setZoom(zoom) { this.zoom = zoom; },
    fire(name) { events.push(name); },
    fitBounds(bounds) { this.fitted = bounds; },
    trigger(name, event) { for (const fn of handlers[name] ?? []) fn(event); },
  };
  const window = { ReactNativeWebView: { postMessage: (message) => events.push(JSON.parse(message)) } };
  const baseTiles = { options: { maxZoom: 19 } };
  const exported = new Function('L', 'map', 'baseTiles', 'window', `${floorPlanBlock()}; return { floorPlanMatrix, createFloorPlanLayerClass };`)(L, map, baseTiles, window);
  return { L, map, pane, window, baseTiles, events, ...exported };
}

test('indoor data and optional diagnostics resolve identically in production and development', () => {
  const root = temp();
  const runtime = path.join(root, 'private', 'runtime-index.ts');
  const index = path.join(root, 'private', 'index.ts');
  assert.equal(resolvePrivateData(root, {}).file, runtime);
  assert.equal(resolvePrivateData(root, { NODE_ENV: 'production' }).file, runtime);
  fs.mkdirSync(path.dirname(index), { recursive: true });
  fs.writeFileSync(index, '');
  assert.equal(resolvePrivateData(root, { MAPQP_PRIVATE_DATA: '1', NODE_ENV: 'development' }).file, index);
  assert.equal(resolvePrivateData(root, { MAPQP_PRIVATE_DATA: '1', NODE_ENV: 'production' }).file, index);
  assert.equal(resolvePrivateData(root, { NODE_ENV: 'development' }).file, runtime);
});

test('the production manifest loads the Unity package, embedded pressure profile and all floor images', () => {
  const manifest = path.join(APP, 'private', 'runtime-index.ts');
  const source = fs.readFileSync(manifest, 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } });
  const exports = {};
  let nextImage = 1;
  new Function('exports', 'require', outputText)(exports, (name) => {
    if (name === '../src/indoor/package-format') return require('./load-indoor-modules.cjs').loadIndoor('package-format');
    const asset = path.resolve(path.dirname(manifest), name);
    if (asset.endsWith('.json')) return JSON.parse(fs.readFileSync(asset, 'utf8'));
    assert.ok(fs.existsSync(asset), `missing floor image: ${asset}`);
    return nextImage++;
  });
  const unity = exports.packages.find((pkg) => pkg.buildingId === 'unity-hall');
  assert.ok(unity && unity.rooms.length && unity.nodes.length && unity.pressureProfile);
  for (const floor of unity.floors) assert.ok(exports.floorPlanImages[floor.plan.asset], floor.id);
  assert.deepEqual(exports.fieldScenarios, []);
  assert.equal(exports.FieldPanel, undefined);
});

test('the private index lists packages, floor plans, and pressure profiles, ignoring unexpected names', () => {
  const project = temp();
  const root = path.join(project, 'private');
  const data = path.join(project, 'src', 'data');
  const plans = path.join(project, 'assets', 'floor-plans', 'test-hall');
  fs.mkdirSync(root);
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(plans, { recursive: true });
  fs.mkdirSync(path.join(root, 'pressure-profiles'));
  fs.writeFileSync(path.join(root, 'pressure-profiles', 'test-hall.json'), JSON.stringify({ buildingId: 'test-hall', profileRevision: 'v1', floors: [], provenance: { session: 'private-session' } }));
  fs.writeFileSync(path.join(root, 'pressure-profiles', 'Unapproved Name.json'), '{}');
  fs.writeFileSync(path.join(data, 'test-hall.json'), JSON.stringify({ schemaVersion: 1, buildingId: 'test-hall', floors: [] }));
  fs.writeFileSync(path.join(data, 'Bad Name.json'), '{}');
  fs.writeFileSync(path.join(data, 'wpi-buildings.json'), '[]');
  for (const name of ['floor-2.png', 'floor-1.png', 'notes.txt', 'Floor 3.png']) fs.writeFileSync(path.join(plans, name), '');
  assert.deepEqual(listPrivateData(root), {
    packages: ['test-hall.json'],
    plans: [{ key: 'test-hall/floor-1', file: 'test-hall/floor-1.png' }, { key: 'test-hall/floor-2', file: 'test-hall/floor-2.png' }],
    pressureProfiles: ['test-hall.json'],
    fieldScenarios: false,
  });
  const runtime = generateRuntimeIndex(root);
  assert.match(runtime, /require\("\.\.\/src\/data\/test-hall\.json"\)/);
  assert.match(runtime, /require\("\.\.\/assets\/floor-plans\/test-hall\/floor-2\.png"\)/);
  assert.doesNotMatch(runtime, /require\("\.\/pressure-profiles|field-scenarios|indoor-field-testing-panel|private-session/);
  assert.match(runtime, /profileRevision/);
  const index = generatePrivateIndex(root);
  assert.match(index, /require\("\.\.\/src\/data\/test-hall\.json"\)/);
  assert.match(index, /"test-hall\/floor-2": require\("\.\.\/assets\/floor-plans\/test-hall\/floor-2\.png"\)/);
  assert.doesNotMatch(index, /require\("\.\/pressure-profiles|private-session/);
  const profiles = source => JSON.parse(source.match(/export const pressureProfiles = (.*);/)[1]);
  assert.deepEqual(profiles(index), profiles(runtime), 'both manifests supply the same pressure data');
  assert.equal(profiles(index)[0].buildingId, 'test-hall');
  assert.match(index, /export const FloorDetectionPanel = require/);
  assert.match(index, /export const FieldPanel = undefined/);
  // Development field tools ship only with private packages.
  assert.match(index, /export const PositioningSession = require/);
  assert.match(index, /export const SensorStrip = require/);
  fs.unlinkSync(path.join(root, 'pressure-profiles', 'test-hall.json'));
  assert.match(generatePrivateIndex(root), /export const FloorDetectionPanel = require/, 'embedded profiles need the panel without a separate profile file');
  fs.writeFileSync(path.join(root, 'field-scenarios.json'), '[]');
  assert.match(generatePrivateIndex(root), /export const FieldPanel = require/);
});

test('an invalid embedded pressure profile retains the same usable legacy fallback in both manifests', () => {
  const project = temp();
  const root = path.join(project, 'private');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(project, 'src', 'data'), { recursive: true });
  fs.mkdirSync(path.join(root, 'pressure-profiles'));
  const floors = [{ id: 'f1', ordinal: 1 }, { id: 'f2', ordinal: 2 }];
  const profile = { format: 'mapqp-private-pressure-profile-1', buildingId: 'hall', mappingRevision: 'r1', profileRevision: 'p1',
    floors: [{ floorId: 'f1', relativePressureHpa: 0 }, { floorId: 'f2', relativePressureHpa: 0.5 }] };
  const packagePath = path.join(project, 'src', 'data', 'hall.json');
  fs.writeFileSync(path.join(root, 'pressure-profiles', 'hall.json'), JSON.stringify({ ...profile, provenance: { device: 'private device' } }));
  const profiles = source => JSON.parse(source.match(/export const pressureProfiles = (.*);/)[1]);
  fs.writeFileSync(packagePath, JSON.stringify({ schemaVersion: 1, buildingId: 'hall', revision: 'r1', floors, pressureProfile: { ...profile, mappingRevision: 'old' } }));
  assert.deepEqual(profiles(generatePrivateIndex(root)), [profile]);
  assert.deepEqual(profiles(generateRuntimeIndex(root)), [profile]);
  fs.writeFileSync(packagePath, JSON.stringify({ schemaVersion: 1, buildingId: 'hall', revision: 'r1', floors, pressureProfile: profile }));
  assert.deepEqual(profiles(generatePrivateIndex(root)), []);
  assert.deepEqual(profiles(generateRuntimeIndex(root)), []);
});

test('the overlay matrix maps the image corners to the fitted corners without stretching', () => {
  const { floorPlanMatrix } = fakeLeaflet();
  const floorPlan = plan('synthetic/floor');
  const alignment = fitPlanAlignment(floorPlan, floorPlan.calibration.referencePoints);
  const project = (latlng) => ({ x: latlng.lng * 1e5, y: -latlng.lat * 1e5 * 1.0 });
  const [a, b, c, d, e, f] = floorPlanMatrix(project(alignment.corners.topLeft), project(alignment.corners.topRight),
    project(alignment.corners.bottomLeft), 1000, 500);
  const apply = (x, y) => ({ x: a * x + c * y + e, y: b * x + d * y + f });
  const bottomRight = alignment.pixelToLatLng([1000, 500]);
  const mapped = apply(1000, 500);
  assert.ok(Math.abs(mapped.x - project(bottomRight).x) < 1e-6 && Math.abs(mapped.y - project(bottomRight).y) < 1e-6);
  // Columns of the matrix are the image's x and y axes on screen. With a uniform projection the plan's own axes are
  // perpendicular and equally scaled (the longitude/latitude projection here distorts by cos(latitude), which the
  // real map's projection does not; check orthogonality and scale after undoing it).
  const k = Math.cos(42.27 * Math.PI / 180);
  const xAxis = { x: a * k, y: b }, yAxis = { x: c * k, y: d };
  assert.ok(Math.abs(xAxis.x * yAxis.x + xAxis.y * yAxis.y) / (Math.hypot(xAxis.x, xAxis.y) * Math.hypot(yAxis.x, yAxis.y)) < 1e-3, 'no skew');
  assert.ok(Math.abs(Math.hypot(xAxis.x, xAxis.y) / Math.hypot(yAxis.x, yAxis.y) - 1) < 1e-3, 'same scale on both axes');
});

test('indoor dimming follows the rotating map, leaves a floor-plan cutout, and is removed on exit', () => {
  const { map, pane, window } = fakeLeaflet();
  const corners = { topLeft: { lat: 1, lng: 1 }, topRight: { lat: 1, lng: 2 }, bottomLeft: { lat: 0.5, lng: 1 } };
  window.setIndoorOverlay({ imageUri: 'plan', corners, widthPx: 200, heightPx: 100, dimOutside: true });
  const dimPane = map.getPane('indoorDimPane');
  const mask = map.layers.find((entry) => entry.kind === 'polygon');
  assert.equal(dimPane.parentElement, pane.parentElement);
  assert.equal(dimPane.style.zIndex, '399');
  assert.equal(mask.options.fillOpacity, 0.5);
  assert.equal(mask.options.fillRule, 'evenodd');
  assert.equal(mask.latlngs[1].length, 4);
  window.setIndoorOverlay(null);
  assert.ok(!map.layers.includes(mask));
});

test('the floor-plan layer sits under route lines, follows zoom animation, and cleans up', () => {
  const { L, map, pane, createFloorPlanLayerClass } = fakeLeaflet();
  pane.children.push({ tag: 'svg' }); // the route renderer already in the overlay pane
  const Layer = createFloorPlanLayerClass(L);
  const corners = { topLeft: { lat: 1, lng: 1 }, topRight: { lat: 1, lng: 2 }, bottomLeft: { lat: 0.5, lng: 1 } };
  const layer = new Layer('file:///plan.png', corners, 200, 100, 0.8).addTo(map);
  const image = pane.children[0];
  assert.equal(image.tag, 'img', 'inserted before the route renderer');
  assert.ok(image.classes.includes('leaflet-image-layer') && image.classes.includes('leaflet-zoom-animated'));
  assert.equal(image.style.width, '200px');
  assert.equal(image.style.height, '100px');
  assert.equal(image.style.transform, 'matrix(500,0,0,500,100000,-100000)');
  map.trigger('zoomanim', { zoom: 19, center: {} });
  assert.equal(image.style.transform, 'matrix(1000,0,0,1000,200000,-200000)', 'scaled for the target zoom');
  layer.setOpacity(0.4);
  assert.equal(image.style.opacity, 0.4);
  map.removeLayer(layer);
  assert.equal(image.removed, true);
});

test('showing a floor plan raises the zoom limit; clearing it restores the outdoor map exactly', () => {
  const { map, window, baseTiles, events } = fakeLeaflet();
  const corners = { topLeft: { lat: 1, lng: 1 }, topRight: { lat: 1, lng: 2 }, bottomLeft: { lat: 0.5, lng: 1 } };
  assert.equal(map.getMaxZoom(), 19);
  window.setIndoorOverlay({ imageUri: 'file:///plan.png', corners, widthPx: 200, heightPx: 100, opacity: 0.8, fit: true,
    points: [{ lat: 1, lng: 1, fittedLat: 1.00001, fittedLng: 1, label: 'nw: 1.1 m', kind: 'reference' }] });
  assert.equal(map.getMaxZoom(), 22);
  assert.equal(baseTiles.options.maxNativeZoom, 19, 'tiles are scaled beyond their native zoom, not requested');
  assert.ok(map.fitted, 'fit requested');
  assert.equal(map.layers.length, 2, 'plan layer and markers');
  window.setIndoorOverlay({ imageUri: 'file:///plan-2.png', corners, widthPx: 200, heightPx: 100 });
  map.zoom = 21;
  window.setIndoorOverlay(null);
  assert.equal(map.options.maxZoom, undefined, 'the original (unset) maximum zoom is restored');
  assert.equal(map.getMaxZoom(), 19);
  assert.equal(map.zoom, 19, 'a deeper zoom is brought back into range');
  assert.equal(baseTiles.options.maxNativeZoom, undefined);
  assert.equal(map.layers.length, 0);
  assert.deepEqual(events.filter((event) => event.type === 'INDOOR_OVERLAY').map((event) => event.state), ['cleared']);
});

test('review layers and opacity updates preserve the mounted plan and camera', () => {
  const { map, window, pane, events } = fakeLeaflet();
  const config = {
    imageUri: 'data:image/png;base64,c3ludGhldGlj',
    corners: { topLeft: [1, 2], topRight: [1, 3], bottomLeft: [0, 2] },
    widthPx: 1000, heightPx: 500, fit: true,
  };
  window.setIndoorOverlay(config);
  const image = pane.firstChild;
  const fitted = map.fitted;
  const camera = { zoom: map.zoom, rotation: 43, center: [1, 2] };
  Object.assign(map, camera);
  window.setIndoorReviewLayers({ edges: [{ type: 'line', points: [[1, 2], [1, 3]] }] });
  const edgeGroup = map.layers.at(-1);
  assert.equal(edgeGroup.layers.length, 2);
  window.setIndoorReviewLayers({ edges: [{ type: 'line', points: [[1, 2], [1, 3]] }] });
  assert.equal(map.layers.at(-1), edgeGroup);
  window.setIndoorReviewLayers({});
  assert.ok(!map.layers.includes(edgeGroup));
  window.setIndoorOverlay({ ...config, fit: false, opacity: 0.4 });
  assert.equal(pane.firstChild, image);
  assert.equal(image.style.opacity, 0.4);
  assert.equal(map.fitted, fitted);
  for (const [key, value] of Object.entries(camera)) assert.equal(map[key], value);
  assert.equal(events.filter((event) => event.state === 'cleared').length, 0);
});

test('adding and clearing the indoor route layer leaves the plan, camera, and mapping layer mounted', () => {
  const { map, window, pane } = fakeLeaflet();
  window.setIndoorOverlay({
    imageUri: 'data:image/png;base64,c3ludGhldGlj',
    corners: { topLeft: [1, 2], topRight: [1, 3], bottomLeft: [0, 2] },
    widthPx: 1000, heightPx: 500, fit: true, opacity: 0.6,
  });
  const image = pane.firstChild;
  const fitted = map.fitted;
  map.rotation = 38;
  const edges = [{ type: 'line', points: [[1, 2], [1, 3]] }];
  window.setIndoorReviewLayers({ edges });
  const mapping = map.layers.at(-1);
  const routeFeatures = [
    { type: 'line', points: [[0, 2], [1, 2], [1, 3]] },
    { type: 'line', points: [[0, 4], [1, 4]] },
    { type: 'point', point: [0, 2], routeMarker: 'start' },
    { type: 'point', point: [1, 4], routeMarker: 'destination' },
    { type: 'point', point: [1, 3], routeMarker: 'connector' },
  ];
  window.setIndoorReviewLayers({ edges, route: routeFeatures });
  const route = map.layers.at(-1);
  assert.equal(map.getPane('indoorRoutePane').parentElement, pane.parentElement);
  assert.equal(map.getPane('indoorRoutePane').style.zIndex, '430');
  assert.ok(route.layers.every(({ options }) => options.pane === 'indoorRoutePane'));
  const lines = route.layers.filter(({ kind }) => kind === 'polyline');
  assert.deepEqual(lines.map(({ options }) => options.color), ['#fff', '#fff', '#54269c', '#54269c']);
  assert.deepEqual(lines.map(({ latlngs }) => latlngs), [routeFeatures[0].points, routeFeatures[1].points,
    routeFeatures[0].points, routeFeatures[1].points]);
  assert.ok(lines.every(({ options }) => options.smoothFactor === 0 && options.dashArray === undefined));
  assert.ok(lines[2].options.weight > mapping.layers.at(-1).options.weight);
  const [start, destination, connector] = route.layers.filter(({ kind }) => kind === 'circle').map(({ options }) => options);
  assert.notEqual(start.fillColor, '#fff');
  assert.equal(destination.fillColor, '#fff');
  assert.equal(destination.dashArray, undefined);
  assert.ok(connector.dashArray);
  window.setIndoorReviewLayers({ edges });
  assert.ok(!map.layers.includes(route));
  assert.ok(map.layers.includes(mapping));
  assert.equal(pane.firstChild, image);
  assert.equal(image.style.opacity, 0.6);
  assert.equal(map.fitted, fitted);
  assert.equal(map.rotation, 38);
});

test('the review overlay input places a calibrated floor and explains an uncalibrated one', () => {
  const { floorOverlayInput, reviewBuildings, loadPrivateIndoorData } = load('indoor/private-data');
  assert.deepEqual(loadPrivateIndoorData(),
    { packages: [], floorPlanImages: {}, pressureProfiles: [], FloorDetectionPanel: undefined,
      fieldScenarios: [], FieldPanel: undefined, PositioningSession: undefined, SensorStrip: undefined }, 'stub: no private experiments');
  const { pkg } = syntheticBuilding();
  const placed = floorOverlayInput(pkg, pkg.floors[0]);
  assert.equal(placed.placed, true);
  assert.equal(placed.points.filter((point) => point.kind === 'reference').length, 4);
  assert.ok(placed.points.every((point) => point.kind !== 'reference' || Math.abs(point.fittedLat - point.lat) < 1e-6));
  const directFloor = { ...pkg.floors[0], plan: { ...pkg.floors[0].plan, placement: placed.alignment.corners } };
  delete directFloor.plan.calibration;
  const direct = floorOverlayInput(pkg, directFloor);
  assert.equal(direct.placed, true, 'geographic placement works without pixel reference points');
  assert.deepEqual(direct.alignment.corners, placed.alignment.corners);
  assert.equal(direct.points.filter((point) => point.kind === 'reference').length, 0);
  assert.equal(floorOverlayInput(pkg, { id: 'x', ordinal: 9, label: 'x' }).placed, false);
  const uncalibrated = { ...pkg.floors[1], plan: { ...pkg.floors[1].plan, calibration: { status: 'preliminary', referencePoints: [] } } };
  assert.match(floorOverlayInput(pkg, uncalibrated).reason, /Not calibrated/);
  const [review] = reviewBuildings([{ ...pkg, floors: [pkg.floors[1], pkg.floors[0]] }]);
  assert.deepEqual(review.floors.map((floor) => floor.id), ['1', '2'], 'floors in vertical order');
});

test('Unity floor placements draw correctly and support indoor starts without pixel reference points', () => {
  const file = path.join(APP, 'src/data/unity-hall.json');
  if (!fs.existsSync(file)) return;
  const { decodeIndoorPackage } = load('indoor/package-format');
  const { floorOverlayInput } = load('indoor/private-data');
  const { indoorStartCandidates } = load('indoor/indoor-start-location');
  const pkg = decodeIndoorPackage(JSON.parse(fs.readFileSync(file, 'utf8')));
  const nodes = new Map(pkg.nodes.map(node => [node.id, node]));
  const { map, window } = fakeLeaflet();
  for (const floor of pkg.floors) {
    const plan = floor.plan;
    assert.ok(plan.placement && !plan.calibration?.referencePoints);
    const overlay = floorOverlayInput(pkg, floor);
    assert.equal(overlay.placed, true, floor.id);
    const { alignment } = overlay;
    const testPixels = [[0, 0], [plan.widthPx, 0], [0, plan.heightPx], [plan.widthPx * 0.37, plan.heightPx * 0.62]];
    for (const pixel of testPixels) {
      const roundTrip = alignment.latLngToPixel(alignment.pixelToLatLng(pixel));
      assert.ok(Math.hypot(roundTrip[0] - pixel[0], roundTrip[1] - pixel[1]) < 1e-5, floor.id);
    }
    window.setIndoorOverlay({ imageUri: 'plan', corners: alignment.corners, widthPx: plan.widthPx, heightPx: plan.heightPx });
    assert.ok(map.layers.some(layer => layer._corners), `${floor.id} overlay mounted`);
    const eligible = pkg.edges.filter(edge => edge.kind === 'walk' && edge.access !== 'restricted' &&
      !edge.destinationRooms?.length && !edge.entranceConnection && nodes.get(edge.from)?.floor === floor.id && nodes.get(edge.to)?.floor === floor.id);
    const candidates = eligible.flatMap(edge => {
      const from = nodes.get(edge.from), to = nodes.get(edge.to);
      const fix = { latitude: (from.lat + to.lat) / 2, longitude: (from.lng + to.lng) / 2, accuracy: 3, timestamp: 1000 };
      return indoorStartCandidates(pkg, fix, 1000).filter(candidate => candidate.floorId === floor.id);
    });
    assert.ok(candidates.length, `${floor.id} accepts a mapped corridor as an indoor start`);
    const outside = alignment.pixelToLatLng([plan.widthPx * 10, plan.heightPx * 10]);
    assert.equal(indoorStartCandidates(pkg, { latitude: outside.lat, longitude: outside.lng, accuracy: 3, timestamp: 1000 }, 1000).length, 0);
  }
  window.setIndoorOverlay(null);
});

test('the export scanner permits runtime maps but finds field data and diagnostics', () => {
  const privateRoot = temp();
  fs.mkdirSync(path.join(privateRoot, 'floor-plans', 'test-hall'), { recursive: true });
  fs.mkdirSync(path.join(privateRoot, 'packages'));
  fs.mkdirSync(path.join(privateRoot, 'pressure-profiles'));
  fs.mkdirSync(path.join(privateRoot, 'traces'));
  fs.writeFileSync(path.join(privateRoot, 'floor-plans', 'test-hall', 'floor-1.png'), 'PRIVATE-PLAN-BYTES');
  fs.writeFileSync(path.join(privateRoot, 'packages', 'test-hall.json'),
    JSON.stringify({ buildingId: 'test-hall', nodes: [{ id: 'f1-secret-node' }], floors: [] }));
  const profile = JSON.stringify({ profileRevision: 'synthetic-pressure-revision' });
  fs.writeFileSync(path.join(privateRoot, 'pressure-profiles', 'test-hall.json'), profile);
  fs.writeFileSync(path.join(privateRoot, 'field-scenarios.json'), '[{"id":"synthetic-private-field-card"}]');
  fs.writeFileSync(path.join(privateRoot, 'traces', 'synthetic-private-walk.json'), '{"events":[1,3,4]}');
  const fingerprints = privateFingerprints(privateRoot);
  const clean = temp();
  fs.writeFileSync(path.join(clean, 'bundle.js'), 'x="/assets/floor-plans/test-hall"; y={"id":"f1-secret-node"}');
  fs.writeFileSync(path.join(clean, 'asset.png'), 'PRIVATE-PLAN-BYTES');
  assert.deepEqual(scanExport(clean, fingerprints), []);
  const leaked = temp();
  fs.writeFileSync(path.join(leaked, 'asset-123.png'), 'PRIVATE-PLAN-BYTES');
  fs.writeFileSync(path.join(leaked, 'data-456.json'), profile);
  fs.writeFileSync(path.join(leaked, 'asset-789.json'), '{"events":[1,3,4]}');
  fs.writeFileSync(path.join(leaked, 'bundle.js'),
    'x="/assets/floor-plans/test-hall"; y={"id":"f1-secret-node"}; z="mapqp-floor-trace-1"; s="synthetic-private-field-card"');
  const findings = scanExport(leaked, fingerprints);
  assert.ok(findings.some((finding) => /data-456\.json matches private input.*pressure-profiles/.test(finding)));
  assert.ok(findings.some((finding) => /asset-789\.json matches private input.*traces/.test(finding)));
  assert.ok(!findings.some((finding) => /mapqp-floor-trace-1/.test(finding)), 'the runtime trace format name alone is harmless');
  assert.ok(findings.some((finding) => /synthetic-private-field-card/.test(finding)));
});
