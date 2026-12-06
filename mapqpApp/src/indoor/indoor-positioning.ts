import type { BuildingPackage, IndoorNode, LatLng } from "./building-types";
import { possibleScopes, routePolicy, type IndoorAccessScope, type IndoorRouteOptions } from "./indoor-routing";
import { distanceMeters, toLocal } from "./plan-alignment";
import { fuseIndoorLocation } from "./indoor-location-fusion";

// Provisional values. iOS Expo Go delivers cumulative step counts about every 2.6 s, so a batch is the interval
// between two step callbacks. Motion history must cover that interval; it is bounded by time and by sample count.
export const POSITIONING = {
  stepMeters: .65, stepErrorMeters: .12, headingDriftPerMeter: .06, preliminaryMapMeters: 3,
  verifiedMapAllowanceMeters: 1, maxUncertaintyMeters: 8, maxCandidates: 8, maxExpansions: 256, maxHeadingError: 45,
  angleSlack: 12, maxBatchSteps: 12, batchMs: 1800, maxBatchMs: 4000, historyMs: 6000, historySamples: 96,
  minStepMs: 170, minBatchMotionMs: 180, maxSway: 26, maxAttitudeJumps: 3, sensorGapMs: 550, staleMs: 10000,
  motionThreshold: .55, maxTiltChange: 24,
  // Path matching. A batch whose worst heading error exceeds confidentHeadingError, or whose path bridges a short
  // connection against the heading, is kept as a candidate but never shown as a single estimate.
  confidentHeadingError: 30, cornerMeters: 5, cornerPenalty: .25, cornerExcursion: 15,
  // Along-path narrowing at a junction: a distinctive, gyroscope-supported turn that matches the junction geometry.
  distinctTurn: 45, turnMatchError: 30, turnCornerMeters: 1,
  // Fastest walking cadence assumed when bounding movement that the step counter has not reported.
  walkStepMs: 400,
  // Weak direction priors (outdoor course, heading carried through a floor change) only order candidates.
  priorWeight: .25, carryAgreement: 20, carryPriorError: 30,
} as const;
export type PositioningConfig = { [K in keyof typeof POSITIONING]: number };
type Config = PositioningConfig;
type Policy = Pick<IndoorRouteOptions, "mode" | "allowUnverified">;
// A weak direction prior in map bearings. It orders candidates and never selects a direction on its own.
export type DirectionPrior = { bearing: number; errorDegrees: number; source: "outdoor-course" | "carried-heading" };
export type PositionAnchor = { nodeId: string; directionId?: string; originRoom?: string; offsetMeters?: number;
  uncertaintyMeters?: number; prior?: DirectionPrior;
  // A position along a mapped edge without an observed direction. Offset is measured from the stored edge's from node.
  edge?: { edgeIndex: number; offsetMeters: number } };
type Arc = { id: string; from: IndoorNode; to: IndoorNode; meters: number; bearing: number; rooms?: string[] };
export type PositionGraph = ReturnType<typeof positioningGraph>;
export type MotionSample = {
  type: "motion"; at: number; sensorAt: number; yaw: number; pitch: number; roll: number;
  orientation: number; acceleration: number; rotationRate: number;
  // Diagnostics only: per-axis rotation rate (deg/s, as Expo reports it) and its component about gravity.
  rate?: { alpha: number; beta: number; gamma: number }; verticalRate?: number;
};
export type PositionEvent = MotionSample |
  { type: "location"; at: number; point: LatLng; accuracyMeters: number } |
  { type: "steps"; at: number; total: number } |
  { type: "anchor"; at: number; anchor: PositionAnchor } |
  // A native step subscription. A fresh one counts from zero; `joined` continues an existing cumulative session
  // from its last delivered total, so no new startup count is involved.
  { type: "subscribed"; at: number; joined?: { total: number; at: number } } |
  // Estimation stops during a floor change while the sensor session continues; a confirmed landing re-anchors.
  { type: "suspend"; at: number } |
  { type: "pause" | "tick" | "unavailable"; at: number };
export type DirectedSpan = { arcId: string; from: number; to: number };
// Along the path, the person may be up to `behind` metres before `offset` and up to `ahead` metres beyond it.
// `ahead` includes observed steps that could not be placed. `fit` is the worst heading error of the last batch;
// `bridged` is the length of short connections crossed against the observed heading (a cut corner).
export type Candidate = { arcId: string; offset: number; scope: IndoorAccessScope; heading: number; score: number;
  spans?: DirectedSpan[]; behind?: number; ahead?: number; fit?: number; bridged?: number };
export type PositionStatus = "waiting-anchor" | "waiting-motion" | "ambiguous" | "estimated" | "withheld" |
  "paused" | "unavailable" | "movement-unresolved" | "uncertain";
export type PositionEstimate = {
  floorId: string; point: LatLng; spans: [LatLng, LatLng][]; heading?: number; headingLine?: [LatLng, LatLng];
};
// Why observed steps were not admitted as movement. Only "no-motion" loses the heading and needs a new anchor.
export type BatchRejection = "startup-batch" | "spans-anchor" | "delayed-callback" | "insufficient-motion" |
  "implausible-cadence" | "unstable-heading" | "no-walking-motion" | "no-motion";
// observed: counted by the step counter. admitted: given to the matcher. placed: admitted and matched to the graph.
// unattributed: observed but not admitted (their possible distance is held as `ahead`). latched: counted while an anchor
// is required again. beforeAnchor: counted before any anchor. Per anchor epoch,
// observed = admitted + unattributed + latched + beforeAnchor, and placed <= admitted.
export type StepAccounting = { observed: number; admitted: number; placed: number; unattributed: number; latched: number;
  beforeAnchor: number; batches: number; admittedBatches: number; placedBatches: number };
// Separate terms of the modeled uncertainty. Their sum is `uncertaintyMeters`.
// mapping: floor from preliminary mapping or a declared anchor. along: the worst candidate's along-path range.
// pending: movement possibly not yet counted. heading: lateral drift. turning: turn allowances. ambiguity: competing paths.
export type UncertaintyParts = { mapping: number; along: number; pending: number; heading: number; turning: number; ambiguity: number };
// Cumulative changes to the along-path range since the anchor (accounting only).
export type AlongAccounting = { stride: number; unobserved: number; released: number; narrowed: number;
  narrowings: number; refusedNarrowings: number };
// Heading carried through a floor change. Diagnostic and weak prior only.
export type VerticalCarry = { heading?: number; since: number; yaw: number; gyro: number; samples: number;
  broken?: string; disagreement?: number; used?: boolean };
