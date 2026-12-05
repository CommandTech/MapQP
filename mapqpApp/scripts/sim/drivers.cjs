// SYNTHETIC: NOT FIELD VALIDATION. Drivers that run the app's real algorithms on simulated sensor events:
// positioning (indoor-positioning), the shared guidance pipeline (indoor-pipeline, indoor-deviation,
// automation-evidence, indoor-progress), floor detection (indoor-floor-detection) and entrance detection
// (entrance-detection, outdoor-calibration). The drivers emulate only what the screens and hooks do around those
// modules (event order, anchors, subscriptions); decisions come from the modules themselves.
const { truth: freezeTruth, input, modules, dist } = require('./core.cjs');
const W = require('./world.cjs');

const { POSITIONING, positioningGraph, initialPosition, updatePosition } = modules.positioning;
const { AUTOMATION } = modules.automation;
const { automationRoute, entryAnchor } = modules.evidence;
const { deviationObservation, initialDeviation, updateDeviation } = modules.deviation;
const { initialIndoorProgress, updateIndoorProgress } = modules.progress;
const { automationStep, calculateRecovery, initialAutomationMemory, positioningGates } = modules.pipeline;
const { routeIndoors } = modules.routing;
const { generateIndoorInstructions } = modules.instructions;
const { toLocal } = modules.alignment;
const { initialFloorState, updateFloorDetection } = modules.floor;
const { doorwayGates, initialDetector, updateDetector, revalidateEntry, DETECTION_THRESHOLDS } = modules.entrance;
const calibration = modules.calibration;

const EPOCH = Date.UTC(2026, 11, 4, 15);
const OPTIONS = { mode: 'shortest-time', allowUnverified: false, elevatorWaitSeconds: 30 };
const STEP_FIELDS = ['observed', 'admitted', 'placed', 'unattributed', 'latched', 'beforeAnchor'];

// Projection of a point onto the truth polyline: along-path distance and lateral distance.
function project(truth, point) {
  let best = { along: 0, distance: Infinity };
  for (const s of truth.segments) {
    const dx = s.b.x - s.a.x, dy = s.b.y - s.a.y, l2 = dx * dx + dy * dy;
    const k = l2 ? Math.max(0, Math.min(1, ((point.x - s.a.x) * dx + (point.y - s.a.y) * dy) / l2)) : 0;
    const d = Math.hypot(point.x - s.a.x - k * dx, point.y - s.a.y - k * dy);
    if (d < best.distance) best = { along: s.along + k * s.meters, distance: d };
  }
  return best;
}

