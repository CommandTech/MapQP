const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { privateFingerprints, scanExport } = require('./check-private-data-export.cjs');

test('the export scanner detects leaked geographic floor plan corners', (t) => {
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
  assert.ok(findings.some((finding) => finding.includes('42.12345672')), findings.join('\n'));
});