export type PositionState = {
  status: PositionStatus; reason?: string; anchor?: PositionAnchor; anchorAt?: number; candidates: Candidate[];
  uncertaintyMeters: number; uncertainty: UncertaintyParts; along: AlongAccounting;
  traveled: number; motion: MotionSample[]; turn: number;
  lastAt: number; lastStepsAt?: number; total: number; lastMoveAt?: number;
  needsAnchor: boolean; estimate?: PositionEstimate;
  // The last correction shifts the tracking frame; consumers must not mistake it for walked distance.
  lastLocationCorrection?: { sequence: number; arcId: string; from: number; to: number; at: number };
  // Counter continuity is independent of the anchor: `total` is the last cumulative value of the current subscription.
  counterActive: boolean; counterFresh: boolean; counterAt?: number; lastCallbackAt?: number; joinedSession?: boolean;
  // Unchanged totals during walking-like motion: the counted steps may arrive later, or never.
  pending?: { since: number; meters: number };
  steps: StepAccounting; rejections: Partial<Record<BatchRejection, number>>;
  lastRejection?: { at: number; reason: BatchRejection; steps: number };
  // Attitude jumps without rotation-rate support are excluded from heading and accumulated here.
  frameShift: number; attitudeJumps: number; turnAllowance: number;
  lastAttitudeJump?: { at: number; turn: number; supported: number };
  carry?: VerticalCarry; lastCarry?: VerticalCarry;
};

const degrees = (radians: number) => radians * 180 / Math.PI;
const wrap = (value: number) => ((value % 360) + 360) % 360;
export const headingDelta = (first: number, next: number) => wrap(next - first + 180) - 180;

export function positioningGraph(pkg: BuildingPackage, floorId: string, options: Policy, destinationRoom?: string) {
  const nodes = new Map(pkg.nodes.filter(node => node.floor === floorId).map(node => [node.id, node]));
  const { access, physical } = routePolicy(options);
  const arcs = new Map<string, Arc>();
  const outgoing = new Map<string, Arc[]>();
  const incoming = new Map<string, Arc[]>();
  const observable = new Map<string, Arc[]>();
  function add(id: string, from: IndoorNode, to: IndoorNode, permitted: boolean, rooms?: string[]) {
    const meters = distanceMeters(from, to);
    if (!Number.isFinite(meters) || meters < .05) return;
    const { x, y } = toLocal({ lat0: from.lat, lng0: from.lng }, to);
    const arc = { id, from, to, meters, bearing: wrap(degrees(Math.atan2(x, y))), rooms };
    const observations = observable.get(from.id) ?? [];
    observations.push(arc);
    observable.set(from.id, observations);
    if (!permitted) return;
    arcs.set(id, arc);
    const neighbors = outgoing.get(from.id) ?? [];
    neighbors.push(arc);
    outgoing.set(from.id, neighbors);
    const arrivals = incoming.get(to.id) ?? [];
    arrivals.push(arc);
    incoming.set(to.id, arrivals);
  }
  const acceptsMapping = options.mode !== "confirmed-accessible" || pkg.mapping?.status === "field-verified";
  pkg.edges.forEach((edge, index) => {
    const from = nodes.get(edge.from), to = nodes.get(edge.to);
    if (!from || !to || edge.kind === "stairs" || edge.kind === "elevator") return;
    const permitted = acceptsMapping && access(from.access) && access(to.access) && access(edge.access) &&
      physical(edge.accessibility, edge.evidence?.accessibility?.source === "field-verified");
    add(`${index}:f`, from, to, permitted, edge.destinationRooms);
    add(`${index}:r`, to, from, permitted && !edge.oneWay, edge.destinationRooms);
  });
  return { floorId, revision: pkg.revision, nodes, arcs, outgoing, incoming, observable, destinationRoom,
    preliminary: pkg.mapping?.status !== "field-verified" };
}

export function startingDoors(pkg: BuildingPackage, roomId: string): IndoorNode[] {
  const room = pkg.rooms.find(entry => entry.id === roomId);
  return room ? pkg.nodes.filter(node => room.doors.includes(node.id) && node.floor === room.floor &&
    (node.kind === "door" || node.kind === "entrance")) : [];
}

export function anchorDirections(graph: PositionGraph, anchor: PositionAnchor) {
  return (graph.outgoing.get(anchor.nodeId) ?? []).filter(arc =>
    possibleScopes("origin", arc.rooms, anchor.originRoom, graph.destinationRoom).length > 0);
}

export function initialPosition(): PositionState {
  return { status: "waiting-anchor", candidates: [], uncertaintyMeters: 0, traveled: 0, motion: [], turn: 0,
    uncertainty: { mapping: 0, along: 0, pending: 0, heading: 0, turning: 0, ambiguity: 0 },
    along: { stride: 0, unobserved: 0, released: 0, narrowed: 0, narrowings: 0, refusedNarrowings: 0 },
    total: 0, lastAt: -1, needsAnchor: true, counterActive: true, counterFresh: false,
    steps: { observed: 0, admitted: 0, placed: 0, unattributed: 0, latched: 0, beforeAnchor: 0, batches: 0, admittedBatches: 0,
      placedBatches: 0 }, rejections: {},
    frameShift: 0, attitudeJumps: 0, turnAllowance: 0 };
}

export function atOffset(arc: Arc, offset: number): LatLng {
  const t = Math.min(1, Math.max(0, offset / arc.meters));
  return { lat: arc.from.lat + t * (arc.to.lat - arc.from.lat), lng: arc.from.lng + t * (arc.to.lng - arc.from.lng) };
}

export function positionSpans(graph: PositionGraph, arc: Arc, candidate: Candidate, radius: number): [LatLng, LatLng][] {
  const spans: [LatLng, LatLng][] = [[atOffset(arc, candidate.offset - radius), atOffset(arc, candidate.offset + radius)]];
  // Extend along connected permitted centerlines. Stop at corners or changes of room scope.
  for (const forward of [false, true]) {
    const adjacency = forward ? graph.outgoing : graph.incoming;
    const visited = new Set([arc.id]);
    const walk = (current: Arc, remaining: number) => {
      if (remaining <= 0 || spans.length >= 24) return;
      for (const next of adjacency.get(forward ? current.to.id : current.from.id) ?? []) {
        if (spans.length >= 24) break;
        if (visited.has(next.id) || Math.abs(headingDelta(arc.bearing, next.bearing)) > 30 ||
            (next.rooms ?? []).join() !== (arc.rooms ?? []).join()) continue;
        visited.add(next.id);
        spans.push(forward ? [atOffset(next, 0), atOffset(next, remaining)] :
          [atOffset(next, next.meters), atOffset(next, next.meters - remaining)]);
        walk(next, remaining - next.meters);
      }
    };
    walk(arc, radius - (forward ? arc.meters - candidate.offset : candidate.offset));
  }
  return spans;
}