// Indoor guidance with Experimental Automatic Navigation on, focused, foreground, no manual confirmations.
// `origin` is the routing origin; `inferredStart` an inferred entrance anchor (combined journeys).
function guidanceRun({ pkg, outdoor = [], options = OPTIONS, points, frame, scenario, truth, condition, seed, origin, startAt = 0, until, steps, joined,
  inferredStart, inferredOrigin = !!inferredStart, prior, config: configOverride, stepMeters = POSITIONING.stepMeters,
  trip, capture = false, correction }) {
  const destination = { kind: 'room', buildingId: pkg.buildingId, roomId: scenario.destination };
  const route = routeIndoors(pkg, { origin, destination, options }, outdoor);
  if (route.status !== 'route') throw Error(`${scenario.id}: no route (${route.status})`);
  let progress = updateIndoorProgress(initialIndoorProgress(destination), { type: 'route', route,
    instructions: generateIndoorInstructions(route, pkg.floors), inferredStart, inferredOrigin });
  const config = { ...POSITIONING, ...configOverride, stepMeters };
  const doorId = route.destination.node.id;
  const doorIds = new Set(pkg.nodes.filter(node => node.kind === 'door' && node.floor === route.destination.node.floor).map(node => node.id));
  let graph = positioningGraph(pkg, progress.journey.confirmed.floor, route.options, scenario.destination);
  const local = latLng => toLocal(frame, latLng);
  const end = until ?? truth.end;
  // Sensor events for this screen session.
  const queue = [
    ...W.motionStream(truth, condition, seed, startAt + 60, trip?.boardAt ?? end, scenario.handlePhone),
    ...(trip ? W.motionStream(trip.truth, condition, seed + 1, 60, trip.truth.end)
      .map(event => ({ ...event, at: event.at + trip.exitAt, sensorAt: event.sensorAt + trip.exitAt })) : []),
    ...steps.filter(event => event.at > startAt + 50 && event.at <= end),
    ...(trip?.events ?? []),
    ...(correction ? [{ type: 'manual-landmark', at: correction.at, anchor: correction.anchor }] : []),
    ...Array.from({ length: Math.floor((end - startAt) / 750) }, (_, i) => ({ type: 'tick', at: startAt + 750 * (i + 1) })),
  ].sort((a, b) => a.at - b.at);
  let position = initialPosition();
  let memory = initialAutomationMemory();
  let validity;
  let announced = '';
  let deviation = { epoch: '', evidence: initialDeviation() };
  let trackerActive = false, suspended = false, lastDelivered = joined;
  let pressure = initialFloorState();
  const floorSignal = () => trip ? { verticalMovement: pressure.tripAt !== undefined, estimate: pressure.estimatedFloor } : undefined;
  const hereAt = now => now >= (trip?.exitAt ?? Infinity) ? W.truthAt(trip.truth, now - trip.exitAt) : W.truthAt(truth, now);
  const totals = Object.fromEntries(STEP_FIELDS.map(key => [key, 0]));
  const samples = [], actions = [], announcements = [], prompts = [], rerouteRequests = [];
  let pendingReroute;
  const result = { scenario: scenario.id, condition, seed, mapping: pkg.mapping?.status, conflicts: 0, reroutes: 0,
    stride: truth.stride, assumedStride: stepMeters, manualConfirmations: 0 };
  const put = event => {
    if (event.type === 'anchor' && position.anchor) for (const key of STEP_FIELDS) totals[key] += position.steps[key];
    const before = position;
    position = updatePosition(graph, position, input(event, 'positioning'), config);
    return before.status !== position.status || event.type !== 'motion';
  };
  const anchorOf = journey => journey.inferredStart ?? (journey.inferredOrigin ? undefined : { nodeId: (journey.anchorNode ?? journey.confirmed).id,
    ...(prior && journey.anchorEpoch === 0 ? { prior } : {}) });
  let anchorKey;
  // The positioning hook: subscribe while guidance is active; anchors are applied in place.
  const syncTracker = now => {
    const journey = progress.journey;
    const anchor = journey && anchorOf(journey);
    const active = !!anchor && !progress.correcting && !journey.arrived;
    if (!active && trackerActive) { put({ type: 'pause', at: now }); trackerActive = false; }
    if (active && !trackerActive) {
      anchorKey = `${journey.generation}:${journey.anchorEpoch}`;
      if (graph.floorId !== journey.confirmed.floor) graph = positioningGraph(pkg, journey.confirmed.floor, route.options, scenario.destination);
      put({ type: 'anchor', at: now, anchor });
      put({ type: 'subscribed', at: now, ...(lastDelivered ? { joined: { total: lastDelivered.total, at: lastDelivered.at } } : {}) });
      trackerActive = true;
    } else if (active && anchorKey !== `${journey.generation}:${journey.anchorEpoch}`) {
      anchorKey = `${journey.generation}:${journey.anchorEpoch}`;
      if (graph.floorId !== journey.confirmed.floor) graph = positioningGraph(pkg, journey.confirmed.floor, route.options, scenario.destination);
      put({ type: 'anchor', at: now, anchor });
    }
    if (active) {
      const gates = positioningGates({ automatic: true, positionEnabled: true, correcting: false, active, arrived: false,
        focused: true, foreground: true, step: journey.instructions[journey.next], floorSignal: floorSignal() });
      if (gates.suspendPosition && !suspended) put({ type: 'suspend', at: now });
      suspended = gates.suspendPosition;
    }
  };
  const classify = (action, journeyBefore, now) => {
    const here = hereAt(now);
    const entry = { at: now, type: action.type, kind: action.evidence?.kind ?? action.type, uncertainty: action.evidence?.uncertainty };
    if (action.type === 'automatic') {
      const instruction = journeyBefore.instructions.find(item => item.id === action.evidence.instruction);
      const target = points.get(instruction.to.id);
      const onPath = target ? project(now >= (trip?.exitAt ?? Infinity) ? trip.truth : truth, target) : { distance: Infinity };
      if (action.evidence.kind === 'arrive') {
        const door = points.get(doorId);
        const nearest = [...points.entries()].filter(([id]) => doorIds.has(id))
          .sort((a, b) => dist(a[1], here.point) - dist(b[1], here.point))[0]?.[0];
        entry.distance = dist(door, here.point);
        entry.correct = entry.distance <= 2 && nearest === doorId;
      } else if (onPath.distance > 3) {
        entry.correct = false; entry.why = 'instruction point is not on the walked path';
      } else {
        entry.lead = here.along - onPath.along;
        entry.correct = entry.lead >= -2;
        if (!entry.correct) entry.why = 'early';
      }
    } else if (action.type === 'automatic-recalculate') {
      const deviated = scenario.deviates && here.along > project(truth, points.get(scenario.deviates)).along + 1;
      entry.correct = !!deviated;
    }
    return entry;
  };
  const dispatch = (action, now) => {
    const journeyBefore = progress.journey;
    const next = updateIndoorProgress(progress, action);
    if (next !== progress && action.type === 'automatic') actions.push(classify(action, journeyBefore, now));
    if (next !== progress && action.type === 'automatic-conflict') result.conflicts++;
    if (next !== progress && action.type === 'automatic-recalculate') {
      pendingReroute = classify(action, journeyBefore, now);
      rerouteRequests.push(pendingReroute);
    }
    if (action.type === 'recalculated' && pendingReroute) {
      if (next !== progress && next.journey) {
        result.reroutes++;
        actions.push({ ...pendingReroute, at: now });
      }
      pendingReroute = undefined;
    }
    if (next !== progress && action.type === 'confirm') result.manualConfirmations++;
    progress = next;
  };
  // The Indoor Guidance screen's effects, through the shared pipeline.
  const pipelineStep = now => {
    const journey = progress.journey;
    const step = journey?.instructions[journey.next];
    const active = !!journey && !progress.correcting;
    const arrived = active && !!journey.arrived;
    const gates = positioningGates({ automatic: true, positionEnabled: true, correcting: progress.correcting, active, arrived,
      focused: true, foreground: true, step, floorSignal: floorSignal() });
    const published = trackerActive && !suspended ? position : undefined;
    const observation = active && !arrived && !gates.suspendPosition && journey && published
      ? deviationObservation(graph, published, journey, now) : undefined;
    const positionEpoch = `${journey?.generation}:${journey?.anchorEpoch}:true`;
    const outcome = automationStep(memory, { automatic: true, recovery: progress.recovery, automaticConflict: !!progress.automaticConflict,
      journey, step, graph, evidenceRoute: journey ? automationRoute(pkg, graph, journey) : undefined, active, arrived,
      reviewing: false, focused: true, foreground: true, journeyCurrent: true, hasAnchor: !!journey && !!anchorOf(journey), position: published,
      sensor: 'active', observation, scope: `sim:${pkg.revision}:${positionEpoch}:0:${stepMeters}`, now,
      changingFloors: gates.changingFloors, suspendPosition: gates.suspendPosition, floorSignal: floorSignal(), announced, pkg });
    memory = outcome.memory;
    if (outcome.clearRerouteValidity) validity = undefined;
    for (const command of outcome.commands) {
      if (command.kind === 'dispatch') dispatch(command.action, now);
      else if (command.kind === 'reroute-validity') validity = { scope: command.scope, at: command.at };
      else if (command.kind === 'lookahead') {
        announced = command.key;
        const target = points.get(command.instruction.from.id) ?? points.get(command.instruction.to.id);
        const here = hereAt(now);
        const ahead = target ? project(now >= (trip?.exitAt ?? Infinity) ? trip.truth : truth, target).along - here.along : NaN;
        announcements.push({ at: now, ahead, plausible: ahead >= 0 && ahead <= 12 });
      }
    }
    const recovery = progress.recovery;
    if (recovery?.pending) {
      const { action } = calculateRecovery(pkg, recovery, destination, outdoor, () => !recovery.inferred ||
        (validity?.scope === recovery.scope && now - validity.at <= AUTOMATION.maxAgeMs), () => now);
      dispatch(action, now);
    }
    // Deviation suggestions (the screen's effect).
    const epoch = `${positionEpoch}:0:true`;
    const start = deviation.epoch === epoch ? deviation.evidence : initialDeviation();
    const evidence = updateDeviation(start, observation);
    if (evidence.prompt && !start.prompt) {
      const here = W.truthAt(truth, now);
      prompts.push({ at: now, correct: !!scenario.deviates && here.along > project(truth, points.get(scenario.deviates)).along + 1 });
    }
    deviation = { epoch, evidence };
    syncTracker(now);
  };
  syncTracker(startAt);
  for (const event of queue) {
    if (event.type === 'manual-landmark') {
      if (trackerActive) put({ type: 'anchor', at: event.at, anchor: event.anchor });
      continue;
    }
    if (event.type === 'pressure-input') {
      pressure = updateFloorDetection(trip.profile, pressure, input(event.sample, 'floor'));
      pipelineStep(event.at);
      continue;
    }
    if (event.type === 'confirm-through') {
      const journey = progress.journey;
      const target = journey?.instructions.findIndex(step => step.kind === event.through) ?? -1;
      if (journey && target >= journey.next) for (const step of journey.instructions.slice(journey.next, target + 1)) {
        dispatch({ type: 'confirm', generation: journey.generation, instructionId: step.id, nodeId: step.to.id }, event.at);
      }
      syncTracker(event.at);
      continue;
    }
    if (event.type === 'steps') lastDelivered = { total: event.total, at: event.at };
    if (!trackerActive && event.type !== 'steps') continue;
    if (!trackerActive) continue;
    const changed = put(event);
    if (!changed) continue;
    pipelineStep(event.at);
    if (event.type === 'steps' || event.type === 'tick') {
      const here = hereAt(event.at);
      const displayed = !suspended && position.status === 'estimated' && position.estimate && trackerActive;
      const activeTruth = event.at >= (trip?.exitAt ?? Infinity) ? trip.truth : truth;
      const sample = { at: event.at, along: here.along, walking: here.walking, status: position.status, uncertainty: position.uncertaintyMeters,
        candidates: position.candidates.length, displayed: !!displayed, latched: position.needsAnchor,
        finalStand: event.at >= (trip ? trip.exitAt + trip.truth.walkEnd : truth.walkEnd) };
      if (displayed) {
        const point = local(position.estimate.point);
        sample.error = dist(point, here.point);
        sample.covered = sample.error <= position.uncertaintyMeters;
        // Measurement only (never an estimator input): signed along-path error (positive = ahead of the person)
        // and distance from the walked path, plus the model's uncertainty terms.
        const projected = project(activeTruth, point);
        sample.alongError = projected.along - here.along;
        sample.crossTrack = projected.distance;
        sample.parts = { ...position.uncertainty };
      }
      samples.push(sample);
    }
  }
  for (const key of STEP_FIELDS) totals[key] += position.anchor ? position.steps[key] : 0;
  const subscribedSteps = W.truthAt(truth, end).steps - W.truthAt(truth, startAt).steps +
    (trip ? W.truthAt(trip.truth, end - trip.exitAt).steps : 0);
  return { ...result, samples, actions, announcements, prompts, rerouteRequests, steps: totals,
    truthSteps: subscribedSteps, reconciled: totals.observed === totals.admitted + totals.unattributed + totals.latched + totals.beforeAnchor,
    arrived: !!progress.journey?.arrived, finalStatus: position.status, ...(trip ? { pressure: pressure.stats } : {}),
    ...(capture ? { sensorObservations: queue.filter(event => event.type === 'motion' || event.type === 'steps') } : {}) };
}

