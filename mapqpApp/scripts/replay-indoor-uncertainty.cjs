// Replay an ideal straight corridor. Extra turns, unknown anchors and ambiguous movement can only shorten the budget.
const { loadIndoor } = require('./load-indoor-modules.cjs');
const { POSITIONING, positioningGraph, initialPosition, updatePosition, positionUncertaintyFrame } = loadIndoor('indoor-positioning');
const { AUTOMATION, coordinateAutomation, initialAutomation } = loadIndoor('indoor-automation');
const { fromLocal } = loadIndoor('plan-alignment');

function replayUncertainty() {
  const frame = { lat0: 42, lng0: -71 };
  const graph = positioningGraph({
    revision: 'synthetic', mapping: { status: 'preliminary' },
    nodes: [0, 100].map((x, i) => ({ id: String(i), floor: '1', access: 'public', ...fromLocal(frame, { x, y: 0 }) })),
    edges: [{ from: '0', to: '1', kind: 'walk', access: 'public', accessibility: 'accessible' }],
  }, '1', { mode: 'avoid-stairs', allowUnverified: false });
  let position = updatePosition(graph, initialPosition(), { type: 'anchor', at: 0, anchor: { nodeId: '0' } });
  const initial = position.uncertaintyMeters;
  let coordinator = initialAutomation('straight');
  let lastWithinLimit = { steps: 0, distance: 0, uncertainty: initial };
  let reroute = false;
  const accounting = [];
  for (let step = 1; step <= 20; step++) {
    const at = step * 600;
    for (const time of [at - 450, at - 200, at - 20]) {
      position = updatePosition(graph, position, { type: 'motion', at: time, sensorAt: time,
        yaw: 0, pitch: 0, roll: 0, orientation: 0, acceleration: .8, rotationRate: 0 });
    }
    const prior = position, event = { type: 'steps', at, total: step };
    position = updatePosition(graph, position, event);
    accounting.push(positionUncertaintyFrame(graph, prior, position, event));
    if (position.uncertaintyMeters <= AUTOMATION.maxUncertaintyMeters) {
      lastWithinLimit = { steps: step, distance: position.traveled, uncertainty: position.uncertaintyMeters };
    }
    const result = coordinateAutomation(coordinator, { scope: 'straight', now: at, instruction: 0, boundary: 1,
      kind: 'horizontal', legs: [], eligible: true, observation: { at, uncertainty: position.uncertaintyMeters,
        traveled: position.traveled, onRoute: false, spans: position.candidates[0]?.spans ?? [] } });
    coordinator = result.state;
    reroute ||= result.action?.kind === 'reroute';
  }
  return { initial, defaultStepMeters: POSITIONING.stepMeters, lastWithinLimit,
    earliestOffRouteDistanceRequired: AUTOMATION.rerouteMeters + initial,
    arrivalEligibleAtAnchor: initial <= AUTOMATION.arrivalEnvelopeMeters, reroute, firstAcceptedStep: accounting[0] };
}

if (require.main === module) console.log(JSON.stringify(replayUncertainty(), null, 2));
module.exports = { replayUncertainty };
