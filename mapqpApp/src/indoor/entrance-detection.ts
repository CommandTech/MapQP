// Entrance detection evidence (Phase 8). A pure, rule-based detector over raw GPS readings and optional step counts.
//
// Each mapped entrance becomes a doorway "gate": the doorway point (the package's entrance node) and the inward direction
// towards its first hallway neighbour. Readings are measured as distance to the doorway, position along the inward
// direction (negative = outside) and across it. The detector only ever *proposes* entry:
//   - "auto": an uncertainty-aware doorway crossing with supporting step evidence (eligible for the experimental
//     automatic countdown);
//   - "suggest": GPS-only crossing evidence, or signal loss after a real approach with movement evidence (the user is
//     asked to confirm).
// It never proposes entry from proximity, GPS degradation, heading or step counts alone, never while the app is in the
// background, and never when the entrance identity is ambiguous. All thresholds are provisional until field-tested.
import type { BuildingPackage } from "./building-types";
import type { RawFix } from "./raw-location";
import { MAX_GPS_FIX_AGE_MS } from "./raw-location";

export const DETECTION_THRESHOLDS = {
  goodAccuracy: 15,          // m: a reading usable for proximity
  crossingAccuracy: 10,      // m: a reading usable as doorway-crossing evidence
  nearRadius: 10,            // m from the doorway
  nearMaxInside: 2,          // m along the inward direction while still "near" (not inside)
  nearFixes: 2,              // consecutive good readings to become "near"
  nearFixWindowMs: 10_000,
  approachRadius: 40,
  approachGain: 5,           // m closer within the approach window
  approachWindowMs: 20_000,
  leaveRadius: 25,           // m: hysteresis for leaving "near"
  nearExpiryMs: 60_000,
  evidenceWindowMs: 45_000,  // entry evidence must follow "near" within this time
  insideMin: 3,              // m inside along the inward direction, and at least the reported accuracy
  acrossBase: 6,             // m across the doorway (plus half the accuracy)
  minInwardMove: 3,          // m of inward movement since "near"
  maxSpeed: 2.5,             // m/s between consecutive readings (walking or wheelchair)
  movingSpeed: 0.3,          // m/s: movement evidence without steps
  degradedAccuracy: 25,      // m: GPS considered degraded
  fixGapMs: 8_000,           // no reading for this long counts as degraded
  signalLossDoorDistance: 6, // m: last good reading before signal loss
  stepsForAuto: 3,
  stepsForSignalLoss: 6,
  contradictionRadius: 20,   // m: a good reading this far away withdraws a proposal
  outsideContradiction: 5,   // m outside (with a crossing-quality reading) withdraws a proposal
  ambiguityRadius: 20,       // m: another entrance this close makes the identity ambiguous
  staleFixMs: MAX_GPS_FIX_AGE_MS,
  notYetAwayRadius: 25,
  notYetMs: 90_000,
} as const;
export type DetectionThresholds = { [K in keyof typeof DETECTION_THRESHOLDS]: number };

export type DoorwayGate = { entranceId: string; name: string; lat: number; lng: number; inward?: { x: number; y: number } };
export type GateStatus = "far" | "approaching" | "near";
export type Sample = { t: number; x: number; y: number; d: number; along: number; across: number; accuracy: number };
export type GateTrack = { status: GateStatus; good: Sample[]; nearCandidates: number; lastCandidateAt?: number;
  nearAt?: number; nearSample?: Sample; nearSteps?: number; latest?: Sample; latestStepTotal?: number; lastGoodAt?: number };
export type EntryProposal = { id: number; entranceId: string; strength: "auto" | "suggest"; basis: "crossing" | "signal-loss";
  at: number; reasons: string[] };
// Diagnostics only: every reading received, whether the detector accepted it and why not. A rejected reading keeps no
// coordinates here, so it can never establish proximity or entry evidence.
export type RejectionReason = "background" | "invalid" | "before-return" | "duplicate-or-out-of-order" | "stale";
export type ReadingOutcome = { receivedAt: number; timestamp: number; accuracy: number | null; accepted: boolean; reason?: RejectionReason };
export type ReadingStats = { received: number; accepted: number; rejected: number; last?: ReadingOutcome;
  lastRejection?: { reason: RejectionReason; at: number } };
