import { Barometer } from "expo-sensors";
import { useEffect, useRef, useState } from "react";
import { AppState, Share } from "react-native";
import { recordAutomation } from "../indoor/automation-session";
import {
  FLOOR_DETECTION, FLOOR_TRACE_LIMIT, floorTraceEntry, initialFloorState, updateFloorDetection,
  type FloorContext, type FloorEvent, type FloorState, type FloorTrace, type PressureProfile,
} from "../indoor/indoor-floor-detection";
import type { FloorPressureReference } from "../indoor/pressure-floor-reference";

type Anchor = { scope: object; key: string; profile: PressureProfile };
const sameAnchor = (a?: Anchor, b?: Anchor) => !!a && !!b && a.scope === b.scope && a.key === b.key && a.profile === b.profile;
const now = () => performance.now();

// The barometer subscription follows the route scope while detection is active. A floor confirmation is an anchor
// event inside it, so horizontal progress and elevator boarding keep the baseline. After an interruption the
// same anchor resumes with the baseline it had, and the missing interval stays unclassified.
export function useIndoorFloorDetection({ active, profile, scope, floorId, confirmation, context, pressureReference }: {
  active: boolean; profile?: PressureProfile; scope: object; floorId: string; confirmation: number; context: FloorContext;
  pressureReference?: FloorPressureReference;
}) {
  const reference = pressureReference?.buildingId === profile?.buildingId &&
    pressureReference?.revision === profile?.mappingRevision && pressureReference?.floorId === floorId &&
    Date.now() >= pressureReference.at && Date.now() - pressureReference.at <= FLOOR_DETECTION.anchorMaxAgeMs
    ? pressureReference : undefined;
  const key = `${floorId}:${confirmation}:${reference?.at ?? ""}`;
  const latest = useRef<Anchor | undefined>(undefined);
  latest.current = active && profile && confirmation !== 0 ? { scope, key, profile } : undefined;
  const applied = useRef<Anchor | undefined>(undefined);
  const state = useRef(initialFloorState());
  const contextRef = useRef(context);
  contextRef.current = context;
  const floorRef = useRef(floorId);
  floorRef.current = floorId;
  const pressureRef = useRef(reference);
  pressureRef.current = reference;
  const send = useRef<((event: FloorEvent) => void) | undefined>(undefined);
  const reanchor = useRef<(() => void) | undefined>(undefined);
  const [published, setPublished] = useState<{ anchor: Anchor; state: FloorState }>();
  const trace = useRef<FloorTrace | undefined>(undefined);
  const recording = useRef(false);
  const [traceInfo, setTraceInfo] = useState({ recording: false, count: 0, limited: false });
  const updateTraceInfo = () => setTraceInfo({ recording: recording.current, count: trace.current?.entries.length ?? 0,
    limited: (trace.current?.entries.length ?? 0) >= FLOOR_TRACE_LIMIT });
  const anchored = confirmation !== 0;

  useEffect(() => {
    if (!active || !profile || !anchored || !latest.current || AppState.currentState !== "active") return;
    let stopped = false;
    let subscription: ReturnType<typeof Barometer.addListener> | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let lastPublishedAt = -Infinity;
    let stopReason = "floor detection inactive";
    const current = () => !stopped && AppState.currentState === "active" && !!latest.current &&
      latest.current.scope === scope && latest.current.profile === profile;
    const put = (event: FloorEvent) => {
      const anchor = applied.current;
      if (!anchor) return;
      const prior = state.current;
      const next = updateFloorDetection(profile, prior, event);
      state.current = next;
      recordAutomation("pressure", { key: anchor.key, profile: profile.profileRevision, revision: profile.mappingRevision,
        ...(event.type === "anchor" ? { config: FLOOR_DETECTION } : {}),
        ...(event.type === "pressure" ? { accepted: next.lastPressureAt === event.at &&
          next.lastSensorAt === event.sensorAt && next.samples !== prior.samples, filtered: next.samples.at(-1)?.filtered } : {}),
        ...floorTraceEntry(event, next) }, event.type !== "pressure");
      let reachedLimit = false;
      if (recording.current && trace.current) {
        trace.current.entries.push(floorTraceEntry(event, next));
        reachedLimit = trace.current.entries.length >= FLOOR_TRACE_LIMIT;
        if (reachedLimit) recording.current = false;
      }
      if (next.status !== prior.status || next.estimatedFloor !== prior.estimatedFloor || next.displayFloor !== prior.displayFloor ||
          event.type === "anchor" || event.type === "resume" || event.at - lastPublishedAt >= 750) {
        lastPublishedAt = event.at;
        setPublished({ anchor, state: next });
        if (trace.current) updateTraceInfo();
      }
      else if (reachedLimit) updateTraceInfo();
    };
    const applyAnchor = () => {
      const anchor = latest.current;
      if (stopped || !anchor || sameAnchor(applied.current, anchor)) return false;
      applied.current = anchor;
      recordAutomation("pressure-session", { phase: "anchored", key: anchor.key });
      const at = now();
      const reference = pressureRef.current;
      put({ type: "anchor", floorId: floorRef.current, at, pressure: reference?.pressure,
        pressureAt: reference ? at - (Date.now() - reference.at) : undefined });
      put({ type: "context", context: contextRef.current, at: now() });
      return true;
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      subscription?.remove();
      if (timer) clearInterval(timer);
      lifecycle.remove();
      send.current = undefined;
      if (reanchor.current === applyAnchor) reanchor.current = undefined;
      recordAutomation("pressure-session", { phase: "stopped", key: applied.current?.key, reason: stopReason });
      put({ type: "pause", at: now() });
    };
    const lifecycle = AppState.addEventListener("change", next => { if (next !== "active") { stopReason = `app ${next}`; stop(); } });
    // A new scope or profile starts a new estimator. The same anchor after an interruption resumes it.
    const resumed = !!applied.current && applied.current.scope === scope && applied.current.profile === profile &&
      applied.current.key === latest.current.key;
    if (!resumed) {
      applied.current = undefined;
      state.current = initialFloorState();
      applyAnchor();
    } else {
      recordAutomation("pressure-session", { phase: "resumed", key: applied.current?.key });
      put({ type: "resume", at: now() });
      put({ type: "context", context: contextRef.current, at: now() });
    }
    reanchor.current = applyAnchor;
    send.current = event => { if (current()) put(event); };
    const subscribe = async () => {
      if (!(await Barometer.isAvailableAsync())) {
        if (current()) put({ type: "unavailable", at: now() });
        return;
      }
      if (!current()) return;
      // iOS ignores the requested interval and delivers about one reading per second.
      Barometer.setUpdateInterval(200);
      subscription = Barometer.addListener(reading => {
        if (current()) put({ type: "pressure", at: now(), sensorAt: reading.timestamp * 1000,
          pressure: reading.pressure, relativeAltitude: Number.isFinite(reading.relativeAltitude) ? reading.relativeAltitude : undefined });
      });
      timer = setInterval(() => { if (current()) put({ type: "tick", at: now() }); }, 750);
      recordAutomation("pressure-session", { phase: "started", key: applied.current?.key, resumed });
    };
    void subscribe().catch(() => { if (current()) put({ type: "unavailable", at: now() }); });
    return () => stop();
    // Anchor changes inside a session are applied by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, scope, profile, anchored]);

  // A new confirmed floor (or confirmation sequence) re-anchors the running session without resubscribing.
  useEffect(() => { reanchor.current?.(); }, [key]);
  useEffect(() => { send.current?.({ type: "context", context, at: now() }); }, [context]);
  const start = () => {
    if (!profile || trace.current) return;
    trace.current = { format: "mapqp-floor-trace-1", buildingId: profile.buildingId,
      profileRevision: profile.profileRevision, config: FLOOR_DETECTION, initial: state.current, entries: [] };
    recording.current = true;
    updateTraceInfo();
  };
  const stop = () => { recording.current = false; updateTraceInfo(); };
  const discard = () => { recording.current = false; trace.current = undefined; updateTraceInfo(); };
  const share = async () => {
    if (!trace.current?.entries.length || recording.current) return;
    try { await Share.share({ title: "MapQP floor detection trace", message: JSON.stringify(trace.current) }); }
    catch { /* Keep the trace available when the share sheet is dismissed. */ }
  };
  return { state: published && profile && sameAnchor(published.anchor, { scope, key, profile }) ? published.state : undefined,
    traceInfo, start, stop, discard, share };
}