// Generic and Unity Hall guidance scenario: the truth walks the scenario path; the route goes to its destination.
function runGuidanceScenario({ building, scenario, condition, seed, config, stepMeters, capture, measuredStride = false, landmark }) {
  const { pkg, points, frame, outdoor, options } = building;
  const truth = W.walkTruth({ points, path: scenario.path, cutCorners: scenario.cutCorners, condition, seed,
    floor: points.get(scenario.path[0]).floor });
  const startNode = scenario.path[0];
  const entrance = pkg.entrances.find(item => item.node === startNode);
  const origin = entrance ? { kind: 'entrance', buildingId: pkg.buildingId, entranceIds: [entrance.id] }
    : { kind: 'node', buildingId: pkg.buildingId, revision: pkg.revision, floorId: points.get(startNode).floor, nodeId: startNode };
  const steps = W.stepStream(truth, condition, seed, 50, truth.end);
  // Independent synthetic measurement, with a seeded distance error on a 20 m calibration walk.
  const stride = measuredStride ? truth.stride * (1 + (seed % 11 - 5) * .004) : stepMeters;
  const afterLandmark = truth.segments.find(segment => segment.from === landmark);
  const direction = afterLandmark && positioningGraph(pkg, truth.floor, options ?? OPTIONS, scenario.destination)
    .outgoing.get(landmark)?.find(arc => arc.to.id === afterLandmark.to);
  const correction = direction && { at: afterLandmark.start, anchor: { nodeId: landmark, directionId: direction.id } };
  return guidanceRun({ pkg, outdoor, options, points, frame, scenario, truth, condition, seed, origin, startAt: 0, steps,
    config, stepMeters: stride, capture, correction });
}