// Relative heading of each motion sample in a batch, measured from the heading of the last admitted batch.
// The last sample is at `turn`; earlier samples are reconstructed backwards from the recorded yaw changes.
type HeadingProfile = { start: number; end: number; mean: number; high: number; low: number };
function headingProfile(samples: MotionSample[], turn: number): HeadingProfile | undefined {
  if (samples.length < 2) return;
  const relative = new Array<number>(samples.length);
  relative[samples.length - 1] = turn;
  for (let i = samples.length - 1; i > 0; i--) relative[i - 1] = relative[i] - headingDelta(samples[i - 1].yaw, samples[i].yaw);
  // Time-weighted circular mean: each sample stands for half of the interval to each neighbour.
  let x = 0, y = 0;
  for (let i = 0; i < samples.length; i++) {
    const weight = ((samples[Math.min(i + 1, samples.length - 1)].at - samples[Math.max(i - 1, 0)].at) / 2) || 1;
    x += weight * Math.cos(relative[i] * Math.PI / 180);
    y += weight * Math.sin(relative[i] * Math.PI / 180);
  }
  const offset = degrees(Math.atan2(y, x));
  const mean = relative[0] + headingDelta(relative[0], offset);
  return { start: relative[0], end: turn, mean, high: Math.max(...relative), low: Math.min(...relative) };
}

type Pivot = { at: number; change: number };
type Walk = Candidate & { travelled: number; bridgedSide?: { sign: number; size: number }; pivot?: Pivot | null; needed: number;
  rootArc: string; rootOffset: number };

