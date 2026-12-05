// Compares an exported field trace (mapqp-automatic-journey-1) with a replay of the same recorded sensor callbacks
// under the current estimator and sensor lifecycle policy. Reads local files only and writes nothing.
//
// "before" is what the recorded app computed. "after" replays the recorded motion, step and pressure callbacks:
// - routine instruction confirmations no longer re-anchor or pause; confirmed floor changes still re-anchor;
// - a stop for a floor change becomes a suspension: the current app keeps its sensor session through the ride;
// - "actual": each recorded step-session start is kept as a counter restart, because the device delivered those
//   counts. The current app would not have restarted there, so this variant is pessimistic;
// - "continuous" (hypothetical): counts of sessions the current app would not have started are appended to the
//   previous cumulative count. Their first count may repeat a few steps already counted, so it needs a device test;
// - "handoffJoined" (hypothetical): the first indoor subscription joins the outdoor step session, as the shared step
//   session now does. Its baseline is the last outdoor callback; the recorded indoor counts are added to it. Which
//   steps the recorded startup batch contained is unknown, so this is an approximation;
// - "calibrated" variants replay with the stride from the outdoor approach in the same trace, when sufficient;
// - no sample is ever invented for an interval without recorded readings.
// Steps "admitted" passed timing and motion checks; "placed" were also matched to the map. They are separate metrics.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { loadIndoor } = require('./load-indoor-modules.cjs');

const ROUTINE_RESTART_MS = 250;
const latchReasons = (state) => state.needsAnchor ? state.reason ?? state.status : undefined;

function sessionsOf(events) {
  const starts = events.filter(e => e.channel === 'motion-session' && e.data.source === 'indoor' && e.data.phase === 'started');
  const stops = events.filter(e => e.channel === 'motion-session' && e.data.source === 'indoor' && e.data.phase === 'stopped');
  return { starts, stops };
}

// A stop followed promptly by a start on the same floor came from a routine confirmation in the old lifecycle.
function routineRestarts(events) {
  const confirms = events.filter(e => e.channel === 'progress-outcome' && e.data.source === 'manual');
  const { starts, stops } = sessionsOf(events);
  return stops.filter(stop => {
    const confirm = confirms.find(c => Math.abs(c.at - stop.at) <= ROUTINE_RESTART_MS);
    const restart = starts.find(s => s.at >= stop.at && s.at - stop.at <= ROUTINE_RESTART_MS);
    return confirm && confirm.data.instructionKind !== 'floor' && restart &&
      JSON.parse(restart.data.key)[0] === JSON.parse(stop.data.key)[0];
  }).map(stop => stop.at);
}

function summarizeRecorded(events, config) {
  const position = events.filter(e => e.channel === 'position');
  const totals = new Map();
  const out = { stepCallbacks: 0, nonzeroBatches: 0, admittedBatches: 0, observedSteps: 0, admittedSteps: 0, modeledTravel: 0,
    latches: {}, anchors: 0, ambiguousAnchors: 0, ambiguousBatches: 0, estimatedAfterBatch: 0, automationEligible: 0,
    headingDiscontinuityLatches: 0 };
  let previous;
  for (const { data } of position) {
    const { event, key, status, reason } = data;
    if (event.type === 'anchor') {
      out.anchors++; totals.set(key, 0);
      if (status === 'ambiguous') out.ambiguousAnchors++;
    }
    if (event.type === 'steps') {
      out.stepCallbacks++;
      const steps = event.total - (totals.get(key) ?? 0);
      totals.set(key, event.total);
      if (steps > 0) {
        out.nonzeroBatches++; out.observedSteps += steps;
        const frame = data.uncertaintyFrame;
        if (frame && 'stepDistance' in frame) { out.admittedBatches++; out.admittedSteps += steps; out.modeledTravel += steps * config.stepMeters; }
        if (status === 'ambiguous') out.ambiguousBatches++;
        if (status === 'estimated') out.estimatedAfterBatch++;
        if (status === 'estimated' && data.candidates?.length === 1 && data.uncertainty <= config.automationUncertainty) out.automationEligible++;
      }
    }
    if (previous && previous.status !== status && ['uncertain', 'movement-unresolved', 'paused', 'unavailable'].includes(status)) {
      out.latches[reason] = (out.latches[reason] ?? 0) + 1;
      if (reason === 'heading disagrees with rotation sensor') out.headingDiscontinuityLatches++;
    }
    previous = data;
  }
  return out;
}