// ---------------------------------------------------------------------------------------------------------------
// Floor detection: an elevator trip (or standing still) with 1 Hz pressure. Pressure never confirms a floor; the
// metrics count suggestions only.
function runFloorScenario({ scenario, condition, seed, floorHeight, profile }) {
  const boardAt = 12000, perFloorMs = scenario.mode === 'stairs' ? 7500 : 5000;
  const legs = [];
  let t = boardAt, level = 0;
  for (const stop of scenario.stops) {
    const target = Number(stop.floor) - 1;
    const duration = Math.abs(target - level) * perFloorMs;
    legs.push({ from: t, until: t + duration, a: level, b: target, stop });
    t += duration + (stop.exit ? 0 : stop.dwellMs);
    level = target;
  }
  const end = (scenario.stops.length ? t : boardAt) + 30000;
  const levelAt = at => {
    let value = 0;
    for (const leg of legs) {
      if (at >= leg.until) value = leg.b;
      else if (at >= leg.from) return (leg.a + (leg.b - leg.a) * (at - leg.from) / (leg.until - leg.from)) * floorHeight;
    }
    return value * floorHeight;
  };
  const truthFloor = at => legs.some(leg => at >= leg.from && at < leg.until) ? 'moving' : String(Math.round(levelAt(at) / floorHeight) + 1);
  const events = [
    ...W.pressureStream(levelAt, condition, seed, 100, end)
      .filter(event => !scenario.gap || event.at < scenario.gap[0] || event.at > scenario.gap[1]),
    ...Array.from({ length: Math.floor(end / 1000) }, (_, i) => ({ type: 'tick', at: 1000 * (i + 1) + 500 })),
    ...(scenario.stops.length ? [{ type: 'context', context: scenario.mode ?? 'elevator', at: boardAt - 3000 }] : []),
    ...(scenario.gap ? [{ type: 'pause', at: scenario.gap[0] }, { type: 'resume', at: scenario.gap[1] }] : []),
  ].sort((a, b) => a.at - b.at);
  let state = updateFloorDetection(profile, initialFloorState(), input({ type: 'anchor', floorId: '1', at: 0 }, 'floor'));
  const suggestions = [];
  let previous;
  for (const event of events) {
    state = updateFloorDetection(profile, state, input(event, 'floor'));
    if (state.estimatedFloor && state.estimatedFloor !== previous) {
      const actual = truthFloor(event.at);
      const leg = legs.find(item => item.until <= event.at && (legs[legs.indexOf(item) + 1]?.from ?? Infinity) > event.at);
      suggestions.push({ at: event.at, floor: state.estimatedFloor, truth: actual, correct: state.estimatedFloor === actual,
        stopWithoutExit: leg ? !leg.stop.exit : false, sinceStop: leg ? event.at - leg.until : undefined });
    }
    previous = state.estimatedFloor;
  }
  return { scenario: scenario.id, condition, seed, suggestions, stats: state.stats, finalStatus: state.status,
    baselineAt: state.baseline?.at };
}

