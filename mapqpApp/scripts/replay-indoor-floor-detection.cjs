// Runs the detector locally on saved traces or the original stationary .xlsx recordings. Writes no files.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { readRecording } = require('./summarize-pressure-recordings.cjs');
const { updateFloorDetection, initialFloorState, floorTraceEntry } = loadIndoor('indoor-floor-detection');
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const roundTrip = (value) => JSON.parse(JSON.stringify(value));

function replayFloorTrace(profile, trace) {
  if (trace.format !== 'mapqp-floor-trace-1' || trace.buildingId !== profile.buildingId ||
      trace.profileRevision !== profile.profileRevision) throw Error('The trace requires its original pressure profile.');
  let state = trace.initial;
  return trace.entries.map(({ event, snapshot }, index) => {
    state = updateFloorDetection(profile, state, event, trace.config);
    const result = roundTrip(floorTraceEntry(event, state).snapshot);
    assert.deepEqual(result, snapshot, `Floor detection differs at event ${index + 1}.`);
    return result;
  });
}

function replayStationary(profile, directory) {
  const workbooks = fs.readdirSync(directory).filter(name => /[1-9][a-z]\.xlsx$/i.test(name)).sort();
  if (!workbooks.length) throw Error('No floor-labelled stationary workbooks found.');
  return workbooks.map(workbook => {
    const ordinal = Number(/(\d+)[a-z]\.xlsx$/i.exec(workbook)[1]);
    const floor = profile.floors[ordinal - 1];
    if (!floor) throw Error(`No floor profile for workbook ${workbook}.`);
    const { samples } = readRecording(path.join(directory, workbook));
    const origin = samples[0].t;
    let state = updateFloorDetection(profile, initialFloorState(), { type: 'anchor', at: 0, floorId: floor.floorId });
    for (const { t, p } of samples) {
      const at = (t - origin) * 1000;
      state = updateFloorDetection(profile, state, { type: 'pressure', pressure: p, at, sensorAt: at });
    }
    return { workbook, floor: floor.floorId, samples: samples.length,
      baselineSeconds: state.baseline ? Number((state.baseline.at / 1000).toFixed(2)) : undefined,
      movements: state.stats.movements, suggestions: state.stats.suggestions, status: state.status, reason: state.reason };
  });
}

if (require.main === module) {
  const [profilePath, action, input] = process.argv.slice(2);
  if (!profilePath || !action || !input) throw Error('Usage: node scripts/replay-indoor-floor-detection.cjs <profile.json> --trace <trace.json> or --stationary <raw-folder>');
  const profile = read(profilePath);
  if (action === '--stationary') {
    const result = replayStationary(profile, input);
    console.table(result);
    if (result.some(run => run.movements || run.suggestions)) process.exitCode = 1;
  } else if (action === '--trace') {
    const result = replayFloorTrace(profile, read(input));
    console.log(`Replayed ${result.length} events. Final state: ${result.at(-1)?.status ?? 'empty'}.`);
  } else throw Error(`Unknown replay action ${action}.`);
}

module.exports = { replayFloorTrace, replayStationary };