function replayPosition(events, pkg, { continuous = false, joinHandoff = false, stepMeters } = {}) {
  const { positioningGraph, updatePosition, initialPosition, POSITIONING } = loadIndoor('indoor-positioning');
  const { AUTOMATION } = loadIndoor('indoor-automation');
  const routine = new Set(routineRestarts(events));
  const floorChanges = events.filter(e => e.channel === 'progress-outcome' && e.data.instructionKind === 'floor').map(e => e.at);
  // Confirmations after which the recorded app stopped for a floor change (the next instruction changes floors).
  const boardings = events.filter(e => e.channel === 'progress-outcome' && e.data.instructionKind === 'board').map(e => e.at);
  const { starts } = sessionsOf(events);
  const graphs = new Map();
  let state = initialPosition(), floor, policy, destinationRoom;
  const config = { ...POSITIONING, ...(stepMeters ? { stepMeters } : {}) };
  const entrySteps = events.filter(e => e.channel === 'entry' && e.data.event?.type === 'steps');
  const out = { stepMeters: config.stepMeters, stepCallbacks: 0, nonzeroBatches: 0, admittedBatches: 0, observedSteps: 0,
    admittedSteps: 0, placedSteps: 0, placedBatches: 0, unattributedSteps: 0, joinedHandoff: undefined, matchFailures: {},
    // Every observed step in exactly one category, summed across anchors (each anchor starts a new accounting epoch).
    stepAccount: { observed: 0, admitted: 0, placed: 0, unattributed: 0, latched: 0, beforeAnchor: 0 },
    statusSeconds: {}, segments: [],
    modeledTravel: 0, rejections: {}, latches: {}, anchors: 0, ambiguousAnchors: 0, ambiguousBatches: 0, estimatedAfterBatch: 0,
    withheldAfterBatch: 0, automationEligible: 0, attitudeJumps: 0, headingDiscontinuityLatches: 0, droppedRoutineAnchors: 0,
    retainedCounterRestarts: 0, splicedRestarts: 0, possiblyRepeatedSteps: 0, suspensions: 0, maxUncertainty: 0,
    finalStatus: undefined, timeline: [] };
  const round = value => +value.toFixed(2);
  const parts = current => Object.fromEntries(Object.entries(current.uncertainty).map(([k, v]) => [k, round(v)]));
  const accounting = current => Object.fromEntries(Object.entries(current.along).map(([k, v]) => [k, round(v)]));
  let statusSince;
  const segment = (at, reason) => {
    if (!state.anchor) return;
    out.segments.push({ floor, until: at, reason, status: state.status, uncertainty: round(state.uncertaintyMeters),
      parts: parts(state), along: accounting(state), steps: { ...state.steps }, traveled: round(state.traveled) });
  };
  const timeIn = at => {
    if (statusSince && state.anchor) out.statusSeconds[state.status] = round((out.statusSeconds[state.status] ?? 0) + (at - statusSince) / 1000);
    statusSince = at;
  };
  let offset = 0, spliced = false;
  const merge = (target, source) => { for (const [k, v] of Object.entries(source)) target[k] = (target[k] ?? 0) + v; };
  let sessionRejections = {}, sessionJumps = 0;
  const flush = () => { merge(out.rejections, sessionRejections); out.attitudeJumps += sessionJumps; sessionRejections = {}; sessionJumps = 0; };
  const put = (graph, event) => {
    timeIn(event.at);
    const previous = state;
    state = updatePosition(graph, previous, event, config);
    if (event.type !== 'anchor') for (const key of Object.keys(out.stepAccount)) out.stepAccount[key] += state.steps[key] - previous.steps[key];
    if (state.attitudeJumps > previous.attitudeJumps) sessionJumps++;
    if (event.type === 'steps') {
      out.stepCallbacks++;
      const steps = state.steps.observed - previous.steps.observed;
      if (steps > 0 && !previous.needsAnchor) {
        out.nonzeroBatches++;
        if (state.steps.admitted > previous.steps.admitted) { out.admittedBatches++; out.admittedSteps += state.steps.admitted - previous.steps.admitted; }
        if (state.steps.placed > previous.steps.placed) {
          out.placedBatches++; out.placedSteps += state.steps.placed - previous.steps.placed;
          out.modeledTravel += state.traveled - previous.traveled;
        }
        if (state.steps.unattributed > previous.steps.unattributed) {
          out.unattributedSteps += state.steps.unattributed - previous.steps.unattributed;
          const reason = state.lastRejection?.reason ?? 'unknown';
          sessionRejections[reason] = (sessionRejections[reason] ?? 0) + 1;
        }
        if (['ambiguous', 'withheld', 'movement-unresolved', 'uncertain'].includes(state.status)) {
          const key = `${state.status}: ${state.reason ?? ''}`;
          out.matchFailures[key] = (out.matchFailures[key] ?? 0) + 1;
        }
        if (state.status === 'ambiguous') out.ambiguousBatches++;
        if (state.status === 'estimated') out.estimatedAfterBatch++;
        if (state.status === 'withheld') out.withheldAfterBatch++;
        if (state.status === 'estimated' && state.candidates.length === 1 && state.uncertaintyMeters <= AUTOMATION.maxUncertaintyMeters) {
          out.automationEligible++;
        }
      }
      if (steps > 0) out.observedSteps += steps;
      out.timeline.push({ at: event.at, steps, status: state.status, reason: state.reason, uncertainty: +state.uncertaintyMeters.toFixed(2),
        candidates: state.candidates.length, traveled: +state.traveled.toFixed(2), placed: state.steps.placed, parts: parts(state),
        arcs: state.candidates.map(c => `${c.arcId}@${round(c.offset)}[-${round(c.behind ?? 0)},+${round(c.ahead ?? 0)}]` +
          `${c.bridged ? 'B' : ''}${c.fit !== undefined ? ` fit ${Math.round(c.fit)}` : ''}`) });
    }
    if (!previous.needsAnchor && state.needsAnchor) {
      const reason = latchReasons(state);
      out.latches[reason] = (out.latches[reason] ?? 0) + 1;
      if (/attitude|heading disagrees/.test(reason)) out.headingDiscontinuityLatches++;
    }
    out.maxUncertainty = Math.max(out.maxUncertainty, state.uncertaintyMeters);
  };
  let nextStart = 0;
  for (const entry of events) {
    while (nextStart < starts.length && starts[nextStart].at <= entry.at) {
      if (nextStart === 0 || !graphs.size) {
        // The first session after the hand-off is a genuine new subscription in every lifecycle.
        if (graphs.size) {
          const last = joinHandoff ? entrySteps.filter(e => e.at <= starts[nextStart].at).at(-1) : undefined;
          // Hypothetical join: the recorded indoor counts are treated as continuing from the last outdoor callback.
          if (last) out.joinedHandoff = { lastOutdoorCallbackBeforeSubscriptionS: round((starts[nextStart].at - last.at) / 1000),
            outdoorCounter: last.data.event.total };
          put(graphs.get(floor), { type: 'subscribed', at: starts[nextStart].at, ...(last ? { joined: { total: 0, at: last.at } } : {}) });
        }
      } else if (continuous) {
        // Hypothetical: the session would have continued, so append its counts to the cumulative total.
        offset = state.total; spliced = true; out.splicedRestarts++;
      } else if (graphs.size) {
        // The device restarted its cumulative count here. Keep that as delivered.
        put(graphs.get(floor), { type: 'subscribed', at: starts[nextStart].at }); out.retainedCounterRestarts++;
      }
      nextStart++;
    }
    if (entry.channel !== 'position') continue;
    const { floor: eventFloor } = entry.data;
    let event = entry.data.event;
    if (event.type === 'steps' && continuous) {
      event = { ...event, total: offset + event.total };
      if (spliced && event.total > state.total) { out.possiblyRepeatedSteps += event.total - state.total; spliced = false; }
    }
    if (event.type === 'anchor') {
      policy = entry.data.policy ?? policy; destinationRoom = entry.data.destinationRoom ?? destinationRoom;
      const floorChange = floor !== undefined && eventFloor !== floor;
      const confirmedFloor = floorChanges.some(at => Math.abs(at - entry.at) <= ROUTINE_RESTART_MS);
      if (floor !== undefined && !floorChange && !confirmedFloor) { out.droppedRoutineAnchors++; continue; }
      if (!graphs.has(eventFloor)) graphs.set(eventFloor, positioningGraph(pkg, eventFloor, policy, destinationRoom));
      segment(entry.at, 'anchor');
      floor = eventFloor;
      flush();
      put(graphs.get(floor), event);
      out.anchors++;
      if (state.status === 'ambiguous') out.ambiguousAnchors++;
      continue;
    }
    if (!graphs.has(eventFloor) || eventFloor !== floor) continue;
    if (event.type === 'pause' && [...routine].some(at => Math.abs(at - entry.at) <= ROUTINE_RESTART_MS)) continue;
    if (event.type === 'pause' && boardings.some(at => Math.abs(at - entry.at) <= ROUTINE_RESTART_MS)) {
      out.suspensions++;
      put(graphs.get(floor), { type: 'suspend', at: event.at });
      continue;
    }
    put(graphs.get(floor), event);
  }
  flush();
  timeIn(events.at(-1).at);
  segment(events.at(-1).at, 'end');
  out.finalStatus = state.status;
  return out;
}

