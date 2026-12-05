// SYNTHETIC: NOT FIELD VALIDATION. Only these offline runs override model constants.
const fs = require('node:fs');
const path = require('node:path');
const { LABEL } = require('./core.cjs');
const { syntheticHall, GENERIC_SCENARIOS } = require('./buildings.cjs');
const { runGuidanceScenario } = require('./drivers.cjs');
const { positioningSummary, automationSummary } = require('./run-simulation.cjs');

const output = path.join(__dirname, '../../sim-output');
const seeds = Array.from({ length: 20 }, (_, i) => 1000 + i);
const cases = [
  ['Fixed stride', 'straight-40', {}],
  ['Independently calibrated stride (synthetic ±2%)', 'straight-40', { measuredStride: true }],
  ['Confirmed landmark at 15 m', 'straight-40', { landmark: 'c15' }],
  ['Fixed stride, short map', 'straight-40', { mapScale: 1 / 1.06 }],
  ['Calibrated stride, short map', 'straight-40', { mapScale: 1 / 1.06, measuredStride: true }],
  ['Distorted map, short stride assumption', 'straight-40', { mapScale: 1 / 1.06, stepMeters: .60 }],
  ['Current distinctive-turn narrowing', 'early-turn', {}],
  ['Without distinctive-turn narrowing', 'early-turn', { config: { distinctTurn: 181 } }],
  ['Current corner matching', 'jog-cut', {}],
  ['Without short-edge bridging', 'jog-cut', { config: { cornerMeters: 0 } }],
];
const rows = cases.map(([name, id, { mapScale, ...options }]) => {
  const building = syntheticHall(mapScale ? { distortion: p => ({ x: p.x * mapScale, y: p.y * mapScale }) } : {});
  const scenario = GENERIC_SCENARIOS.find(item => item.id === id);
  const runs = seeds.map(seed => runGuidanceScenario({ building, scenario, seed, condition: 'typical', ...options }));
  return { name, scenario: id, positioning: positioningSummary(runs), automation: automationSummary(runs) };
});
fs.mkdirSync(output, { recursive: true });
fs.writeFileSync(path.join(output, 'model-comparison.json'), JSON.stringify({ label: LABEL, seeds, rows }, null, 1));
const lines = [`# ${LABEL}`, '', 'Twenty paired synthetic seeds per case, typical sensors, generic building.',
  'The stride reference is an independent simulated measurement. Landmark correction is explicit and supplies the confirmed direction.',
  'The same field-verified synthetic map label is used throughout, including intentionally biased maps.', '',
  '| Model or evidence | Tracking while walking % | Error p90 (m) | Coverage % | Overconfident samples | Correct advances |',
  '|---|---:|---:|---:|---:|---:|',
  ...rows.map(({ name, positioning: p, automation: a }) =>
    `| ${name} | ${p.availabilityWhileWalkingPct} | ${p.errorMeters.p90 ?? '—'} | ${p.coveragePct ?? '—'} | ${p.overconfidentSamples} | ${a.advance.correct} |`), ''];
fs.writeFileSync(path.join(output, 'model-comparison.md'), lines.join('\n'));
console.log(lines.join('\n'));
