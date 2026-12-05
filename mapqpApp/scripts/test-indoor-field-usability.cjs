// Development field-testing aids: checkpoint descriptions, the test card, map highlights and the sensor strip.
// Annotations and highlights are display and trace data only; they must never become positioning evidence.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const { compile, loadIndoor } = require('./load-indoor-modules.cjs');
const { checkpointCard, describeCheckpoint, nextCheckpointDistance } = loadIndoor('field-checkpoints');
const { checkpointFeatures } = loadIndoor('review-layers');
const B = require('./sim/buildings.cjs');

const APP = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(APP, file), 'utf8');
function session() {
  const exports = {};
  let now = 10;
  vm.runInNewContext(compile('src/indoor/automation-session.ts', ts.ModuleKind.CommonJS),
    { exports, __DEV__: true, performance: { now: () => now++ }, require: () => loadIndoor('indoor-automation') });
  return exports;
}
const { pkg } = B.syntheticHall();
const scenario = { id: 'synthetic', label: 'Synthetic walk', checkpoints: [
  { id: 'start', label: 'West entrance', floor: pkg.floors[0].id, node: 'W' },
  { id: 'mid', label: 'Halfway', floor: pkg.floors[0].id },
  { id: 'end', label: 'Last door', floor: pkg.floors[0].id, node: 'D40' },
] };

test('checkpoint distance uses the last marked mapped checkpoint on the same floor', () => {
  const marks = { start: 'checkpoint', mid: 'skip' };
  assert.ok(Math.abs(nextCheckpointDistance(scenario, marks, 2, [pkg]) - Math.hypot(40, 1.5)) < .01);
  assert.equal(nextCheckpointDistance(scenario, { start: 'skip' }, 2, [pkg]), undefined);
  const upstairs = { ...scenario, checkpoints: [...scenario.checkpoints.slice(0, 2), { id: 'upper', node: 'D230' }] };
  assert.equal(nextCheckpointDistance(upstairs, marks, 2, [pkg]), undefined);
});

test('checkpoint descriptions name the floor and the mapped place, and fall back to the label', () => {
  const text = describeCheckpoint(scenario.checkpoints[0], [pkg]);
  assert.match(text, /^West entrance \(Floor .+, mapped: .+\)$/);
  assert.match(describeCheckpoint(scenario.checkpoints[1], [pkg]), /^Halfway \(Floor /);
  assert.equal(describeCheckpoint({ id: 'x', label: 'Free point' }, []), 'Free point');
  assert.equal(describeCheckpoint({ id: 'x', label: 'Elsewhere', node: 'missing' }, []), 'Elsewhere');
});

test('the test card follows marks and skips, and the recorder resets them on discard', () => {
  const { automationTrace } = session();
  automationTrace.configure({ scenario });
  automationTrace.start();
  assert.deepEqual(checkpointCard(scenario, automationTrace.get().marks, automationTrace.get().next).map(item => item.state),
    ['next', 'pending', 'pending']);
  automationTrace.annotate('checkpoint');
  automationTrace.annotate('skip');
  automationTrace.annotate('unexpected', 'noise');
  const info = automationTrace.get();
  assert.deepEqual(checkpointCard(scenario, info.marks, info.next).map(item => item.state), ['done', 'skipped', 'next']);
  automationTrace.stop();
  automationTrace.discard();
  assert.deepEqual(JSON.parse(JSON.stringify(automationTrace.get().marks)), {});
  assert.deepEqual(checkpointCard(undefined, {}, 0), []);
});

test('checkpoint highlights are labelled map features on the checkpoint floor only', () => {
  const features = checkpointFeatures(pkg, pkg.floors[0].id, scenario.checkpoints[0]);
  assert.ok(features.length >= 1);
  assert.match(JSON.stringify(features), /Next checkpoint: West entrance/);
  assert.equal(checkpointFeatures(pkg, pkg.floors[0].id, undefined).length, 0);
});

test('annotations, highlights and status displays never reach an estimator, router or progress input', () => {
  const pure = ['indoor-positioning', 'indoor-floor-detection', 'entrance-detection', 'indoor-automation', 'automation-evidence',
    'indoor-deviation', 'indoor-progress', 'indoor-pipeline', 'indoor-routing', 'step-session', 'outdoor-calibration'];
  for (const name of pure) {
    const source = read(`src/indoor/${name}.ts`);
    assert.doesNotMatch(source, /field-checkpoints|review-layers|indoor-sensor-strip|annotat/i, name);
  }
  for (const hook of ['use-indoor-positioning', 'use-indoor-floor-detection', 'use-entrance-detection']) {
    assert.doesNotMatch(read(`src/hooks/${hook}.ts`), /field-checkpoints|checkpointFeatures|\.annotate\(|\.marks/, hook);
  }
  // In the guidance screen the highlight is used only as an extra map layer.
  const screen = read('src/app/indoor-guidance.tsx');
  const uses = screen.match(/checkpointHighlight/g) ?? [];
  assert.equal(uses.length, 2, 'declared once and passed once');
  assert.match(screen, /extraFeatures=\{checkpointHighlight\}/);
  // The status strip only reads state.
  const strip = read('src/components/indoor-sensor-strip.tsx');
  assert.doesNotMatch(strip, /dispatch|setAnchor|record\(|recordAutomation|annotate|\.start\(|\.stop\(/);
});

test('field aids reach the app only through the private development module', () => {
  for (const file of ['src/app/indoor-guidance.tsx', 'src/components/automatic-navigation-control.tsx']) {
    assert.doesNotMatch(read(file), /from "\.\.\/components\/(indoor-sensor-strip|indoor-positioning-session|indoor-field-testing-panel)"/, file);
  }
  const route = read('src/app/indoor-positioning-session.tsx');
  assert.match(route, /__DEV__/);
  assert.match(route, /Redirect/);
  const sessionScreen = read('src/components/indoor-positioning-session.tsx');
  const imports = sessionScreen.match(/^import .*$/gm).join(' ');
  assert.doesNotMatch(imports, /indoor-routing|indoor-guidance-speech|navigation-speech|indoor-pipeline|indoor-automation|indoor-deviation|indoor-launch|combined-journey/,
    'a positioning-only session has no route, speech, automation, rerouting or journey');
  assert.match(imports, /import type \{ IndoorCorrection \} from "\.\.\/indoor\/indoor-progress"/, 'progress is used for its type only');
});
