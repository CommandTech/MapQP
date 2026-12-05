#!/usr/bin/env node
// SYNTHETIC: NOT FIELD VALIDATION.
//
// Deterministic indoor navigation simulator. Runs the app's real positioning, floor detection, entrance detection,
// guidance pipeline and automation coordinator on simulated sensors across conditions and seeds, and writes a report.
//
//   node scripts/sim/run-simulation.cjs [--seeds 20] [--building synthetic|unity-hall|all] [--out <dir>] [--quick]
//
// Generic synthetic results go to sim-output/ (ignored). Unity Hall results use the private package and are written
// only under private/sim/ (ignored). Nothing here is field evidence: the truth geometry equals the mapped geometry
// unless a scenario distorts it, and every sensor model is an assumption.
const fs = require('node:fs');
const path = require('node:path');
const { LABEL, quantiles, modules } = require('./core.cjs');
const B = require('./buildings.cjs');
const W = require('./world.cjs');
const D = require('./drivers.cjs');

const APP = path.join(__dirname, '../..');
const CONDITIONS = ['ideal', 'typical', 'degraded', 'adversarial'];
const round = (value, digits = 2) => value === null || value === undefined || !Number.isFinite(value) ? value : +value.toFixed(digits);
const pct = (part, whole) => whole ? round(100 * part / whole, 1) : null;
const sum = (items, f) => items.reduce((total, item) => total + (f(item) ?? 0), 0);