function advanceCandidates(graph: PositionGraph, state: PositionState, meters: number, profile: HeadingProfile | undefined,
  extraAhead: number, config: Config) {
  const results = new Map<string, Walk>();
  let unsupportedScore = Infinity;
  let expansions = 0;
  // A long batch can contain one turn. Without footfall times, a path may follow the heading at the start of the
  // batch and then the heading at its end, switching once at any connection. The batch must end on the final heading.
  let start = 0, dual = false;
  function explore(walk: Walk, remaining: number, aligned: boolean, visited: Set<string>, turned = !dual) {
    if (++expansions > config.maxExpansions) return;
    const arc = graph.arcs.get(walk.arcId)!;
    const available = arc.meters - walk.offset;
    if (!turned) {
      // Switching headings at the start of a later connection is a turn at that junction.
      const previous = walk.spans?.length ? graph.arcs.get(walk.spans.at(-1)!.arcId) : undefined;
      const pivot = walk.offset === 0 && previous ? { at: walk.travelled, change: headingDelta(previous.bearing, arc.bearing) } : null;
      explore({ ...walk, pivot }, remaining, aligned, visited, true);
    }
    const reference = turned ? walk.heading : start;
    const error = Math.abs(headingDelta(reference, arc.bearing));
    // Allow a batch to finish crossing a junction just ahead of the previous estimate.
    const crossing = !aligned && available <= config.stepMeters && remaining > available;
    // A short connection may be crossed diagonally, as people do at a jog, if the whole path still matches the
    // observed displacement. It never starts or replaces a long corridor, and stays within permitted arcs.
    const bridging = error > config.maxHeadingError && !crossing && walk.travelled > 0 && arc.meters <= config.cornerMeters &&
      (walk.bridged ?? 0) + Math.min(available, remaining) <= config.cornerMeters;
    if (error > config.maxHeadingError && !crossing && !bridging) return;
    const bridgedSide = bridging && !walk.bridgedSide
      ? { sign: Math.sign(headingDelta(reference, arc.bearing)), size: error } : walk.bridgedSide;
    if (remaining <= available) {
      if (!turned) return;
      const offset = walk.offset + remaining;
      const fit = bridging ? walk.fit ?? 0 : Math.max(walk.fit ?? 0, error);
      const bridged = (walk.bridged ?? 0) + (bridging ? remaining : 0);
      const score = walk.score + (bridging ? 0 : error / config.maxHeadingError) + (bridged ? config.cornerPenalty : 0);
      const key = `${arc.id}:${walk.scope}:${Math.round(offset * 10)}`;
      const spans = [...walk.spans ?? [], { arcId: arc.id, from: walk.offset, to: offset }];
      const checked = pathFit({ ...walk, offset, fit, bridged, bridgedSide });
      if (checked === undefined) return;
      const result: Walk = { ...walk, offset, score, fit: checked, bridged, bridgedSide, spans, travelled: walk.travelled + remaining };
      const prior = results.get(key);
      if (prior && JSON.stringify(prior.spans) !== JSON.stringify(spans)) {
        // A unique end point does not establish a unique path through a junction.
        results.set(key, { ...result, score: Math.min(score, prior.score), spans: undefined, pivot: undefined,
          fit: Math.max(fit, prior.fit ?? 0), bridged: Math.max(bridged, prior.bridged ?? 0) });
      } else if (!prior || prior.score > score || prior.score === score && !prior.pivot && result.pivot) {
        // Same path: prefer the explanation that places the observed turn at the junction.
        results.set(key, result);
      }
      return;
    }
    const fit = bridging || crossing ? walk.fit ?? 0 : Math.max(walk.fit ?? 0, error);
    for (const next of graph.observable.get(arc.to.id) ?? []) {
      if (visited.has(next.id) || next.to.id === arc.from.id) continue;
      const scopes = possibleScopes(walk.scope, next.rooms, state.anchor?.originRoom, graph.destinationRoom);
      if (!graph.arcs.has(next.id) || !scopes.length) {
        // A plausible heading into an excluded edge is evidence of possible deviation.
        // Keep it out of the candidate set and withhold a competing permitted estimate.
        const deviation = Math.min(Math.abs(headingDelta(walk.heading, next.bearing)),
          turned ? Infinity : Math.abs(headingDelta(start, next.bearing)));
        if (deviation <= config.maxHeadingError) unsupportedScore = Math.min(unsupportedScore,
          walk.score + deviation / config.maxHeadingError);
        continue;
      }
      for (const scope of scopes) {
        explore({ ...walk, arcId: next.id, offset: 0, scope, fit, bridgedSide, travelled: walk.travelled + available,
          bridged: (walk.bridged ?? 0) + (bridging ? available : 0),
          spans: [...walk.spans ?? [], { arcId: arc.id, from: walk.offset, to: arc.meters }] }, remaining - available,
          aligned || (!bridging && error <= config.maxHeadingError), new Set([...visited, next.id]), turned);
      }
    }
  }
  // Path-level check: the displacement of the whole path must agree with the batch's mean observed heading, and a
  // bridged connection needs an observed heading excursion toward it. Returns the path's fit, or undefined.
  function pathFit(walk: Walk) {
    let fit = walk.fit ?? 0;
    if (!profile) return walk.bridged ? undefined : fit;
    const rootArc = graph.arcs.get(walk.rootArc)!, endArc = graph.arcs.get(walk.arcId)!;
    const from = atOffset(rootArc, walk.rootOffset), to = atOffset(endArc, walk.offset);
    const chord = toLocal({ lat0: from.lat, lng0: from.lng }, to);
    if (Math.hypot(chord.x, chord.y) >= 1) {
      const startHeading = wrap(walk.heading - state.turn);
      const chordError = Math.abs(headingDelta(wrap(startHeading + profile.mean), wrap(degrees(Math.atan2(chord.x, chord.y)))));
      if (chordError > config.maxHeadingError) return;
      if (walk.bridged) fit = Math.max(fit, chordError);
    } else if (walk.bridged) return;
    if (walk.bridgedSide) {
      const excursion = walk.bridgedSide.sign > 0 ? profile.high - profile.start : profile.start - profile.low;
      if (excursion < Math.min(config.cornerExcursion, walk.bridgedSide.size / 3)) return;
    }
    return fit;
  }
  const root = (candidate: Candidate, arcId: string, offset: number, heading: number, needed: number): Walk =>
    ({ ...candidate, arcId, offset, heading, spans: [], fit: 0, bridged: 0, bridgedSide: undefined, pivot: undefined,
      travelled: 0, needed, rootArc: arcId, rootOffset: offset,
      // A shifted start is the nearest point that fits, so nothing of the range lies behind it.
      behind: needed ? 0 : candidate.behind ?? 0, ahead: Math.max(0, (candidate.ahead ?? 0) - needed) });
  for (const candidate of state.candidates) {
    const arc = graph.arcs.get(candidate.arcId)!;
    const heading = wrap(candidate.heading + state.turn);
    // A corroborated about-face can travel back along an edge only if its reverse exists.
    if (candidate.offset > 0 && Math.abs(headingDelta(arc.bearing, heading)) > 135) {
      const reverseId = arc.id.endsWith(":f") ? arc.id.replace(/:f$/, ":r") : arc.id.replace(/:r$/, ":f");
      const reverse = graph.arcs.get(reverseId);
      dual = false;
      if (reverse) explore(root(candidate, reverse.id, arc.meters - candidate.offset, heading, 0), meters, false, new Set([reverse.id]));
      else unsupportedScore = Math.min(unsupportedScore, candidate.score);
      continue;
    }
    start = candidate.heading;
    dual = Math.abs(state.turn) > config.angleSlack;
    const found = results.size;
    explore(root(candidate, candidate.arcId, candidate.offset, heading, 0), meters, false, new Set([arc.id]));
    const slack = candidate.ahead ?? 0;
    if (results.size > found || !slack) continue;
    // Nothing fits from the last placed offset, but the range ahead says the person may already be further.
    // Start the batch at the nearest point, in 0.5 m steps along permitted arcs within that range, from which the
    // whole batch fits. The shifted part is not reported as observed movement.
    const shift = (arcId: string, offset: number, scope: IndoorAccessScope, used: number, depth: number, visited: Set<string>): boolean => {
      const path = graph.arcs.get(arcId)!;
      if (depth > 3) return false;
      for (let point = Math.max(offset, path.meters - meters + .05); point < path.meters; point += .5) {
        const needed = used + point - offset;
        if (needed > slack) return false;
        if (point <= offset) continue;
        const before = results.size;
        explore(root({ ...candidate, scope }, arcId, point, heading, needed), meters, false, visited);
        if (results.size > before) return true;
      }
      const through = used + path.meters - offset;
      if (through > slack) return false;
      for (const next of graph.outgoing.get(path.to.id) ?? []) {
        if (visited.has(next.id) || next.to.id === path.from.id) continue;
        for (const nextScope of possibleScopes(scope, next.rooms, state.anchor?.originRoom, graph.destinationRoom)) {
          if (shift(next.id, 0, nextScope, through, depth + 1, new Set([...visited, next.id]))) return true;
        }
      }
      return false;
    };
    shift(candidate.arcId, candidate.offset, candidate.scope, 0, 0, new Set([arc.id]));
  }
  const strideError = meters / config.stepMeters * config.stepErrorMeters;
  const checked = [...results.values()].map(walk =>
    ({ ...walk, behind: (walk.behind ?? 0) + strideError, ahead: (walk.ahead ?? 0) + strideError + extraAhead }));
  return { unsupportedScore, truncated: expansions > config.maxExpansions, candidates: checked.sort((a, b) =>
    a.score - b.score || (a.arcId < b.arcId ? -1 : a.arcId > b.arcId ? 1 : a.offset - b.offset)) };
}

function withoutEstimate(state: PositionState, status: PositionStatus, reason: string, needsAnchor = false): PositionState {
  return { ...state, status, reason, estimate: undefined, needsAnchor: state.needsAnchor || needsAnchor };
}

// Recomputes the combined uncertainty from its parts. Without candidates the last along-path range is kept.
export function settle(state: PositionState): PositionState {
  const along = state.candidates.length
    ? Math.max(...state.candidates.map(candidate => Math.max(candidate.behind ?? 0, candidate.ahead ?? 0))) : state.uncertainty.along;
  const parts = { ...state.uncertainty, along, pending: state.pending?.meters ?? 0 };
  return { ...state, uncertainty: parts,
    uncertaintyMeters: parts.mapping + parts.along + parts.pending + parts.heading + parts.turning + parts.ambiguity };
}

function priorPenalty(prior: DirectionPrior | undefined, bearing: number, config: Config) {
  if (!prior) return 0;
  const off = Math.max(0, Math.abs(headingDelta(prior.bearing, bearing)) - prior.errorDegrees);
  return config.priorWeight * Math.min(1, off / 180);
}