// ---------------------------------------------------------------------------------------------------------------
// Outdoor-to-indoor journey: entrance detection on GPS and steps, optional automatic hand-off with the inferred
// entrance anchor, stride calibration from the outdoor approach, then indoor guidance on the same step session.
function runJourneyScenario({ building, scenario, condition, seed, config }) {
  const { pkg, frame } = building;
  const options = scenario.options ?? building.options ?? OPTIONS;
  const gateId = scenario.entranceId ?? 'west';
  const entranceNode = pkg.entrances.find(entrance => entrance.id === gateId).node;
  const floorId = building.points.get(entranceNode).floor;
  const points = new Map(building.points);
  scenario.outdoor.forEach((p, i) => points.set(`o${i}`, { ...p, floor: floorId }));
  const outdoorIds = scenario.outdoor.map((_, i) => `o${i}`);
  const path = scenario.passOnly ? outdoorIds : [...outdoorIds, ...scenario.path];
  const truth = W.walkTruth({ points, path, condition, seed, preWalk: false, startStandMs: 3000, endStandMs: 8000 });
  const wall = t => EPOCH + t;
  const crossing = scenario.passOnly ? undefined : truth.segments.find(s => s.to === entranceNode).end;
  const steps = W.stepStream(truth, condition, seed, 500, truth.end, { baselineFrom: 500 });
  const fixes = W.gpsStream({ start: 1000, end: truth.end, at: t => W.truthAt(truth, t).point }, condition, seed, frame,
    { indoorAfter: crossing });
  const gates = doorwayGates(pkg);
  let detector = updateDetector(initialDetector(), input({ type: 'reset', key: `sim:${scenario.id}`, gates, now: wall(0) }, 'entrance'));
  calibration.clearOutdoorEvidence();
  const outdoorEvents = [
    ...steps.map(event => ({ ...event, kind: 'steps' })),
    ...fixes.map(event => ({ ...event, at: event.fix.receivedAt - EPOCH, kind: 'fix' })),
    ...Array.from({ length: Math.floor(truth.end / 1000) }, (_, i) => ({ type: 'tick', at: 1000 * (i + 1) + 250, kind: 'tick' })),
  ].sort((a, b) => a.at - b.at);
  const result = { scenario: scenario.id, condition, seed, proposals: [], crossing, stride: truth.stride };
  let commitAt, handoff, inferredStart, manualAt;
  let automaticEntry = false;
  let lastStepEvent;
  const along = id => project(truth, points.get(id)).along;
  for (const event of outdoorEvents) {
    if (handoff !== undefined && event.at > handoff) break;
    if (event.kind === 'steps') {
      lastStepEvent = event;
      calibration.recordOutdoorSteps({ total: event.total, at: wall(event.at), session: 1 });
      detector = updateDetector(detector, input({ type: 'steps', total: event.total, at: wall(event.at) }, 'entrance'));
    } else if (event.kind === 'fix') {
      calibration.recordOutdoorFix(event.fix);
      detector = updateDetector(detector, input({ type: 'fix', fix: event.fix }, 'entrance'));
    } else detector = updateDetector(detector, input({ type: 'tick', now: wall(event.at) }, 'entrance'));
    const proposal = detector.proposal;
    if (proposal && !result.proposals.some(item => item.id === proposal.id)) {
      const here = W.truthAt(truth, event.at);
      const inside = scenario.passOnly ? -Infinity : here.along - along(entranceNode);
      result.proposals.push({ id: proposal.id, at: event.at, strength: proposal.strength, basis: proposal.basis,
        truthInsideMeters: inside, falseProposal: !(inside > 0), delayMs: crossing === undefined ? undefined : event.at - crossing });
      // Experimental automatic start: the 5-second countdown, then revalidation at expiry.
      if (proposal.strength === 'auto' && commitAt === undefined) commitAt = event.at + 5000;
    }
    if (commitAt !== undefined && event.at >= commitAt && handoff === undefined) {
      const entry = revalidateEntry(detector, gateId, wall(event.at));
      result.revalidated = !!entry;
      if (entry) {
        automaticEntry = true;
        handoff = event.at + 800;
        const graph = positioningGraph(pkg, floorId, options, scenario.destination);
        inferredStart = entryAnchor({ ...entry, committedAt: wall(event.at) }, graph, entranceNode, 800 / 1000 * DETECTION_THRESHOLDS.maxSpeed);
        result.inferredAnchor = !!inferredStart;
        if (!inferredStart) {
          // entryAnchor needs the inferred offset plus its uncertainty to lie inside the first permitted arc.
          const first = graph.observable.get(entranceNode) ?? [];
          result.anchorRefused = { offsetMeters: entry.inside.along, gpsAccuracy: entry.inside.accuracy, across: entry.inside.across,
            stepsSinceReading: entry.stepsSinceReading, firstArcMeters: first.map(arc => +arc.meters.toFixed(2)) };
        }
        if (inferredStart) {
          const truthOffset = W.truthAt(truth, handoff).along - along(entranceNode);
          result.anchorOffsetError = (inferredStart.offsetMeters ?? 0) - truthOffset;
          result.anchorUncertainty = inferredStart.uncertaintyMeters;
          result.anchorCovered = Math.abs(result.anchorOffsetError) <= inferredStart.uncertaintyMeters;
        }
      } else commitAt = undefined;
    }
    // Without an automatic start the person, still walking, confirms entry manually (12-15 s after walking in).
    if (crossing !== undefined && handoff === undefined && manualAt === undefined) manualAt = crossing + 12000 + (seed % 4) * 1000;
    if (manualAt !== undefined && handoff === undefined && event.at >= manualAt) handoff = event.at + 800;
  }
  if (scenario.passOnly) return { ...result, falseProposals: result.proposals.length };
  result.automaticEntry = automaticEntry;
  result.handoffDelayMs = handoff - crossing;
  const outdoor = calibration.approachCalibration(pkg.nodes.find(node => node.id === entranceNode), wall(handoff), POSITIONING.stepMeters);
  result.calibration = outdoor.stride.status === 'calibrated'
    ? { status: 'calibrated', stride: outdoor.stride.strideMeters, error: outdoor.stride.strideMeters - truth.stride,
      modelError: outdoor.stride.errorMeters } : { status: outdoor.stride.status, reason: outdoor.stride.reason };
  result.course = outdoor.course.status;
  const prior = outdoor.course.status === 'available'
    ? { bearing: outdoor.course.bearing, errorDegrees: outdoor.course.errorDegrees, source: 'outdoor-course' } : undefined;
  // The indoor positioning listener joins the outdoor step session within the hand-off grace period.
  const joined = lastStepEvent ? { total: lastStepEvent.total, at: lastStepEvent.at } : undefined;
  const indoorScenario = { ...scenario, id: scenario.id };
  const trip = scenario.exitPath ? elevatorTrip({ scenario, points, truth, condition, seed, handoff, steps }) : undefined;
  const indoor = guidanceRun({ pkg, outdoor: building.outdoor, options, points, frame, scenario: indoorScenario, truth, condition, seed,
    origin: { kind: 'entrance', buildingId: pkg.buildingId, entranceIds: [gateId] }, startAt: handoff,
    steps: trip ? [...steps, ...trip.steps] : steps, joined, trip, until: trip ? trip.exitAt + trip.truth.end : undefined,
    inferredStart, inferredOrigin: automaticEntry, prior: automaticEntry ? undefined : prior, config,
    stepMeters: result.calibration.status === 'calibrated' ? result.calibration.stride : POSITIONING.stepMeters });
  return { ...result, indoor };
}

