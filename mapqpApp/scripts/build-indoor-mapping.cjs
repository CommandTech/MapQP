const fs = require('node:fs');
const path = require('node:path');
const { decodePng } = require('./derive-plan-calibration.cjs');
const { loadIndoor } = require('./load-indoor-modules.cjs');

const app = path.join(__dirname, '..');
const { fitPlanAlignment, distanceMeters } = loadIndoor('plan-alignment');
const { validateBuildingPackage } = loadIndoor('validate-building');
const outdoor = require('../src/data/wpi-buildings.json');
const reference = (source, text) => ({ source, reference: text });
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const roomId = (floor, number) => `${floor}-room-${number.toLowerCase()}`;

function registerTransform([a, b, c, d]) {
  return {
    forward: ([x, y]) => [a * x - b * y + c, b * x + a * y + d],
    inverse([x, y]) {
      const denominator = a * a + b * b;
      return [(a * (x - c) + b * (y - d)) / denominator, (-b * (x - c) + a * (y - d)) / denominator];
    },
  };
}

// Each segment is sampled against the original image, including one pixel to either side of
// its centerline. Only reviewed threshold endpoints may touch drawing ink near the endpoint.
// A transverse sample that is dark on all three probes outside that window rejects the edge.
function checkSegment(image, from, to, thresholdStart, thresholdEnd) {
  const inside = ([x, y]) => x >= 0 && y >= 0 && x < image.width && y < image.height;
  if (!inside(from)) return from.map(Math.round);
  if (!inside(to)) return to.map(Math.round);
  const length = distance(from, to);
  if (!length) return null;
  const [dx, dy] = [(to[0] - from[0]) / length, (to[1] - from[1]) / length];
  const obstructed = (x, y) => {
    const [px, py] = [Math.round(x), Math.round(y)];
    if (px < 0 || py < 0 || px >= image.width || py >= image.height) return true;
    const [r, g, b, alpha] = image.rgba(px, py);
    return alpha > 127 && Math.max(r, g, b) < 110;
  };
  const count = Math.ceil(length * 2);
  for (let sample = 0; sample <= count; sample++) {
    const t = sample / count;
    if ((thresholdStart && t * length <= 5) || (thresholdEnd && (1 - t) * length <= 5)) continue;
    const x = from[0] + t * (to[0] - from[0]);
    const y = from[1] + t * (to[1] - from[1]);
    if ([-1, 0, 1].every((offset) => obstructed(x - dy * offset, y + dx * offset))) {
      return [Math.round(x), Math.round(y)];
    }
  }
  return null;
}

function closestOnSpine(coords, segments) {
  return segments.map(({ a, b, stops }) => {
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    const t = Math.max(0, Math.min(1, ((coords[0] - a[0]) * dx + (coords[1] - a[1]) * dy) / (dx * dx + dy * dy)));
    const at = [a[0] + t * dx, a[1] + t * dy];
    return { at, t, stops, distance: distance(coords, at) };
  }).sort((a, b) => a.distance - b.distance)[0];
}

