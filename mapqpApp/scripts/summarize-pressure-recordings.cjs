// DEVELOPMENT ONLY: summarises stationary barometer recordings exported by phyphox as .xlsx files.
//   node scripts/summarize-pressure-recordings.cjs <folder with Pressure<building><floor><location>.xlsx files> [--json]
//
// Each file's first sheet holds "Time (s)" and "Pressure (hPa)" columns. The file name gives the floor and the
// location letter (for example PressureUH3E.xlsx: floor 3, location E). Prints per-recording statistics, the
// recording start time from the phyphox metadata, and floor-to-floor pressure differences converted to height with
// the hypsometric equation. Recordings stay where they are: this script only reads them.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// Minimal .xlsx (zip) reader: returns { entryName: text } for the requested entries.
function readZipEntries(file, wanted) {
  const bytes = fs.readFileSync(file);
  let end = bytes.length - 22;
  while (end >= 0 && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error(`${file}: not a zip file`);
  const count = bytes.readUInt16LE(end + 10);
  let offset = bytes.readUInt32LE(end + 16);
  const result = {};
  for (let i = 0; i < count; i++) {
    const method = bytes.readUInt16LE(offset + 10);
    const size = bytes.readUInt32LE(offset + 20);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const local = bytes.readUInt32LE(offset + 42);
    const name = bytes.toString('utf8', offset + 46, offset + 46 + nameLength);
    if (wanted(name)) {
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
      const data = bytes.subarray(start, start + size);
      result[name] = (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8');
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return result;
}

const unescape = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

function readRecording(file) {
  const entries = readZipEntries(file, (name) => name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(name));
  const shared = [...(entries['xl/sharedStrings.xml'] ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map((match) => unescape([...match[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')));
  const sheet = entries['xl/worksheets/sheet1.xml'];
  const rows = [...sheet.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((row) =>
    [...row[1].matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map(([, column, attributes, body]) => {
      const value = /<v>([\s\S]*?)<\/v>/.exec(body ?? '')?.[1];
      return { column, value: value === undefined ? undefined : /t="s"/.test(attributes) ? shared[Number(value)] : value };
    }));
  const header = rows[0].map((cell) => cell.value);
  const timeColumn = rows[0][header.findIndex((name) => /time/i.test(name ?? ''))]?.column;
  const pressureColumn = rows[0][header.findIndex((name) => /pressure/i.test(name ?? ''))]?.column;
  if (!timeColumn || !pressureColumn) throw new Error(`${file}: no time and pressure columns`);
  const samples = rows.slice(1).map((row) => ({
    t: Number(row.find((cell) => cell.column === timeColumn)?.value),
    p: Number(row.find((cell) => cell.column === pressureColumn)?.value),
  })).filter((sample) => Number.isFinite(sample.t) && Number.isFinite(sample.p));
  const started = shared.find((text) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text));
  return { samples, started };
}

const mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;
const sd = (values) => { const m = mean(values); return Math.sqrt(values.reduce((sum, v) => sum + (v - m) ** 2, 0) / (values.length - 1)); };
// Hypsometric scale height: metres per hPa near pressure p (hPa) at temperature t (degrees C).
const metersPerHpa = (p, t) => (287.05 * (t + 273.15)) / 9.80665 / p;

function summarize(folder) {
  const recordings = fs.readdirSync(folder).filter((name) => /\.xlsx$/i.test(name)).sort().map((name) => {
    const match = /(\d)([A-Z])\.xlsx$/i.exec(name);
    const { samples, started } = readRecording(path.join(folder, name));
    const values = samples.map((sample) => sample.p);
    const window = Math.max(1, Math.round(samples.length / ((samples.at(-1).t - samples[0].t) / 5))); // ~5 s of samples
    return {
      file: name, floor: match ? Number(match[1]) : undefined, location: match?.[2], started,
      samples: samples.length, seconds: samples.at(-1).t - samples[0].t, meanHpa: mean(values), sdHpa: sd(values),
      // Change between the first and last ~5 s: drift during the recording.
      driftHpa: mean(values.slice(-window)) - mean(values.slice(0, window)),
    };
  });
  const floors = [...new Set(recordings.map((r) => r.floor).filter((f) => f !== undefined))].sort((a, b) => a - b).map((floor) => {
    const own = recordings.filter((r) => r.floor === floor);
    const means = own.map((r) => r.meanHpa);
    return { floor, recordings: own.length, meanOfMeansHpa: mean(means), spreadHpa: Math.max(...means) - Math.min(...means) };
  });
  const steps = floors.slice(1).map((upper, i) => {
    const lower = floors[i];
    const dp = lower.meanOfMeansHpa - upper.meanOfMeansHpa;
    return { from: lower.floor, to: upper.floor, deltaHpa: dp,
      meters15C: dp * metersPerHpa((lower.meanOfMeansHpa + upper.meanOfMeansHpa) / 2, 15),
      meters22C: dp * metersPerHpa((lower.meanOfMeansHpa + upper.meanOfMeansHpa) / 2, 22) };
  });
  return { recordings, floors, steps };
}

if (require.main === module) {
  const folder = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
  if (!folder) { console.error('Usage: node scripts/summarize-pressure-recordings.cjs <folder> [--json]'); process.exit(2); }
  const result = summarize(folder);
  if (process.argv.includes('--json')) { console.log(JSON.stringify(result, null, 2)); process.exit(0); }
  const f = (value, digits = 3) => value.toFixed(digits);
  console.log('file                 floor loc started (UTC, phyphox)     n    s     mean hPa    sd     drift');
  for (const r of [...result.recordings].sort((a, b) => (a.started ?? '').localeCompare(b.started ?? ''))) {
    console.log(`${r.file.padEnd(20)} ${String(r.floor).padStart(5)} ${(r.location ?? '').padStart(3)} ${(r.started ?? '?').padEnd(27)} ` +
      `${String(r.samples).padStart(4)} ${f(r.seconds, 1).padStart(5)} ${f(r.meanHpa).padStart(10)} ${f(r.sdHpa).padStart(6)} ${(r.driftHpa >= 0 ? '+' : '') + f(r.driftHpa)}`);
  }
  for (const floor of result.floors) {
    console.log(`floor ${floor.floor}: ${floor.recordings} recording(s), mean of means ${f(floor.meanOfMeansHpa)} hPa, spread between locations ${f(floor.spreadHpa)} hPa`);
  }
  for (const step of result.steps) {
    console.log(`floor ${step.from} -> ${step.to}: ${f(step.deltaHpa)} hPa = ${f(step.meters15C, 2)} m at 15 °C, ${f(step.meters22C, 2)} m at 22 °C`);
  }
}

module.exports = { summarize, readRecording, metersPerHpa };
