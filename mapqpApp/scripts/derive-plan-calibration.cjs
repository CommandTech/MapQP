// DEVELOPMENT ONLY: derives a PRELIMINARY floor-plan calibration from existing data, without field measurements.
//   node scripts/derive-plan-calibration.cjs private/calibration/<building-id>.json [--dry-run]
//
// Inputs, all named in the private config file (see private/docs for the Unity Hall write-up):
//   - a building footprint polygon (lat/lng, for example from OpenStreetMap) with its source and estimated accuracy;
//   - an anchor floor whose exterior outline matches that footprint;
//   - shared vertical features (elevator shafts, stairwells) drawn as solid colour regions on every plan, located by an
//     approximate pixel per floor;
//   - entrance doorways (plan pixel per entrance), linked by name to the outdoor campus data.
// Method:
//   1. Outline the anchor plan (outer face of the exterior walls) and fit it to the footprint with a uniform-scale
//      similarity transform (iterative closest point from many starting rotations; mirrored fits are reported only as
//      a diagnostic, because plans cannot be mirrored).
//   2. Fit every other floor to the anchor floor through the shared features (box corners and centres).
//   3. Write reference points calculated from those transforms (source "derived"), entrance nodes, and the diagnostics.
// The result is always "preliminary". Derived points reproduce the transform, so their residuals are ~0 by
// construction and are not evidence of accuracy. Nothing here is an independent measurement.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { syncPrivateData } = require('./sync-private-data.cjs');

const APP = path.join(__dirname, '..');
const PRIVATE = path.join(APP, 'private');

// --- PNG decoding (8-bit greyscale/RGB/RGBA, non-interlaced: the format of the plan images) ---
function decodePng(file) {
  const bytes = fs.readFileSync(file);
  if (bytes.toString('latin1', 1, 4) !== 'PNG') throw new Error(`${file} is not a PNG`);
  let offset = 8;
  let header;
  const data = [];
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const chunk = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') header = chunk;
    if (type === 'IDAT') data.push(chunk);
    offset += 12 + length;
  }
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[header[9]];
  if (header[8] !== 8 || !channels || header[12] !== 0) throw new Error(`${file}: unsupported PNG format`);
  const raw = zlib.inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const current = pixels.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? current[i - channels] : 0;
      const up = previous[i];
      const upLeft = i >= channels ? previous[i - channels] : 0;
      let value = line[i];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      current[i] = value & 255;
    }
    previous = current;
  }
  const rgba = (x, y) => {
    const i = y * stride + x * channels;
    if (channels >= 3) return [pixels[i], pixels[i + 1], pixels[i + 2], channels === 4 ? pixels[i + 3] : 255];
    return [pixels[i], pixels[i], pixels[i], channels === 2 ? pixels[i + 1] : 255];
  };
  return { width, height, rgba };
}

// --- Plan geometry ---
const isWall = ([r, g, b, a]) => a > 128 && r < 140 && g < 140 && b < 140;

// Outer face of the exterior walls: wall pixels within `gap` px of the outside, where the outside is flood-filled from
// the image border after closing doorway gaps up to 2 * gap px wide.
function exteriorOutline(image, gap = 4) {
  const { width: w, height: h } = image;
  const wall = new Uint8Array(w * h);
  const closed = new Uint8Array(w * h);
  const outside = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (isWall(image.rgba(x, y))) wall[y * w + x] = 1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!wall[y * w + x]) continue;
    for (let dy = -gap; dy <= gap; dy++) for (let dx = -gap; dx <= gap; dx++) {
      const X = x + dx, Y = y + dy;
      if (X >= 0 && Y >= 0 && X < w && Y < h) closed[Y * w + X] = 1;
    }
  }
  const stack = [];
  for (let x = 0; x < w; x++) stack.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) stack.push(y * w, y * w + w - 1);
  while (stack.length) {
    const k = stack.pop();
    if (outside[k] || closed[k]) continue;
    outside[k] = 1;
    const x = k % w;
    if (x > 0) stack.push(k - 1);
    if (x < w - 1) stack.push(k + 1);
    if (k >= w) stack.push(k - w);
    if (k < w * (h - 1)) stack.push(k + w);
  }
  const points = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!wall[y * w + x]) continue;
    let exterior = false;
    for (let dy = -gap - 1; dy <= gap + 1 && !exterior; dy++) for (let dx = -gap - 1; dx <= gap + 1; dx++) {
      const X = x + dx, Y = y + dy;
      if (X >= 0 && Y >= 0 && X < w && Y < h && outside[Y * w + X]) { exterior = true; break; }
    }
    if (exterior) points.push([x, y]);
  }
  return points;
}

