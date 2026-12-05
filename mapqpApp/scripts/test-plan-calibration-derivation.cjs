// Derived (preliminary) floor-plan calibration: scripts/derive-plan-calibration.cjs, on synthetic shapes and images.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  apply, compose, exteriorOutline, featureRegion, fitOutlineToFootprint, fitSimilarity, flip, scaleOf, geographicPlacement,
} = require('./derive-plan-calibration.cjs');
const { toLocal } = require('./load-indoor-modules.cjs').loadIndoor('plan-alignment');

const near = (actual, expected, tolerance, label) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} vs ${expected}`);
const similarity = (scale, degrees, br, bi) => {
  const angle = degrees * Math.PI / 180;
  return { ar: scale * Math.cos(angle), ai: scale * Math.sin(angle), br, bi };
};
const sameTransform = (actual, expected, tolerance = 1e-9) => {
  for (const key of ['ar', 'ai', 'br', 'bi']) near(actual[key], expected[key], tolerance, key);
};

// An image built from a list of filled rectangles [x0, y0, x1, y1, [r, g, b]] on white.
function syntheticImage(width, height, rectangles) {
  return {
    width, height,
    rgba: (x, y) => {
      for (let i = rectangles.length - 1; i >= 0; i--) {
        const [x0, y0, x1, y1, color] = rectangles[i];
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1) return [...color, 255];
      }
      return [255, 255, 255, 255];
    },
  };
}
const BLACK = [0, 0, 0];
const WHITE = [255, 255, 255];
const GREY = [216, 216, 216];

test('geographic placement stores each image corner at its fitted position', () => {
  const transform = similarity(0.065, 171.5, 12.3, -4.5);
  const frame = { lat0: 42.273, lng0: -71.808 };
  const corners = geographicPlacement(transform, frame, 1000, 500);
  for (const [name, pixel] of Object.entries({ topLeft: [0, 0], topRight: [1000, 0], bottomLeft: [0, 500] })) {
    const expected = apply(transform, flip(pixel));
    const actual = toLocal(frame, corners[name]);
    near(actual.x, expected[0], 1e-8, `${name} east`);
    near(actual.y, expected[1], 1e-8, `${name} north`);
  }
});

test('a similarity fit recovers a known transform exactly, and composition chains transforms', () => {
  const truth = similarity(0.065, 171.5, 12.3, -4.5);
  const source = [[0, 0], [400, 10], [380, -250], [20, -300], [200, -120]];
  sameTransform(fitSimilarity(source, source.map((p) => apply(truth, p))), truth);

  const floorToAnchor = similarity(1.27, 0.05, 3, -7);
  const chained = compose(truth, floorToAnchor);
  for (const p of source) {
    const direct = apply(chained, p);
    const stepwise = apply(truth, apply(floorToAnchor, p));
    near(direct[0], stepwise[0], 1e-9, 'x');
    near(direct[1], stepwise[1], 1e-9, 'y');
  }
});

test('an outline is fitted to an asymmetric footprint at the right scale and rotation, and a mirrored fit scores worse', () => {
  // An L-shaped footprint in metres, and its plan outline in pixels (y down) under a known transform.
  const footprint = [[0, 0], [60, 0], [60, 20], [25, 20], [25, 35], [0, 35]];
  const truth = similarity(0.065, 171.5, 5, -3);
  const inverse = (p) => {
    const den = truth.ar ** 2 + truth.ai ** 2;
    const dx = p[0] - truth.br, dy = p[1] - truth.bi;
    return flip([(truth.ar * dx + truth.ai * dy) / den, (truth.ar * dy - truth.ai * dx) / den]);
  };
  const outline = [];
  footprint.forEach((a, i) => {
    const b = footprint[(i + 1) % footprint.length];
    for (let k = 0; k < 60; k++) outline.push(inverse([a[0] + (b[0] - a[0]) * k / 60, a[1] + (b[1] - a[1]) * k / 60]));
  });
  const [best] = fitOutlineToFootprint(outline, footprint, 0.06);
  near(scaleOf(best.t), 0.065, 0.0005, 'm/px');
  near(Math.atan2(best.t.ai, best.t.ar) * 180 / Math.PI, 171.5, 0.5, 'rotation');
  assert.ok(best.planToFootprint < 0.1, `mean distance ${best.planToFootprint}`);
  const [mirrored] = fitOutlineToFootprint(outline, footprint, 0.06, { mirror: true });
  assert.ok(mirrored.planToFootprint + mirrored.footprintToPlan > 10 * (best.planToFootprint + best.footprintToPlan),
    'the mirrored plan must not match an asymmetric footprint');
});

test('the exterior outline follows the outer walls, ignores interior walls and bridges doorway gaps', () => {
  // Exterior walls 4 px thick around (20..179, 20..119), a 6 px doorway in the top wall, and an interior wall.
  const image = syntheticImage(200, 140, [
    [20, 20, 179, 23, BLACK], [20, 116, 179, 119, BLACK], [20, 20, 23, 119, BLACK], [176, 20, 179, 119, BLACK],
    [90, 20, 95, 23, WHITE], // doorway
    [100, 24, 103, 115, BLACK], // interior wall
  ]);
  const outline = exteriorOutline(image);
  assert.ok(outline.length > 0);
  assert.ok(outline.every(([x, y]) => x <= 27 || x >= 172 || y <= 27 || y >= 112), 'only pixels on the exterior walls');
  assert.ok(outline.some(([x, y]) => x === 20 && y === 70) && outline.some(([x, y]) => x === 179 && y === 70), 'outer faces');
  assert.ok(!outline.some(([x, y]) => x >= 100 && x <= 103 && y > 30 && y < 110), 'no interior wall pixels');
});

test('a feature region is the whole coloured area near the given pixel, even around label lettering', () => {
  // A grey stairwell with a black "label" in the middle whose enclosed hole is also grey.
  const image = syntheticImage(120, 80, [
    [10, 10, 69, 49, GREY], [30, 25, 49, 34, BLACK], [36, 28, 43, 31, GREY], // label with an enclosed grey hole
    [90, 10, 110, 30, GREY], // another feature further away
  ]);
  const region = featureRegion(image, GREY, [40, 30]);
  assert.deepEqual(region.box, [10, 10, 69, 49]);
  assert.deepEqual(region.centre, [39.5, 29.5]);
  assert.equal(featureRegion(image, GREY, [40, 75], 8, 5), undefined, 'nothing within the search radius');
});
