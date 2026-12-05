// Local-only analysis. Ground truth is read after replay and is never passed to a detector.
const fs = require('node:fs');
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { replay } = require('./replay-indoor-automation.cjs');
const { distanceMeters, toLocal } = loadIndoor('plan-alignment');

const seconds = ms => Number.isFinite(ms) ? `${(ms / 1000).toFixed(2)} s` : 'unavailable';
const meters = value => Number.isFinite(value) ? `${value.toFixed(2)} m` : 'unavailable';
const near = (list, t, window) => list.reduce((best, item) =>
  Math.abs(item.at - t) <= window && (!best || Math.abs(item.at - t) < Math.abs(best.at - t)) ? item : best, undefined);
const elapsed = (event, mark) => seconds(event && mark ? event.at - mark.at : NaN);
const isPoint = point => point && Number.isFinite(point.lat) && Number.isFinite(point.lng);
const countBy = (items, key) => Object.fromEntries([...items.reduce((map, item) => {
  const name = key(item) ?? 'unspecified';
  return map.set(name, (map.get(name) ?? 0) + 1);
}, new Map())].sort((a, b) => b[1] - a[1]));

function analyze(trace, { pkg, truth = {} } = {}) {
  const replayed = replay(trace);
  const field = trace.field ?? {};
  const labels = new Map((field.scenario?.checkpoints ?? []).map(checkpoint => [checkpoint.id, checkpoint]));
  const marks = (field.annotations ?? []).filter(mark => mark.kind === 'checkpoint')
    .map(mark => ({ ...mark, station: labels.get(mark.checkpoint) ?? {} }));
  const events = channel => trace.events.filter(event => event.channel === channel);
  const decisions = events('decision'), positions = events('position'), pressure = events('pressure');
  const entry = events('entry'), requests = events('handoff-outcome'), progress = events('progress-outcome');
  const reroutes = events('reroute-outcome'), speech = events('speech-lifecycle');
  const crossing = marks.find(mark => mark.station.event === 'entrance-cross');
  const passing = marks.find(mark => mark.station.event === 'entrance-pass');
  const destination = marks.find(mark => mark.station.event === 'destination');
  const deviation = marks.find(mark => mark.station.event === 'deviation');
  const selectedEntrance = pkg?.entrances.find(entrance => entrance.node === crossing?.station.node)?.id;
  const offer = entry.find(event => event.data.state?.action?.startsWith('prompt:'));
  const automaticEntry = requests.find(event => event.data.phase === 'committed' && event.data.source === 'automatic');
  const arrival = progress.find(event => event.data.arrived);
  const knownInterventions = (field.annotations ?? []).filter(mark => mark.kind === 'manual');
  const observedManual = progress.filter(event => event.data.source === 'manual');
  const sampleAcceptance = countBy(pressure.filter(event => event.data.event.type === 'pressure'),
    event => event.data.accepted === true ? 'accepted' : event.data.accepted === false ? 'rejected' : 'unknown');
  const lastSnapshotAt = new Map();
  const floorProposals = pressure.filter(event => {
    const floor = event.data.snapshot.estimatedFloor;
    const prior = lastSnapshotAt.get(event.data.key);
    lastSnapshotAt.set(event.data.key, floor);
    return floor && prior !== floor;
  });
  const acoustics = speech.filter(event => event.data.event === 'playback-start');
  const dispatches = speech.filter(event => event.data.event === 'dispatch');
  const rows = [];
  const line = (label, value) => rows.push(`${label}: ${value}`);
  line('Scenario', field.scenario?.label ?? 'Unspecified');
  line('Run', `${field.category ?? '?'} / ${field.carry ?? '?'} / ${field.run ?? '?'}${field.truncated ? ' (truncated)' : ''}`);
  line('Session', `${field.device?.model ?? field.device?.platform ?? '?'} ${field.device?.version ?? ''}, Expo Go ${field.device?.expo ?? '?'}`);
  line('Revisions', [...new Set([trace.algorithm, ...trace.events.map(event => event.data?.revision)].filter(Boolean))].join(', '));
  line('Replay', `${replayed.decisions} decisions; proposals ${JSON.stringify(replayed.actions)}`);
  line('GPS fixes', JSON.stringify(countBy(entry.filter(event => event.data.event.type === 'fix'),
    event => event.data.state?.reading?.accepted ? 'accepted' : event.data.state?.reading?.reason ?? 'rejected')));
  line('GPS watch lifecycle', JSON.stringify(countBy(events('gps-watch'), event => event.data.status)));
  line('Entrance', passing ? (automaticEntry ? 'false automatic handoff on pass' : offer ? 'prompt on pass; no automatic handoff' : 'no prompt on pass') :
    crossing ? (offer ? `prompt ${elapsed(offer, crossing)} after crossing` : 'no prompt recorded at marked crossing') : 'no marked crossing or pass');
  if (offer && selectedEntrance) {
    line('Entrance proposal identity', offer.data.state.proposal?.entranceId === selectedEntrance ? 'matches marked entrance' : 'different entrance');
  }
  line('Automatic handoff', automaticEntry ? elapsed(automaticEntry, crossing) : 'no commit observed');
  line('Handoff outcomes', JSON.stringify(countBy(requests, event => event.data.phase)));

  let covered = 0, scorable = 0, within = 0;
  for (const mark of marks) {
    const station = mark.station, measured = truth[mark.checkpoint] ?? station.truth;
    const mapped = pkg?.revision && positions.some(event => event.data.revision === pkg.revision)
      ? pkg.nodes.find(node => node.id === station.node) : undefined;
    const sample = positions.filter(event => event.data.published && event.at <= mark.at && mark.at - event.at <= 2000).at(-1) ??
      near(positions.filter(event => event.data.published === undefined && event.data.event.type === 'steps'), mark.at, 2000);
    const valid = sample && sample.data.status === 'estimated' && isPoint(sample.data.estimate) &&
      (sample.data.lastMoveAt === undefined || mark.at - sample.data.lastMoveAt <= 2000);
    const reference = isPoint(measured) && measured.source ? measured : mapped;
    if (reference) scorable++;
    if (reference && valid && sample.data.floor === (measured?.floor ?? station.floor ?? mapped?.floor)) {
      covered++;
      const error = distanceMeters(reference, sample.data.estimate);
      const modeled = sample.data.uncertainty;
      if (reference === measured && error <= modeled) within++;
      const bearing = reference === measured && Number.isFinite(measured.bearing) ? measured.bearing * Math.PI / 180 : undefined;
      const delta = bearing === undefined ? undefined : toLocal({ lat0: reference.lat, lng0: reference.lng }, sample.data.estimate);
      const along = delta && delta.x * Math.sin(bearing) + delta.y * Math.cos(bearing);
      line(`Position ${station.label}`, `${reference === measured ? 'measured' : 'plan-relative'} error ${meters(error)}, modeled ${meters(modeled)}, sample Δ ${elapsed(sample, mark)}${delta ? `, signed along-hall error ${meters(along)}` : ''}`);
    } else if (reference) line(`Position ${station.label}`, valid ? `estimate on different floor (${sample.data.floor})` : 'no nearby valid position sample');
  }
  const measuredCount = marks.filter(mark => {
    const reference = truth[mark.checkpoint] ?? mark.station.truth;
    return isPoint(reference) && reference.source;
  }).length;
  line('Position coverage at usable references', `${covered}/${scorable}; within model at independent measured checkpoints ${within}/${measuredCount} (includes withheld estimates in denominator)`);
  const frames = positions.filter(event => event.data.uncertaintyFrame);
  const sums = {};
  for (const { data: { uncertaintyFrame: frame } } of frames) {
    // Older traces: stepDistance and unattributed. Current traces: separate along-path, pending, heading, turning
    // and ambiguity parts, with stride, unobserved, released and narrowed along-path accounting.
    for (const key of ['stepDistance', 'unattributed', 'along', 'pending', 'heading', 'turning', 'ambiguity', 'stride', 'unobserved',
      'released', 'narrowed']) if (typeof frame[key] === 'number') sums[key] = (sums[key] ?? 0) + frame[key];
  }
  line('Position uncertainty increments across sessions', Object.entries(sums).map(([key, value]) => `${key} ${meters(value)}`).join(', ') || 'none');
  const stepAccounting = positions.filter(event => event.data.stepAccounting).at(-1)?.data.stepAccounting;
  if (stepAccounting) line('Last step accounting', `observed ${stepAccounting.observed}, admitted ${stepAccounting.admitted}, placed ${stepAccounting.placed ?? 'not recorded'}, not placed ${stepAccounting.unattributed}`);
  const calibration = events('outdoor-calibration').at(-1)?.data;
  if (calibration) line('Outdoor calibration', `stride ${calibration.stride.status}${calibration.stride.strideMeters ? ` ${calibration.stride.strideMeters.toFixed(3)} ± ${calibration.stride.errorMeters.toFixed(3)} m` : ` (${calibration.stride.reason})`}; approach course ${calibration.course.status}${calibration.course.reason ? ` (${calibration.course.reason})` : ''}`);
  const indoorGps = events('indoor-gps');
  if (indoorGps.length || events('indoor-gps-session').length) {
    const accuracies = indoorGps.map(event => event.data.reading.accuracy).filter(Number.isFinite).sort((a, b) => a - b);
    line('Indoor GPS (research only)', `${indoorGps.length} readings, ${indoorGps.filter(event => event.data.classification.usable).length} fresh; flags ${JSON.stringify(countBy(indoorGps.flatMap(event => event.data.classification.flags.map(flag => ({ flag }))), item => item.flag))}; median accuracy ${accuracies.length ? meters(accuracies[Math.floor(accuracies.length / 2)]) : 'n/a'}; sessions ${JSON.stringify(countBy(events('indoor-gps-session'), event => event.data.phase))}`);
  }
  line('Pressure sample acceptance', JSON.stringify(sampleAcceptance));
  line('Floor candidates issued', JSON.stringify(countBy(floorProposals, event => event.data.snapshot.estimatedFloor)));
  const stops = marks.filter(mark => mark.station.event === 'car-stop' || mark.station.event === 'stay-in-car');
  for (const [index, stop] of stops.entries()) {
    const nextStop = stops[index + 1]?.at ?? Infinity;
    const candidate = floorProposals.find(event => event.at >= stop.at && event.at < Math.min(nextStop, stop.at + 30000));
    const exit = marks.find(mark => mark.station.event === 'exit' && mark.station.floor === stop.station.floor && mark.at >= stop.at && mark.at < nextStop);
    line(`Floor check ${stop.station.label}`, candidate
      ? `${candidate.data.snapshot.estimatedFloor === stop.station.floor ? 'matches' : 'wrong floor'} (${candidate.data.snapshot.estimatedFloor}), stop Δ ${elapsed(candidate, stop)}, exit Δ ${elapsed(candidate, exit)}`
      : 'no new floor candidate in window');
  }
  line('Automatic progress commits', JSON.stringify(countBy(progress.filter(event => event.data.source === 'automatic'),
    event => event.data.automatic?.kind)));
  const instructionMarks = marks.filter(mark => mark.station.instructionNode);
  for (const mark of instructionMarks) {
    const act = near(progress.filter(event => event.data.source === 'automatic' && event.data.node === mark.station.instructionNode), mark.at, 10000);
    const nearby = near(progress.filter(event => event.data.source === 'automatic'), mark.at, 2000);
    const assessment = act ? act.at < mark.at - 2000 ? 'early relative to mark' :
      act.at > mark.at + 2000 ? 'late relative to mark' : 'matches marked boundary' :
      nearby ? 'no matching commit; inspect nearby different boundary' : 'no matching automatic commit';
    line(`Instruction ${mark.station.label}`, `${assessment}${act ? ` Δ ${elapsed(act, mark)}` : ''}`);
  }
  line('Progress scoring', 'Only checkpoints with an independently identified instruction boundary can score a specific advance.');
  line('Speech events', JSON.stringify(countBy(speech, event => event.data.event)));
  const cues = events('speech').filter(event => event.data.kind === 'lookahead');
  for (const mark of marks.filter(mark => mark.station.event === 'maneuver')) {
    const guide = cues.filter(event => event.at <= mark.at && mark.at - event.at <= 15000).at(-1);
    const playback = guide && acoustics.find(event => event.at >= guide.at && event.data.text === guide.data.text);
    const dispatch = guide && dispatches.find(event => event.at >= guide.at && event.data.text === guide.data.text);
    line(`Speech timing ${mark.station.label}`, guide ? `request Δ ${elapsed(guide, mark)}, dispatch Δ ${elapsed(dispatch, mark)}, playback callback Δ ${elapsed(playback, mark)} (audibility unknown)` : 'no matched lookahead request');
  }
  const firstOffRoute = decisions.find(event => event.data.input?.observation?.onRoute === false);
  const automaticRequests = reroutes.filter(event => event.data.phase === 'requested' && event.data.source === 'automatic');
  line('Off-route signal', firstOffRoute ? deviation ? elapsed(firstOffRoute, deviation) : 'outside a marked deviation trial; inspect for a false positive' : 'none logged');
  for (const request of automaticRequests) {
    const commit = reroutes.find(event => event.at >= request.at && event.data.generation === request.data.generation &&
      event.data.phase === 'committed');
    line(`Automatic reroute ${request.data.generation}`, `departure to request ${elapsed(request, deviation)}, request to commit ${elapsed(commit, request)}, origin ${JSON.stringify(request.data.location)}, policy ${JSON.stringify(commit?.data.policy ?? request.data.policy)}`);
  }
  line('Reroute outcomes', JSON.stringify(countBy(reroutes, event => `${event.data.source} ${event.data.phase}`)));
  const neighbor = marks.find(mark => mark.station.event === 'neighbor-door');
  const automaticArrival = arrival?.data.source === 'automatic';
  line('Arrival', arrival ? `${arrival.data.source}, doorway Δ ${elapsed(arrival, destination)}${automaticArrival && neighbor &&
    (!destination || arrival.at < destination.at - 2000) && Math.abs(arrival.at - neighbor.at) <= 4000 ? '; possible neighbor-door false arrival' : ''}`
    : 'no arrival commit observed');
  line('Manual intervention', `${knownInterventions.length} field marks, ${observedManual.length} manual progress commits, ${requests.filter(event => event.data.phase === 'committed' && event.data.source === 'manual').length} manual handoffs (counts may describe the same action)`);
  const handsFree = !field.truncated && crossing && automaticEntry && destination && arrival?.data.source === 'automatic' &&
    !knownInterventions.length && !observedManual.length && !reroutes.some(event => event.data.source === 'manual');
  line('Hands-free full journey', handsFree ? 'observed' : 'not established in this trace');
  line('Automation reasons', JSON.stringify(countBy(decisions.filter(event => !event.data.action), event => event.data.reason)));
  line('Position pause/unavailable reasons', JSON.stringify(countBy(positions.filter(event => event.data.reason), event => event.data.reason)));
  line('Annotated unexpected events', JSON.stringify((field.annotations ?? []).filter(mark => mark.kind === 'unexpected')
    .map(mark => ({ checkpoint: mark.checkpoint, note: mark.note }))));
  return rows.join('\n');
}

if (require.main === module) {
  const [trace, pkg, truth] = process.argv.slice(2);
  if (!trace) throw Error('Usage: node scripts/analyze-indoor-field-trace.cjs <trace.json> [local-package.json] [measured-checkpoints.json]');
  const read = file => file && JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  console.log(analyze(read(trace), { pkg: pkg ? require('./load-indoor-modules.cjs').loadIndoor('package-format').decodeIndoorPackage(read(pkg)) : undefined, truth: read(truth) }));
}
module.exports = { analyze };