// The largest solid colour region of a feature reaching within `searchRadius` px of the given approximate pixel (which
// should lie inside the feature; the radius is kept smaller than the gap to neighbouring features).
// (Largest, so that small enclosed pieces, for example inside label lettering, are ignored.) The centre is the
// bounding-box centre, which does not move with label text drawn inside the region.
function featureRegion(image, color, near, tolerance = 8, searchRadius = 15) {
  const { width: w, height: h } = image;
  const matches = (x, y) => {
    const [r, g, b, a] = image.rgba(x, y);
    return a > 128 && Math.abs(r - color[0]) <= tolerance && Math.abs(g - color[1]) <= tolerance && Math.abs(b - color[2]) <= tolerance;
  };
  const seen = new Uint8Array(w * h);
  let best;
  for (let y = Math.max(0, near[1] - searchRadius); y <= Math.min(h - 1, near[1] + searchRadius); y++) {
    for (let x = Math.max(0, near[0] - searchRadius); x <= Math.min(w - 1, near[0] + searchRadius); x++) {
      if (seen[y * w + x] || !matches(x, y)) continue;
      const stack = [[x, y]];
      seen[y * w + x] = 1;
      let area = 0, x0 = x, x1 = x, y0 = y, y1 = y;
      while (stack.length) {
        const [px, py] = stack.pop();
        area++;
        x0 = Math.min(x0, px); x1 = Math.max(x1, px); y0 = Math.min(y0, py); y1 = Math.max(y1, py);
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const X = px + dx, Y = py + dy;
          if (X < 0 || Y < 0 || X >= w || Y >= h || seen[Y * w + X] || !matches(X, Y)) continue;
          seen[Y * w + X] = 1;
          stack.push([X, Y]);
        }
      }
      if (!best || area > best.area) best = { area, centre: [(x0 + x1) / 2, (y0 + y1) / 2], box: [x0, y0, x1, y1] };
    }
  }
  return best;
}
const featurePoints = (region) => {
  const [x0, y0, x1, y1] = region.box;
  return [[x0, y0], [x1, y0], [x0, y1], [x1, y1], region.centre];
};

// --- Similarity transforms on complex numbers: z = a * w + b, with w = (x, -y) for pixels (y down) ---
const flip = ([x, y]) => [x, -y];
const apply = (t, [x, y]) => [t.ar * x - t.ai * y + t.br, t.ai * x + t.ar * y + t.bi];
const compose = (outer, inner) => ({ // outer(inner(w))
  ar: outer.ar * inner.ar - outer.ai * inner.ai, ai: outer.ar * inner.ai + outer.ai * inner.ar,
  br: outer.ar * inner.br - outer.ai * inner.bi + outer.br, bi: outer.ar * inner.bi + outer.ai * inner.br + outer.bi,
});
function fitSimilarity(source, target) {
  const n = source.length;
  const mean = (list, i) => list.reduce((sum, p) => sum + p[i], 0) / n;
  const [sx, sy, tx, ty] = [mean(source, 0), mean(source, 1), mean(target, 0), mean(target, 1)];
  let nr = 0, ni = 0, den = 0;
  for (let i = 0; i < n; i++) {
    const ux = source[i][0] - sx, uy = source[i][1] - sy, vx = target[i][0] - tx, vy = target[i][1] - ty;
    nr += vx * ux + vy * uy; ni += vy * ux - vx * uy; den += ux * ux + uy * uy;
  }
  const ar = nr / den, ai = ni / den;
  return { ar, ai, br: tx - (ar * sx - ai * sy), bi: ty - (ar * sy + ai * sx) };
}
const scaleOf = (t) => Math.hypot(t.ar, t.ai);