// `loadImage` reads a floor-plan image (default: the private PNG); tests pass synthetic images.
function generate(pkg, definition, legacy, privateRoot, { loadImage = decodePng } = {}) {
  const entranceIds = new Set(pkg.entrances.map(({ node }) => node));
  const entrances = pkg.nodes.filter(({ id }) => entranceIds.has(id));
  const geometry = reference('plan-inferred', 'Reviewed numbered plan registered to original blank plan');
  const nameEvidence = reference('legacy-catalog', definition.legacyRef);
  const legacyByNumber = new Map(legacy.rooms.map((entry) => [entry.roomNum.toUpperCase(), entry]));
  const usedLegacy = new Set();
  const nodes = [];
  const edges = [];
  const rooms = [];
  const unresolved = [];
  const debug = [];
  const failedSegments = [];
  const byConnector = new Map();

  const definedFloors = new Set(definition.floors.map(({ floor }) => floor));
  if (definedFloors.size !== definition.floors.length || pkg.floors.some(({ id }) => !definedFloors.has(id))) {
    throw Error('Supply exactly one mapping definition per package floor.');
  }
  for (const spec of definition.floors) {
    const floor = pkg.floors.find(({ id }) => id === spec.floor);
    if (!floor?.plan) throw Error(`No calibrated floor ${spec.floor}`);
    const { id } = floor;
    const alignment = fitPlanAlignment(floor.plan, floor.plan.calibration.referencePoints);
    if (!alignment) throw Error(`Could not align floor ${id}`);
    const { forward, inverse } = registerTransform(spec.register);
    const imagePath = path.join(privateRoot, 'floor-plans', `${floor.plan.asset}.png`);
    const image = loadImage(imagePath);
    const record = { floor: id, asset: floor.plan.asset, nodes: [], edges: [], labels: [], unresolved: [] };
    debug.push(record);
    const review = (kind, ref, reason) => {
      const entry = { floor: id, kind, reference: ref, reason };
      unresolved.push(entry);
      record.unresolved.push(entry);
    };
    const coordsById = new Map();
    const floorNodes = new Map();
    const selectedEdges = new Map();
    const journal = [];
    let next = 1;
    const addNode = (local, kind, px, extra = {}, existing) => {
      const key = existing?.id ?? `${id}-${local}`;
      if (floorNodes.has(key)) return key;
      const node = { ...alignment.pixelToLatLng(forward(px)), ...existing, ...extra, id: key, floor: id, kind,
        access: 'unknown', evidence: { geometry, ...extra.evidence } };
      nodes.push(node);
      floorNodes.set(key, node);
      coordsById.set(key, forward(px));
      record.nodes.push({ id: key, kind, point: forward(px), label: node.name });
      return key;
    };
    const waypoint = (px) => addNode(`hall-${next++}`, 'hallway', px);
    // One edge per node pair. A repeated request must agree on every property: destination-only links may then share
    // the segment and their room scopes are merged; general circulation and destination-only links never mix.
    function edge(from, to, thresholdEnds = [], destinationRooms, entranceConnection) {
      if (from === to) return true;
      const coords = [coordsById.get(from), coordsById.get(to)];
      const failure = checkSegment(image, ...coords, thresholdEnds.includes(from), thresholdEnds.includes(to));
      if (failure || distanceMeters(floorNodes.get(from), floorNodes.get(to)) < .3) {
        const reason = failure ? 'Segment intersects solid floor-plan ink away from its reviewed threshold.' :
          'Segment is shorter than the graph minimum.';
        failedSegments.push({ floor: id, from, to, points: coords, failure, reason });
        return false;
      }
      const key = [from, to].sort().join(':');
      const doorway = thresholdEnds.length > 0;
      const request = { kind: doorway ? 'door' : 'walk', access: 'unknown', accessibility: 'unknown',
        ...(destinationRooms ? { destinationRooms } : {}), ...(entranceConnection ? { entranceConnection } : {}) };
      const existing = selectedEdges.get(key);
      if (existing) {
        const describe = (link) => `${link.kind}, ${link.destinationRooms ? `destination-only for ${link.destinationRooms.join(', ')}`
          : 'general circulation'}${link.entranceConnection ? `, entrance ${link.entranceConnection}` : ''}`;
        if (!existing.destinationRooms !== !destinationRooms) {
          throw Error(`Segment ${from} - ${to} on ${id} is requested both as general circulation and as a destination-only ` +
            `link (${describe(existing)}; ${describe(request)}). Map it as one or the other.`);
        }
        for (const property of ['kind', 'access', 'accessibility', 'oneWay', 'entranceConnection']) {
          if (existing[property] !== request[property]) {
            throw Error(`Segment ${from} - ${to} on ${id} is requested twice with a different ${property} ` +
              `(${describe(existing)}; ${describe(request)}).`);
          }
        }
        const added = (destinationRooms ?? []).filter((room) => !existing.destinationRooms.includes(room));
        if (added.length) {
          journal.push({ merged: existing, previous: existing.destinationRooms });
          existing.destinationRooms = [...existing.destinationRooms, ...added];
        }
        return true;
      }
      const created = { from, to, kind: request.kind, access: 'unknown', accessibility: 'unknown',
        evidence: { geometry }, ...(destinationRooms ? { destinationRooms: [...destinationRooms] } : {}),
        ...(entranceConnection ? { entranceConnection } : {}) };
      selectedEdges.set(key, created);
      journal.push({ added: key });
      edges.push(created);
      record.edges.push({ from, to, points: coords, doorway, thresholdEnds, scoped: !!destinationRooms,
        entrance: !!entranceConnection });
      return true;
    }
    // Chains are committed only if every leg passes; a rollback also undoes scope merges made by the chain.
    const mark = () => ({ edges: edges.length, debug: record.edges.length, journal: journal.length });
    const rollback = (at) => {
      for (const entry of journal.splice(at.journal).reverse()) {
        if (entry.added) selectedEdges.delete(entry.added); else entry.merged.destinationRooms = entry.previous;
      }
      edges.splice(at.edges);
      record.edges.splice(at.debug);
    };
    const touched = (at) => journal.slice(at.journal).map((entry) => entry.merged ?? selectedEdges.get(entry.added));
    const anchors = new Map();
    const anchor = (px) => {
      if (!anchors.has(px.join(','))) anchors.set(px.join(','), waypoint(px));
      return anchors.get(px.join(','));
    };
    const spines = Object.fromEntries(Object.entries(spec.spines).map(([key, line]) => [key, line.slice(1).map((b, index) => {
      const a = line[index];
      return { a, b, stops: [{ t: 0, node: anchor(a), at: a }, { t: 1, node: anchor(b), at: b }] };
    })]));
    // Connects `start` (optionally through `via` points) to the nearest point of a set of centerline segments.
    const connect = (segments, point, start, { threshold = false, via = [], entranceConnection, scope, anchorAt = anchor } = {}) => {
      const last = via.at(-1) ?? point;
      const best = closestOnSpine(last, segments);
      const nearby = best.stops.find(({ at }) => distance(at, best.at) < 7);
      const join = nearby ?? { t: best.t, node: waypoint(best.at), at: best.at };
      const chain = [start, ...via.map(anchorAt), join.node].filter((value, index, items) => value !== items[index - 1]);
      // Commit the chain only if every leg is sound. Rejected thresholds remain catalogued separately.
      const before = mark();
      for (let i = 1; i < chain.length; i++) {
        if (!edge(chain[i - 1], chain[i], threshold && i === 1 ? [start] : [], scope, entranceConnection)) {
          rollback(before);
          return false;
        }
      }
      if (!nearby) best.stops.push(join);
      return true;
    };
    const attach = (point, spine, start, threshold = false, via = [], entranceConnection) => {
      if (!spines[spine]) throw Error(`Unknown spine ${spine} on ${id}`);
      return connect(spines[spine], point, start, { threshold, via, entranceConnection });
    };
    for (const [...join] of spec.joins ?? []) {
      const spine = join.pop();
      const start = join.shift();
      if (!attach(start, spine, anchor(start), false, join)) review('corridor', spine, 'Candidate join failed the floor-plan segment check.');
    }
    const startRoom = rooms.length;
    const roomDoors = new Map();
    const roomDoorPx = new Map();
    for (const line of spec.rooms.trim().split(/\r?\n/)) {
      const [number, x, y, doorX, doorY, spine] = line.trim().split(/\s+/);
      const legacyRoom = legacyByNumber.get(number);
      if (legacyRoom) usedLegacy.add(number);
      const room = { id: roomId(id, number), number, name: legacyRoom?.name ?? `Room ${number}`, floor: id, doors: [],
        ...(x !== undefined ? { labelPosition: alignment.pixelToLatLng(forward([+x, +y])) } : {}),
        ...(spec.planLabels?.[number] ? { planLabel: spec.planLabels[number] } : {}),
        geometryEvidence: geometry,
        ...(legacyRoom ? { nameEvidence } : {}) };
      rooms.push(room);
      if (x !== undefined) record.labels.push({ number, display: room.planLabel ?? number, point: forward([+x, +y]) });
      if (spine) {
        const door = [+doorX, +doorY];
        const node = addNode(`door-${number.toLowerCase()}`, 'door', door, { name: `Room ${number}` });
        if (attach(door, spine, node, true, spec.doorApproaches?.[number])) {
          room.doors.push(node);
          roomDoors.set(number, node);
          roomDoorPx.set(number, door);
        } else {
          room.unmappedReason = 'Candidate threshold approach intersected the floor-plan drawing or could not be connected safely.';
        }
      }
    }
    // Areas: open regions entered through one room's doorway (for example a lobby with alcove rooms). Their paths are
    // shared, destination-only links scoped to every room reached through the area, so rooms in the same area connect
    // directly while unrelated destinations cannot cut through. Each room's own approach carries only that room's
    // scope (and rooms reached through it), so a restriction on one room's approach never blocks its neighbours.
    const areaRecords = [];
    for (const [name, area] of Object.entries(spec.areas ?? {})) {
      const entry = roomDoors.get(area.entry);
      if (!entry) {
        review('area', name, `The entry room ${area.entry} has no mapped doorway, so the area is not mapped.`);
        continue;
      }
      const areaAnchors = new Map([[roomDoorPx.get(area.entry).join(','), entry]]);
      const anchorAt = (px) => {
        if (!areaAnchors.has(px.join(','))) areaAnchors.set(px.join(','), waypoint(px));
        return areaAnchors.get(px.join(','));
      };
      const segments = Object.values(area.spines).flatMap((line) => line.slice(1).map((b, index) => {
        const a = line[index];
        return { a, b, stops: [{ t: 0, node: anchorAt(a), at: a }, { t: 1, node: anchorAt(b), at: b }] };
      }));
      const areaRecord = { name, entry, segments, members: [], approaches: new Map() };
      for (const [number, config] of Object.entries(area.rooms)) {
        const room = rooms.slice(startRoom).find((candidate) => candidate.number === number);
        if (!room) throw Error(`Area ${name} on ${id} lists unknown room ${number}.`);
        const node = addNode(`door-${number.toLowerCase()}`, 'door', config.threshold, { name: `Room ${number}` });
        const before = mark();
        if (connect(segments, config.threshold, node, { threshold: true, via: config.via, scope: [room.id], anchorAt })) {
          room.doors.push(node);
          roomDoors.set(number, node);
          areaRecord.members.push(number);
          areaRecord.approaches.set(number, touched(before));
        } else {
          room.unmappedReason = 'Candidate threshold approach within the shared area intersected the floor-plan drawing or could not be connected safely.';
        }
      }
      areaRecords.push(areaRecord);
    }
    const interiorRoutes = new Map();
    for (const [number, interior] of spec.interior ?? []) {
      const room = rooms.slice(startRoom).find((entry) => entry.number === number);
      const from = roomDoors.get(interior.from);
      if (!room || !from) continue;
      const end = addNode(`door-${number.toLowerCase()}`, 'door', interior.threshold, { name: `Room ${number}` });
      const route = [from, ...interior.via.map(anchor), end];
      const before = mark();
      if (route.slice(1).every((node, i) => edge(route[i], node, [from, end].filter((key) =>
        key === route[i] || key === node), [room.id]))) {
        const parent = interiorRoutes.get(interior.from) ?? [];
        for (const link of parent) link.destinationRooms.push(room.id);
        interiorRoutes.set(number, [...parent, ...edges.slice(before.edges)]);
        room.doors.push(end);
        roomDoors.set(number, end);
      } else {
        rollback(before);
      }
    }
    // Area paths serve every member room and every room reached through one (interior chains).
    const reachedThrough = new Map();
    for (const [number, interior] of spec.interior ?? []) {
      if (rooms.slice(startRoom).find((entry) => entry.number === number)?.doors.length) {
        reachedThrough.set(interior.from, [...(reachedThrough.get(interior.from) ?? []), number]);
      }
    }
    const servedThrough = (number) => [number, ...(reachedThrough.get(number) ?? []).flatMap(servedThrough)];
    for (const area of areaRecords) {
      const scope = [];
      for (const number of area.members) {
        const served = servedThrough(number).map((entry) => roomId(id, entry));
        for (const link of area.approaches.get(number)) {
          for (const room of served) if (!link.destinationRooms.includes(room)) link.destinationRooms.push(room);
        }
        for (const room of served) if (!scope.includes(room)) scope.push(room);
      }
      if (!scope.length) continue;
      for (const segment of area.segments) {
        const stops = segment.stops.sort((a, b) => a.t - b.t);
        for (let i = 1; i < stops.length; i++) {
          const ends = [stops[i - 1].node, stops[i].node].filter((node) => node === area.entry);
          if (!edge(stops[i - 1].node, stops[i].node, ends, scope)) {
            review('area', area.name, 'An area path segment was withheld after checking the original plan.');
          }
        }
      }
    }
    for (const room of rooms.slice(startRoom)) {
      if (room.doors.length === 0) room.unmappedReason ??= spec.reasons?.[room.number] ??
        'The drawing does not establish a distinct threshold and approach for this label.';
      if (spec.reasons?.[room.number] && room.doors.length) review('doorway', room.number, spec.reasons[room.number]);
    }
    for (const [connector, x, y, spine] of spec.stops) {
      const config = definition.connectors[connector];
      if (!config || !['stairs', 'elevator'].includes(config.kind)) throw Error(`Invalid connector ${connector}`);
      const { kind, name, stepFreeLanding, landingEvidence } = config;
      const stop = [x, y];
      const node = addNode(`stop-${connector.toLowerCase()}`, kind, stop, {
        name, connector: { id: connector, ...(stepFreeLanding === undefined ? {} : { stepFreeLanding }) },
        evidence: { accessibility: landingEvidence },
      });
      if (!spine) continue;
      const points = byConnector.get(connector) ?? [];
      points.push({ node, ordinal: floor.ordinal });
      byConnector.set(connector, points);
      if (!attach(stop, spine, node, true)) review('connector', name, 'Landing is visible, but the candidate hallway approach failed geometry validation.');
      if (config.accessIssue) review('connector', name, config.accessIssue);
    }
    for (const entrance of entrances.filter(({ floor }) => floor === id)) {
      const approach = spec.entrances?.[entrance.id];
      const px = inverse(alignment.latLngToPixel(entrance));
      const node = addNode('entrance', 'entrance', px, {}, entrance);
      if (approach?.room) {
        const threshold = roomDoors.get(approach.room);
        const chain = threshold ? [node, ...approach.via.map(anchor), threshold] : [];
        const before = mark();
        const accepted = chain.length && chain.slice(1).every((next, i) =>
          edge(chain[i], next, [node, threshold].filter((key) => key === next || key === chain[i]), [roomId(id, approach.room)], entrance.id));
        if (!accepted) rollback(before);
        review('entrance', entrance.name ?? entrance.id, accepted ? approach.reason :
          'The destination-only approach could not be corroborated by the floor-plan geometry.');
      } else if (!approach?.spine) review('entrance', entrance.name ?? entrance.id, approach?.reason ?? 'No corridor approach identified.');
      else if (!attach(px, approach.spine, node, true, approach.via, entrance.id)) {
        review('entrance', entrance.name ?? entrance.id, 'The candidate hallway approach failed geometry validation.');
      }
    }
    // Openings: additional doorways of a room onto a hallway spine (for example a lobby that is open to two hallways).
    // Each is its own doorway node with a single link to the hallway, so a room never becomes a path between hallways.
    // Existing doorway IDs are unchanged; openings get `door-<room>-opening-<n>`.
    for (const [number, openings] of Object.entries(spec.openings ?? {})) {
      const room = rooms.slice(startRoom).find((entry) => entry.number === number);
      if (!room) throw Error(`Openings on ${id} list unknown room ${number}.`);
      openings.forEach((opening, index) => {
        const node = addNode(`door-${number.toLowerCase()}-opening-${index + 1}`, 'door', opening.at, { name: `Room ${number}` });
        if (attach(opening.at, opening.spine, node, true, opening.via)) {
          room.doors.push(node);
          delete room.unmappedReason;
        } else {
          review('doorway', number, `Opening ${index + 1} failed the floor-plan segment check and is not mapped.`);
        }
      });
    }
    for (const [key, segments] of Object.entries(spines)) {
      for (const segment of segments) {
        const stops = segment.stops.sort((a, b) => a.t - b.t);
        for (let i = 1; i < stops.length; i++) if (!edge(stops[i - 1].node, stops[i].node)) {
          review('corridor', key, 'A centerline segment was withheld after checking the original plan.');
        }
      }
    }
    for (const [kind, ref, reason] of spec.unresolved ?? []) review(kind, ref, reason);
  }

  const legacyConnectors = new Set();
  for (const [connector, stops] of byConnector) {
    const { kind, legacyNumber, seconds, timingReference, serviceEvidence } = definition.connectors[connector];
    if (legacyByNumber.has(legacyNumber)) legacyConnectors.add(legacyNumber);
    stops.sort((a, b) => a.ordinal - b.ordinal);
    for (let i = 1; i < stops.length; i++) {
      const [from, to] = [stops[i - 1], stops[i]];
      if (to.ordinal - from.ordinal !== 1) continue;
      edges.push({
        from: from.node, to: to.node, kind, access: 'unknown',
        accessibility: kind === 'stairs' ? 'inaccessible' : 'unknown', seconds,
        timing: { basis: 'estimated', reference: timingReference },
        evidence: { geometry: serviceEvidence ?? geometry,
          ...(kind === 'stairs' ? { accessibility: reference('plan-inferred', 'Stairs are not step-free.') } : {}) },
      });
    }
  }
  for (const [number, room] of legacyByNumber) {
    if (usedLegacy.has(number) || legacyConnectors.has(number)) continue;
    const floors = [...new Set(room.entrances.map(({ floor }) => String(floor)))];
    const floor = floors.length === 1 && pkg.floors.find(({ ordinal }) => String(ordinal) === floors[0]);
    if (!floor) throw Error(`No unique legacy floor for ${number}`);
    rooms.push({ id: roomId(floor.id, number), number, name: room.name, floor: floor.id, doors: [], nameEvidence,
      unmappedReason: 'Legacy catalog entry. No corresponding label or distinct doorway could be corroborated on the recovered numbered plan.' });
  }
  const result = { ...pkg, revision: definition.revision, nodes, edges, rooms,
    mapping: { status: 'preliminary', unresolved } };
  const degree = new Map(nodes.map(({ id }) => [id, 0]));
  for (const edge of edges) for (const id of [edge.from, edge.to]) degree.set(id, degree.get(id) + 1);
  // Drop unconnected generated waypoints and rejected door candidates. Keep reviewed connector
  // stops and existing entrances as explicit unresolved geographic anchors.
  result.nodes = nodes.filter(({ id, kind }) => degree.get(id) > 0 || ['entrance', 'stairs', 'elevator'].includes(kind));
  const kept = new Set(result.nodes.map(({ id }) => id));
  for (const record of debug) {
    record.nodes = record.nodes.filter(({ id }) => kept.has(id));
    for (const label of record.labels) {
      label.mapped = !!rooms.find((room) => room.floor === record.floor && room.number === label.number)?.doors.length;
    }
  }
  const stats = debug.map(({ floor }) => {
    const floorNodes = result.nodes.filter((node) => node.floor === floor);
    const floorIds = new Set(floorNodes.map(({ id }) => id));
    const catalog = rooms.filter((room) => room.floor === floor);
    const horizontal = edges.filter(({ from, to }) => floorIds.has(from) && floorIds.has(to));
    const vertical = edges.filter(({ kind, from, to }) => ['stairs', 'elevator'].includes(kind) &&
      (floorIds.has(from) || floorIds.has(to)));
    const visited = new Set();
    const pending = new Map(floorNodes.map(({ id }) => [id, []]));
    for (const { from, to } of horizontal) { pending.get(from).push(to); pending.get(to).push(from); }
    const components = [];
    for (const node of floorNodes) {
      if (visited.has(node.id)) continue;
      const queue = [node.id];
      visited.add(node.id);
      for (let i = 0; i < queue.length; i++) for (const neighbor of pending.get(queue[i])) {
        if (!visited.has(neighbor)) { visited.add(neighbor); queue.push(neighbor); }
      }
      components.push(queue.length);
    }
    return { floor, rooms: catalog.length, mapped: catalog.filter(({ doors }) => doors.length).length,
      unmapped: catalog.filter(({ doors }) => !doors.length).length, nodes: floorNodes.length, edges: horizontal.length,
      doors: floorNodes.filter(({ kind }) => kind === 'door').length, vertical: vertical.length,
      unresolved: unresolved.filter((entry) => entry.floor === floor).length,
      entrancesConnected: floorNodes.filter(({ id, kind }) => kind === 'entrance' && degree.get(id) > 0).length,
      components: components.sort((a, b) => b - a) };
  });
  const validation = validateBuildingPackage(result, outdoor);
  const report = { stats, failedSegments, unresolved, validation,
    catalog: { matched: usedLegacy.size, connectors: [...legacyConnectors],
      legacyOnly: [...legacyByNumber.keys()].filter((number) => !usedLegacy.has(number) && !legacyConnectors.has(number)),
      planOnly: rooms.filter((room) => !legacyByNumber.has(room.number)).map(({ number }) => number) } };
  return { result, report, debug };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length < 2) throw Error('Usage: node scripts/build-indoor-mapping.cjs <private mapping.cjs> <private legacy.json> [--write]');
  const privateRoot = path.join(app, 'private');
  const privateFile = (file) => {
    const full = fs.realpathSync(path.resolve(file));
    if (path.relative(fs.realpathSync(privateRoot), full).startsWith('..')) throw Error('Mapping inputs must be in the private folder.');
    return full;
  };
  const definition = require(privateFile(args[0]));
  if (!/^[a-z0-9-]+$/.test(definition.building)) throw Error('Invalid building ID.');
  const legacy = JSON.parse(fs.readFileSync(privateFile(args[1]), 'utf8'));
  const packageFile = path.join(privateRoot, 'packages', `${definition.building}.json`);
  const pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
  const { result, report, debug } = generate(pkg, definition, legacy, privateRoot);
  const destination = path.join(privateRoot, 'mapping', definition.building);
  fs.mkdirSync(destination, { recursive: true });
  const write = (file, data) => fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  write(path.join(destination, 'report.json'), report);
  write(path.join(destination, 'debug.json'), debug);
  console.table(report.stats);
  console.log(`Rejected segments: ${report.failedSegments.length}. Package validation: ${report.validation.status}.`);
  if (report.validation.errors.length) {
    console.error(report.validation.errors);
    process.exitCode = 1;
  } else if (args.includes('--write')) {
    const temporary = `${packageFile}.tmp`;
    write(temporary, result);
    fs.renameSync(temporary, packageFile);
  }
}

module.exports = { checkSegment, registerTransform, generate };