function summarizePressure(events, profile) {
  const { updateFloorDetection, initialFloorState } = loadIndoor('indoor-floor-detection');
  const pressure = events.filter(e => e.channel === 'pressure');
  const before = { anchors: 0, baselines: 0, pauses: 0, accepted: 0 };
  for (const { data } of pressure) {
    if (data.event.type === 'anchor') before.anchors++;
    if (data.event.type === 'pause') before.pauses++;
    if (data.event.type === 'pressure' && data.accepted) before.accepted++;
    if (data.snapshot?.reason === 'baseline established' && data.event.type === 'pressure') before.baselines++;
  }
  // Under the current lifecycle only a confirmed floor change re-anchors the barometer session, and a confirmation
  // neither pauses nor restarts it. Interruptions that were not caused by a confirmation still pause it.
  const confirms = events.filter(e => e.channel === 'progress-outcome' && e.data.source === 'manual');
  const confirmed = at => confirms.find(c => Math.abs(c.at - at) <= ROUTINE_RESTART_MS);
  let state = initialFloorState();
  const after = { anchors: 0, baselines: 0, pauses: 0, accepted: 0, baselinesByFloor: {}, interruptions: [], gaps: [], events: [] };
  let lastAt;
  for (const { at, data } of pressure) {
    const event = data.event;
    if (event.type === 'pause' && confirmed(at)) continue;
    if (event.type === 'anchor' && state.anchorFloor !== undefined && confirmed(at)?.data.instructionKind !== 'floor') continue;
    after.events.push({ at: +((at - events[0].at) / 1000).toFixed(2), type: event.type, floor: event.floorId,
      status: state.status });
    if (event.type === 'pressure' && lastAt !== undefined && event.at - lastAt > 3000) {
      after.gaps.push({ seconds: +((event.at - lastAt) / 1000).toFixed(2) });
    }
    if (event.type === 'pressure') lastAt = event.at;
    const prior = state;
    state = profile ? updateFloorDetection(profile, state, event) : state;
    if (event.type === 'anchor') after.anchors++;
    if (event.type === 'pause') {
      after.pauses++;
      after.interruptions.push({ baselineRetained: !!state.baseline && state.interruptedAt !== undefined, status: state.status });
    }
    if (event.type === 'pressure' && state.lastPressureAt === event.at && state.samples !== prior.samples) after.accepted++;
    if (state.stats.baselines > prior.stats.baselines) {
      after.baselines++;
      after.baselinesByFloor[state.anchorFloor] = state.baseline.pressure;
    }
  }
  const floors = Object.keys(after.baselinesByFloor);
  if (profile && floors.length >= 2) {
    const [first, last] = [floors[0], floors.at(-1)];
    const observed = 1000 * Math.log(after.baselinesByFloor[first] / after.baselinesByFloor[last]);
    const height = id => profile.floors.find(floor => floor.floorId === id)?.relativePressureHpa;
    after.baselineDifference = { from: first, to: last, observedHpa: +observed.toFixed(3),
      profileHpa: +(height(last) - height(first)).toFixed(3) };
  }
  return { before, after };
}

