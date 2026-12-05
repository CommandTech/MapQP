// DEVELOPMENT ONLY: local floor-plan calibration tool.
//   node scripts/floor-plan-calibrator.cjs        then open http://127.0.0.1:8787
//
// Serves tools/floor-plan-calibrator/index.html plus your private floor plans, and saves calibrations into
// private/packages/<building-id>.json (Phase 1 format). Listens on 127.0.0.1 only and accepts requests only for that
// host. Floor plans never leave this computer: the page loads public map tiles, but plan images are served locally.
// The page reuses the app's own code: src/indoor/plan-alignment.ts (compiled on request) and the floor-plan layer
// block from src/components/leaflet.html.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const { compile, loadIndoor } = require('./load-indoor-modules.cjs');
const { syncPrivateData } = require('./sync-private-data.cjs');
const { formatIndoorPackage } = require('./format-indoor-package.cjs');

const APP = path.join(__dirname, '..');
const PRIVATE = path.join(APP, 'private');
const PORT = Number(process.env.CALIBRATOR_PORT || 8787);
const EXPO_PORT = Number(process.env.EXPO_PORT || 8081);
const KEY = /^[a-z0-9][a-z0-9-]*$/;
const MAX_BODY = 5 * 1024 * 1024;

function floorPlanLayerModule() {
  const html = fs.readFileSync(path.join(APP, 'src/components/leaflet.html'), 'utf8');
  const start = html.indexOf('/* indoor-floor-plan-layer:start');
  const end = html.indexOf('/* indoor-floor-plan-layer:end */');
  if (start < 0 || end < 0) throw new Error('floor-plan layer markers not found in leaflet.html');
  return `${html.slice(start, end)}\nexport { floorPlanMatrix, createFloorPlanLayerClass };\n`;
}

function pngSize(file) {
  const bytes = fs.readFileSync(file);
  if (bytes.toString('latin1', 1, 4) !== 'PNG') throw new Error(`${file} is not a PNG`);
  return { widthPx: bytes.readUInt32BE(16), heightPx: bytes.readUInt32BE(20) };
}

function readPackage(building) {
  const file = path.join(PRIVATE, 'packages', `${building}.json`);
  return fs.existsSync(file) ? loadIndoor('package-format').decodeIndoorPackage(JSON.parse(fs.readFileSync(file, 'utf8'))) : null;
}

function outdoorBuildings() {
  return JSON.parse(fs.readFileSync(path.join(APP, 'src/data/wpi-buildings.json'), 'utf8'));
}

function state() {
  const plansDir = path.join(PRIVATE, 'floor-plans');
  const buildings = fs.existsSync(plansDir) ? fs.readdirSync(plansDir).filter((name) => KEY.test(name) &&
    fs.statSync(path.join(plansDir, name)).isDirectory()).sort() : [];
  const { validateBuildingPackage } = loadIndoor('validate-building');
  const outdoor = outdoorBuildings();
  return {
    expoLink: expoLink(),
    outdoorBuildings: outdoor.map((building) => building.name),
    buildings: buildings.map((id) => {
      const plans = fs.readdirSync(path.join(plansDir, id)).filter((file) => file.endsWith('.png') && KEY.test(file.slice(0, -4))).sort()
        .map((file) => ({ key: `${id}/${file.slice(0, -4)}`, url: `/plans/${id}/${file}`, ...pngSize(path.join(plansDir, id, file)) }));
      const pkg = readPackage(id);
      return { id, plans, package: pkg, validation: pkg ? validateBuildingPackage(pkg, outdoor) : null };
    }),
  };
}

// The address Expo Go should use: EXPO_HOST if set, otherwise this computer's Wi-Fi/Ethernet address. Virtual adapters
// (VirtualBox host-only 192.168.56.x, Hyper-V, WSL, VMware) cannot be reached from a phone and are skipped.
function expoLink() {
  const candidates = Object.entries(os.networkInterfaces()).flatMap(([name, list]) => (list ?? [])
    .filter((entry) => entry.family === 'IPv4' && !entry.internal)
    .map((entry) => ({ name, address: entry.address })))
    .filter(({ name, address }) => !/virtual|vbox|vmware|vethernet|hyper-v|wsl|loopback/i.test(name) && !address.startsWith('192.168.56.'));
  const preferred = candidates.find(({ name }) => /wi-?fi|wlan|wireless/i.test(name)) ?? candidates[0];
  const host = process.env.EXPO_HOST || preferred?.address;
  return host ? `exp://${host}:${EXPO_PORT}/--/indoor-floor-review` : null;
}

function send(response, status, type, body) {
  response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(body);
}
const json = (response, status, value) => send(response, status, 'application/json; charset=utf-8', JSON.stringify(value));

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('Body too large')); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

const server = http.createServer(async (request, response) => {
  try {
    // Only this computer, by name: rejects other hosts and DNS-rebinding attempts.
    if (![`127.0.0.1:${PORT}`, `localhost:${PORT}`].includes(request.headers.host ?? '')) return send(response, 403, 'text/plain', 'Forbidden');
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${PORT}`);
    if (request.method === 'GET' && url.pathname === '/') {
      return send(response, 200, 'text/html; charset=utf-8', fs.readFileSync(path.join(APP, 'tools/floor-plan-calibrator/index.html')));
    }
    if (request.method === 'GET' && url.pathname === '/lib/plan-alignment.js') {
      return send(response, 200, 'text/javascript; charset=utf-8', compile('src/indoor/plan-alignment.ts', ts.ModuleKind.ES2020));
    }
    if (request.method === 'GET' && url.pathname === '/lib/floor-plan-layer.js') {
      return send(response, 200, 'text/javascript; charset=utf-8', floorPlanLayerModule());
    }
    if (request.method === 'GET' && url.pathname === '/api/state') return json(response, 200, state());
    const plan = /^\/plans\/([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*\.png)$/.exec(url.pathname);
    if (request.method === 'GET' && plan) {
      const file = path.join(PRIVATE, 'floor-plans', plan[1], plan[2]);
      return fs.existsSync(file) ? send(response, 200, 'image/png', fs.readFileSync(file)) : send(response, 404, 'text/plain', 'Not found');
    }
    const save = /^\/api\/package\/([a-z0-9][a-z0-9-]*)$/.exec(url.pathname);
    if (request.method === 'POST' && save && request.headers['content-type']?.startsWith('application/json')) {
      const pkg = JSON.parse(await readBody(request));
      if (!pkg || pkg.schemaVersion !== 1 || pkg.buildingId !== save[1]) return json(response, 400, { error: 'Package building ID must match.' });
      fs.mkdirSync(path.join(PRIVATE, 'packages'), { recursive: true });
      const target = path.join(PRIVATE, 'packages', `${save[1]}.json`);
      const existing = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : undefined;
      const stored = existing?.connections ? loadIndoor('package-format').encodeIndoorPackage(pkg) : pkg;
      fs.writeFileSync(target, existing?.connections ? formatIndoorPackage(stored) : `${JSON.stringify(stored, null, 2)}\n`);
      syncPrivateData(PRIVATE);
      const { validateBuildingPackage } = loadIndoor('validate-building');
      return json(response, 200, { saved: true, validation: validateBuildingPackage(pkg, outdoorBuildings()) });
    }
    return send(response, 404, 'text/plain', 'Not found');
  } catch (error) {
    return json(response, 500, { error: String(error && error.message || error) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Floor-plan calibrator: http://127.0.0.1:${PORT}`);
  const link = expoLink();
  if (link) console.log(`Review screen in Expo Go (after starting Expo with MAPQP_PRIVATE_DATA=1): ${link}`);
});