// ---------------------------------------------------------------------------------------------------------------
// Aggregation.
function positioningSummary(runs) {
  const samples = runs.flatMap(run => run.samples);
  const walking = samples.filter(sample => sample.walking);
  const shown = samples.filter(sample => sample.displayed);
  const over = shown.filter(sample => !sample.covered);
  const firstOver = limit => runs.map(run => run.samples.find(sample => sample.uncertainty > limit && sample.status !== 'waiting-motion')?.along)
    .filter(Number.isFinite);
  const finalStand = runs.map(run => run.samples.filter(sample => sample.finalStand && sample.displayed));
  const latches = runs.flatMap(run => {
    const first = run.samples.findIndex(sample => !sample.latched);
    const latch = first < 0 ? undefined : run.samples.slice(first + 1).find(sample => sample.latched);
    return latch ? [(latch.at - run.samples[first].at) / 1000] : [];
  });
  return {
    runs: runs.length,
    availabilityWhileWalkingPct: pct(walking.filter(sample => sample.displayed).length, walking.length),
    multipleCandidatePct: pct(walking.filter(sample => sample.candidates > 1).length, walking.length),
    latchedRuns: latches.length,
    timeToLatchSeconds: quantiles(latches),
    errorMeters: Object.fromEntries(Object.entries(quantiles(shown.map(sample => sample.error))).map(([k, v]) => [k, round(v)])),
    shownUncertaintyMeters: Object.fromEntries(Object.entries(quantiles(shown.map(sample => sample.uncertainty))).map(([k, v]) => [k, round(v)])),
    coveragePct: pct(shown.length - over.length, shown.length),
    overconfidentSamples: over.length,
    runsWithOverconfidence: runs.filter(run => run.samples.some(sample => sample.displayed && !sample.covered)).length,
    maxExcessMeters: round(Math.max(0, ...over.map(sample => sample.error - sample.uncertainty))),
    alongWhenOver5mMedian: round(quantiles(firstOver(5)).p50),
    alongWhenOver8mMedian: round(quantiles(firstOver(8)).p50),
    arrivalEligibleRuns: finalStand.filter(items => items.some(sample => sample.uncertainty <= modules.automation.AUTOMATION.arrivalEnvelopeMeters)).length,
  };
}
function automationSummary(runs) {
  const actions = runs.flatMap(run => run.actions);
  const by = kind => actions.filter(action => action.kind === kind);
  const tally = kind => ({ total: by(kind).length, correct: by(kind).filter(a => a.correct).length, incorrect: by(kind).filter(a => !a.correct).length });
  const announcements = runs.flatMap(run => run.announcements);
  const prompts = runs.flatMap(run => run.prompts);
  return {
    advance: { ...tally('advance'), early: by('advance').filter(a => a.why === 'early').length,
      late: by('advance').filter(a => a.correct && a.lead > 2).length,
      falseAction: by('advance').filter(a => !a.correct && a.why !== 'early').length,
      leadMetersP50: round(quantiles(by('advance').filter(a => a.correct).map(a => a.lead)).p50) },
    arrive: tally('arrive'), reroute: { ...tally('reroute'), requests: sum(runs, run => run.rerouteRequests.length) },
    lookahead: { total: announcements.length, plausible: announcements.filter(a => a.plausible).length },
    deviationPrompts: { total: prompts.length, correct: prompts.filter(p => p.correct).length },
    conflicts: sum(runs, run => run.conflicts), automaticArrivals: runs.filter(run => run.actions.some(action => action.kind === 'arrive')).length,
  };
}
function stepSummary(runs) {
  const fields = ['observed', 'admitted', 'placed', 'unattributed', 'latched', 'beforeAnchor'];
  return { truthSteps: round(sum(runs, run => run.truthSteps), 0), ...Object.fromEntries(fields.map(key => [key, sum(runs, run => run.steps[key])])),
    reconciledRuns: runs.filter(run => run.reconciled).length, runs: runs.length };
}
function floorSummary(runs) {
  const suggestions = runs.flatMap(run => run.suggestions);
  const toFinal = runs.map(run => run.suggestions.find(item => item.correct && !item.stopWithoutExit)?.sinceStop).filter(Number.isFinite);
  return { runs: runs.length, suggestions: suggestions.length, wrongFloor: suggestions.filter(s => !s.correct).length,
    atStopWithoutExit: suggestions.filter(s => s.stopWithoutExit).length,
    runsWithoutSuggestion: runs.filter(run => !run.suggestions.length).length,
    runsWithMovement: runs.filter(run => run.stats.movements > 0).length,
    secondsFromStopToSuggestion: Object.fromEntries(Object.entries(quantiles(toFinal.map(v => v / 1000))).map(([k, v]) => [k, round(v, 1)])) };
}
function journeySummary(runs) {
  const proposals = runs.flatMap(run => run.proposals);
  const indoor = runs.map(run => run.indoor).filter(Boolean);
  const calibrated = runs.filter(run => run.calibration?.status === 'calibrated');
  const anchors = runs.filter(run => run.anchorOffsetError !== undefined);
  return {
    runs: runs.length,
    proposals: { auto: proposals.filter(p => p.strength === 'auto').length, suggest: proposals.filter(p => p.strength === 'suggest').length,
      falseProposals: proposals.filter(p => p.falseProposal).length, runsWithoutProposal: runs.filter(run => !run.proposals.length).length,
      secondsAfterCrossing: Object.fromEntries(Object.entries(quantiles(proposals.filter(p => !p.falseProposal).map(p => p.delayMs / 1000)))
        .map(([k, v]) => [k, round(v, 1)])) },
    revalidated: runs.filter(run => run.revalidated).length,
    inferredAnchors: runs.filter(run => run.inferredAnchor).length,
    anchorRefused: runs.filter(run => run.anchorRefused).length,
    anchorCovered: anchors.filter(run => run.anchorCovered).length, anchorOffsetErrorAbsMax: round(Math.max(0, ...anchors.map(run => Math.abs(run.anchorOffsetError)))),
    strideCalibrated: calibrated.length,
    strideErrorAbs: Object.fromEntries(Object.entries(quantiles(calibrated.map(run => Math.abs(run.calibration.error)))).map(([k, v]) => [k, round(v, 3)])),
    strideErrorWithinModel: calibrated.filter(run => Math.abs(run.calibration.error) <= run.calibration.modelError).length,
    courseAvailable: runs.filter(run => run.course === 'available').length,
    handoffSecondsAfterCrossing: round(quantiles(runs.filter(run => run.handoffDelayMs !== undefined).map(run => run.handoffDelayMs / 1000)).p50, 1),
    indoor: indoor.length ? { ...positioningSummary(indoor), automation: automationSummary(indoor), steps: stepSummary(indoor) } : undefined,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Unity Hall (private): same-floor routes chosen deterministically from the package. Plan-inferred geometry is used
// as truth, so mapping errors are not represented.
function unityHall() {
  const file = path.join(APP, 'private/packages/unity-hall.json');
  if (!fs.existsSync(file)) return undefined;
  const pkg = require('../load-indoor-modules.cjs').loadIndoor('package-format').decodeIndoorPackage(JSON.parse(fs.readFileSync(file, 'utf8')));
  const outdoor = JSON.parse(fs.readFileSync(path.join(APP, 'src/data/wpi-buildings.json'), 'utf8'));
  const entranceNode = pkg.nodes.find(node => node.id === pkg.entrances[0].node);
  const frame = { lat0: entranceNode.lat, lng0: entranceNode.lng };
  const points = new Map(pkg.nodes.map(node => [node.id, { ...modules.alignment.toLocal(frame, node), floor: node.floor }]));
  const options = { mode: 'shortest-time', allowUnverified: true, elevatorWaitSeconds: 30 };
  const scenarios = [];
  const pathOf = route => { const traversals = route.legs.flatMap(leg => leg.traversals);
    return [traversals[0].from.id, ...traversals.map(t => t.to.id)]; };
  const add = (id, origin, room, startNode) => {
    const route = modules.routing.routeIndoors(pkg, { origin, destination: { kind: 'room', buildingId: pkg.buildingId, roomId: room.id }, options }, outdoor);
    if (route.status !== 'route' || route.legs.length !== 1 || route.legs[0].traversals.some(t => t.edge.kind === 'stairs' || t.edge.kind === 'elevator')) return;
    const nodes = pathOf(route);
    if (startNode && nodes[0] !== startNode) return;
    scenarios.push({ id, group: 'unity-hall', path: nodes, destination: room.id, meters: route.horizontalMeters });
  };
  // Entrances on their own floor: the nearest room at least 10 m away, a middle one and the farthest within 60 m.
  for (const entrance of pkg.entrances) {
    const node = pkg.nodes.find(item => item.id === entrance.node);
    const candidates = pkg.rooms.filter(room => room.floor === node.floor && room.doors?.length).map(room => {
      const route = modules.routing.routeIndoors(pkg, { origin: { kind: 'entrance', buildingId: pkg.buildingId, entranceIds: [entrance.id] },
        destination: { kind: 'room', buildingId: pkg.buildingId, roomId: room.id }, options }, outdoor);
      return { room, meters: route.status === 'route' ? route.horizontalMeters : Infinity };
    }).filter(item => item.meters >= 10 && item.meters <= 60).sort((a, b) => a.meters - b.meters || a.room.id.localeCompare(b.room.id));
    for (const pick of [candidates[0], candidates[Math.floor(candidates.length / 2)], candidates.at(-1)].filter(Boolean)) {
      add(`uh-${entrance.id}-to-${pick.room.number}`, { kind: 'entrance', buildingId: pkg.buildingId, entranceIds: [entrance.id] }, pick.room);
    }
  }
  const unique = [...new Map(scenarios.map(s => [s.id, s])).values()];
  const originEntrance = pkg.entrances.find(item => pkg.nodes.find(node => node.id === item.node)?.floor === 'floor-1'
    && item.id === 'entrance-floor-1');
  const room441 = pkg.rooms.find(room => room.number === '441');
  const pressureFile = path.join(APP, 'private/pressure-profiles/unity-hall.json');
  let combined;
  if (originEntrance && room441 && fs.existsSync(pressureFile)) {
    const combinedOptions = { ...options, mode: 'avoid-stairs' };
    const route = modules.routing.routeIndoors(pkg, {
      origin: { kind: 'entrance', buildingId: pkg.buildingId, entranceIds: [originEntrance.id] },
      destination: { kind: 'room', buildingId: pkg.buildingId, roomId: room441.id }, options: combinedOptions,
    }, outdoor);
    const gate = modules.entrance.doorwayGates(pkg).find(item => item.entranceId === originEntrance.id);
    if (route.status === 'route' && route.legs.length === 3 && route.legs[1].connectorKind === 'elevator' && gate?.inward) {
      const door = points.get(originEntrance.node);
      const paths = route.legs.filter(leg => leg.kind === 'floor').map(leg => pathOf({ legs: [leg] }));
      combined = { id: 'floor-1-entrance-to-441', entranceId: originEntrance.id, destination: room441.id, options: combinedOptions,
        path: paths[0], exitPath: paths[1], pressureProfile: JSON.parse(fs.readFileSync(pressureFile, 'utf8')),
        outdoor: [160, 80, 12].map(distance => ({ x: door.x - gate.inward.x * distance, y: door.y - gate.inward.y * distance })) };
    }
  }
  return { building: { pkg, points, frame, outdoor, options }, scenarios: unique, combined };
}

// ---------------------------------------------------------------------------------------------------------------
function profileFor(scale = 1) {
  return { format: 'mapqp-private-pressure-profile-1', buildingId: 'synthetic-sim-hall', mappingRevision: 'sim', profileRevision: `sim-${scale}`,
    floors: ['1', '2', '3'].map((floorId, i) => ({ floorId, relativePressureHpa: i * B.FLOOR_HEIGHT * W.HPA_PER_METER * scale })) };
}

function simulate({ seeds = 20, building = 'all', config, onlyGroups } = {}) {
  const seedList = Array.from({ length: seeds }, (_, i) => 1000 + i);
  const out = { label: LABEL, generatedBy: 'scripts/sim/run-simulation.cjs', seeds: seedList.length, conditions: CONDITIONS,
    config: config ?? 'default', positioning: {}, automation: {}, steps: {}, floors: {}, journeys: {}, unityHall: undefined };
  const want = group => !onlyGroups || onlyGroups.includes(group);
  if (building !== 'unity-hall') {
    for (const mapping of ['field-verified', 'preliminary']) {
      const hall = B.syntheticHall({ status: mapping });
      for (const scenario of B.GENERIC_SCENARIOS.filter(item => want(item.group))) for (const condition of CONDITIONS) {
        const runs = seedList.map(seed => D.runGuidanceScenario({ building: hall, scenario, condition, seed, config }));
        const key = `${scenario.id} | ${condition} | ${mapping}`;
        out.positioning[key] = positioningSummary(runs);
        out.automation[key] = automationSummary(runs);
        out.steps[key] = stepSummary(runs);
      }
    }
    // Map error: the real corridors are 6% longer than mapped (field-verified label, so the model trusts the map).
    const stretched = B.syntheticHall({ status: 'field-verified', distortion: p => ({ x: p.x / 1.06, y: p.y / 1.06 }) });
    for (const scenario of B.GENERIC_SCENARIOS.filter(item => item.group === 'straight' && want('map-error'))) for (const condition of ['ideal', 'typical']) {
      const runs = seedList.map(seed => D.runGuidanceScenario({ building: stretched, scenario, condition, seed, config }));
      out.positioning[`${scenario.id} | ${condition} | map 6% short`] = positioningSummary(runs);
    }
    if (want('floors')) {
      for (const scenario of B.FLOOR_SCENARIOS) for (const condition of CONDITIONS) {
        const profile = profileFor(condition === 'adversarial' ? .85 : 1);
        out.floors[`${scenario.id} | ${condition}`] = floorSummary(seedList.map(seed =>
          D.runFloorScenario({ scenario, condition, seed, floorHeight: B.FLOOR_HEIGHT, profile })));
      }
    }
    if (want('journey')) {
      const hall = B.syntheticHall();
      for (const scenario of B.JOURNEY_SCENARIOS) for (const condition of CONDITIONS) {
        const runs = seedList.map(seed => D.runJourneyScenario({ building: hall, scenario, condition, seed, config }));
        out.journeys[`${scenario.id} | ${condition}`] = journeySummary(runs);
        const refused = runs.find(run => run.anchorRefused);
        if (refused) out.journeys[`${scenario.id} | ${condition}`].anchorRefusedExample = refused.anchorRefused;
      }
    }
  }
  if (building !== 'synthetic') {
    const unity = unityHall();
    if (unity) {
      out.unityHall = { revision: unity.building.pkg.revision, note: 'Plan-inferred geometry used as truth; mapping errors are not represented.',
        scenarios: unity.scenarios.map(s => ({ id: s.id, meters: round(s.meters, 1) })), positioning: {}, automation: {}, steps: {}, journeys: {} };
      for (const scenario of unity.scenarios) for (const condition of CONDITIONS) {
        const runs = seedList.map(seed => D.runGuidanceScenario({ building: unity.building, scenario, condition, seed, config }));
        const key = `${scenario.id} | ${condition}`;
        out.unityHall.positioning[key] = positioningSummary(runs);
        out.unityHall.automation[key] = automationSummary(runs);
        out.unityHall.steps[key] = stepSummary(runs);
      }
      if (unity.combined) for (const condition of CONDITIONS) {
        const runs = seedList.map(seed => D.runJourneyScenario({ building: unity.building, scenario: unity.combined, condition, seed, config }));
        out.unityHall.journeys[`${unity.combined.id} | ${condition}`] = {
          ...journeySummary(runs), manualConfirmations: sum(runs, run => run.indoor.manualConfirmations),
          completed: runs.filter(run => run.indoor.arrived).length,
          elevatorMovementDetected: runs.filter(run => run.indoor.pressure.movements > 0).length,
        };
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Markdown.
function table(headers, rows) {
  const cells = row => row.map(value => String(value ?? '—').replaceAll('|', '\\|')).join(' | ');
  return [`| ${cells(headers)} |`, `|${headers.map(() => '---').join('|')}|`, ...rows.map(row => `| ${cells(row)} |`)].join('\n');
}
function positioningTable(positioning) {
  return table(['Scenario | condition | mapping', 'Runs', 'Shown while walking %', 'Error p50/p90/max (m)', 'Shown uncertainty p50 (m)',
    'Coverage %', 'Multiple candidates %', 'Latched runs (median seconds)', 'Overconfident samples (runs)', 'Max excess (m)', 'Walked when >5 m / >8 m', 'Arrival-eligible runs'],
  Object.entries(positioning).map(([key, s]) => [key, s.runs, s.availabilityWhileWalkingPct,
    `${s.errorMeters.p50 ?? '—'} / ${s.errorMeters.p90 ?? '—'} / ${s.errorMeters.max ?? '—'}`, s.shownUncertaintyMeters.p50, s.coveragePct,
    s.multipleCandidatePct, `${s.latchedRuns} (${round(s.timeToLatchSeconds.p50) ?? '—'})`,
    `${s.overconfidentSamples} (${s.runsWithOverconfidence})`, s.maxExcessMeters, `${s.alongWhenOver5mMedian ?? '—'} / ${s.alongWhenOver8mMedian ?? '—'}`,
    s.arrivalEligibleRuns]));
}
function automationTable(automation) {
  return table(['Scenario | condition | mapping', 'Advance ok/wrong', 'Early / late / false advance', 'Arrive ok/wrong', 'Reroute ok/wrong', 'Lookahead (plausible)',
    'Deviation prompts (correct)', 'Conflicts'],
  Object.entries(automation).map(([key, a]) => [key, `${a.advance.correct}/${a.advance.incorrect}`,
    `${a.advance.early} / ${a.advance.late} / ${a.advance.falseAction}`, `${a.arrive.correct}/${a.arrive.incorrect}`,
    `${a.reroute.correct}/${a.reroute.incorrect}`, `${a.lookahead.total} (${a.lookahead.plausible})`,
    `${a.deviationPrompts.total} (${a.deviationPrompts.correct})`, a.conflicts]));
}
function stepTable(steps) {
  return table(['Scenario | condition | mapping', 'Truth steps', 'Observed', 'Admitted', 'Placed', 'Unattributed', 'Latched', 'Before anchor', 'Reconciled runs'],
    Object.entries(steps).map(([key, s]) => [key, s.truthSteps, s.observed, s.admitted, s.placed, s.unattributed, s.latched, s.beforeAnchor,
      `${s.reconciledRuns}/${s.runs}`]));
}
function markdown(result, title) {
  const parts = [`# ${LABEL}`, '', `## ${title}`, '',
    `> ${LABEL}. Simulated sensors and synthetic or plan-inferred geometry. These numbers describe the algorithms under modelled`,
    '> conditions. They are not measurements of real-world accuracy and must not be reported as field results.', '',
    `Seeds per cell: ${result.seeds}. Conditions: ${result.conditions.join(', ')}. Positioning configuration: ${typeof result.config === 'string' ? result.config : JSON.stringify(result.config)}.`, '',
    'Coverage: the share of displayed estimates whose error is within the displayed modelled uncertainty. Overconfident samples are displayed estimates outside it.', ''];
  if (Object.keys(result.positioning).length) {
    parts.push('### Positioning (generic synthetic building)', '', positioningTable(result.positioning), '',
      '### Automatic actions', '', automationTable(result.automation), '', '### Step accounting', '', stepTable(result.steps), '');
  }
  if (Object.keys(result.floors).length) {
    parts.push('### Floor detection (pressure only; suggestions never confirm a floor)', '', table(['Scenario | condition', 'Runs', 'Suggestions',
      'Wrong floor', 'At a stop without exit', 'Runs without suggestion', 'Runs with movement', 'Seconds stop→suggestion p50/p90'],
    Object.entries(result.floors).map(([key, f]) => [key, f.runs, f.suggestions, f.wrongFloor, f.atStopWithoutExit, f.runsWithoutSuggestion,
      f.runsWithMovement, `${f.secondsFromStopToSuggestion.p50 ?? '—'} / ${f.secondsFromStopToSuggestion.p90 ?? '—'}`])), '');
  }
  if (Object.keys(result.journeys).length) {
    parts.push('### Outdoor-to-indoor journeys', '', table(['Scenario | condition', 'Runs', 'Auto / suggest proposals', 'False proposals',
      'Runs without proposal', 'Seconds after crossing p50', 'Revalidated', 'Inferred anchors (refused)', 'Anchor covered', 'Stride calibrated (error p50 m)',
      'Course available', 'Indoor shown while walking %', 'Indoor error p50/max (m)', 'Indoor coverage %'],
    Object.entries(result.journeys).map(([key, j]) => [key, j.runs, `${j.proposals.auto} / ${j.proposals.suggest}`, j.proposals.falseProposals,
      j.proposals.runsWithoutProposal, j.proposals.secondsAfterCrossing.p50, j.revalidated, `${j.inferredAnchors} (${j.anchorRefused})`,
      j.anchorCovered, `${j.strideCalibrated} (${j.strideErrorAbs.p50 ?? '—'})`, j.courseAvailable, j.indoor?.availabilityWhileWalkingPct,
      j.indoor ? `${j.indoor.errorMeters.p50 ?? '—'} / ${j.indoor.errorMeters.max ?? '—'}` : undefined, j.indoor?.coveragePct])), '');
  }
  if (result.unityHall) {
    parts.push(`### Unity Hall (private, revision ${result.unityHall.revision})`, '', result.unityHall.note, '',
      positioningTable(result.unityHall.positioning), '', automationTable(result.unityHall.automation), '', stepTable(result.unityHall.steps), '');
    parts.push('#### Floor 1 Entrance to Room 441', '', table(['Scenario | condition', 'Runs', 'Completed', 'Manual confirmations',
      'Elevator movement detected', 'Automatic arrivals'], Object.entries(result.unityHall.journeys).map(([key, j]) =>
      [key, j.runs, j.completed, j.manualConfirmations, j.elevatorMovementDetected, j.indoor?.automation.automaticArrivals])), '');
  }
  return parts.join('\n');
}

function write(result, outDir, name, title) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify(result, null, 1));
  fs.writeFileSync(path.join(outDir, `${name}.md`), markdown(result, title));
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const value = (flag, fallback) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : fallback; };
  const seeds = args.includes('--quick') ? 5 : Number(value('--seeds', 20));
  const building = value('--building', 'all');
  const started = Date.now();
  const result = simulate({ seeds, building });
  const generic = { ...result, unityHall: undefined };
  const genericOut = value('--out', path.join(APP, 'sim-output'));
  if (building !== 'unity-hall') write(generic, genericOut, 'synthetic-baseline', 'Baseline: generic synthetic building, current model');
  if (building !== 'unity-hall' && args.includes('--trace')) {
    const run = D.runGuidanceScenario({ building: B.syntheticHall(), scenario: B.GENERIC_SCENARIOS[1],
      condition: 'typical', seed: 1000, capture: true });
    fs.writeFileSync(path.join(genericOut, 'synthetic-observations.json'), JSON.stringify({
      label: LABEL, format: 'mapqp-sim-observations-1', scenario: run.scenario, seed: run.seed,
      observations: run.sensorObservations,
    }, null, 1));
  }
  if (result.unityHall) {
    // Unity Hall outputs stay in the ignored private directory.
    write({ ...result, positioning: {}, automation: {}, steps: {}, floors: {}, journeys: {} }, path.join(APP, 'private/sim'),
      'unity-hall-baseline', 'Baseline: Unity Hall (private), current model');
  }
  console.log(`${LABEL}: ${seeds} seeds, ${((Date.now() - started) / 1000).toFixed(1)} s`);
}

module.exports = { simulate, markdown, positioningSummary, automationSummary, stepSummary, unityHall, profileFor, CONDITIONS };
