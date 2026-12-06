// Checks an Expo export for private recordings and, unless opted in, field scenarios and diagnostic tools.
// Indoor building packages and floor plan images are intentionally bundled for navigation.
//   node scripts/check-private-data-export.cjs <export-dir> [...]
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Identifiers that belong to development field tooling and recorded traces.
const MARKERS = ['Enable experimental floor detection',
  'Positioning-only session', 'Sensor status.', 'Show test card',
  'NOT FIELD VALIDATION', 'mapqp-sim-observations-1'];

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// Keep raw pressure profiles, field traces and scenarios out of production exports. Runtime maps are allowed.
function privateFingerprints(privateRoot) {
  const hashes = new Map();
  const strings = new Set();
  const diagnosticHashes = new Set();
  const diagnosticStrings = new Set();
  for (const file of walk(path.join(privateRoot, 'traces')).filter(name => name.endsWith('.json'))) {
    hashes.set(sha256(fs.readFileSync(file)), path.relative(privateRoot, file));
    strings.add(JSON.stringify(path.basename(file)));
  }
  for (const file of walk(path.join(privateRoot, 'pressure-profiles')).filter((name) => name.endsWith('.json'))) {
    const bytes = fs.readFileSync(file);
    hashes.set(sha256(bytes), path.relative(privateRoot, file));
    const profile = JSON.parse(bytes.toString('utf8'));
    // Profile identifiers and floor readings also appear in the runtime package; only provenance is private.
    for (const value of [profile.provenance?.archive, profile.provenance?.device, profile.provenance?.session]) {
      if (typeof value === 'string' && value.length >= 8) strings.add(value);
    }
  }
  const scenarioFile = path.join(privateRoot, 'field-scenarios.json');
  if (fs.existsSync(scenarioFile)) {
    const bytes = fs.readFileSync(scenarioFile);
    const hash = sha256(bytes);
    hashes.set(hash, path.basename(scenarioFile));
    diagnosticHashes.add(hash);
    for (const scenario of JSON.parse(bytes.toString('utf8'))) {
      if (typeof scenario.id === 'string' && scenario.id.length >= 4) {
        const id = `"${scenario.id}"`;
        strings.add(id);
        diagnosticStrings.add(id);
      }
    }
  }
  return { hashes, strings: [...strings], diagnosticHashes, diagnosticStrings };
}

function scanExport(exportDir, fingerprints, { allowDiagnostics = false } = {}) {
  const findings = [];
  for (const file of walk(exportDir)) {
    const bytes = fs.readFileSync(file);
    const hash = sha256(bytes);
    const plan = fingerprints.hashes.get(hash);
    if (plan && !(allowDiagnostics && fingerprints.diagnosticHashes?.has(hash))) {
      findings.push(`${path.relative(exportDir, file)} matches private input ${plan}`);
    }
    if (/\.(js|json|map|html)$/.test(file)) {
      const text = bytes.toString('utf8');
      // The runtime sensor hook includes the trace format name but no recorded observations. Detect actual JSON
      // traces by structure and by the input hashes above, not by that shared format string alone.
      if (file.endsWith('.json')) {
        try {
          const json = JSON.parse(text);
          if (json?.format === 'mapqp-floor-trace-1' && Array.isArray(json.entries) && json.entries.length) {
            findings.push(`${path.relative(exportDir, file)} contains a floor trace with observations`);
          }
        } catch { /* Other text assets are checked by fingerprints below. */ }
      }
      const markers = allowDiagnostics
        ? fingerprints.strings.filter((value) => !fingerprints.diagnosticStrings?.has(value))
        : [...MARKERS, ...fingerprints.strings];
      for (const marker of markers) {
        if (text.includes(marker)) findings.push(`${path.relative(exportDir, file)} contains ${JSON.stringify(marker)}`);
      }
    }
  }
  return findings;
}

if (require.main === module) {
  const dirs = process.argv.slice(2);
  if (!dirs.length) { console.error('Usage: node scripts/check-private-data-export.cjs <export-dir> [...]'); process.exit(2); }
  const fingerprints = privateFingerprints(path.join(__dirname, '..', 'private'));
  const allowDiagnostics = process.env.MAPQP_PRIVATE_DATA === '1';
  let failed = false;
  for (const dir of dirs) {
    const files = walk(dir);
    if (!files.some((file) => file.endsWith('.js'))) { console.error(`${dir}: no JavaScript bundle found (export with --no-bytecode).`); failed = true; continue; }
    const findings = scanExport(dir, fingerprints, { allowDiagnostics });
    if (findings.length) { failed = true; console.error(`${dir}: UNEXPECTED PRIVATE DATA FOUND\n  ${findings.join('\n  ')}`); }
    else console.log(`${dir}: no unexpected private data (${files.length} files checked; diagnostics ${allowDiagnostics ? 'allowed' : 'excluded'}).`);
  }
  process.exit(failed ? 1 : 0);
}

module.exports = { privateFingerprints, scanExport };