export type DetectorState = {
  key: string;
  readings: ReadingStats;
  gates: DoorwayGate[];
  tracks: Record<string, GateTrack>;
  lastFix?: RawFix;
  steps?: { total: number; at: number };
  stepsAvailable: boolean;
  foreground: boolean;
  foregroundSince: number;
  suppressed: Record<string, { reason: string; until: number }>;
  proposal?: EntryProposal;
  sequence: number;
  note?: string;
};
export type DetectorEvent =
  | { type: "reset"; key: string; gates: DoorwayGate[]; now: number }
  | { type: "fix"; fix: RawFix }
  | { type: "steps"; total: number; at: number }
  | { type: "steps-unavailable" }
  | { type: "tick"; now: number }
  | { type: "foreground"; active: boolean; now: number }
  | { type: "suppress"; entranceId: string; reason: string; now: number };

const RAD = Math.PI / 180;
const EARTH = 6_371_008.8;
const local = (gate: DoorwayGate, lat: number, lng: number) =>
  ({ x: (lng - gate.lng) * RAD * EARTH * Math.cos(gate.lat * RAD), y: (lat - gate.lat) * RAD * EARTH });

// Doorway gates for every entrance of a package. The inward direction points from the entrance node towards its first
// general-circulation neighbour (a destination-only neighbour is used only when it is the sole link).
export function doorwayGates(pkg: BuildingPackage): DoorwayGate[] {
  const nodes = new Map(pkg.nodes.map((node) => [node.id, node]));
  return pkg.entrances.flatMap((entrance) => {
    const node = nodes.get(entrance.node);
    if (!node) return [];
    const links = pkg.edges.filter((edge) => edge.from === node.id || edge.to === node.id)
      .sort((a, b) => Number(!!a.destinationRooms) - Number(!!b.destinationRooms));
    const neighbour = links.map((edge) => nodes.get(edge.from === node.id ? edge.to : edge.from)).find((entry) => entry);
    const gate: DoorwayGate = { entranceId: entrance.id, name: entrance.outdoorEntranceName, lat: node.lat, lng: node.lng };
    if (neighbour) {
      const v = local(gate, neighbour.lat, neighbour.lng);
      const length = Math.hypot(v.x, v.y);
      if (length > 0.2) gate.inward = { x: v.x / length, y: v.y / length };
    }
    return [gate];
  });
}

const emptyTrack = (): GateTrack => ({ status: "far", good: [], nearCandidates: 0 });
export function initialDetector(key = "", gates: DoorwayGate[] = [], now = 0): DetectorState {
  return { key, gates, readings: { received: 0, accepted: 0, rejected: 0 },
    tracks: Object.fromEntries(gates.map((gate) => [gate.entranceId, emptyTrack()])), stepsAvailable: false,
    foreground: true, foregroundSince: now, suppressed: {}, sequence: 0 };
}

function measure(gate: DoorwayGate, fix: RawFix, accuracy: number): Sample {
  const p = local(gate, fix.latitude, fix.longitude);
  const along = gate.inward ? p.x * gate.inward.x + p.y * gate.inward.y : -Math.hypot(p.x, p.y);
  const across = gate.inward ? Math.abs(p.x * gate.inward.y - p.y * gate.inward.x) : 0;
  return { t: fix.timestamp, x: p.x, y: p.y, d: Math.hypot(p.x, p.y), along, across, accuracy };
}
const stepsSince = (state: DetectorState, track: GateTrack) =>
  state.stepsAvailable && state.steps && track.nearSteps !== undefined && state.steps.total >= track.nearSteps
    ? state.steps.total - track.nearSteps : undefined;
const toFar = (track: GateTrack, d: number, limits: DetectionThresholds): GateTrack =>
  ({ ...track, status: d <= limits.approachRadius ? "approaching" : "far", nearAt: undefined, nearSample: undefined,
    nearSteps: undefined, nearCandidates: 0 });