// Heading carried through a floor change is usable only with continuous motion, no handling or unsupported attitude
// change, and agreement between the attitude yaw and the gyroscope rotation about gravity.
function evaluateCarry(carry: VerticalCarry | undefined, config: Config): VerticalCarry | undefined {
  if (!carry) return;
  const disagreement = Math.abs(carry.yaw - carry.gyro);
  const broken = carry.broken ?? (carry.heading === undefined ? "no heading before the floor change" :
    carry.samples < 2 ? "no motion during the floor change" :
    disagreement > config.carryAgreement ? "attitude and gyroscope rotation disagree" : undefined);
  return { ...carry, disagreement, broken, used: !broken };
}

export function updatePosition(graph: PositionGraph, state: PositionState, event: PositionEvent, config: Config = POSITIONING): PositionState {
  if (!Number.isFinite(event.at) || event.at < state.lastAt) return { ...state, reason: "out-of-order event" };
  if (event.type === "anchor") {
    const directions = anchorDirections(graph, event.anchor);
    const offset = event.anchor.offsetMeters ?? 0;
    const edge = event.anchor.edge;
    const forward = edge && graph.arcs.get(`${edge.edgeIndex}:f`);
    const reverse = edge && graph.arcs.get(`${edge.edgeIndex}:r`);
    const length = forward?.meters ?? reverse?.meters;
    // Both directions represent the same position. Do not infer heading from the route the user just selected.
    const selected = edge ? (Number.isSafeInteger(edge.edgeIndex) && length !== undefined &&
      Number.isFinite(edge.offsetMeters) && edge.offsetMeters >= 0 && edge.offsetMeters <= length &&
      (forward?.from.id === event.anchor.nodeId || reverse?.to.id === event.anchor.nodeId)
      ? [forward && { arc: forward, offset: edge.offsetMeters }, reverse && { arc: reverse, offset: length - edge.offsetMeters }]
        .filter((item): item is { arc: Arc; offset: number } => !!item && item.offset < item.arc.meters)
      : []) : directions.filter(arc => (!event.anchor.directionId || arc.id === event.anchor.directionId) &&
      Number.isFinite(offset) && offset >= 0 && offset < arc.meters).map(arc => ({ arc, offset }));
    const mapping = Math.max(event.anchor.uncertaintyMeters ?? 0,
      graph.preliminary ? config.preliminaryMapMeters : config.verifiedMapAllowanceMeters);
    const carry = evaluateCarry(state.carry, config);
    const carried: DirectionPrior | undefined = carry?.used && carry.heading !== undefined
      ? { bearing: wrap(carry.heading + carry.yaw), errorDegrees: config.carryPriorError + (carry.disagreement ?? 0), source: "carried-heading" }
      : undefined;
    const prior = event.anchor.prior ?? carried;
    const candidates = selected.flatMap(({ arc, offset: candidateOffset }) => possibleScopes("origin", arc.rooms, event.anchor.originRoom, graph.destinationRoom)
      .map(scope => ({ arcId: arc.id, offset: candidateOffset, heading: arc.bearing, scope, score: priorPenalty(prior, arc.bearing, config),
        behind: 0, ahead: 0 })));
    const excludedDirection = !edge && !event.anchor.directionId &&
      (graph.observable.get(event.anchor.nodeId) ?? []).some(arc => !directions.some(direction => direction.id === arc.id));
    const base = initialPosition();
    return { ...base, anchor: event.anchor, anchorAt: event.at, lastAt: event.at, uncertaintyMeters: mapping,
      uncertainty: { ...base.uncertainty, mapping },
      // The sensor session continues across anchors: keep the counter baseline, motion history and heading frame.
      total: state.total, counterActive: state.counterActive, counterFresh: state.counterFresh, counterAt: state.counterAt,
      lastCallbackAt: state.lastCallbackAt, lastStepsAt: state.lastStepsAt, frameShift: state.frameShift,
      joinedSession: state.joinedSession, lastCarry: carry ?? state.lastCarry,
      // Stale motion is not a valid predecessor for the next sample: the new anchor starts a fresh heading.
      motion: event.at - (state.motion.at(-1)?.at ?? -Infinity) <= config.sensorGapMs ? state.motion : [],
      candidates: candidates.length <= config.maxCandidates ? [...candidates].sort((a, b) => a.score - b.score) : [],
      status: !candidates.length ? "unavailable" : candidates.length > 1 || excludedDirection ? "ambiguous" : "waiting-motion",
      reason: !candidates.length ? "no permitted direction from this anchor" : candidates.length > 1 || excludedDirection ?
        "choose a starting direction" : undefined,
      needsAnchor: !candidates.length || candidates.length > config.maxCandidates || excludedDirection };
  }
  state = { ...state, lastAt: event.at };
  if (event.type === "location") return fuseIndoorLocation(graph, state, event, config);
  if (event.type === "subscribed") {
    const joined = event.joined && Number.isSafeInteger(event.joined.total) && event.joined.total >= 0 &&
      Number.isFinite(event.joined.at) && event.joined.at <= event.at ? event.joined : undefined;
    return { ...state, total: joined?.total ?? 0, counterActive: true, counterFresh: !joined, counterAt: joined?.at ?? event.at,
      lastCallbackAt: joined?.at ?? event.at, joinedSession: !!joined, pending: undefined };
  }
  if (event.type === "suspend") {
    const candidate = state.candidates.length === 1 && !state.needsAnchor ? state.candidates[0] : undefined;
    return withoutEstimate({ ...settle({ ...state, pending: undefined }),
      carry: { heading: candidate ? wrap(candidate.heading + state.turn) : undefined, since: event.at, yaw: 0, gyro: 0, samples: 0 } },
    "paused", "paused while changing floors", true);
  }
  if (event.type === "pause") {
    return withoutEstimate({ ...state, motion: [], counterActive: false, pending: undefined, carry: undefined },
      "paused", "session interrupted", true);
  }
  if (event.type === "unavailable") return withoutEstimate(state, "unavailable", "motion or steps unavailable", true);
  if (event.type === "tick") {
    if (state.lastMoveAt !== undefined && event.at - state.lastMoveAt > config.staleMs && !state.needsAnchor) {
      return withoutEstimate(state, "uncertain", "no recent accepted movement", true);
    }
    return state;
  }
  if (event.type === "motion") return updateMotion(state, event, config);
  return event.type === "steps" ? updateSteps(graph, state, event, config) : state;
}

