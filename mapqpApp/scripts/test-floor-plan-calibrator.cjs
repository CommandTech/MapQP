const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

// Exercise the actual editor state handlers without starting a web server or requiring a browser.
function editor() {
  const html = fs.readFileSync(path.join(__dirname, '../tools/floor-plan-calibrator/index.html'), 'utf8');
  const start = html.indexOf('    function storeFloor() {');
  const end = html.indexOf('    // ---- rendering ----', start);
  assert.ok(start >= 0 && end > start);
  const context = vm.createContext({ structuredClone, floorDrafts: new Map(), points: [], checks: [], current: undefined,
    floor() { return context.current; }, complete(point) { return Number.isFinite(point.lat) && Number.isFinite(point.lng); },
    fitPlanAlignment(_plan, points) { return { corners: { marker: points[0].lat } }; }, say() {} });
  vm.runInContext(html.slice(start, end), context);
  return context;
}

test('switching floors preserves verified calibration until reference points are edited', () => {
  const editorState = editor();
  const originalPoints = [{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }, { lat: 3, lng: 3 }];
  const verified = { status: 'field-verified', referencePoints: structuredClone(originalPoints), verifiedOn: '2026-01-01' };
  const first = { id: '1', plan: { calibration: structuredClone(verified) } };
  const second = { id: '2', plan: { calibration: { status: 'preliminary' }, placement: { marker: 8 } } };
  editorState.floorDrafts.set('1', { originalPoints: structuredClone(originalPoints), originalChecks: [],
    originalPlacement: undefined, originalCalibration: structuredClone(verified) });
  editorState.floorDrafts.set('2', { originalPoints: [], originalChecks: [],
    originalPlacement: { marker: 8 }, originalCalibration: { status: 'preliminary' } });

  editorState.current = first;
  editorState.points = structuredClone(originalPoints);
  editorState.storeFloor();
  assert.deepEqual(first.plan.calibration, verified);
  editorState.points[0].lat = 10;
  editorState.storeFloor();
  assert.equal(first.plan.calibration.status, 'preliminary');
  assert.equal(first.plan.placement.marker, 10);
  assert.equal(first.plan.calibration.referencePoints, undefined);

  editorState.current = second;
  editorState.points = [];
  editorState.storeFloor();
  assert.equal(second.plan.placement.marker, 8);
  editorState.current = first;
  editorState.points = structuredClone(editorState.floorDrafts.get('1').points);
  editorState.storeFloor();
  assert.equal(first.plan.placement.marker, 10);

  editorState.points = structuredClone(originalPoints);
  editorState.storeFloor();
  assert.deepEqual(first.plan.calibration, verified);
  assert.equal(first.plan.placement, undefined);
});

test('tape check edits are detected across floors instead of silently discarded', () => {
  const editorState = editor();
  editorState.floorDrafts.set('1', { checks: [{ meters: 3 }], originalChecks: [] });
  editorState.floorDrafts.set('2', { checks: [], originalChecks: [] });
  assert.equal(editorState.floorWithUnsavedChecks(), '1');
  editorState.floorDrafts.get('1').checks = [];
  assert.equal(editorState.floorWithUnsavedChecks(), undefined);
});

test('placement-only floor edits remain calibration-free and can be restored', () => {
  const editorState = editor();
  const floor = { id: '1', plan: { placement: { marker: 8 } } };
  editorState.current = floor;
  editorState.floorDrafts.set('1', { originalPoints: [], originalChecks: [],
    originalPlacement: { marker: 8 }, originalCalibration: undefined });
  editorState.storeFloor();
  assert.equal(Object.hasOwn(floor.plan, 'calibration'), false);
  editorState.points = [{ lat: 10, lng: 1 }, { lat: 2, lng: 2 }, { lat: 3, lng: 3 }];
  editorState.storeFloor();
  assert.equal(floor.plan.placement.marker, 10);
  assert.equal(Object.hasOwn(floor.plan, 'calibration'), false);
  editorState.points = [];
  editorState.storeFloor();
  assert.equal(floor.plan.placement.marker, 8);
  assert.equal(Object.hasOwn(floor.plan, 'calibration'), false);
});

test('selecting a placement-only floor works without calibration metadata', () => {
  const html = fs.readFileSync(path.join(__dirname, '../tools/floor-plan-calibrator/index.html'), 'utf8');
  const start = html.indexOf('    function selectFloor(index) {');
  const end = html.indexOf('    // Reference points are a temporary editing aid', start);
  assert.ok(start >= 0 && end > start);
  const current = { id: '1', plan: { placement: { marker: 8 } } };
  const context = vm.createContext({ structuredClone, pkg: {}, floorIndex: 0, floorDrafts: new Map(),
    floor: () => current, $: () => ({}), planInfo: () => undefined, planImage: null, render() {} });
  vm.runInContext(html.slice(start, end), context);
  context.selectFloor(0);
  assert.deepEqual(Array.from(context.points), []);
  assert.equal(context.floorDrafts.get('1').originalCalibration, undefined);
});
