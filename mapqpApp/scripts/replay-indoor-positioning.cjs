// Runs the live estimator against a saved trace. Writes no files.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { loadIndoor } = require('./load-indoor-modules.cjs');

function replayPositioning(pkg, trace) {
  const { positioningGraph, updatePosition, POSITIONING } = loadIndoor('indoor-positioning');
  // Keys added after a trace was recorded take their current defaults. Results of an older estimator version can
  // differ from the recorded states; the replay then reports the first difference.
  const config = { ...POSITIONING, ...trace.config };
  if (trace.format !== 'mapqp-position-trace-1' || trace.buildingId !== pkg.buildingId || trace.revision !== pkg.revision) {
    throw Error('The trace requires its original building package revision.');
  }
  const graphs = new Map();
  let current = trace.initial;
  return trace.entries.map(({ floorId, event, state }, index) => {
    if (!graphs.has(floorId)) {
      if (!pkg.floors.some(floor => floor.id === floorId)) throw Error(`Unknown floor at event ${index + 1}.`);
      graphs.set(floorId, positioningGraph(pkg, floorId, trace.policy, trace.destinationRoom));
    }
    current = updatePosition(graphs.get(floorId), current, event, config);
    const { motion, ...snapshot } = current;
    assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), state, `Estimator result differs at event ${index + 1}.`);
    return snapshot;
  });
}

if (require.main === module) {
  const [packagePath, tracePath] = process.argv.slice(2);
  if (!packagePath || !tracePath) throw Error('Usage: node scripts/replay-indoor-positioning.cjs <package.json> <trace.json>');
  const read = (filename) => JSON.parse(fs.readFileSync(filename, 'utf8'));
  const trace = read(tracePath);
  const result = replayPositioning(require('./load-indoor-modules.cjs').loadIndoor('package-format').decodeIndoorPackage(read(packagePath)), trace);
  console.log(`Replayed ${result.length} events. Final state: ${result.at(-1)?.status ?? 'empty'}.`);
}

module.exports = { replayPositioning };
