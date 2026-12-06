const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { privateFingerprints, scanExport } = require('./check-private-data-export.cjs');

test('the export scanner permits geographic floor plan corners', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mapqp-placement-export-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, 'private');
  const exported = path.join(root, 'export');
  fs.mkdirSync(path.join(privateRoot, 'packages'), { recursive: true });
  fs.mkdirSync(exported);
  fs.writeFileSync(path.join(privateRoot, 'packages', 'building.json'), JSON.stringify({
    floors: [{ plan: { placement: {
      topLeft: { lat: 42.12345671, lng: -71.1 },
      topRight: { lat: 42.12345672, lng: -71.2 },
      bottomLeft: { lat: 42.12345673, lng: -71.3 },
    } } }],
  }));
  fs.writeFileSync(path.join(exported, 'bundle.js'), 'const placementLatitude = 42.12345672;');
  const findings = scanExport(exported, privateFingerprints(privateRoot));
  assert.deepEqual(findings, []);
});


test('the scanner flags recorded floor traces without flagging the runtime format name', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mapqp-trace-export-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'bundle.js'), 'const format = "mapqp-floor-trace-1";');
  const fingerprints = { hashes: new Map(), strings: [] };
  assert.deepEqual(scanExport(root, fingerprints), []);
  fs.writeFileSync(path.join(root, 'trace.json'), JSON.stringify({ format: 'mapqp-floor-trace-1', entries: [{ pressure: 999 }] }));
  assert.ok(scanExport(root, fingerprints).some((finding) => finding.includes('floor trace with observations')));
});

test('explicitly enabled diagnostics are accepted while raw recordings remain excluded', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mapqp-diagnostics-export-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, 'private');
  const exported = path.join(root, 'export');
  fs.mkdirSync(path.join(privateRoot, 'traces'), { recursive: true });
  fs.mkdirSync(path.join(privateRoot, 'pressure-profiles'), { recursive: true });
  fs.mkdirSync(exported);
  const scenario = '[{"id":"synthetic-private-scenario"}]';
  const trace = '{"events":[1,2,3]}';
  fs.writeFileSync(path.join(privateRoot, 'field-scenarios.json'), scenario);
  fs.writeFileSync(path.join(privateRoot, 'traces', 'walk.json'), trace);
  fs.writeFileSync(path.join(privateRoot, 'pressure-profiles', 'hall.json'), JSON.stringify({ provenance: { device: 'sensitive device' } }));
  fs.writeFileSync(path.join(exported, 'bundle.js'), '"synthetic-private-scenario"; "Positioning-only session";');
  fs.writeFileSync(path.join(exported, 'scenario.json'), scenario);
  const fingerprints = privateFingerprints(privateRoot);
  assert.ok(scanExport(exported, fingerprints).length > 0, 'ordinary builds exclude diagnostics');
  assert.deepEqual(scanExport(exported, fingerprints, { allowDiagnostics: true }), []);
  fs.writeFileSync(path.join(exported, 'recording.json'), trace);
  assert.ok(scanExport(exported, fingerprints, { allowDiagnostics: true }).some((item) => item.includes('traces')));
  fs.writeFileSync(path.join(exported, 'bundle.js'), '"sensitive device"');
  assert.ok(scanExport(exported, fingerprints, { allowDiagnostics: true }).some((item) => item.includes('sensitive device')));
});