function updateMotion(state: PositionState, event: MotionSample, config: Config): PositionState {
  const previous = state.motion.at(-1);
  if (![event.sensorAt, event.yaw, event.pitch, event.roll, event.orientation, event.acceleration, event.rotationRate].every(Number.isFinite) ||
      (previous && event.sensorAt <= previous.sensorAt)) return { ...state, reason: "invalid or repeated motion sample" };
  // History is kept while an anchor is needed too, so a new anchor can use the same sensor session.
  const history = state.motion.filter(sample => event.at - sample.at <= config.historyMs);
  const remember = (sample: MotionSample) => [...history, sample].slice(-config.historySamples);
  const sample = { ...event, yaw: wrap(event.yaw - state.frameShift) };
  if (!previous) return { ...state, motion: remember(sample) };
  const turn = headingDelta(previous.yaw, sample.yaw);
  const elapsed = (event.sensorAt - previous.sensorAt) / 1000;
  const supported = elapsed * Math.max(previous.rotationRate, event.rotationRate);
  // A phone can be put into a pocket gradually: checking only adjacent 80 ms samples misses that change and
  // lets its yaw masquerade as a walking turn. Compare with the oldest sample in the current motion window as
  // well, but never with samples from before the current anchor or floor transition.
  const tiltSince = state.carry?.since ?? state.anchorAt ?? -Infinity;
  const tiltReference = history.find(item => item.at >= tiltSince && event.at - item.at <= config.batchMs) ?? previous;
  const tiltChanged = (from: MotionSample) => Math.abs(headingDelta(from.pitch, event.pitch)) > config.maxTiltChange ||
    Math.abs(headingDelta(from.roll, event.roll)) > config.maxTiltChange;
  const repositioned = event.orientation !== previous.orientation || tiltChanged(previous) || tiltChanged(tiltReference);
  const interrupted = event.at - previous.at > config.sensorGapMs;
  const jumpedAttitude = !repositioned && !interrupted && Math.abs(turn) > 9 && Math.abs(turn) > supported + 8;
  const carry = !state.carry || state.carry.broken ? state.carry : {
    ...state.carry,
    broken: interrupted ? "motion interrupted during the floor change" : repositioned ? "phone repositioned during the floor change" :
      jumpedAttitude ? "unsupported attitude change during the floor change" :
      event.verticalRate === undefined || previous.verticalRate === undefined ? "no gyroscope rotation about gravity" : undefined,
    yaw: state.carry.yaw + (jumpedAttitude ? 0 : turn),
    gyro: state.carry.gyro + elapsed * ((previous.verticalRate ?? 0) + (event.verticalRate ?? 0)) / 2,
    samples: state.carry.samples + 1,
  };
  if (jumpedAttitude) {
    // The attitude changed faster than the gyroscope allows: a reference-frame correction, not a turn.
    // Exclude it from heading and keep the rotation the gyroscope could have supported as a heading allowance.
    const jumped: PositionState = { ...state, carry, motion: remember({ ...sample, yaw: previous.yaw }), frameShift: state.frameShift + turn,
      attitudeJumps: state.attitudeJumps + 1, turnAllowance: state.turnAllowance + supported,
      lastAttitudeJump: { at: event.at, turn, supported } };
    if (state.needsAnchor) return jumped;
    return jumped.attitudeJumps > config.maxAttitudeJumps
      ? withoutEstimate(jumped, "uncertain", "attitude reference unstable", true)
      : { ...jumped, reason: "unsupported attitude jump excluded from heading" };
  }
  const motion = remember(sample);
  if (state.needsAnchor) return { ...state, motion, carry };
  if (repositioned) return withoutEstimate({ ...state, motion }, "uncertain", "phone repositioned", true);
  if (interrupted) return withoutEstimate({ ...state, motion }, "uncertain", "motion stream interrupted", true);
  const accumulatedTurn = state.turn + turn;
  if (Math.abs(accumulatedTurn) > 30 &&
      !motion.some(item => event.at - item.at <= config.batchMs && item.acceleration >= config.motionThreshold)) {
    return withoutEstimate({ ...state, motion }, "uncertain", "rotation without recent walking evidence", true);
  }
  return { ...state, motion, turn: accumulatedTurn };
}

// Largest excursion of the batch's heading outside the range between its first and last heading.
// A single monotone turn has none; sway around a straight walk counts in full, as before.
function headingExcursion(samples: MotionSample[]) {
  let unwrapped = 0;
  const values = [0];
  for (let i = 1; i < samples.length; i++) values.push(unwrapped += headingDelta(samples[i - 1].yaw, samples[i].yaw));
  const low = Math.min(0, unwrapped), high = Math.max(0, unwrapped);
  return Math.max(...values.map(value => Math.max(0, value - high, low - value)));
}

// Continuous motion coverage of [from, until) without any walking acceleration.
function stillBetween(motion: MotionSample[], from: number, until: number, config: Config) {
  const covered = motion.filter(sample => sample.at >= from - config.sensorGapMs && sample.at <= until);
  if (!covered.length || covered[0].at > from + config.sensorGapMs || until - covered.at(-1)!.at > config.sensorGapMs) return false;
  return covered.every((sample, i) => (i === 0 || sample.at - covered[i - 1].at <= config.sensorGapMs) &&
    (sample.at >= until || sample.acceleration < config.motionThreshold));
}

// Largest distance the motion in [from, until) could correspond to: time with walking-like acceleration at the
// fastest assumed walking cadence. Acceleration alone does not prove walking, so this only bounds uncertainty.
export function walkingBound(motion: MotionSample[], from: number, until: number, config: Config = POSITIONING) {
  let ms = 0;
  for (let i = 1; i < motion.length; i++) {
    const a = motion[i - 1], b = motion[i];
    if (b.at <= from || a.at >= until || b.at - a.at > config.sensorGapMs) continue;
    if (Math.max(a.acceleration, b.acceleration) >= config.motionThreshold) ms += Math.min(b.at, until) - Math.max(a.at, from);
  }
  return ms < config.minBatchMotionMs ? 0 : Math.ceil(ms / config.walkStepMs) * config.stepMeters;
}

const rejectionText: Record<BatchRejection, string> = {
  "startup-batch": "the first count of a new step session may include earlier steps",
  "spans-anchor": "the step count began before the confirmed location",
  "delayed-callback": "the step count arrived late",
  "insufficient-motion": "too little motion accompanied the steps",
  "implausible-cadence": "more steps than the motion interval allows",
  "unstable-heading": "the heading was unstable during the steps",
  "no-walking-motion": "no walking motion accompanied the steps",
  "no-motion": "no current motion accompanied the steps",
};