// Nearest-neighbour lookups against a densified polygon, on a coarse grid.
function pointIndex(points, cell = 2) {
  const grid = new Map();
  const key = (x, y) => `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
  for (const p of points) { const k = key(p[0], p[1]); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(p); }
  return (p) => {
    const cx = Math.floor(p[0] / cell), cy = Math.floor(p[1] / cell);
    let best, bestDistance = Infinity;
    for (let ring = 0; ring < 500; ring++) {
      for (let gx = cx - ring; gx <= cx + ring; gx++) for (let gy = cy - ring; gy <= cy + ring; gy++) {
        if (Math.max(Math.abs(gx - cx), Math.abs(gy - cy)) !== ring) continue;
        for (const q of grid.get(`${gx},${gy}`) ?? []) {
          const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
          if (d < bestDistance) { bestDistance = d; best = q; }
        }
      }
      // Anything in a further ring is at least ring * cell away.
      if (best && bestDistance <= ring * cell) return { point: best, distance: bestDistance };
    }
    return { point: points[0], distance: Infinity };
  };
}
function densify(polygon, step = 0.25) {
  const points = [];
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    const count = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
    for (let k = 0; k < count; k++) points.push([a[0] + (b[0] - a[0]) * k / count, a[1] + (b[1] - a[1]) * k / count]);
  }
  return points;
}
const quantile = (values, q) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]; };
const average = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;

// Iterative closest point from many starting rotations; returns candidate fits, best (lowest symmetric error) first.
function fitOutlineToFootprint(outline, footprint, approxMetersPerPixel, { mirror = false, stepDegrees = 15, iterations = 50 } = {}) {
  const footprintPoints = densify(footprint);
  const nearestOnFootprint = pointIndex(footprintPoints);
  const sample = outline.filter((_, i) => i % Math.max(1, Math.floor(outline.length / 1500)) === 0)
    .map(([x, y]) => (mirror ? [x, y] : flip([x, y])));
  const centre = [average(sample.map((p) => p[0])), average(sample.map((p) => p[1]))];
  const footprintCentre = [average(footprintPoints.map((p) => p[0])), average(footprintPoints.map((p) => p[1]))];
  const fits = [];
  for (let degrees = 0; degrees < 360; degrees += stepDegrees) {
    const angle = degrees * Math.PI / 180;
    let t = { ar: approxMetersPerPixel * Math.cos(angle), ai: approxMetersPerPixel * Math.sin(angle), br: 0, bi: 0 };
    const c = apply(t, centre);
    t = { ...t, br: footprintCentre[0] - c[0], bi: footprintCentre[1] - c[1] };
    for (let i = 0; i < iterations; i++) t = fitSimilarity(sample, sample.map((p) => nearestOnFootprint(apply(t, p)).point));
    const mapped = sample.map((p) => apply(t, p));
    const toFootprint = mapped.map((p) => nearestOnFootprint(p).distance);
    const nearestOnPlan = pointIndex(mapped);
    const toPlan = footprintPoints.map((p) => nearestOnPlan(p).distance);
    fits.push({ t, startDegrees: degrees, planToFootprint: average(toFootprint), planToFootprintP90: quantile(toFootprint, 0.9),
      footprintToPlan: average(toPlan), footprintToPlanP90: quantile(toPlan, 0.9) });
  }
  return fits.sort((p, q) => (p.planToFootprint + p.footprintToPlan) - (q.planToFootprint + q.footprintToPlan));
}
// Distinct solutions: drop fits that converged to (nearly) the same rotation as a better one.
function distinctFits(fits) {
  const result = [];
  for (const fit of fits) {
    const rotation = Math.atan2(fit.t.ai, fit.t.ar);
    if (result.some((other) => Math.abs(Math.atan2(Math.sin(rotation - other.rotation), Math.cos(rotation - other.rotation))) < 0.05)) continue;
    result.push({ ...fit, rotation });
  }
  return result;
}

function pointInPolygon([x, y], polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i], [xj, yj] = polygon[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Extreme exterior corners of an outline (towards each image corner), as physical reference locations.
function outlineCorners(outline) {
  const pick = (score) => outline.reduce((best, p) => (score(p) > score(best) ? p : best), outline[0]);
  return {
    'top-left-corner': pick(([x, y]) => -x - y), 'top-right-corner': pick(([x, y]) => x - y),
    'bottom-left-corner': pick(([x, y]) => -x + y), 'bottom-right-corner': pick(([x, y]) => x + y),
  };
}

const round = (value, digits) => Number(value.toFixed(digits));
const bearingOfImageUp = (t) => { // compass bearing of the image's "up" direction
  const [east, north] = [-t.ai, t.ar]; // a * (0, 1)
  return ((Math.atan2(east, north) * 180 / Math.PI) % 360 + 360) % 360;
};

function derive(config, { privateRoot = PRIVATE, log = console.log } = {}) {
  const { toLocal, fromLocal, distanceMeters } = loadIndoor('plan-alignment');
  const { validateBuildingPackage } = loadIndoor('validate-building');
  const outdoorBuildings = JSON.parse(fs.readFileSync(path.join(APP, 'src/data/wpi-buildings.json'), 'utf8'));

  const footprintLatLng = config.footprint.coordinates.map(([lat, lng]) => ({ lat, lng }));
  const frame = { lat0: average(footprintLatLng.map((p) => p.lat)), lng0: average(footprintLatLng.map((p) => p.lng)) };
  const local = (point) => { const p = toLocal(frame, point); return [p.x, p.y]; };
  const toLatLng = ([x, y]) => { const p = fromLocal(frame, { x, y }); return { lat: round(p.lat, 7), lng: round(p.lng, 7) }; };
  const footprint = footprintLatLng.map(local);
  const footprintPoints = densify(footprint);
  const nearestOnFootprint = pointIndex(footprintPoints);

  const floors = config.floors.map((floor) => {
    const file = path.join(privateRoot, 'floor-plans', `${floor.asset}.png`);
    const image = decodePng(file);
    const features = Object.fromEntries(Object.entries(floor.features).map(([name, near]) => {
      const kind = config.sharedFeatures[name];
      const region = featureRegion(image, config.featureColors[kind], near);
      if (!region) throw new Error(`${floor.id}: no ${kind} region near pixel ${near} for "${name}"`);
      return [name, region];
    }));
    return { ...floor, image, outline: exteriorOutline(image), features };
  });

  // 1. Anchor floor to the footprint.
  const anchor = floors.find((floor) => floor.id === config.anchorFloor);
  const extent = Math.max(...footprint.map((p) => p[0])) - Math.min(...footprint.map((p) => p[0]));
  const fits = distinctFits(fitOutlineToFootprint(anchor.outline, footprint, extent / anchor.image.width));
  const mirrored = distinctFits(fitOutlineToFootprint(anchor.outline, footprint, extent / anchor.image.width, { mirror: true }));
  const best = fits[0];
  const anchorTransform = best.t;
  const anchorFit = {
    metersPerPixel: round(scaleOf(anchorTransform), 5),
    imageUpBearingDegrees: round(bearingOfImageUp(anchorTransform), 2),
    meanPlanToFootprintMeters: round(best.planToFootprint, 3), p90PlanToFootprintMeters: round(best.planToFootprintP90, 3),
    meanFootprintToPlanMeters: round(best.footprintToPlan, 3), p90FootprintToPlanMeters: round(best.footprintToPlanP90, 3),
    nextBestDistinctFitMeters: fits[1] ? round(fits[1].planToFootprint + fits[1].footprintToPlan, 2) : null,
    bestMirroredFitMeters: mirrored[0] ? round(mirrored[0].planToFootprint + mirrored[0].footprintToPlan, 2) : null,
  };
  if (mirrored[0] && mirrored[0].planToFootprint + mirrored[0].footprintToPlan < best.planToFootprint + best.footprintToPlan) {
    throw new Error('A mirrored fit matches the footprint better: the plan may be mirrored. Not deriving a calibration.');
  }
  log(`Anchor ${anchor.id}: ${anchorFit.metersPerPixel} m/px, image up = ${anchorFit.imageUpBearingDegrees}° bearing; outline to ` +
    `footprint mean ${anchorFit.meanPlanToFootprintMeters} m (90 % within ${anchorFit.p90PlanToFootprintMeters} m), footprint to ` +
    `outline mean ${anchorFit.meanFootprintToPlanMeters} m; next distinct fit ${anchorFit.nextBestDistinctFitMeters} m, best ` +
    `mirrored fit ${anchorFit.bestMirroredFitMeters} m (sum of both means).`);

  // 2. Other floors through the shared features.
  const featureNames = Object.keys(config.sharedFeatures);
  const anchorFeatures = featureNames.flatMap((name) => featurePoints(anchor.features[name]).map(flip));
  const derivedFloors = floors.map((floor) => {
    const own = featureNames.flatMap((name) => featurePoints(floor.features[name]).map(flip));
    const toAnchor = fitSimilarity(own, anchorFeatures);
    const residuals = own.map((p, i) => { const q = apply(toAnchor, p); return Math.hypot(q[0] - anchorFeatures[i][0], q[1] - anchorFeatures[i][1]); });
    const transform = compose(anchorTransform, toAnchor);
    const mapped = floor.outline.filter((_, i) => i % 4 === 0).map((p) => apply(transform, flip(p)));
    const outsideBy = mapped.filter((p) => !pointInPolygon(p, footprint)).map((p) => nearestOnFootprint(p).distance);
    const diagnostics = {
      metersPerPixel: round(scaleOf(transform), 5),
      imageUpBearingDegrees: round(bearingOfImageUp(transform), 2),
      scaleRelativeToAnchor: round(scaleOf(toAnchor), 5),
      rotationRelativeToAnchorDegrees: round(Math.atan2(toAnchor.ai, toAnchor.ar) * 180 / Math.PI, 3),
      sharedFeatureRmsPx: round(Math.sqrt(average(residuals.map((r) => r * r))), 2),
      sharedFeatureMaxPx: round(Math.max(...residuals), 2),
      outlineOutsideFootprintPercent: round(100 * outsideBy.length / mapped.length, 1),
      outlineMaxOutsideFootprintMeters: round(outsideBy.length ? Math.max(...outsideBy) : 0, 2),
    };
    return { floor, transform, diagnostics };
  });

  // 3. Package.
  const accuracy = config.footprint.estimatedAccuracyMeters;
  const packageFloors = derivedFloors.map(({ floor, transform, diagnostics }) => {
    const pixelToLatLng = (px) => toLatLng(apply(transform, flip(px)));
    const isAnchor = floor.id === anchor.id;
    const placement = isAnchor
      ? `this floor's exterior outline fitted to the footprint (mean ${anchorFit.meanPlanToFootprintMeters} m, 90 % within ` +
        `${anchorFit.p90PlanToFootprintMeters} m)`
      : `this floor fitted to ${anchor.id} through ${featureNames.length} shared shafts and stairwells (residual ` +
        `${diagnostics.sharedFeatureRmsPx} px RMS), and ${anchor.id} fitted to the footprint`;
    const points = [
      ...featureNames.map((name) => ({ id: `${floor.id}-${name}`, px: floor.features[name].centre, what: `centre of ${name}` })),
      ...Object.entries(outlineCorners(floor.outline)).map(([name, px]) => ({ id: `${floor.id}-${name}`, px, what: `exterior ${name}` })),
    ];
    return {
      id: floor.id, ordinal: floor.ordinal, label: floor.label,
      plan: {
        asset: floor.asset, widthPx: floor.image.width, heightPx: floor.image.height,
        calibration: {
          status: 'preliminary',
          referencePoints: points.map(({ id, px, what }) => ({
            id, px: [round(px[0], 1), round(px[1], 1)], ...pixelToLatLng(px), source: 'derived', accuracyMeters: accuracy,
            note: `Calculated, not measured: ${what}, placed by ${isAnchor ? 'the footprint fit' : 'the shared-feature chain'}.`,
          })),
          note: `Preliminary, derived by scripts/derive-plan-calibration.cjs without field measurements: ${placement}. Footprint: ` +
            `${config.footprint.source}. Estimated accuracy about ${accuracy} m (the footprint's own accuracy, unverified). ` +
            `${diagnostics.metersPerPixel} m/px, image up = ${diagnostics.imageUpBearingDegrees}° bearing. Reference points ` +
            'are calculated from the transform; their residuals are not evidence of accuracy. No tape-measured check distances.',
        },
      },
    };
  });

  const entranceNodes = config.entrances.map((entrance) => {
    const floor = derivedFloors.find(({ floor: candidate }) => candidate.id === entrance.floor);
    if (!floor) throw new Error(`Entrance ${entrance.id}: unknown floor ${entrance.floor}`);
    return { id: entrance.node, floor: entrance.floor, kind: 'entrance', name: entrance.outdoorEntranceName, access: 'public',
      ...toLatLng(apply(floor.transform, flip(entrance.px))) };
  });
  const generatedIds = new Set(entranceNodes.map((node) => node.id));
  const target = path.join(privateRoot, 'packages', `${config.buildingId}.json`);
  const existing = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : undefined;
  const pkg = {
    schemaVersion: 1,
    buildingId: config.buildingId,
    revision: config.revision,
    name: config.name,
    outdoorBuildingName: config.outdoorBuildingName,
    floors: packageFloors,
    // Keep anything mapped later (Phase 3+); only the generated entrance nodes are replaced.
    nodes: [...entranceNodes.map((node) => ({ ...existing?.nodes?.find((entry) => entry.id === node.id), ...node })), ...(existing?.nodes ?? []).filter((node) => !generatedIds.has(node.id))],
    edges: existing?.edges ?? [],
    rooms: existing?.rooms ?? [],
    ...(existing?.mapping ? { mapping: existing.mapping } : {}),
    entrances: config.entrances.map((entrance) => ({
      id: entrance.id, outdoorEntranceName: entrance.outdoorEntranceName, node: entrance.node,
      accessibility: entrance.accessibility, alignment: 'preliminary',
    })),
    note: config.note,
  };

  const outdoor = outdoorBuildings.find((building) => building.name === config.outdoorBuildingName);
  const entranceDiagnostics = config.entrances.map((entrance) => {
    const node = entranceNodes.find((candidate) => candidate.id === entrance.node);
    const point = outdoor?.entrances.find((candidate) => candidate.name === entrance.outdoorEntranceName);
    return { entrance: entrance.id, floor: entrance.floor, doorPx: entrance.px,
      outdoorPointToDoorMeters: point ? round(distanceMeters(node, { lat: point.latitude, lng: point.longitude }), 2) : null };
  });
  const validation = validateBuildingPackage(pkg, outdoorBuildings);
  return { pkg, target, anchorFit, floors: derivedFloors.map(({ floor, diagnostics }) => ({ floor: floor.id, ...diagnostics })),
    entrances: entranceDiagnostics, validation };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const configFile = args.find((arg) => !arg.startsWith('--'));
  if (!configFile) { console.error('Usage: node scripts/derive-plan-calibration.cjs private/calibration/<building-id>.json [--dry-run]'); process.exit(2); }
  const config = JSON.parse(fs.readFileSync(path.resolve(configFile), 'utf8'));
  const result = derive(config);
  console.table(result.floors);
  console.table(result.entrances);
  const { validation } = result;
  console.log(`Validation: ${validation.status}, field-verified ${validation.fieldVerified}, ${validation.errors.length} error(s), ` +
    `${validation.warnings.length} warning(s).`);
  for (const issue of validation.errors) console.log(`  ERROR ${issue.path}: ${issue.message}`);
  for (const report of validation.calibration) {
    console.log(`  ${report.floor}: ${report.status}, ${report.valid ? 'within limits' : 'NOT within limits'}, ` +
      `${report.metersPerPixel?.toFixed(5)} m/px, coverage ${((report.coverage ?? 0) * 100).toFixed(0)} %`);
  }
  if (args.includes('--dry-run')) { console.log('Dry run: nothing written.'); process.exit(validation.status === 'invalid' ? 1 : 0); }
  if (validation.status === 'invalid') { console.error('Not written: the package is invalid.'); process.exit(1); }
  fs.mkdirSync(path.dirname(result.target), { recursive: true });
  fs.writeFileSync(result.target, `${JSON.stringify(result.pkg, null, 2)}\n`);
  const sync = syncPrivateData(PRIVATE);
  console.log(`Wrote ${path.relative(process.cwd(), result.target)}; private index: ${sync.packages.length} package(s), ${sync.plans.length} plan(s).`);
}

module.exports = {
  derive, decodePng, exteriorOutline, featureRegion, featurePoints, fitSimilarity, fitOutlineToFootprint, distinctFits, apply, compose, flip,
  scaleOf,
};
