const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { compareSensorContinuity } = require('./compare-indoor-sensor-continuity.cjs');

// First Unity Hall field test (iPhone 15 Pro, Expo Go). The recording is private and is never copied into a fixture:
// this test reads it in place, checks it is unchanged, and asserts only aggregate counts.
const root = path.join(__dirname, '../private');
const files = {
  trace: path.join(root, 'traces/2026-12-04_VAL_uh-b-alternate_held_r01.json'),
  pkg: path.join(__dirname, '../src/data/unity-hall.json'),
  profile: path.join(root, 'pressure-profiles/unity-hall.json'),
};
const available = Object.values(files).every(file => fs.existsSync(file));
const SHA256 = '559c808915f2c81e269c272428c968aaf4af4c139208149fb6fad86b7ccd44ad';

test('recorded field trace: sensor sessions survive routine confirmations without inventing movement',
  { skip: !available && 'private Unity Hall recording is not present' }, () => {
    const bytes = fs.readFileSync(files.trace);
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), SHA256);
    const pkg = require('./load-indoor-modules.cjs').loadIndoor('package-format').decodeIndoorPackage(JSON.parse(fs.readFileSync(files.pkg, 'utf8')));
    assert.equal(pkg.revision, 'phase-3-preliminary-5');
    const result = compareSensorContinuity(JSON.parse(bytes), pkg, JSON.parse(fs.readFileSync(files.profile, 'utf8')));
    assert.deepEqual(result.lifecycle.before, { indoorMotionSessions: 10, routineRestarts: 8 });
    assert.deepEqual(result.lifecycle.after, { indoorMotionSessions: 2, routineRestarts: 0 });

    const { before, after, continuousHypothesis: hypothesis } = result.position;
    assert.equal(before.admittedBatches, 1);
    assert.equal(before.headingDiscontinuityLatches, 1);
    assert.equal(after.observedSteps, before.observedSteps);
    assert.ok(after.admittedBatches > before.admittedBatches);
    assert.equal(after.attitudeJumps, 1);
    assert.equal(after.headingDiscontinuityLatches, 0);
    assert.equal(after.ambiguousAnchors, 0);
    // Steps that cannot be placed are not converted into travel.
    assert.equal(after.admittedSteps + after.unattributedSteps <= after.observedSteps, true);
    // Admitted (timing and motion) and placed (matched to the map) are separate metrics; only placed steps move.
    for (const variant of Object.values(result.position).filter(item => item.placedSteps !== undefined)) {
      assert.ok(variant.placedSteps <= variant.admittedSteps);
      assert.ok(Math.abs(variant.modeledTravel - variant.placedSteps * variant.stepMeters) < 1e-6);
      // The display limit holds in every status, including ambiguous results.
      for (const row of variant.timeline) if (['estimated', 'ambiguous', 'withheld'].includes(row.status)) assert.ok(row.uncertainty <= 8);
      for (const segment of variant.segments) {
        const sum = Object.values(segment.parts).reduce((total, value) => total + value, 0);
        assert.ok(Math.abs(sum - segment.uncertainty) < .05, 'uncertainty parts add up to the total');
        assert.ok(segment.parts.mapping >= 3, 'the preliminary mapping floor is kept');
      }
      // Every observed step is in exactly one category: no step is lost or counted twice.
      const account = variant.stepAccount;
      assert.equal(account.observed, 66);
      assert.equal(account.admitted + account.unattributed + account.latched + account.beforeAnchor, account.observed);
      assert.equal(account.placed, variant.placedSteps);
      // Uncertainty limits are unchanged, so no observation qualifies for automatic actions.
      assert.equal(variant.automationEligible, 0);
    }
    assert.equal(hypothesis.automationEligible, 0);
    // Floor 1: the diagonal jog keeps the corner-cut and the room 150 approach as competitors. No single weak match.
    assert.equal(after.matchFailures['uncertain: position uncertainty has grown'], 2);
    assert.equal(after.timeline.filter(row => row.candidates === 1 && row.status === 'estimated' && /fit 41/.test(row.arcs[0])).length, 0);

    // Time origins: the outdoor GPS watch stopped with the hand-off, and no fixes were recorded indoors.
    const origins = result.timeOrigins;
    assert.ok(origins.lastWatchStopRelativeS >= 0 && origins.lastWatchStopRelativeS < .5);
    assert.ok(origins.lastFixBeforeHandoff.receivedRelativeS < 0 && origins.lastFixBeforeHandoff.receivedRelativeS > -1);
    assert.equal(origins.fixesAfterHandoff, 0);
    // Outdoor calibration from the same trace: two straight segments agree; the final approach slid along the facade.
    const { stride, course } = result.outdoorCalibration;
    assert.equal(stride.status, 'calibrated');
    assert.ok(stride.strideMeters > .65 && stride.strideMeters < .72 && stride.errorMeters < .07);
    assert.equal(course.status, 'unavailable');

    assert.equal(result.pressure.before.anchors, 11);
    assert.equal(result.pressure.after.anchors, 2);
    assert.deepEqual(result.pressure.after.interruptions.map(item => item.baselineRetained), [true]);
    // The elevator ride was not sampled. The gap stays a gap.
    assert.equal(result.pressure.after.gaps.length, 1);
    assert.ok(result.pressure.after.gaps[0].seconds > 30);
  });