// Observed steps that cannot be placed on the graph. The candidates stay where they were and the possible
// unobserved travel extends their range ahead instead of being invented as movement.
function unattributed(state: PositionState, at: number, steps: number, reason: BatchRejection, meters: number,
  config: Config): PositionState {
  const next = settle({ ...state,
    candidates: state.candidates.map(candidate => ({ ...candidate, ahead: (candidate.ahead ?? 0) + meters })),
    along: { ...state.along, unobserved: state.along.unobserved + meters },
    steps: { ...state.steps, unattributed: state.steps.unattributed + steps },
    rejections: { ...state.rejections, [reason]: (state.rejections[reason] ?? 0) + 1 }, lastRejection: { at, reason, steps } });
  if (reason === "no-motion") return withoutEstimate(next, "uncertain", `steps not used: ${rejectionText[reason]}`, true);
  if (next.uncertaintyMeters > config.maxUncertaintyMeters) return withoutEstimate(next, "uncertain", "position uncertainty has grown", true);
  return withoutEstimate(next, "withheld", `steps not used: ${rejectionText[reason]}`);
}

function updateSteps(graph: PositionGraph, state: PositionState, event: { type: "steps"; at: number; total: number },
  config: Config): PositionState {
  // A late update from a stopped subscription cannot be attributed to the next session.
  if (!state.counterActive) return { ...state, reason: "step update outside an active step session" };
  if (!Number.isSafeInteger(event.total) || event.total < 0) return withoutEstimate(state, "uncertain", "step counter invalid", true);
  if (event.total < state.total) {
    // The number of lost steps is unknown. Rebase the counter and require a new anchor.
    return withoutEstimate({ ...state, total: event.total, lastCallbackAt: event.at, counterFresh: false, pending: undefined },
      "uncertain", "step counter restarted", true);
  }
  const steps = event.total - state.total;
  const since = state.lastCallbackAt ?? state.anchorAt ?? event.at;
  const startup = state.counterFresh;
  const tracking = !state.needsAnchor && !!state.anchor;
  state = { ...state, lastCallbackAt: event.at, counterFresh: false };
  if (!steps) {
    // A repeated total marks the start of the next counting interval. During walking-like motion the steps may
    // still arrive in a later count, or never: hold the largest possible movement as provisional uncertainty.
    const possible = tracking ? walkingBound(state.motion, Math.max(since, state.anchorAt ?? -Infinity), event.at, config) : 0;
    if (!possible) return state;
    const next = settle({ ...state, pending: { since: state.pending?.since ?? since, meters: (state.pending?.meters ?? 0) + possible } });
    return next.uncertaintyMeters > config.maxUncertaintyMeters
      ? withoutEstimate(next, "withheld", "position uncertainty has grown while steps were not counted")
      : withoutEstimate(next, "withheld", "steps may not have been counted yet");
  }
  state = { ...state, total: event.total, lastStepsAt: event.at,
    steps: { ...state.steps, observed: state.steps.observed + steps, batches: state.steps.batches + 1 } };
  if (!tracking) {
    // Counted but not used: the estimator is waiting for an anchor. These steps stay visible in the accounting.
    const key = state.anchor ? "latched" : "beforeAnchor";
    return { ...state, pending: undefined, steps: { ...state.steps, [key]: state.steps[key] + steps } };
  }
  const pending = state.pending;
  state = { ...state, pending: undefined };
  // With uncounted intervals, these steps may be the delayed ones, or the counter may have missed earlier steps.
  // The movement lies between the counted distance and the motion bound; the excess is resolved here, once.
  const bound = pending ? pending.meters + walkingBound(state.motion, since, event.at, config) : 0;
  const extra = Math.max(0, bound - steps * config.stepMeters);
  const anchorAt = state.anchorAt ?? -Infinity;
  const windowStart = pending ? pending.since : since;
  let from = windowStart;
  if (startup || windowStart < anchorAt) {
    // Some of these steps may predate the session or the anchor. If continuous motion before the anchor shows no
    // walking, every step came after it. Otherwise charge at most the steps that fit after the anchor.
    if (!startup && stillBetween(state.motion, windowStart, anchorAt, config)) from = anchorAt;
    else {
      const after = Math.max(anchorAt, state.counterAt ?? -Infinity);
      const possible = Math.min(steps, Math.ceil(Math.max(0, event.at - after) / config.minStepMs));
      return unattributed(state, event.at, steps, startup ? "startup-batch" : "spans-anchor",
        possible * config.stepMeters + extra, config);
    }
  }
  const samples = state.motion.filter(sample => sample.at >= from && sample.at <= event.at);
  const first = samples[0], last = samples.at(-1);
  const elapsed = last && first ? last.at - first.at : 0;
  const reason: BatchRejection | undefined =
    !last || event.at - last.at > config.sensorGapMs ? "no-motion" :
    event.at - from > (pending ? config.historyMs : config.maxBatchMs) ? "delayed-callback" :
    elapsed < config.minBatchMotionMs ? "insufficient-motion" :
    steps > config.maxBatchSteps || (steps > 1 && elapsed < steps * config.minStepMs) ? "implausible-cadence" :
    headingExcursion(samples) > config.maxSway ? "unstable-heading" :
    !samples.some(sample => sample.acceleration >= config.motionThreshold) ? "no-walking-motion" : undefined;
  if (reason) return unattributed(state, event.at, steps, reason, steps * config.stepMeters + extra, config);
  const meters = steps * config.stepMeters;
  const turn = state.turn;
  const supportedTurn = state.turnAllowance === 0 && (state.lastAttitudeJump?.at ?? -Infinity) < from;
  const { candidates, unsupportedScore, truncated } = advanceCandidates(graph, state, meters, headingProfile(samples, turn), extra, config);
  state = { ...state, traveled: state.traveled + meters, turn: 0, turnAllowance: 0, lastMoveAt: event.at,
    uncertainty: { ...state.uncertainty, heading: state.uncertainty.heading + meters * config.headingDriftPerMeter,
      turning: state.uncertainty.turning + (Math.abs(turn) + state.turnAllowance) / 360 },
    along: { ...state.along, stride: state.along.stride + steps * config.stepErrorMeters, unobserved: state.along.unobserved + extra },
    steps: { ...state.steps, admitted: state.steps.admitted + steps, admittedBatches: state.steps.admittedBatches + 1 } };
  if (truncated) return withoutEstimate(settle({ ...state, candidates: [] }), "uncertain", "too many possible connections", true);
  if (!candidates.length) return withoutEstimate(settle({ ...state, candidates }), "movement-unresolved", "movement does not fit a permitted connection", true);
  if (unsupportedScore <= candidates[0].score + config.angleSlack / config.maxHeadingError) {
    return withoutEstimate(settle({ ...state, candidates }), "movement-unresolved", "an excluded connection also fits the movement", true);
  }
  const best = candidates[0];
  const weakBest = !!best.bridged || (best.fit ?? 0) > config.confidentHeadingError;
  // A weak best fit never eliminates other permitted paths that also fit the batch.
  let retained: Walk[] = weakBest ? candidates : candidates.filter(candidate =>
    candidate.score <= best.score + config.angleSlack / config.maxHeadingError);
  if (retained.length > config.maxCandidates) {
    return withoutEstimate(settle({ ...state, candidates: retained.slice(0, config.maxCandidates).map(strip) }),
      "uncertain", "position uncertainty has grown", true);
  }
  let along = state.along;
  // A shifted start removes the skipped part of the range only for a unique, confident fit whose heading the
  // gyroscope supports. Otherwise the skipped distance stays in the range behind the candidate, and the reported
  // along-path uncertainty does not fall below its previous value: weak or contradictory evidence never reduces it.
  const release = retained.length === 1 && !weakBest && supportedTurn;
  if (!release) retained = retained.map(candidate => candidate.needed ? { ...candidate,
    behind: Math.max((candidate.behind ?? 0) + candidate.needed, state.uncertainty.along) } : candidate);
  if (release) {
    const candidate = retained[0];
    along = { ...along, released: along.released + (candidate.needed ?? 0) };
    // A distinctive turn at a junction bounds where the batch can end: at or after the junction (allowing for a
    // rounded corner) and no further than the counted steps at the longest stride. The range only ever shrinks
    // to the intersection with the existing range; a mismatch leaves it unchanged.
    const pivot = candidate.pivot;
    const narrowable = pivot && !candidate.bridged && (candidate.fit ?? 0) <= config.confidentHeadingError && supportedTurn &&
      extra === 0 && Math.abs(turn) >= config.distinctTurn && Math.sign(turn) === Math.sign(pivot.change) &&
      Math.abs(pivot.change - turn) <= config.turnMatchError;
    if (pivot && Math.abs(turn) >= config.distinctTurn && !narrowable) along = { ...along, refusedNarrowings: along.refusedNarrowings + 1 };
    if (narrowable) {
      const end = candidate.travelled;
      const low = Math.max(end - (candidate.behind ?? 0), pivot.at - config.turnCornerMeters);
      const high = Math.min(end + (candidate.ahead ?? 0), pivot.at + steps * (config.stepMeters + config.stepErrorMeters) + config.turnCornerMeters);
      if (low <= end && high >= end) {
        const before = Math.max(candidate.behind ?? 0, candidate.ahead ?? 0);
        const behind = end - low, ahead = high - end;
        retained = [{ ...candidate, behind, ahead }];
        along = { ...along, narrowings: along.narrowings + 1, narrowed: along.narrowed + Math.max(0, before - Math.max(behind, ahead)) };
      } else along = { ...along, refusedNarrowings: along.refusedNarrowings + 1 };
    }
  }
  // The ambiguity term is part of the total before the limit is checked, so an ambiguous state never exceeds it.
  state = settle({ ...state, along, candidates: retained.map(strip),
    uncertainty: retained.length !== 1 ? { ...state.uncertainty, ambiguity: state.uncertainty.ambiguity + .15 } : state.uncertainty,
    steps: { ...state.steps, placed: state.steps.placed + steps, placedBatches: state.steps.placedBatches + 1 } });
  if (state.uncertaintyMeters > config.maxUncertaintyMeters) return withoutEstimate(state, "uncertain", "position uncertainty has grown", true);
  if (retained.length !== 1) return withoutEstimate(state, "ambiguous", "multiple connected corridors fit the movement");
  const candidate = state.candidates[0];
  if (weakBest) {
    return withoutEstimate(state, "withheld", candidate.bridged ? "estimate withheld: the path may cut a short corner" :
      "estimate withheld: the movement only loosely fits the map");
  }
  const arc = graph.arcs.get(candidate.arcId)!;
  const point = atOffset(arc, candidate.offset);
  const headingLine: [LatLng, LatLng] | undefined = candidate.offset + .3 < arc.meters
    ? [point, atOffset(arc, candidate.offset + 1.3)] : undefined;
  return { ...state, status: "estimated", reason: undefined,
    estimate: { point, spans: positionSpans(graph, arc, candidate, state.uncertaintyMeters), floorId: graph.floorId,
      heading: headingLine ? arc.bearing : undefined, headingLine } };
}

