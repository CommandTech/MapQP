// Indoor building packages (Phase 1): floor-plan alignment and package validation, on a synthetic building.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { syntheticBuilding, truthPixelToLatLng, plan, TRUTH } = require('./fixtures/synthetic-building.cjs');

// Loads src/indoor modules (TypeScript, relative imports only).
const modules = new Map();
function load(file) {
  const filename = path.join(__dirname, '../src/indoor', file + '.ts');
  if (modules.has(filename)) return modules.get(filename);
  const exports = {};
  modules.set(filename, exports);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  new Function('exports', 'require', outputText)(exports, (name) => load(name.replace(/^\.\//, '')));
  return exports;
}
const { fitPlanAlignment, getPlanAlignment, distanceMeters, ALIGNMENT_LIMITS } = load('plan-alignment');
const { validateBuildingPackage } = load('validate-building');

const clone = (value) => JSON.parse(JSON.stringify(value));
const fixture = () => clone(syntheticBuilding());
const validate = ({ pkg, outdoor }) => validateBuildingPackage(pkg, outdoor);
const messages = (issues) => issues.map((issue) => `${issue.path}: ${issue.message}`).join('\n');
const hasIssue = (issues, pathPattern, messagePattern) =>
  issues.some((issue) => pathPattern.test(issue.path) && messagePattern.test(issue.message));
const near = (actual, expected, tolerance, label) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} vs ${expected}`);

// ---- Alignment ------------------------------------------------------------------------------------------------

test('alignment recovers the ground-truth scale and rotation, and round-trips pixels exactly', () => {
  const floorPlan = plan('synthetic/floor');
  const alignment = fitPlanAlignment(floorPlan, floorPlan.calibration.referencePoints);
  near(alignment.metersPerPixel, TRUTH.metersPerPixel, 1e-6, 'm/px');
  near(alignment.rotationDegrees, TRUTH.bearingDegrees, 1e-4, 'bearing');
  assert.ok(alignment.rmsMeters < 0.005, `rms ${alignment.rmsMeters}`);
  for (const px of [[0, 0], [123.4, 456.7], [1000, 500], [640, 12]]) {
    const back = alignment.latLngToPixel(alignment.pixelToLatLng(px));
    near(back[0], px[0], 1e-6, 'x');
    near(back[1], px[1], 1e-6, 'y');
    assert.ok(distanceMeters(alignment.pixelToLatLng(px), truthPixelToLatLng(px)) < 0.01, 'matches ground truth');
  }
  assert.ok(alignment.coverage > 0.99, 'corner points cover the whole plan');
  // The corners Phase 2 needs for drawing are the ground-truth corners.
  assert.ok(distanceMeters(alignment.corners.topRight, truthPixelToLatLng([1000, 0])) < 0.01);
});

test('geographic corners preserve the fitted image placement and inverse mapping', () => {
  const floorPlan = plan('synthetic/floor');
  const original = fitPlanAlignment(floorPlan, floorPlan.calibration.referencePoints);
  floorPlan.placement = original.corners;
  delete floorPlan.calibration.referencePoints;
  const alignment = getPlanAlignment(floorPlan);
  assert.ok(alignment);
  for (const px of [[0, 0], [123.4, 456.7], [1000, 500], [640, 12]]) {
    const position = alignment.pixelToLatLng(px);
    assert.ok(distanceMeters(position, original.pixelToLatLng(px)) < 0.00001);
    const back = alignment.latLngToPixel(position);
    near(back[0], px[0], 1e-6, 'x');
    near(back[1], px[1], 1e-6, 'y');
  }
});

test('geographic placement is validated and cannot claim field verification without evidence', () => {
  const data = fixture();
  const floorPlan = data.pkg.floors[0].plan;
  floorPlan.placement = fitPlanAlignment(floorPlan, floorPlan.calibration.referencePoints).corners;
  delete floorPlan.calibration.referencePoints;
  delete floorPlan.calibration.checkDistances;
  assert.deepEqual(validate(data).errors, [], messages(validate(data).errors));
  floorPlan.calibration.status = 'field-verified';
  assert.ok(hasIssue(validate(data).errors, /calibration\.status$/, /requires measured reference points/));
  delete floorPlan.calibration;
  const direct = validate(data);
  assert.deepEqual(direct.errors, [], messages(direct.errors));
  assert.equal(direct.calibration[0].status, 'preliminary');
  assert.equal(direct.fieldVerified, false);
  floorPlan.placement.bottomLeft = floorPlan.placement.topRight;
  assert.ok(hasIssue(validate(data).errors, /placement$/, /unmirrored floor plan/));
  floorPlan.placement.topRight = { lat: 999, lng: 0 };
  assert.ok(hasIssue(validate(data).errors, /placement$/, /latitude\/longitude/));
});

test('a floor plan without placement or calibration is rejected', () => {
  const data = fixture();
  delete data.pkg.floors[0].plan.calibration;
  assert.ok(hasIssue(validate(data).errors, /floors\[0\]\.plan$/, /placement or calibration/));
});

test('a reference point with a 3 m error rejects the calibration and is named as the inconsistent point', () => {
  const data = fixture();
  const point = data.pkg.floors[0].plan.calibration.referencePoints[2];
  point.lat += 3 / 111_195; // about 3 m north
  const result = validate(data);
  assert.equal(result.status, 'invalid');
  // Least squares spreads the error over all four points, so the overall fit fails...
  assert.ok(hasIssue(result.errors, /^floors\[0\]\.plan\.calibration$/, /RMS exceeds 1 m/), messages(result.errors));
  // ...and the leave-one-out check identifies which point to re-measure.
  assert.ok(hasIssue(result.errors, /referencePoints$/, /Most inconsistent reference point: "se", 3\.00 m/), messages(result.errors));
  const report = result.calibration.find((entry) => entry.floor === '1');
  assert.equal(report.valid, false);
  const worst = [...report.residuals].sort((a, b) => b.leaveOneOutMeters - a.leaveOneOutMeters)[0];
  assert.equal(worst.id, 'se');
  assert.ok(report.residuals.find((r) => r.id === 'se').meters < ALIGNMENT_LIMITS.maxResidualMeters,
    'its own residual alone would not have revealed it');
});

test('a stretched (non-uniform) plan cannot be fitted within limits', () => {
  const data = fixture();
  data.pkg.floors[0].plan = plan('synthetic/floor-1', { ...TRUTH, metersPerPixelX: 0.05, metersPerPixelY: 0.08 });
  const result = validate(data);
  assert.ok(hasIssue(result.errors, /^floors\[0\]\.plan\.calibration/, /RMS exceeds|from the fitted plan/), messages(result.errors));
});

test('too few, collinear or bunched reference points are rejected', () => {
  const few = fixture();
  few.pkg.floors[0].plan.calibration.referencePoints.splice(2);
  assert.ok(hasIssue(validate(few).errors, /referencePoints$/, /At least 3 reference points/));
  const line = fixture();
  line.pkg.floors[0].plan.calibration.referencePoints = [[0, 250], [500, 250], [1000, 250]].map((px, i) => ({
    id: `p${i}`, px, ...truthPixelToLatLng(px), source: 'satellite', accuracyMeters: 1,
  }));
  assert.ok(hasIssue(validate(line).errors, /referencePoints$/, /cover 0\.0 % of the plan/), messages(validate(line).errors));
  const bunched = fixture();
  bunched.pkg.floors[0].plan.calibration.referencePoints = [[480, 240], [520, 240], [500, 270]].map((px, i) => ({
    id: `p${i}`, px, ...truthPixelToLatLng(px), source: 'satellite', accuracyMeters: 1,
  }));
  assert.ok(hasIssue(validate(bunched).errors, /referencePoints$/, /spread them out/));
});

test('a tape-measured check distance that disagrees with the plan scale is an error', () => {
  const data = fixture();
  data.pkg.floors[0].plan.calibration.checkDistances[0].meters = 34; // plan gives 30 m
  const result = validate(data);
  assert.ok(hasIssue(result.errors, /checkDistances\[0\]$/, /Measured 34\.00 m, plan gives 30\.00 m/), messages(result.errors));
});

// ---- Calibration status and provenance --------------------------------------------------------------------------

test('preliminary calibration is valid but reported as preliminary, never as field-verified', () => {
  const result = validate(fixture());
  assert.deepEqual(result.errors, [], messages(result.errors));
  assert.equal(result.fieldVerified, false);
  assert.ok(result.calibration.every((report) => report.status === 'preliminary' && report.valid));
  assert.ok(hasIssue(result.warnings, /calibration\.status$/, /Preliminary calibration/));
});

test('reference point provenance may be omitted for preliminary maps but is required for field verification', () => {
  const data = fixture();
  const calibration = data.pkg.floors[0].plan.calibration;
  for (const point of calibration.referencePoints) {
    delete point.source;
    delete point.accuracyMeters;
  }
  const preliminary = validate(data);
  assert.deepEqual(preliminary.errors, [], messages(preliminary.errors));
  assert.equal(preliminary.calibration[0].valid, true);

  calibration.status = 'field-verified';
  calibration.verifiedOn = '2026-12-10';
  const claimed = validate(data);
  assert.ok(hasIssue(claimed.errors, /calibration\.status$/, /nw, ne, se, sw do not qualify/), messages(claimed.errors));
  assert.equal(claimed.calibration[0].valid, false);

  for (const point of calibration.referencePoints) point.source = 'survey';
  assert.ok(hasIssue(validate(data).errors, /calibration\.status$/, /nw, ne, se, sw do not qualify/));
  for (const point of calibration.referencePoints) {
    delete point.source;
    point.accuracyMeters = 0.1;
  }
  assert.ok(hasIssue(validate(data).errors, /calibration\.status$/, /nw, ne, se, sw do not qualify/));
});

test('invalid optional reference point provenance is rejected', () => {
  for (const [field, value] of [['source', 'unknown'], ['accuracyMeters', 0], ['accuracyMeters', null]]) {
    const data = fixture();
    data.pkg.floors[0].plan.calibration.referencePoints[0][field] = value;
    assert.ok(hasIssue(validate(data).errors, /referencePoints\[0\]$/, /valid source and accuracyMeters/));
  }
});

test('field-verified calibration requires on-site sub-metre points, a passing check distance and a date', () => {
  const satellite = fixture();
  satellite.pkg.floors[0].plan.calibration.status = 'field-verified';
  satellite.pkg.floors[0].plan.calibration.verifiedOn = '2026-12-10';
  assert.ok(hasIssue(validate(satellite).errors, /calibration\.status$/, /nw, ne, se, sw do not qualify/), messages(validate(satellite).errors));

  const surveyed = fixture();
  const calibration = surveyed.pkg.floors[0].plan.calibration;
  calibration.status = 'field-verified';
  for (const point of calibration.referencePoints) Object.assign(point, { source: 'survey', accuracyMeters: 0.1 });
  assert.ok(hasIssue(validate(surveyed).errors, /verifiedOn$/, /verification date/));
  calibration.verifiedOn = '2026-12-10';
  const verified = validate(surveyed);
  assert.deepEqual(verified.errors, [], messages(verified.errors));
  assert.equal(verified.calibration[0].status, 'field-verified');
  assert.equal(verified.fieldVerified, false, 'floor 2 and both entrances are still preliminary');
});

test('derived reference points are accepted for preliminary calibration, flagged, and never qualify as field-verified', () => {
  const derived = fixture();
  const calibration = derived.pkg.floors[0].plan.calibration;
  for (const point of calibration.referencePoints) Object.assign(point, { source: 'derived', accuracyMeters: 0.1 });
  const preliminary = validate(derived);
  assert.deepEqual(preliminary.errors, [], messages(preliminary.errors));
  assert.ok(hasIssue(preliminary.warnings, /floors\[0\]\.plan\.calibration\.referencePoints$/, /4 of 4 reference points are derived/));

  calibration.status = 'field-verified';
  calibration.verifiedOn = '2026-12-10';
  const claimed = validate(derived);
  assert.ok(hasIssue(claimed.errors, /calibration\.status$/, /nw, ne, se, sw do not qualify/), messages(claimed.errors));
  assert.equal(claimed.calibration[0].valid, false);
});

// ---- Structure ---------------------------------------------------------------------------------------------------

test('the synthetic package is valid and complete, with every rule satisfied', () => {
  const result = validate(fixture());
  assert.equal(result.status, 'complete', messages(result.errors));
  assert.deepEqual(result.completeness, {
    unmappedFloors: [], unmappedRooms: [], unreachableRooms: [], disconnectedFloors: [], unresolvedEntrances: [],
    roomsWithUnconfirmedPublicAccess: [], unconnectedEntranceNodes: [],
  });
});

test('structural errors are reported with paths, all at once', () => {
  const data = fixture();
  data.pkg.schemaVersion = 2;
  data.pkg.nodes.push({ ...data.pkg.nodes[0] }); // duplicate id
  data.pkg.nodes[1].floor = '9';
  data.pkg.edges[0].to = 'nowhere';
  data.pkg.edges[1].accessibility = 'yes';
  data.pkg.edges.push({ from: 'f1-hall-a', to: 'f2-hall-b', kind: 'walk', accessibility: 'accessible' });
  data.pkg.edges.push({ from: 'f1-elev', to: 'f2-elev', kind: 'elevator', accessibility: 'accessible' });
  data.pkg.rooms[0].doors = ['f2-door-201'];
  data.pkg.floors[1].ordinal = 1;
  const errors = validate(data).errors;
  for (const [pathPattern, messagePattern] of [
    [/^schemaVersion$/, /schema version 1/], [/^nodes\[16\]\.id$/, /Duplicate node/], [/^nodes\[1\]\.floor$/, /Unknown floor "9"/],
    [/^edges\[0\]\.to$/, /Unknown node "nowhere"/], [/^edges\[1\]$/, /accessibility/], [/^edges\[16\]$/, /must stay on one floor/],
    [/^edges\[17\]\.seconds$/, /travel time/], [/^rooms\[0\]\.doors\[0\]$/, /not on floor "1"/], [/^floors\[1\]\.ordinal$/, /Duplicate floor ordinal/],
  ]) assert.ok(hasIssue(errors, pathPattern, messagePattern), `${pathPattern} ${messagePattern}\n${messages(errors)}`);
});

test('stairs can never be marked step-free, and nodes must lie inside their floor plan', () => {
  const data = fixture();
  data.pkg.edges.find((edge) => edge.kind === 'stairs').accessibility = 'accessible';
  data.pkg.nodes.push({ id: 'f1-outside', floor: '1', kind: 'hallway', ...truthPixelToLatLng([1300, 250]) });
  const errors = validate(data).errors;
  assert.ok(hasIssue(errors, /^edges\[15\]\.accessibility$/, /never step-free/));
  assert.ok(hasIssue(errors, /^nodes\[16\]$/, /outside floor "1"'s plan/), messages(errors));
});

// ---- Incomplete mapping ------------------------------------------------------------------------------------------

test('incomplete packages are valid but identify unmapped floors and rooms, and are never complete', () => {
  const data = fixture();
  data.pkg.floors.push({ id: '3', ordinal: 3, label: '3' });
  data.pkg.rooms.push({ id: '301', number: '301', name: 'Room 301', floor: '3', doors: [] });
  const result = validate(data);
  assert.deepEqual(result.errors, [], messages(result.errors));
  assert.equal(result.status, 'incomplete');
  assert.deepEqual(result.completeness.unmappedFloors, ['3']);
  assert.deepEqual(result.completeness.unmappedRooms, ['301']);
  assert.equal(result.calibration.find((report) => report.floor === '3').status, 'none');
});

test('connectivity respects restricted areas and one-way edges, including the way back out', () => {
  const restricted = fixture();
  restricted.pkg.edges.find((edge) => edge.kind === 'elevator').access = 'restricted';
  restricted.pkg.edges.find((edge) => edge.kind === 'stairs').access = 'restricted';
  const cutOff = validate(restricted);
  assert.equal(cutOff.status, 'incomplete');
  assert.deepEqual(cutOff.completeness.disconnectedFloors, ['2']);
  assert.deepEqual(cutOff.completeness.unreachableRooms, ['201']);

  const oneWay = fixture();
  Object.assign(oneWay.pkg.edges.find((edge) => edge.to === 'f1-door-101'), { oneWay: true });
  const trapped = validate(oneWay);
  assert.deepEqual(trapped.completeness.unreachableRooms, ['101'], 'reachable, but there is no way back out');

  const restrictedNode = fixture();
  restrictedNode.pkg.nodes.find((node) => node.id === 'f1-hall-b').access = 'restricted';
  const blocked = validate(restrictedNode);
  assert.ok(blocked.completeness.unreachableRooms.includes('102'));
  assert.ok(!blocked.completeness.unreachableRooms.includes('101'));
});

// ---- Accessibility -----------------------------------------------------------------------------------------------

test('unknown accessibility is never reported as step-free', () => {
  const data = fixture();
  data.pkg.edges.find((edge) => edge.kind === 'elevator').accessibility = 'unknown';
  const result = validate(data);
  assert.deepEqual(result.accessibility.stepFreeRooms.sort(), ['101', '102']);
  assert.deepEqual(result.accessibility.unknownAccessibilityRooms, ['201']);
  data.pkg.edges.find((edge) => edge.kind === 'elevator').accessibility = 'inaccessible';
  assert.deepEqual(validate(data).accessibility.noStepFreeRooms, ['201']);
  const unknownEntrances = fixture();
  for (const entrance of unknownEntrances.pkg.entrances) entrance.accessibility = 'unknown';
  assert.deepEqual(validate(unknownEntrances).accessibility.stepFreeRooms, []);
});

test('explicit and legacy unknown access remain usable for review without implying public or step-free access', () => {
  const data = fixture();
  const missing = data.pkg.edges.find((edge) => edge.to === 'f1-door-101');
  delete missing.access;
  data.pkg.nodes.find((node) => node.id === 'f1-door-102').access = 'unknown';
  const result = validate(data);
  assert.equal(result.status, 'incomplete');
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.completeness.unreachableRooms, []);
  assert.deepEqual(result.completeness.roomsWithUnconfirmedPublicAccess, ['101', '102']);
  assert.deepEqual(result.accessibility.stepFreeRooms, ['201']);
});

test('destination-only edges serve the designated room and cannot become general shortcuts', () => {
  const data = fixture();
  const edge = data.pkg.edges.find((candidate) => candidate.to === 'f1-door-102');
  edge.destinationRooms = ['101'];
  assert.deepEqual(validate(data).completeness.unreachableRooms, ['102']);
  edge.destinationRooms.push('102');
  assert.deepEqual(validate(data).completeness.unreachableRooms, []);
  edge.access = 'restricted';
  assert.deepEqual(validate(data).completeness.unreachableRooms, ['102']);
  edge.access = 'public';
  edge.destinationRooms = { wrong: '102' };
  assert.equal(validate(data).status, 'invalid');
});

// ---- Entrances ---------------------------------------------------------------------------------------------------

test('entrance discrepancy is always measured; preliminary is never treated as verified', () => {
  const result = validate(fixture());
  for (const report of result.entrances) {
    assert.equal(report.alignment, 'preliminary');
    near(report.discrepancyMeters, 3, 0.05, report.entrance);
  }
  assert.ok(hasIssue(result.warnings, /^entrances\[0\]$/, /Preliminary entrance alignment: 3\.0 m/));

  const verified = fixture();
  verified.pkg.entrances[0].alignment = 'verified';
  assert.deepEqual(validate(verified).errors, [], '3 m is within the verified limit');
  verified.outdoor[0].entrances[0].latitude += 4 / 111_195; // now about 7 m
  assert.ok(hasIssue(validate(verified).errors, /^entrances\[0\]$/, /verified entrance node is 7\.0 m/), messages(validate(verified).errors));
});

test('unmatched, mismatched-floor and far entrances are reported', () => {
  const unmatched = fixture();
  unmatched.pkg.entrances[1].outdoorEntranceName = 'South Entrance';
  const result = validate(unmatched);
  assert.deepEqual(result.completeness.unresolvedEntrances, ['east']);
  assert.equal(result.status, 'incomplete');

  const wrongFloor = fixture();
  wrongFloor.outdoor[0].entrances[0].floor = 2;
  assert.ok(hasIssue(validate(wrongFloor).errors, /^entrances\[0\]$/, /floor 2, the node on floor ordinal 1/));

  const far = fixture();
  far.outdoor[0].entrances[0].latitude += 30 / 111_195;
  assert.ok(hasIssue(validate(far).errors, /^entrances\[0\]$/, /preliminary entrance node is 33\.0 m/), messages(validate(far).errors));

  const unknownBuilding = fixture();
  unknownBuilding.pkg.outdoorBuildingName = 'Nowhere Hall';
  assert.ok(hasIssue(validate(unknownBuilding).errors, /^outdoorBuildingName$/, /No outdoor building/));
});