// Trace event times ("at") are performance.now() milliseconds: monotonic, with an arbitrary origin. GPS fix
// "timestamp" and "receivedAt" are wall-clock epoch milliseconds. field.clock pairs the two at recording start.
function timeOrigins(trace) {
  const events = trace.events;
  const clock = trace.field?.clock;
  const handoff = events.find(e => e.channel === 'handoff') ?? events.find(e => e.channel === 'handoff-outcome');
  const toMonotonic = wall => clock ? wall - clock.wallMs + clock.monotonicMs : undefined;
  const watches = events.filter(e => e.channel === 'gps-watch').map(e => ({ watchId: e.data.watchId, status: e.data.status, at: e.at }));
  const fixes = events.filter(e => e.channel === 'entry' && e.data.event?.type === 'fix');
  const lastFix = fixes.filter(e => !handoff || e.at <= handoff.at).at(-1);
  const relative = at => handoff && at !== undefined ? +((at - handoff.at) / 1000).toFixed(3) : undefined;
  const lastStop = watches.filter(w => w.status === 'stopped').at(-1);
  return {
    note: 'event at = performance.now() ms (monotonic); fix timestamp/receivedAt = wall-clock epoch ms; seconds are relative to the hand-off event',
    clock, handoffAtMs: handoff?.at, handoffWallMs: handoff && clock ? Math.round(handoff.at - clock.monotonicMs + clock.wallMs) : undefined,
    gpsWatchStops: watches.filter(w => w.status === 'stopped').map(w => ({ watchId: w.watchId, atMs: w.at, relativeS: relative(w.at) })),
    lastWatchStopRelativeS: relative(lastStop?.at),
    lastFixBeforeHandoff: lastFix && { eventRelativeS: relative(lastFix.at),
      receivedRelativeS: relative(toMonotonic(lastFix.data.event.fix.receivedAt)),
      fixTimestampRelativeS: relative(toMonotonic(lastFix.data.event.fix.timestamp)), accuracy: lastFix.data.event.fix.accuracy },
    fixesAfterHandoff: handoff ? fixes.filter(e => e.at > handoff.at).length : undefined,
  };
}

