const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const { compile, loadIndoor } = require('./load-indoor-modules.cjs');
const { replay } = require('./replay-indoor-automation.cjs');
const { analyze } = require('./analyze-indoor-field-trace.cjs');
const { replayUncertainty } = require('./replay-indoor-uncertainty.cjs');
const { coordinateAutomation, initialAutomation } = loadIndoor('indoor-automation');

function session(development = true) {
  const exports = {};
  let now = 10;
  vm.runInNewContext(compile('src/indoor/automation-session.ts', ts.ModuleKind.CommonJS),
    { exports, __DEV__: development, performance: { now: () => now++ }, require: () => loadIndoor('indoor-automation') });
  return exports;
}
const plain = value => JSON.parse(JSON.stringify(value));
const scenario = { id: 'synthetic-d', label: 'Synthetic hallway', checkpoints: [
  { id: 'marker', label: 'Surveyed marker', floor: '1', event: 'maneuver', instructionNode: 'turn',
    truth: { lat: 42, lng: -71, source: 'tape from control' } },
] };

test('checkpoint marks survive handoff and serialize separately from identical replay inputs', () => {
  function record(withMark) {
    const { automationTrace: trace, recordAutomation: record } = session();
    trace.configure({ scenario, category: 'VAL', carry: 'held', run: 3 });
    trace.start();
    record('handoff-outcome', { phase: 'committed', source: 'automatic' });
    if (withMark) trace.annotate('checkpoint');
    let state = initialAutomation('scope');
    const legs = [{ arcId: 'a', from: 0, to: 4 }, { arcId: 'b', from: 0, to: 8 }];
    const observations = [
      { at: 100, uncertainty: 1, traveled: 2, onRoute: true, spans: [{ arcId: 'a', from: 0, to: 2 }] },
      { at: 200, uncertainty: 1, traveled: 6, onRoute: true,
        spans: [{ arcId: 'a', from: 2, to: 4 }, { arcId: 'b', from: 0, to: 2 }] },
    ];
    for (const observation of observations) {
      const input = { scope: 'scope', now: observation.at, instruction: 1, boundary: 1, kind: 'horizontal', legs,
        eligible: true, observation };
      const before = state;
      const result = coordinateAutomation(before, input);
      state = result.state;
      record('decision', { before, input, action: result.action, reason: result.reason, announce: result.announce });
    }
    if (withMark) trace.annotate('manual', 'Used location correction');
    trace.stop();
    assert.match(trace.filename(), /^\d{4}-\d{2}-\d{2}_VAL_synthetic-d_held_r03\.json$/);
    return plain(trace.payload());
  }
  const without = record(false), withMarks = record(true);
  assert.deepEqual(withMarks.events.map(({ data }) => data), without.events.map(({ data }) => data));
  assert.deepEqual(replay(withMarks), replay(without));
  assert.deepEqual(replay(withMarks).actions, { advance: 1 });
  assert.deepEqual(withMarks.field.annotations.map(({ kind }) => kind), ['checkpoint', 'manual']);
  assert.equal(withMarks.field.annotations[0].checkpoint, 'marker');
});

test('field recording caps sensor events and annotations independently and shows truncation', () => {
  const { automationTrace: trace, recordAutomation: record, FIELD_EVENT_LIMIT, FIELD_ANNOTATION_LIMIT } = session();
  trace.start();
  for (let i = 0; i <= FIELD_ANNOTATION_LIMIT; i++) trace.annotate('unexpected', 'x');
  assert.equal(trace.get().annotations, FIELD_ANNOTATION_LIMIT);
  assert.equal(trace.get().count, 1);
  for (let i = 0; i <= FIELD_EVENT_LIMIT; i++) record('sample', i, false);
  assert.equal(trace.get().count, FIELD_EVENT_LIMIT);
  assert.equal(trace.get().recording, false);
  assert.equal(trace.payload().field.truncated, true);
  assert.ok(trace.payload().field.stoppedAt >= trace.payload().field.clock.monotonicMs);
  trace.discard();
  assert.equal(trace.get().count, 0);
  assert.equal(trace.get().annotations, 0);
});

test('GPS lifecycle and explicit trace recording work in all builds', () => {
  const { fieldGpsWatch, automationTrace: trace } = session();
  const watch = fieldGpsWatch();
  watch('permission-result', { status: 'granted' });
  watch('watching');
  trace.start();
  assert.equal(trace.payload().events.at(-1).data.detail.status, 'granted');
  watch('stopped');
  assert.equal(trace.payload().events.at(-1).data.status, 'stopped');
  const production = session(false);
  const productionWatch = production.fieldGpsWatch();
  assert.equal(typeof productionWatch, 'function');
  productionWatch('watching');
  production.automationTrace.configure({ scenario });
  production.automationTrace.start();
  production.automationTrace.annotate('checkpoint');
  assert.equal(production.automationTrace.get().count, 2);
  assert.equal(production.automationTrace.get().annotations, 1);
});

test('field analysis compares measured position, reports manual actions and keeps proposals separate from commits', () => {
  const { automationTrace: trace, recordAutomation: record } = session();
  trace.configure({ scenario });
  trace.start();
  trace.annotate('checkpoint');
  trace.annotate('manual', 'Corrected at marker');
  record('position', { event: { type: 'steps' }, status: 'estimated', floor: '1', estimate: { lat: 42, lng: -71 }, uncertainty: 3 });
  const before = { ...initialAutomation('route'), observations: 2, lastAt: 100, latest: {
    at: 100, uncertainty: 1, traveled: 4, onRoute: true, spans: [{ arcId: 'a', from: 0, to: 4 }],
  }, cursor: 1, approachAt: 100 };
  const input = { scope: 'route', now: 200, instruction: 3, boundary: 1, kind: 'board', legs: [{}], eligible: true,
    vertical: { connector: 'E2', moved: true } };
  const { action, reason, announce } = coordinateAutomation(before, input);
  assert.equal(action.kind, 'board');
  record('decision', { before, input, action, reason, announce });
  record('progress-outcome', { source: 'manual', instruction: 2 });
  trace.stop();
  const report = analyze(plain(trace.payload()));
  assert.match(report, /proposals {"board":1}/);
  assert.match(report, /Automatic progress commits: {}/);
  assert.match(report, /measured error 0.00 m, modeled 3.00 m/);
  assert.match(report, /1 field marks, 1 manual progress commits/);
});

test('idealized replay exhausts the default uncertainty budget before the reroute requirement', () => {
  const run = replayUncertainty();
  assert.deepEqual(run, replayUncertainty());
  assert.equal(run.lastWithinLimit.steps, 12);
  assert.ok(Math.abs(run.lastWithinLimit.distance - 7.8) < 1e-8);
  assert.equal(run.earliestOffRouteDistanceRequired, 9);
  assert.equal(run.arrivalEligibleAtAnchor, false);
  assert.equal(run.reroute, false);
  assert.ok(Math.abs(run.firstAcceptedStep.heading - .039) < 1e-8);
});
