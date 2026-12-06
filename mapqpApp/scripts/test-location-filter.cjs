const assert = require('node:assert/strict');
const { test } = require('node:test');
const { compile } = require('./load-indoor-modules.cjs');
const ts = require('typescript');
const filter = {};
new Function('exports', 'require', compile('src/utils/location-filter.ts', ts.ModuleKind.CommonJS))(filter, require);
const { createLocationFilterState, addLocationSample, expireLocationSamples } = filter;

const start = 1_000_000;
const fix = (timestamp, latitude = 42, accuracy = 12) => ({
  latitude, longitude: -71, accuracy, timestamp, altitude: null, altitudeAccuracy: null, heading: null, speed: null,
});
const add = (state, sample, now = sample.timestamp) => addLocationSample(state, sample, now);
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);

test('samples expire at exactly ten seconds even while new readings keep arriving', () => {
  let state = createLocationFilterState();
  state = add(state, fix(start, 42)).state;
  state = add(state, fix(start + 4000, 42.0001)).state;
  let result = add(state, fix(start + 9999, 42.0001));
  assert.equal(result.state.samples.length, 3);
  assert.ok(result.coordinates.latitude < 42.0001, 'the still-fresh older reading contributes');
  result = expireLocationSamples(result.state, start + 10000);
  assert.equal(result.state.samples.length, 2);
  near(result.coordinates.latitude, 42.0001);
});

test('expiration without a new reading removes the old influence and empties the window', () => {
  let state = createLocationFilterState();
  state = add(state, fix(start, 42)).state;
  state = add(state, fix(start + 2000, 42.0001)).state;
  const first = expireLocationSamples(state, start + 10000);
  assert.equal(first.state.samples.length, 1);
  near(first.coordinates.latitude, 42.0001);
  const last = expireLocationSamples(first.state, start + 12000);
  assert.equal(last.state.samples.length, 0);
  assert.ok(last.coordinates == null);
});

test('a delayed first fix is accepted only when it is less than ten seconds old', () => {
  const recent = add(createLocationFilterState(), fix(start), start + 9999);
  assert.equal(recent.state.samples.length, 1);
  assert.ok(recent.coordinates);
  const stale = add(createLocationFilterState(), fix(start), start + 10000);
  assert.equal(stale.state.samples.length, 0);
  assert.ok(stale.coordinates == null);
});

test('stale, future and out-of-order fixes never contaminate fresh positions', () => {
  let state = createLocationFilterState();
  state = add(state, fix(start + 5000, 42), start + 5000).state;
  for (const [sample, now] of [
    [fix(start + 4999, 43), start + 6000], // fresh but older than the last accepted fix
    [fix(start, 43), start + 10000], // exactly 10 seconds old
    [fix(start - 1, 43), start + 10000],
    [fix(start + 10001, 43), start + 10000],
  ]) {
    const result = add(state, sample, now);
    assert.equal(result.state.samples.length, 1);
    assert.equal(result.state.samples[0].timestamp, start + 5000);
    assert.ok(result.coordinates == null || result.coordinates.latitude === 42);
    state = result.state;
  }
});

test('repeated imprecise readings do not fabricate two-meter accuracy', () => {
  let state = createLocationFilterState(), result;
  for (let i = 0; i < 8; i++) {
    result = add(state, fix(start + i * 1000, 42, 15));
    state = result.state;
  }
  assert.ok(result.coordinates.accuracy >= 15, `reported ${result.coordinates.accuracy}m for 15m fixes`);
});

test('bad timestamps never become part of a new estimate', () => {
  for (const timestamp of [NaN, Infinity, -Infinity]) {
    const result = add(createLocationFilterState(), fix(timestamp), start);
    assert.equal(result.state.samples.length, 0);
    assert.ok(result.coordinates == null);
  }
});


test('recent, more accurate fixes carry more weight and missing accuracy is not treated as precise', () => {
  let state = createLocationFilterState();
  state = add(state, fix(start, 42, 30)).state;
  let result = add(state, fix(start + 1000, 42.0001, 5));
  assert.ok(result.coordinates.latitude > 42.00009, 'the better, newer fix dominates');
  state = createLocationFilterState();
  state = add(state, fix(start, 42, 10)).state;
  result = add(state, fix(start + 1000, 42.0001, null));
  assert.ok(result.coordinates.latitude < 42.00001, 'unknown accuracy is treated as uncertain');
});


test('conflicting readings increase the reported uncertainty rather than implying false precision', () => {
  let state = createLocationFilterState();
  state = add(state, fix(start, 42, 5)).state;
  const result = add(state, fix(start + 1, 42.0002, 5));
  assert.ok(result.coordinates.latitude > 42 && result.coordinates.latitude < 42.0002);
  assert.ok(result.coordinates.accuracy > 10, `reported only ${result.coordinates.accuracy}m for fixes 22m apart`);
});

test('an estimate including an unknown accuracy reports uncertainty as unknown', () => {
  let state = createLocationFilterState();
  state = add(state, fix(start, 42, 10)).state;
  const result = add(state, fix(start + 1000, 42.0001, null));
  assert.equal(result.coordinates.accuracy, 0);
});