function outdoorCalibration(trace, pkg) {
  const { calibrateStride, approachCourse } = loadIndoor('outdoor-calibration');
  const { POSITIONING } = loadIndoor('indoor-positioning');
  const entry = trace.events.filter(e => e.channel === 'entry');
  const fixes = entry.filter(e => e.data.event?.type === 'fix').map(e => e.data.event.fix);
  // Entry step callbacks carry wall-clock times; a decreasing total marks a new native session.
  let session = 1, previous = -1;
  const steps = entry.filter(e => e.data.event?.type === 'steps').map(e => {
    if (e.data.event.total < previous) session++;
    previous = e.data.event.total;
    return { total: e.data.event.total, at: e.data.event.at, session };
  });
  const stride = calibrateStride(fixes, steps);
  const origins = timeOrigins(trace);
  const handoff = trace.events.find(e => e.channel === 'handoff');
  const entranceId = trace.events.find(e => e.channel === 'handoff-outcome' && e.data.entrance)?.data.entrance;
  const entrance = pkg.entrances?.find(item => item.id === entranceId) ?? pkg.entrances?.[0];
  const node = entrance && pkg.nodes.find(item => item.id === entrance.node);
  const point = node && { lat: node.lat, lng: node.lng };
  const course = point && origins.handoffWallMs ? approachCourse(fixes, steps, point, origins.handoffWallMs,
    stride.status === 'calibrated' ? stride.strideMeters : POSITIONING.stepMeters) : { status: 'unavailable', reason: 'no entrance or clock' };
  const round = v => +v.toFixed(3);
  return { fixes: fixes.length, stepCallbacks: steps.length, stride: { ...stride,
    ...(stride.strideMeters ? { strideMeters: round(stride.strideMeters), errorMeters: round(stride.errorMeters) } : {}),
    segments: stride.segments.map(seg => ({ seconds: round((seg.endAt - seg.startAt) / 1000), meters: round(seg.meters), steps: seg.steps,
      stride: round(seg.stride), errorMeters: round(seg.errorMeters), accuracy: seg.accuracy, straightness: round(seg.straightness) })) },
    course, entrance: entrance?.id };
}