export function updateDetector(state: DetectorState, event: DetectorEvent, limits: DetectionThresholds = DETECTION_THRESHOLDS): DetectorState {
  switch (event.type) {
    case "reset": return initialDetector(event.key, event.gates, event.now);
    case "steps-unavailable": return { ...state, stepsAvailable: false, steps: undefined };
    case "steps": return { ...state, stepsAvailable: true, steps: { total: event.total, at: event.at } };
    case "foreground": {
      if (event.active) return { ...state, foreground: true, foregroundSince: event.now };
      // Backgrounding withdraws any proposal and discards evidence: fresh foreground evidence is required afterwards.
      return { ...state, foreground: false, proposal: undefined, lastFix: undefined, note: state.proposal ? "backgrounded" : state.note,
        tracks: Object.fromEntries(state.gates.map((gate) => [gate.entranceId, emptyTrack()])) };
    }
    case "suppress":
      return { ...state, proposal: state.proposal?.entranceId === event.entranceId ? undefined : state.proposal,
        suppressed: { ...state.suppressed, [event.entranceId]: { reason: event.reason, until: event.now + limits.notYetMs } } };
    case "tick": return evaluate(expire(state, event.now, limits), event.now, limits, false);
    case "fix": {
      const { fix } = event;
      const reason: RejectionReason | undefined =
        !state.foreground ? "background"
        : !Number.isFinite(fix.latitude) || !Number.isFinite(fix.longitude) || !Number.isFinite(fix.timestamp) ||
          Math.abs(fix.latitude) > 90 || Math.abs(fix.longitude) > 180 ? "invalid"
        : fix.timestamp < state.foregroundSince - 1000 ? "before-return"                       // from before returning to the app
        : state.lastFix && fix.timestamp <= state.lastFix.timestamp ? "duplicate-or-out-of-order"
        : fix.receivedAt - fix.timestamp >= limits.staleFixMs ? "stale"
        : undefined;
      const outcome: ReadingOutcome = { receivedAt: fix.receivedAt, timestamp: fix.timestamp,
        accuracy: fix.accuracy !== null && Number.isFinite(fix.accuracy) ? fix.accuracy : null, accepted: !reason, reason };
      const counts = state.readings;
      if (reason) {
        // Counted for diagnostics only: the evidence (tracks, last accepted reading, proposal) is unchanged.
        return { ...state, readings: { ...counts, received: counts.received + 1, rejected: counts.rejected + 1, last: outcome,
          lastRejection: { reason, at: fix.receivedAt } } };
      }
      const readings: ReadingStats = { ...counts, received: counts.received + 1, accepted: counts.accepted + 1, last: outcome };
      const accuracy = fix.accuracy !== null && Number.isFinite(fix.accuracy) && fix.accuracy > 0 ? fix.accuracy : Infinity;
      const tracks: Record<string, GateTrack> = {};
      let suppressed = state.suppressed;
      for (const gate of state.gates) {
        const previous = state.tracks[gate.entranceId] ?? emptyTrack();
        const sample = measure(gate, fix, accuracy);
        let track: GateTrack = { ...previous, latest: sample, latestStepTotal: state.steps?.total };
        if (accuracy <= limits.goodAccuracy) {
          track.good = [...previous.good.filter((entry) => fix.timestamp - entry.t <= 30_000), sample];
          track.lastGoodAt = fix.timestamp;
          if (sample.d >= limits.leaveRadius) {
            track = toFar(track, sample.d, limits);
            if (sample.d >= limits.notYetAwayRadius && suppressed[gate.entranceId]) {
              suppressed = { ...suppressed };
              delete suppressed[gate.entranceId];
            }
          }
          if (track.status !== "near") {
            const approaching = sample.d <= limits.approachRadius && track.good.some((entry) =>
              fix.timestamp - entry.t <= limits.approachWindowMs && entry.d - sample.d >= limits.approachGain);
            if (track.status === "far" && approaching) track.status = "approaching";
            const candidate = sample.d <= limits.nearRadius && sample.along <= limits.nearMaxInside;
            const consecutive = track.lastCandidateAt !== undefined && fix.timestamp - track.lastCandidateAt <= limits.nearFixWindowMs;
            track.nearCandidates = candidate ? (consecutive ? track.nearCandidates + 1 : 1) : 0;
            track.lastCandidateAt = candidate ? fix.timestamp : undefined;
            if (track.nearCandidates >= limits.nearFixes) {
              track = { ...track, status: "near", nearAt: fix.timestamp, nearSample: sample,
                nearSteps: state.stepsAvailable ? state.steps?.total : undefined };
            }
          }
        }
        tracks[gate.entranceId] = track;
      }
      let next: DetectorState = { ...state, readings, lastFix: fix, tracks, suppressed };
      next = contradict(next, limits);
      return evaluate(next, fix.timestamp, limits, accuracy > limits.degradedAccuracy);
    }
  }
}

function expire(state: DetectorState, now: number, limits: DetectionThresholds): DetectorState {
  const tracks = { ...state.tracks };
  for (const [id, track] of Object.entries(tracks)) {
    if (track.status === "near" && track.nearAt !== undefined && now - (track.lastGoodAt ?? track.nearAt) > limits.nearExpiryMs) {
      tracks[id] = { ...track, status: "approaching", nearAt: undefined, nearSample: undefined, nearSteps: undefined, nearCandidates: 0 };
    }
  }
  const suppressed = Object.fromEntries(Object.entries(state.suppressed).filter(([, entry]) => entry.until > now));
  return { ...state, tracks, suppressed };
}

