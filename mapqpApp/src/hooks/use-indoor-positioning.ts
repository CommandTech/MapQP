import { DeviceMotion, Pedometer, type DeviceMotionMeasurement } from "expo-sensors";
import { useEffect, useRef, useState } from "react";
import { AppState, Platform, Share } from "react-native";
import {
  initialPosition, POSITIONING, positionUncertaintyFrame, recordPosition, updatePosition, type MotionSample, type PositionAnchor,
  type PositionEvent, type PositionGraph, type PositionState, type PositionTrace,
} from "../indoor/indoor-positioning";
import type { IndoorRouteOptions } from "../indoor/indoor-routing";
import { automationRecording, recordAutomation } from "../indoor/automation-session";
import { joinStepSession, type StepJoin } from "../indoor/step-session";
import { isFreshGpsFix, subscribeRawFixes, type RawFix } from "../indoor/raw-location";
import { createAdaptiveStride } from "../indoor/adaptive-stride";

const radiansToDegrees = 180 / Math.PI;
const now = () => performance.now();
// Expo SDK 58 on iOS starts device motion in the magnetic-north frame when the device offers it,
// otherwise in the corrected arbitrary frame. The frame in use is not reported to JavaScript.
const ATTITUDE_FRAME = Platform.OS === "android" ? "android: rotation vector" :
  "ios: xMagneticNorthZVertical if available, else xArbitraryCorrectedZVertical (not reported)";

export function motionEvent(reading: DeviceMotionMeasurement, at = now()): MotionSample {
  const { rotation, acceleration, accelerationIncludingGravity: total, rotationRate } = reading;
  // Expo reports gravity only inside accelerationIncludingGravity. On iOS, rotationRate alpha, beta and gamma are the
  // device z, y and x rates in degrees per second. Android reports x, y and z instead.
  const gravity = acceleration && total ? [total.x - acceleration.x, total.y - acceleration.y, total.z - acceleration.z] : undefined;
  const magnitude = gravity ? Math.hypot(gravity[0], gravity[1], gravity[2]) : 0;
  const verticalRate = rotationRate && gravity && magnitude > 0
    ? ((Platform.OS === "android" ? rotationRate.alpha : rotationRate.gamma) * gravity[0] + rotationRate.beta * gravity[1] +
      (Platform.OS === "android" ? rotationRate.gamma : rotationRate.alpha) * gravity[2]) / magnitude : undefined;
  return {
    type: "motion", at, sensorAt: rotation?.timestamp * 1000, yaw: -rotation?.alpha * radiansToDegrees,
    pitch: rotation?.beta * radiansToDegrees, roll: rotation?.gamma * radiansToDegrees, orientation: reading.orientation,
    acceleration: acceleration ? Math.hypot(acceleration.x, acceleration.y, acceleration.z) : NaN,
    rotationRate: rotationRate ? Math.hypot(rotationRate.alpha, rotationRate.beta, rotationRate.gamma) : NaN,
    ...(rotationRate ? { rate: { alpha: rotationRate.alpha, beta: rotationRate.beta, gamma: rotationRate.gamma } } : {}),
    ...(Number.isFinite(verticalRate) ? { verticalRate } : {}),
  };
}

