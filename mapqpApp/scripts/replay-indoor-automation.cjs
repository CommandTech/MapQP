// Read an explicitly exported trace locally. The trace carries normalized evidence and coordinator checkpoints.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { coordinateAutomation, AUTOMATION_REVISION } = loadIndoor('indoor-automation');

function replay(trace) {
  assert.equal(trace.format, 'mapqp-automatic-journey-1');
  assert.equal(trace.algorithm, AUTOMATION_REVISION);
  assert.ok(Array.isArray(trace.events));
  let decisions = 0;
  const actions = {};
  let previousTime = -Infinity;
  let detector;
  const { updateDetector, revalidateEntry, initialDetector } = loadIndoor('entrance-detection');
  for (const entry of trace.events) {
    assert.ok(Number.isFinite(entry.at) && entry.at >= previousTime);
    previousTime = entry.at;
    if (entry.channel === 'entry') {
      const { event } = entry.data;
      if (event.type === 'reset') detector = initialDetector();
      if (detector && event.type !== 'action') detector = updateDetector(detector, event);
    } else if (entry.channel === 'handoff' && detector && entry.data.inferredEntry) {
      const { committedAt, proposal, key } = entry.data.inferredEntry;
      if (detector.key === key) assert.deepEqual(revalidateEntry(detector, proposal.entranceId, committedAt), entry.data.inferredEntry);
    } else if (entry.channel === 'decision') {
      const { before, input, action, reason, announce } = entry.data;
      const replayed = coordinateAutomation(before, input, trace.thresholds);
      assert.deepEqual(replayed.action, action, `Decision ${decisions + 1}`);
      assert.equal(replayed.reason, reason);
      assert.equal(replayed.announce, announce);
      decisions++;
      if (action) actions[action.kind] = (actions[action.kind] ?? 0) + 1;
    }
  }
  return { decisions, actions };
}

if (require.main === module) {
  if (process.argv.length !== 3) throw Error('Usage: node scripts/replay-indoor-automation.cjs <exported-trace.json>');
  console.log(JSON.stringify(replay(JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))), null, 2));
}
module.exports = { replay };
