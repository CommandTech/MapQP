const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { createAdaptiveStride } = loadIndoor('adaptive-stride');
const { fromLocal } = loadIndoor('plan-alignment');

const BASE = Date.UTC(2026, 11, 6);
function walking({ seconds = 130, accuracy = 1, age = 300, turnAt = 60, moving = true, sessionBreak = false, fixMs = 1000 } = {}) {
  const events = [];
  for (let t = 0; t <= seconds * 1000; t += fixMs) {
    const traveled = Math.min(t / 1000, turnAt) * 1.6 - Math.max(0, t / 1000 - turnAt) * 1.6;
    const point = fromLocal({ lat0: 42, lng0: -71 }, { x: moving ? traveled : 0, y: 0 });
    events.push({ at: BASE + t + age, type: 'fix', value: { latitude: point.lat, longitude: point.lng,
      accuracy, timestamp: BASE + t, receivedAt: BASE + t + age } });
  }
  for (let t = 0; t <= seconds * 1000; t += 2570) events.push({ at: BASE + t + 100, type: 'step',
    value: { at: BASE + t + 100, total: Math.floor(2 * t / 1000), session: sessionBreak && t >= 60000 ? 2 : 1 } });
  return events.sort((a, b) => a.at - b.at);
}
function feed(learner, events) {
  for (const event of events) event.type === 'step' ? learner.addSteps(event.value) : learner.addFix(event.value);
}

test('learns gradually from two agreeing accurate corridor walks', () => {
  const learner = createAdaptiveStride(.65);
  feed(learner, walking());
  assert.ok(learner.value() > .65, `expected a longer step, got ${learner.value()}`);
  assert.ok(learner.value() <= .675, 'one calibration is capped to a small change');
});

test('stale, poor, repeated and interrupted readings cannot change stride', () => {
  for (const options of [{ age: 3000 }, { accuracy: 10 }, { moving: false }, { sessionBreak: true }]) {
    const learner = createAdaptiveStride(.65);
    feed(learner, walking(options));
    assert.equal(learner.value(), .65, JSON.stringify(options));
  }
});

test('one straight walk is not mistaken for two independent segments', () => {
  const learner = createAdaptiveStride(.65);
  feed(learner, walking({ seconds: 110, turnAt: 300 }));
  assert.equal(learner.value(), .65);
});

test('reset drops old evidence while preserving the learned value', () => {
  const learner = createAdaptiveStride(.65);
  feed(learner, walking());
  const learned = learner.value();
  assert.ok(learned > .65);
  learner.reset();
  assert.equal(learner.value(), learned);
  feed(learner, walking({ seconds: 20 }));
  assert.equal(learner.value(), learned);
});

test('high-frequency location bursts do not increase confidence or prevent calibration', () => {
  const normal = createAdaptiveStride(.65), burst = createAdaptiveStride(.65);
  feed(normal, walking());
  feed(burst, walking({ fixMs: 250 }));
  assert.ok(burst.value() > .65);
  assert.ok(Math.abs(normal.value() - burst.value()) < .005);
});

test('invalid samples break a segment instead of silently joining walking evidence', () => {
  const learner = createAdaptiveStride(.65);
  const events = walking();
  const index = events.findIndex(event => event.at >= BASE + 60000);
  events.splice(index, 0, { type: 'fix', value: { latitude: NaN, longitude: 0, accuracy: 1, timestamp: BASE + 60000, receivedAt: BASE + 60000 } });
  feed(learner, events);
  assert.equal(learner.value(), .65);
});