// The sensor subscription lives while positioning is active. Anchors are events inside it: routine instruction
// confirmations neither restart the sensors nor reset the cumulative step counter. During a floor change the
// sensors keep running while estimation is suspended, so the confirmed landing re-anchors the same session.
export function useIndoorPositioning(input: {
  active: boolean; suspended?: boolean; graph?: PositionGraph; anchor?: PositionAnchor; anchorKey: string; anchorReason?: string;
  inactiveReason?: string; frameKey: string; buildingId: string;
  policy: Pick<IndoorRouteOptions, "mode" | "allowUnverified">; stepMeters: number; adaptiveStep?: boolean;
}) {
  const { active, suspended = false, graph, anchor, anchorKey, anchorReason, inactiveReason, frameKey, buildingId, policy,
    stepMeters, adaptiveStep = false } = input;
  const stride = useRef(createAdaptiveStride(stepMeters));
  const state = useRef(initialPosition());
  const [published, setPublished] = useState<{ key: string; state: PositionState }>();
  const applied = useRef<string | undefined>(undefined);
  const anchoredGraph = useRef<PositionGraph | undefined>(undefined);
  const asked = useRef(false);
  const [sensor, setSensor] = useState<"idle" | "starting" | "active" | "unavailable" | "denied">("idle");
  const stepSource = useRef<{ session: number; joined: boolean } | undefined>(undefined);
  const trace = useRef<PositionTrace | undefined>(undefined);
  const recording = useRef(false);
  const [traceInfo, setTraceInfo] = useState({ recording: false, count: 0, limited: false });
  const updateTraceInfo = () => setTraceInfo({ recording: recording.current,
    count: trace.current?.entries.length ?? 0, limited: trace.current?.limited ?? false });
  const key = JSON.stringify([frameKey, anchorKey]);
  const live = useRef({ graph, anchor, key, anchorReason, inactiveReason, policy, stepMeters, adaptiveStep, suspended });
  live.current = { graph, anchor, key, anchorReason, inactiveReason, policy, stepMeters, adaptiveStep, suspended };
  const session = useRef<{ applyAnchor: () => void; suspend: () => void } | undefined>(undefined);
  const ready = !!graph && !!anchor;

  useEffect(() => {
    if (!active || !ready || AppState.currentState !== "active") return;
    let cancelled = false;
    let motion: ReturnType<typeof DeviceMotion.addListener> | undefined;
    let steps: StepJoin | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let stopReason: string | undefined;
    const isCurrent = () => !cancelled && AppState.currentState === "active";
    const config = () => ({ ...POSITIONING, stepMeters: live.current.adaptiveStep ? stride.current.value() : live.current.stepMeters });
    const put = (event: PositionEvent) => {
      const { graph: current, key: currentKey, policy: currentPolicy } = live.current;
      if (!current) return;
      // Candidates belong to the graph they were anchored on. A different floor or policy waits for its own anchor.
      if (event.type === "anchor") anchoredGraph.current = current;
      else if (anchoredGraph.current !== current && state.current.anchor) {
        state.current = { ...state.current, anchor: undefined, candidates: [], estimate: undefined, needsAnchor: true,
          status: "waiting-anchor", reason: "waiting for an anchor on this floor" };
      }
      const previous = state.current;
      state.current = updatePosition(current, previous, event, config());
      const publish = event.type !== "motion" || state.current.status !== previous.status || state.current.reason !== previous.reason;
      if (automationRecording()) {
        recordAutomation("position", { key: currentKey, buildingId, revision: current.revision, floor: current.floorId, event,
          status: state.current.status, uncertainty: state.current.uncertaintyMeters, reason: state.current.reason,
          ...(event.type === "anchor" ? { config: config(), policy: currentPolicy, destinationRoom: current.destinationRoom } : {}),
          uncertaintyFrame: positionUncertaintyFrame(current, previous, state.current, event, config()),
          ...(event.type === "steps" ? { stepAccounting: state.current.steps, rejection: state.current.lastRejection } : {}),
          ...(state.current.attitudeJumps !== previous.attitudeJumps ? { attitudeJump: state.current.lastAttitudeJump } : {}),
          ...(event.type === "steps" || state.current.status !== previous.status ?
            { candidates: state.current.candidates } : {}),
          ...(publish ? { published: true, estimate: state.current.estimate?.point, lastMoveAt: state.current.lastMoveAt,
            traveled: state.current.traveled } : {}),
          ...(state.current.reason === "motion stream interrupted" ? { gapMs: event.at - (previous.motion.at(-1)?.at ?? event.at) } : {}),
        }, event.type !== "motion");
      }
      if (recording.current && trace.current) {
        recording.current = recordPosition(trace.current, current.floorId, event, state.current);
        if (!recording.current || event.type !== "motion") updateTraceInfo();
      }
      if (publish) setPublished({ key: currentKey, state: state.current });
    };
    // Apply a new anchor once. After an interruption the same anchor is not reused: the user may have moved.
    const applyAnchor = () => {
      const { anchor: next, key: nextKey, graph: current, anchorReason: reason } = live.current;
      if (cancelled || live.current.suspended || !next || !current || applied.current === nextKey) return;
      if (anchoredGraph.current !== current) stride.current.reset();
      const currentTrace = trace.current;
      if (recording.current && currentTrace && (currentTrace.revision !== current.revision ||
          currentTrace.policy.mode !== live.current.policy.mode ||
          currentTrace.policy.allowUnverified !== live.current.policy.allowUnverified ||
          currentTrace.config.stepMeters !== config().stepMeters)) {
        recording.current = false;
        updateTraceInfo();
      }
      applied.current = nextKey;
      recordAutomation("motion-session", { source: "indoor", phase: "anchored", key: nextKey, reason: reason ?? "anchor changed",
        counter: state.current.total, counterActive: state.current.counterActive });
      put({ type: "anchor", anchor: next, at: now() });
    };
    const stop = () => {
      if (cancelled) return;
      cancelled = true;
      motion?.remove();
      steps?.leave(stopReason ?? live.current.inactiveReason ?? "positioning inactive");
      unsubscribeLocation();
      stride.current.reset();
      if (timer) clearInterval(timer);
      lifecycle.remove();
      if (session.current?.applyAnchor === applyAnchor) session.current = undefined;
      recordAutomation("motion-session", { source: "indoor", phase: "stopped", key: live.current.key,
        reason: stopReason ?? live.current.inactiveReason ?? "positioning inactive", lastCounter: state.current.total });
      put({ type: "pause", at: now() });
      setSensor("idle");
    };
    const lifecycle = AppState.addEventListener("change", status => {
      if (status !== "active") { stopReason = `app ${status}`; stop(); }
    });
    const suspend = () => {
      if (cancelled || state.current.status === "paused") return;
      stride.current.reset();
      recordAutomation("motion-session", { source: "indoor", phase: "suspended", key: live.current.key,
        reason: live.current.inactiveReason ?? "vertical transition", counter: state.current.total });
      put({ type: "suspend", at: now() });
    };
    session.current = { applyAnchor, suspend };
    let previousFix: RawFix | undefined;
    const unsubscribeLocation = subscribeRawFixes(fix => {
      if (!isCurrent() || live.current.suspended) return;
      const wallNow = Date.now();
      // The live map watch supplies the original, unsmoothed fix. Do not apply cached, old, future or repeated fixes.
      if (!isFreshGpsFix(fix, wallNow) || wallNow - fix.timestamp >= 1500 ||
          (previousFix && (fix.timestamp <= previousFix.timestamp ||
            (fix.latitude === previousFix.latitude && fix.longitude === previousFix.longitude)))) return;
      previousFix = fix;
      if (live.current.adaptiveStep) {
        const before = stride.current.value();
        const after = stride.current.addFix(fix);
        if (recording.current && after !== before) { recording.current = false; updateTraceInfo(); }
      }
      if (fix.accuracy === null) return;
      put({ type: "location", at: now(), point: { lat: fix.latitude, lng: fix.longitude }, accuracyMeters: fix.accuracy });
    });
    if (live.current.suspended) suspend();
    applyAnchor();
    setSensor("starting");
    const unavailable = (status: "unavailable" | "denied") => {
      if (cancelled) return;
      setSensor(status);
      recordAutomation("motion-session", { source: "indoor", phase: status, key: live.current.key });
      put({ type: "unavailable", at: now() });
    };
    const subscribe = async () => {
      if (!(await Pedometer.isAvailableAsync()) || !(await DeviceMotion.isAvailableAsync())) {
        unavailable("unavailable");
        return;
      }
      if (!isCurrent()) return;
      let permission = await Pedometer.getPermissionsAsync();
      if (!isCurrent()) return;
      if (!permission.granted && permission.canAskAgain && !asked.current) {
        asked.current = true;
        permission = await Pedometer.requestPermissionsAsync();
      }
      if (!isCurrent()) return;
      if (!permission.granted) { unavailable("denied"); return; }
      DeviceMotion.setUpdateInterval(80);
      const subscribedAt = now();
      // Joins the native step session shared with outdoor entrance detection. When the outdoor session is still
      // open (the hand-off grace period), its last delivered total is the baseline, so the counter is not restarted
      // and steps walked during the hand-off are counted once. Indoor-only starts open a fresh session.
      steps = joinStepSession(({ total, at }) => {
        if (!isCurrent()) return;
        if (!live.current.suspended && live.current.adaptiveStep && steps) {
          stride.current.addSteps({ total, at: Date.now(), session: steps.session });
        }
        put({ type: "steps", at, total });
      });
      stepSource.current = { session: steps.session, joined: !!steps.joined };
      put({ type: "subscribed", at: subscribedAt, ...(steps.joined ? { joined: steps.joined } : {}) });
      motion = DeviceMotion.addListener(reading => {
        if (isCurrent()) put(motionEvent(reading));
      });
      timer = setInterval(() => { if (isCurrent()) put({ type: "tick", at: now() }); }, 750);
      recordAutomation("motion-session", { source: "indoor", phase: "started", key: live.current.key,
        counterBaseline: steps.joined?.total ?? 0, stepSession: steps.session, joined: !!steps.joined,
        ...(steps.joined ? { handoffCounter: steps.joined.total, handoffCounterAgeMs: subscribedAt - steps.joined.at } : {}),
        sinceAnchorMs: subscribedAt - (state.current.anchorAt ?? subscribedAt), attitudeFrame: ATTITUDE_FRAME,
        motionIntervalMs: 80 });
      setSensor("active");
    };
    void subscribe().catch(() => {
      motion?.remove();
      steps?.leave("subscription failed");
      unavailable("unavailable");
    });
    return stop;
  }, [active, ready]);

  // Suspension first, so a confirmed landing that ends it can anchor in the same render.
  useEffect(() => {
    if (suspended) session.current?.suspend();
    else session.current?.applyAnchor();
  }, [suspended]);
  // A changed anchor identity (explicit correction, direction choice, confirmed floor or a new route) re-anchors
  // the running estimator without restarting its sensors.
  useEffect(() => { session.current?.applyAnchor(); }, [key, anchor]);

  const start = () => {
    if (recording.current || !graph) return;
    trace.current = { format: "mapqp-position-trace-1", buildingId, revision: graph.revision,
      policy, destinationRoom: graph.destinationRoom, config: { ...POSITIONING,
        stepMeters: adaptiveStep ? stride.current.value() : stepMeters }, limited: false,
      initial: state.current, entries: [] };
    recording.current = true;
    updateTraceInfo();
  };
  const stop = () => { recording.current = false; updateTraceInfo(); };
  const discard = () => { recording.current = false; trace.current = undefined; updateTraceInfo(); };
  const share = async () => {
    if (!trace.current || recording.current || !trace.current.entries.length) return;
    try { await Share.share({ title: "MapQP indoor positioning trace", message: JSON.stringify(trace.current) }); }
    catch { /* Dismissing the share sheet keeps the recording available. */ }
  };
  return { state: active && !suspended && published?.key === key ? published.state : undefined,
    sensor, stepSource: sensor === "active" ? stepSource.current : undefined, traceInfo, start, stop, discard, share };
}