function compareSensorContinuity(trace, pkg, profile) {
  if (trace.format !== 'mapqp-automatic-journey-1') throw Error('Expected an exported automatic-journey trace.');
  const { POSITIONING } = loadIndoor('indoor-positioning');
  const { AUTOMATION } = loadIndoor('indoor-automation');
  const events = trace.events;
  const { starts } = sessionsOf(events);
  const decisions = events.filter(e => e.channel === 'decision');
  const confirms = events.filter(e => e.channel === 'progress-outcome');
  const routine = routineRestarts(events);
  const calibration = outdoorCalibration(trace, pkg);
  return {
    lifecycle: {
      before: { indoorMotionSessions: starts.length, routineRestarts: routine.length },
      after: { indoorMotionSessions: starts.length - routine.length, routineRestarts: 0 },
    },
    position: {
      before: summarizeRecorded(events, { stepMeters: POSITIONING.stepMeters, automationUncertainty: AUTOMATION.maxUncertaintyMeters }),
      after: replayPosition(events, pkg),
      continuousHypothesis: replayPosition(events, pkg, { continuous: true }),
      handoffJoined: replayPosition(events, pkg, { joinHandoff: true }),
      handoffJoinedContinuous: replayPosition(events, pkg, { joinHandoff: true, continuous: true }),
      ...(calibration.stride.status === 'calibrated' ? {
        calibratedHandoffJoined: replayPosition(events, pkg, { joinHandoff: true, stepMeters: calibration.stride.strideMeters }),
        calibratedHandoffJoinedContinuous: replayPosition(events, pkg, { joinHandoff: true, continuous: true,
          stepMeters: calibration.stride.strideMeters }),
      } : {}),
    },
    timeOrigins: timeOrigins(trace),
    outdoorCalibration: calibration,
    pressure: summarizePressure(events, profile),
    manual: {
      confirmations: confirms.filter(e => e.data.source === 'manual').length,
      automaticCommits: confirms.filter(e => e.data.source !== 'manual').length,
      recordedAutomaticActions: decisions.filter(e => e.data.action).length,
    },
  };
}

if (require.main === module) {
  const [tracePath, packagePath, profilePath] = process.argv.slice(2);
  if (!tracePath || !packagePath) {
    throw Error('Usage: node scripts/compare-indoor-sensor-continuity.cjs <trace.json> <package.json> [pressure-profile.json]');
  }
  const bytes = fs.readFileSync(tracePath);
  const read = filename => JSON.parse(fs.readFileSync(filename, 'utf8'));
  const result = compareSensorContinuity(JSON.parse(bytes), require('./load-indoor-modules.cjs').loadIndoor('package-format').decodeIndoorPackage(read(packagePath)), profilePath ? read(profilePath) : undefined);
  const { before, ...variants } = result.position;
  const position = { before };
  for (const [name, value] of Object.entries(variants)) { const { timeline, ...rest } = value; position[name] = rest; }
  console.log(JSON.stringify({ sha256: crypto.createHash('sha256').update(bytes).digest('hex'), ...result, position }, null, 2));
  if (process.env.TIMELINE) {
    for (const [name, value] of Object.entries(variants)) {
      if (process.env.TIMELINE !== '1' && process.env.TIMELINE !== name) continue;
      console.log(`${name} timeline`);
      for (const row of value.timeline) console.log(JSON.stringify(row));
    }
  }
}

module.exports = { compareSensorContinuity, routineRestarts };