export type InferredEntry = {
  proposal: EntryProposal; key: string; committedAt: number; inside: Sample; steps: number;
  lastStepAt: number; stepsSinceReading: number; inward: NonNullable<DoorwayGate["inward"]>;
};

export function revalidateEntry(state: DetectorState, entranceId: string, now: number): InferredEntry | undefined {
  const limits = DETECTION_THRESHOLDS;
  const track = state.tracks[entranceId];
  const inward = state.gates.find(gate => gate.entranceId === entranceId)?.inward;
  const inside = track?.good.at(-1);
  const fix = state.lastFix;
  if (!state.foreground || !track || !inward || !inside || !fix || !state.steps ||
      state.proposal?.entranceId !== entranceId || state.proposal.strength !== "auto" ||
      !state.readings.last?.accepted || now < fix.receivedAt || now - inside.t >= limits.fixGapMs ||
      track.latest !== inside) return;
  const checked = evaluate(contradict(state, limits), now, limits, false);
  const fresh = evaluate({ ...checked, proposal: undefined }, now, limits, false).proposal;
  const steps = stepsSince(state, track);
  if (!checked.proposal || fresh?.entranceId !== entranceId || fresh.strength !== "auto" || steps === undefined) return;
  return { proposal: state.proposal, key: state.key, committedAt: now, inside, steps, lastStepAt: state.steps.at,
    stepsSinceReading: Math.max(0, state.steps.total - (track.latestStepTotal ?? 0)), inward };
}

// A good reading far from the doorway, or clearly outside it, withdraws the current proposal.
function contradict(state: DetectorState, limits: DetectionThresholds): DetectorState {
  const proposal = state.proposal;
  if (!proposal) return state;
  const latest = state.tracks[proposal.entranceId]?.latest;
  if (!latest || latest.accuracy > limits.goodAccuracy) return state;
  const away = latest.d >= limits.contradictionRadius;
  const outside = latest.accuracy <= limits.crossingAccuracy && latest.along <= -limits.outsideContradiction;
  if (!away && !outside) return state;
  const track = state.tracks[proposal.entranceId];
  return { ...state, proposal: undefined, note: away ? "contradicted: moved away" : "contradicted: outside the doorway",
    tracks: { ...state.tracks, [proposal.entranceId]: away ? toFar(track, latest.d, limits) : track } };
}

function evaluate(state: DetectorState, now: number, limits: DetectionThresholds, degradedReading: boolean): DetectorState {
  if (!state.foreground) return state;
  const candidates: Omit<EntryProposal, "id">[] = [];
  for (const gate of state.gates) {
    const track = state.tracks[gate.entranceId];
    if (!track || track.status !== "near" || track.nearAt === undefined || now - track.nearAt > limits.evidenceWindowMs) continue;
    if (state.suppressed[gate.entranceId] && state.suppressed[gate.entranceId].until > now) continue;
    const after = track.good.filter((sample) => sample.t > track.nearAt!);
    const steps = stepsSince(state, track);
    // Crossing: two consecutive crossing-quality readings beyond the doorway by more than their own uncertainty.
    const inside = (sample: Sample) => sample.accuracy <= limits.crossingAccuracy && sample.along >= Math.max(limits.insideMin, sample.accuracy) &&
      sample.across <= limits.acrossBase + sample.accuracy / 2;
    const last = after.slice(-2);
    if (gate.inward && last.length === 2 && last.every(inside) && track.nearSample &&
        last[1].along - track.nearSample.along >= limits.minInwardMove &&
        Math.hypot(last[1].x - last[0].x, last[1].y - last[0].y) / Math.max(0.5, (last[1].t - last[0].t) / 1000) <= limits.maxSpeed) {
      const supported = steps !== undefined && steps >= limits.stepsForAuto;
      candidates.push({ entranceId: gate.entranceId, strength: supported ? "auto" : "suggest", basis: "crossing", at: now,
        reasons: [`two readings ${last.map((s) => `${s.along.toFixed(1)} m inside (±${s.accuracy.toFixed(0)} m)`).join(", ")}`,
          supported ? `${steps} steps since near` : "no step evidence (GPS-only: confirmation required)"] });
      continue;
    }
    // Signal loss after a real approach: degraded or missing readings right after approaching the doorway, with movement.
    const gap = track.lastGoodAt !== undefined && now - track.lastGoodAt >= limits.fixGapMs;
    if ((degradedReading || gap) && gate.inward) {
      const recent = track.good.slice(-3);
      if (recent.length === 3) {
        const [first, , lastGood] = recent;
        const dx = lastGood.x - first.x;
        const dy = lastGood.y - first.y;
        const moved = Math.hypot(dx, dy);
        const inwardMove = dx * gate.inward.x + dy * gate.inward.y;
        const seconds = Math.max(0.5, (lastGood.t - first.t) / 1000);
        const moving = (steps !== undefined && steps >= limits.stepsForSignalLoss) || moved / seconds >= limits.movingSpeed;
        if (moved >= limits.minInwardMove && inwardMove >= 0.5 * moved && lastGood.d <= limits.signalLossDoorDistance && moving) {
          candidates.push({ entranceId: gate.entranceId, strength: "suggest", basis: "signal-loss", at: now,
            reasons: [`GPS ${gap ? "lost" : "degraded"} ${lastGood.d.toFixed(1)} m from the doorway after moving ${inwardMove.toFixed(1)} m inward`,
              steps !== undefined ? `${steps} steps since near` : "movement from GPS readings (no step evidence)"] });
        }
      }
    }
  }
  if (!candidates.length) return state;
  // Ambiguous identity: another entrance is too close to the evidence. Fall back to manual confirmation.
  const unambiguous = candidates.filter((candidate) => state.gates.every((gate) => {
    if (gate.entranceId === candidate.entranceId) return true;
    const other = state.tracks[gate.entranceId]?.good.at(-1) ?? state.tracks[gate.entranceId]?.latest;
    return !other || other.d >= limits.ambiguityRadius;
  }));
  if (unambiguous.length !== 1) return { ...state, note: "ambiguous entrance: confirm manually" };
  const candidate = unambiguous[0];
  const current = state.proposal;
  if (current && current.entranceId === candidate.entranceId && (current.strength === candidate.strength || current.strength === "auto")) {
    return state;
  }
  const sequence = state.sequence + 1;
  return { ...state, sequence, proposal: { ...candidate, id: sequence }, note: candidate.reasons.join("; ") };
}

