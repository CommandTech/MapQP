const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { isFreshGpsFix, publishRawFix, subscribeRawFixes } = loadIndoor('raw-location');

test('freshness uses the measurement time, including the ten-second boundary', () => {
  assert.equal(isFreshGpsFix({ timestamp: 1, receivedAt: 10000 }, 10000), true);
  assert.equal(isFreshGpsFix({ timestamp: 0, receivedAt: 10000 }, 10000), false);
  assert.equal(isFreshGpsFix({ timestamp: NaN }, 10000), false);
  assert.equal(isFreshGpsFix({ timestamp: 10001 }, 10000), false);
});

test('delayed and duplicate callbacks cannot replace a newer published raw fix', () => {
  const now = Date.now();
  const fixes = [];
  const unsubscribe = subscribeRawFixes(fix => fixes.push(fix));
  const reading = (timestamp, latitude = 42) => ({ coords: { latitude, longitude: -71, accuracy: 4 }, timestamp });
  try {
    publishRawFix(reading(now + 5000, 39));
    publishRawFix(reading(now));
    publishRawFix(reading(now - 1, 41));
    publishRawFix(reading(now, 41));
    publishRawFix(reading(now - 10001, 40));
    assert.equal(fixes.length, 1);
    assert.equal(fixes[0].latitude, 42);
  } finally { unsubscribe(); }
});
