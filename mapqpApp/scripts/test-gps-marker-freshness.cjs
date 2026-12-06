const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Execute the real Leaflet location-display integration with lightweight map objects.
test('the location marker and accuracy circle disappear while GPS is stale and return with a fresh fix', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/components/leaflet.html'), 'utf8');
  const start = html.indexOf('    var motionTimer =');
  const end = html.indexOf('    window.updateMap =', start);
  assert.ok(start !== -1 && end > start, 'Leaflet motion integration exists');
  let clock = 1_000_000, timer, resets = 0, updates = 0;
  const marker = { style: {}, setStyle(style) { Object.assign(this.style, style); }, setLatLng() {} };
  const circle = { style: {}, setStyle(style) { Object.assign(this.style, style); }, setLatLng() {} };
  const sandbox = {
    window: { positionInterpolator: { reset() { resets++; }, update() { updates++; }, sample() { return [42, -71]; } }, addEventListener() {} },
    document: { hidden: false, addEventListener() {} },
    marker, circle, map: { panTo() {} }, isHeadingFocused: false,
    Date: { now: () => clock },
    setInterval(fn) { timer = fn; return 1; }, clearInterval() { timer = undefined; },
  };
  vm.runInNewContext(html.slice(start, end), sandbox);
  const fix = { latitude: 42, longitude: -71, timestamp: clock, accuracy: 12 };
  sandbox.window.setUserLocationAvailable(true);
  sandbox.window.updateMotionSample(fix, null, true);
  assert.equal(updates, 1);
  assert.ok(timer, 'interpolation starts for a fresh fix');
  const resetCount = resets;
  sandbox.window.setUserLocationAvailable(false);
  assert.equal(marker.style.opacity, 0);
  assert.equal(marker.style.fillOpacity, 0);
  assert.equal(circle.style.opacity, 0);
  assert.equal(circle.style.fillOpacity, 0);
  assert.equal(timer, undefined, 'stale GPS stops marker interpolation');
  assert.ok(resets > resetCount, 'stale position prediction is discarded');
  sandbox.window.updateMotionSample({ ...fix, timestamp: ++clock }, null, true);
  assert.equal(updates, 1, 'stale map cannot restart interpolation');
  sandbox.window.setUserLocationAvailable(true);
  assert.equal(marker.style.opacity, 1);
  assert.equal(marker.style.fillOpacity, 1);
  assert.equal(circle.style.opacity, 1);
  assert.equal(circle.style.fillOpacity, 0.3);
  sandbox.window.updateMotionSample({ ...fix, timestamp: ++clock }, null, true);
  assert.equal(updates, 2);
  assert.ok(timer, 'interpolation resumes on a fresh fix');
});