// Keeps only the persistent candidate fields.
function strip(walk: Walk): Candidate {
  const { arcId, offset, scope, heading, score, spans, behind, ahead, fit, bridged } = walk;
  return { arcId, offset, scope, heading, score, spans, behind, ahead, fit, bridged };
}

// Accounting for the model. This never feeds the matcher or automation.
export function positionUncertaintyFrame(graph: PositionGraph, previous: PositionState, next: PositionState,
  event: PositionEvent, config: Config = POSITIONING) {
  if (event.type === "anchor") {
    const mapping = graph.preliminary ? config.preliminaryMapMeters : config.verifiedMapAllowanceMeters;
    const declaredAnchor = event.anchor.uncertaintyMeters ?? 0;
    return { mapping, declaredAnchor, anchorExcess: Math.max(0, declaredAnchor - mapping) };
  }
  if (event.type !== "steps" || next.uncertaintyMeters === previous.uncertaintyMeters) return;
  const change = (key: keyof UncertaintyParts) => next.uncertainty[key] - previous.uncertainty[key];
  return { along: change("along"), pending: change("pending"), heading: change("heading"), turning: change("turning"),
    ambiguity: change("ambiguity"), stride: next.along.stride - previous.along.stride,
    unobserved: next.along.unobserved - previous.along.unobserved, released: next.along.released - previous.along.released,
    narrowed: next.along.narrowed - previous.along.narrowed,
    ...(next.lastRejection && next.lastRejection !== previous.lastRejection ? { reason: next.lastRejection.reason } : {}) };
}

export type PositionTrace = {
  format: "mapqp-position-trace-1"; buildingId: string; revision: string; policy: Policy; destinationRoom?: string;
  config: Config; limited: boolean; initial: PositionState;
  entries: { floorId: string; event: PositionEvent; state: Omit<PositionState, "motion"> }[];
};
export const POSITION_TRACE_LIMIT = 2400;

export function recordPosition(trace: PositionTrace, floorId: string, event: PositionEvent, state: PositionState) {
  if (trace.entries.length >= POSITION_TRACE_LIMIT) { trace.limited = true; return false; }
  const { motion: _motion, ...snapshot } = state;
  trace.entries.push({ floorId, event, state: snapshot });
  if (trace.entries.length === POSITION_TRACE_LIMIT) trace.limited = true;
  return !trace.limited;
}