// ---- Trace recording (development diagnostics) ---------------------------------------------------------------------

export type TraceEntry = { t: number; event: DetectorEvent["type"]; fix?: Omit<RawFix, "receivedAt"> & { receivedAt: number };
  steps?: number; gates: Record<string, { status: GateStatus; d?: number; along?: number; across?: number; accuracy?: number }>;
  proposal?: Pick<EntryProposal, "id" | "entranceId" | "strength" | "basis" | "reasons">; note?: string; action?: string;
  reading?: { accepted: boolean; reason?: RejectionReason; received: number; acceptedCount: number; rejected: number } };
export type Trace = { recording: boolean; startedAt?: number; entries: TraceEntry[] };
export const emptyTrace: Trace = { recording: false, entries: [] };
const MAX_TRACE_ENTRIES = 5000;

export function traceEntry(state: DetectorState, event: DetectorEvent | { type: "action"; now: number }, action?: string): TraceEntry {
  const t = event.type === "fix" ? event.fix.receivedAt : "now" in event ? event.now : event.type === "steps" ? event.at : Date.now();
  return {
    t, event: event.type === "action" ? "tick" : event.type, action,
    ...(event.type === "fix" ? { fix: { ...event.fix } } : {}),
    ...(event.type === "fix" && state.readings.last?.receivedAt === event.fix.receivedAt ? { reading: {
      accepted: state.readings.last.accepted, reason: state.readings.last.reason, received: state.readings.received,
      acceptedCount: state.readings.accepted, rejected: state.readings.rejected } } : {}),
    ...(event.type === "steps" ? { steps: event.total } : {}),
    gates: Object.fromEntries(state.gates.map((gate) => {
      const track = state.tracks[gate.entranceId];
      const latest = track?.latest;
      return [gate.entranceId, { status: track?.status ?? "far", d: latest?.d, along: latest?.along, across: latest?.across,
        accuracy: Number.isFinite(latest?.accuracy) ? latest?.accuracy : undefined }];
    })),
    ...(state.proposal ? { proposal: { id: state.proposal.id, entranceId: state.proposal.entranceId, strength: state.proposal.strength,
      basis: state.proposal.basis, reasons: state.proposal.reasons } } : {}),
    note: state.note,
  };
}
export function appendTrace(trace: Trace, entry: TraceEntry): Trace {
  if (!trace.recording) return trace;
  const entries = trace.entries.length >= MAX_TRACE_ENTRIES ? trace.entries.slice(1) : trace.entries;
  return { ...trace, entries: [...entries, entry] };
}