function elevatorTrip({ scenario, points, truth, condition, seed, handoff, steps }) {
  const profile = scenario.pressureProfile;
  const startFloor = points.get(scenario.path[0]).floor;
  const exitFloor = points.get(scenario.exitPath[0]).floor;
  const pressureFor = id => profile.floors.find(floor => floor.floorId === id).relativePressureHpa;
  const height = (pressureFor(exitFloor) - pressureFor(startFloor)) / W.HPA_PER_METER;
  const boardAt = truth.walkEnd + 2000, stopAt = boardAt + 14000, exitAt = stopAt + 10000;
  const upper = W.walkTruth({ points, path: scenario.exitPath, condition, seed: seed + 1, preWalk: false, floor: exitFloor });
  const end = exitAt + upper.end;
  const baseline = steps.at(-1)?.total ?? 0;
  const elevation = at => height * Math.min(1, Math.max(0, (at - boardAt) / (stopAt - boardAt)));
  const pressure = [
    { type: 'anchor', at: handoff, floorId: startFloor },
    { type: 'context', at: boardAt, context: 'elevator' },
    ...W.pressureStream(elevation, condition, seed, handoff + 100, end),
    { type: 'anchor', at: exitAt + 1, floorId: exitFloor },
  ].map(sample => ({ type: 'pressure-input', at: sample.at, sample }));
  return { profile, boardAt, exitAt, truth: upper,
    steps: W.stepStream(upper, condition, seed + 1, 50, upper.end)
      .map(event => ({ ...event, at: event.at + exitAt, total: baseline + event.total })),
    events: [...pressure, { type: 'confirm-through', at: boardAt, through: 'board' },
      { type: 'confirm-through', at: exitAt, through: 'floor' },
      { type: 'confirm-through', at: exitAt + upper.walkEnd + 2000, through: 'arrive' }] };
}

module.exports = { guidanceRun, runGuidanceScenario, runFloorScenario, runJourneyScenario, project, EPOCH, OPTIONS };
// Exposed for the isolation test.
module.exports.freezeTruth = freezeTruth;
