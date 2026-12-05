// Entrance detection for the outdoor leg of a combined journey (Phase 8, development builds only).
//
// Runs only in the focused screen that owns the journey's outdoor leg, in the foreground. It never hands off by itself:
// proposals become a confirmation prompt, or (experimental, opt-in, off by default, never with VoiceOver) an announced
// 5-second countdown that ends in Phase 7's validated hand-off. Manual "I'm inside" stays available throughout.
import { Pedometer } from "expo-sensors";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Share } from "react-native";
import type { CombinedJourney } from "../indoor/combined-journey";
import { entranceProximity } from "../indoor/combined-journey";
import {
  appendTrace, DETECTION_THRESHOLDS, doorwayGates, emptyTrace, initialDetector, revalidateEntry, traceEntry, updateDetector,
  type DetectorEvent, type DetectorState, type EntryProposal, type InferredEntry, type ReadingStats, type RejectionReason, type Trace,
} from "../indoor/entrance-detection";
import { automationSession, recordAutomation } from "../indoor/automation-session";
import { loadPrivateIndoorData } from "../indoor/private-data";
import { subscribeRawFixes } from "../indoor/raw-location";
import { recordOutdoorFix, recordOutdoorSteps } from "../indoor/outdoor-calibration";
import { joinStepSession, observeStepSession, type StepJoin } from "../indoor/step-session";

// Development field traces include every shared step-session lifecycle change (who joined, left, retention, native
// start and stop). Recording is explicit; nothing is kept when no trace is recording.
if (typeof __DEV__ !== "undefined" && __DEV__) observeStepSession(event => recordAutomation("step-session", event, false));

const development = typeof __DEV__ !== "undefined" && __DEV__;
export const COUNTDOWN_MS = 5000;
const FRESH_FIX_MS = 15_000;

// Experimental automatic start: development-only, off by default, kept in memory (off again after reloading the app).
let automaticEnabled = false;
const automaticListeners = new Set<() => void>();
export const automaticEntry = {
  get: () => automaticEnabled,
  set(value: boolean) { automaticEnabled = value; for (const listener of [...automaticListeners]) listener(); },
  subscribe(listener: () => void) { automaticListeners.add(listener); return () => { automaticListeners.delete(listener); }; },
};

export type EntryPrompt =
  | { kind: "countdown"; proposal: EntryProposal; endsAt: number; unified: boolean }
  | { kind: "confirm"; proposal: EntryProposal }
  | { kind: "switch"; proposal: EntryProposal; name: string };
export type PedometerStatus = "unknown" | "active" | "unavailable" | "denied";
// What the panel can honestly say about location during the outdoor leg. Only a fresh *accepted* reading is "ok" or
// "poor"; rejected readings are reported but never establish proximity.
export type LocationStatus = "waiting" | "stale" | "rejected" | "poor" | "ok";

export const LOCATION_STATUS_TEXT: Record<Exclude<LocationStatus, "ok">, string> = {
  waiting: "Waiting for your location. Confirm entry yourself when you are inside.",
  stale: "No recent location update. Confirm entry yourself when you are inside.",
  rejected: "Recent location readings could not be used. Confirm entry yourself when you are inside.",
  poor: "Your location is imprecise. Confirm entry yourself when you are inside.",
};

export const REJECTION_TEXT: Record<RejectionReason, string> = {
  background: "received while the app was not active",
  invalid: "invalid coordinates or time",
  "before-return": "recorded before returning to the app",
  "duplicate-or-out-of-order": "duplicate or out of order",
  stale: "too old when it arrived",
};

export function automaticStartDescription(automatic: boolean, readerEnabled: boolean) {
  if (!automatic) return "Off: detected entry is only suggested. You confirm when you are inside.";
  if (readerEnabled) {
    return "On (experimental), but a screen reader is running, so you are always asked to confirm. No countdown is used. " +
      "Resets when the app reloads.";
  }
  return "On (experimental): after a doorway crossing with step evidence, indoor directions start after a 5-second " +
    "countdown you can cancel. Other evidence asks you to confirm. Resets when the app reloads.";
}

export function locationStatus(readings: ReadingStats, freshAccepted: boolean, poorAccuracy: boolean, now: number): LocationStatus {
  if (freshAccepted) return poorAccuracy ? "poor" : "ok";
  if (!readings.last) return "waiting";
  if (now - readings.last.receivedAt > FRESH_FIX_MS) return "stale";
  return "rejected";
}

export function useEntranceDetection({ journey, owns, focused, readerEnabled, readerKnown, speak, confirmEntry, confirmAutomaticEntry, switchEntrance }: {
  journey: CombinedJourney;
  owns: boolean;
  focused: boolean;
  readerEnabled: boolean;
  readerKnown: boolean;
  speak: (text: string) => void;
  confirmEntry: () => void;
  confirmAutomaticEntry: (entry: InferredEntry) => void;
  switchEntrance: (entranceId: string) => Promise<{ ok: boolean; message?: string }>;
}) {
  const isolated = useSyncExternalStore(automaticEntry.subscribe, automaticEntry.get, automaticEntry.get);
  const unified = useSyncExternalStore(automationSession.subscribe, automationSession.get, () => false);
  const automatic = unified || isolated;
  const active = development && owns && focused && journey.phase === "outdoor" && !journey.handoffFailure && !!journey.entrance;
  const key = active ? `${journey.id}:${journey.entrance!.id}` : "";
  const buildingId = journey.destination?.buildingId;
  const gates = useMemo(() => {
    const pkg = development && buildingId ? loadPrivateIndoorData().packages.find((entry) => entry.buildingId === buildingId) : undefined;
    return pkg ? doorwayGates(pkg) : [];
  }, [buildingId]);
  const [state, setState] = useState<DetectorState>(() => initialDetector());
  const stateRef = useRef(state);
  const [trace, setTrace] = useState<Trace>(emptyTrace);
  const traceRef = useRef(trace);
  const [pedometer, setPedometer] = useState<PedometerStatus>("unknown");
  const [prompt, setPrompt] = useState<EntryPrompt>();
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const [switchMessage, setSwitchMessage] = useState<string>();
  const handled = useRef(new Set<number>());
  const [now, setNow] = useState(() => Date.now());
  const speakRef = useRef(speak);
  speakRef.current = speak;

  const record = useCallback((next: DetectorState, event: DetectorEvent | { type: "action"; now: number }, action?: string) => {
    recordAutomation("entry", { event, state: traceEntry(next, event, action) }, event.type !== "fix");
    if (!traceRef.current.recording) return;
    traceRef.current = appendTrace(traceRef.current, traceEntry(next, event, action));
    setTrace(traceRef.current);
  }, []);
  const dispatch = useCallback((event: DetectorEvent) => {
    const next = updateDetector(stateRef.current, event);
    if (next === stateRef.current && event.type !== "fix") return;
    stateRef.current = next;
    setState(next);
    record(next, event);
  }, [record]);

  // A new journey, entrance, owner or outdoor episode starts with fresh evidence.
  useEffect(() => {
    handled.current.clear();
    setPrompt(undefined);
    setSwitchMessage(undefined);
    dispatch({ type: "reset", key, gates: key ? gates : [], now: Date.now() });
  }, [key, gates, dispatch]);

  useEffect(() => {
    if (!active) return;
    return subscribeRawFixes((fix) => {
      // Development only: the outdoor approach is kept in memory for experimental stride calibration.
      if (__DEV__) recordOutdoorFix(fix);
      dispatch({ type: "fix", fix });
    });
  }, [active, dispatch]);

  // Optional motion permission: steps are supporting evidence only. Denial never affects navigation.
  const askedMotion = useRef(false);
  const stepSource = useRef<{ session: number; joined: boolean } | undefined>(undefined);
  const [motionForeground, setMotionForeground] = useState(AppState.currentState === "active");
  useEffect(() => {
    if (!active || !motionForeground) return;
    let subscription: StepJoin | undefined;
    let cancelled = false;
    void (async () => {
      try {
        if (!(await Pedometer.isAvailableAsync())) { if (!cancelled) { setPedometer("unavailable"); dispatch({ type: "steps-unavailable" }); } return; }
        let permission = await Pedometer.getPermissionsAsync();
        if (!permission.granted && permission.canAskAgain && !askedMotion.current) {
          askedMotion.current = true;
          permission = await Pedometer.requestPermissionsAsync();
        }
        if (cancelled || AppState.currentState !== "active") return;
        if (!permission.granted) { setPedometer("denied"); dispatch({ type: "steps-unavailable" }); return; }
        // The native session is shared with indoor positioning and survives a short hand-off, so the indoor screen
        // continues the same cumulative counter. The detector uses only differences between totals.
        subscription = joinStepSession(({ total, session }) => {
          const at = Date.now();
          if (__DEV__) recordOutdoorSteps({ total, at, session });
          dispatch({ type: "steps", total, at });
        });
        stepSource.current = { session: subscription.session, joined: !!subscription.joined };
        setPedometer("active");
        recordAutomation("motion-session", { source: "entry", phase: "started", key: stateRef.current.key,
          counterBaseline: subscription.joined?.total ?? 0, stepSession: subscription.session, joined: !!subscription.joined });
      } catch {
        if (!cancelled) { setPedometer("unavailable"); dispatch({ type: "steps-unavailable" }); }
      }
    })();
    return () => {
      cancelled = true;
      subscription?.leave("entrance detection inactive");
      stepSource.current = undefined;
      if (subscription) recordAutomation("motion-session", { source: "entry", phase: "stopped", key: stateRef.current.key,
        lastCounter: stateRef.current.steps?.total });
    };
  }, [active, dispatch, motionForeground]);

  useEffect(() => {
    if (!active) return;
    const listener = AppState.addEventListener("change", (status) => {
      setMotionForeground(status === "active");
      if (status !== "active") dispatch({ type: "steps-unavailable" });
      dispatch({ type: "foreground", active: status === "active", now: Date.now() });
    });
    const timer = setInterval(() => { const time = Date.now(); setNow(time); dispatch({ type: "tick", now: time }); }, 1000);
    return () => { listener.remove(); clearInterval(timer); };
  }, [active, dispatch]);

  const entranceName = (id: string) => gates.find((gate) => gate.entranceId === id)?.name ?? "entrance";
  const building = journey.labels?.building ?? "the building";
  const clearPrompt = useCallback((action: string, announce?: string) => {
    if (!promptRef.current) return;
    record(stateRef.current, { type: "action", now: Date.now() }, action);
    setPrompt(undefined);
    if (announce) speakRef.current(announce);
  }, [record]);

  // Proposals become prompts once each. A withdrawn proposal cancels its prompt (contradiction, moving away, background).
  useEffect(() => {
    const proposal = state.proposal;
    const current = promptRef.current;
    if (!active) {
      if (current) clearPrompt("cancelled: journey, focus or ownership changed");
      return;
    }
    if (!proposal) {
      if (current) clearPrompt(`cancelled: ${state.note ?? "evidence withdrawn"}`,
        current.kind === "countdown" ? "Indoor directions not started. Continue outdoors." : undefined);
      return;
    }
    const selected = proposal.entranceId === journey.entrance?.id;
    const countdown = selected && automatic && proposal.strength === "auto" && !readerEnabled && (!unified || readerKnown);
    if (current?.proposal.id === proposal.id || handled.current.has(proposal.id)) return;
    if (current && current.proposal.entranceId === proposal.entranceId && current.kind === "countdown") return;
    handled.current.add(proposal.id);
    const name = entranceName(proposal.entranceId);
    if (!selected) {
      setPrompt({ kind: "switch", proposal, name });
      speakRef.current(`It looks like you are entering ${building} through the ${name}. Choose whether to use that entrance.`);
    } else if (countdown) {
      setPrompt({ kind: "countdown", proposal, endsAt: Date.now() + COUNTDOWN_MS, unified });
      speakRef.current(`Entering ${building} through the ${name}. Indoor directions start in 5 seconds. Choose Not yet to stay outdoors.`);
    } else if (current?.kind !== "confirm" || current.proposal.entranceId !== proposal.entranceId) {
      setPrompt({ kind: "confirm", proposal });
      speakRef.current(`You may have entered ${building} through the ${name}. Confirm when you are inside.`);
    }
    record(stateRef.current, { type: "action", now: Date.now() }, `prompt: ${selected ? countdown ? "countdown" : "confirm" : "switch"}`);
  }, [state.proposal, state.note, active, automatic, readerEnabled, unified, readerKnown, journey.entrance?.id, building, clearPrompt, record]); // eslint-disable-line react-hooks/exhaustive-deps

  // The countdown ends in Phase 7's hand-off, unless anything above cancelled it first.
  useEffect(() => {
    if (prompt?.kind !== "countdown") return;
    if (!automatic || readerEnabled || (prompt.unified && !unified) || (unified && !readerKnown)) {
      recordAutomation("handoff-outcome", { phase: "rejected", source: "automatic", id: journey.id,
        reason: readerEnabled || (unified && !readerKnown) ? "screen-reader-manual-entry" : "automatic-entry-disabled" });
      setPrompt({ kind: "confirm", proposal: prompt.proposal });
      return;
    }
    if (now < prompt.endsAt || !active || AppState.currentState !== "active" || promptRef.current !== prompt) return;
    const entry = stateRef.current.key === key && revalidateEntry(stateRef.current, prompt.proposal.entranceId, now);
    if (!entry) {
      recordAutomation("handoff-outcome", { phase: "rejected", source: "automatic", id: journey.id,
        reason: "crossing-evidence-no-longer-qualifies" });
      record(stateRef.current, { type: "action", now }, "countdown finished: crossing evidence no longer qualifies");
      setPrompt({ kind: "confirm", proposal: prompt.proposal });
      return;
    }
    record(stateRef.current, { type: "action", now }, "countdown finished: crossing revalidated");
    setPrompt(undefined);
    confirmAutomaticEntry(entry);
  }, [now, prompt, active, automatic, unified, readerKnown, readerEnabled, key, journey.id, confirmAutomaticEntry, record]);

  const startNow = useCallback(() => {
    clearPrompt("start now");
    confirmEntry();
  }, [clearPrompt, confirmEntry]);
  const notYet = useCallback(() => {
    const current = promptRef.current;
    if (!current) return;
    dispatch({ type: "suppress", entranceId: current.proposal.entranceId, reason: "not yet", now: Date.now() });
    clearPrompt("not yet", "Continuing outdoor directions.");
  }, [clearPrompt, dispatch]);
  const useOtherEntrance = useCallback(async () => {
    const current = promptRef.current;
    if (current?.kind !== "switch") return;
    clearPrompt("use other entrance");
    const result = await switchEntrance(current.proposal.entranceId);
    if (!result.ok) {
      dispatch({ type: "suppress", entranceId: current.proposal.entranceId, reason: "switch refused", now: Date.now() });
      setSwitchMessage(result.message);
      speakRef.current(result.message ?? "That entrance cannot be used for this journey.");
    }
  }, [clearPrompt, dispatch, switchEntrance]);

  // Development diagnostics: explicit start and stop, in memory until shared or discarded.
  const startRecording = useCallback(() => {
    traceRef.current = { recording: true, startedAt: Date.now(), entries: [] };
    setTrace(traceRef.current);
  }, []);
  const stopRecording = useCallback(() => {
    traceRef.current = { ...traceRef.current, recording: false };
    setTrace(traceRef.current);
  }, []);
  const discardTrace = useCallback(() => { traceRef.current = emptyTrace; setTrace(emptyTrace); }, []);
  const shareTrace = useCallback(async () => {
    const payload = { format: "mapqp-entry-trace-1", building: buildingId, selectedEntrance: journey.entrance?.id,
      thresholds: DETECTION_THRESHOLDS, gates, startedAt: traceRef.current.startedAt, entries: traceRef.current.entries };
    try { await Share.share({ title: "MapQP entry detection trace", message: JSON.stringify(payload) }); } catch { /* cancelled */ }
  }, [buildingId, gates, journey.entrance?.id]);

  // Phase 7 hints from raw readings (not the filtered, snapped navigation position).
  const fix = state.lastFix;
  const fresh = !!fix && now - fix.receivedAt <= FRESH_FIX_MS;
  const hint = fresh && journey.entrance ? entranceProximity({ latitude: fix.latitude, longitude: fix.longitude,
    accuracy: fix.accuracy ?? Infinity }, journey.entrance) : { proximity: "unknown" as const, poorAccuracy: !!fix && fix.accuracy === null };
  const lastReading = state.readings.last;

  return {
    active, state, gates, prompt, switchMessage, dismissSwitchMessage: () => setSwitchMessage(undefined),
    countdownSeconds: prompt?.kind === "countdown" ? Math.max(0, Math.ceil((prompt.endsAt - now) / 1000)) : undefined,
    startNow, notYet, useOtherEntrance, pedometer, automatic, unified, setAutomatic: automaticEntry.set,
    stepSource: motionForeground ? stepSource.current : undefined,
    lastStepAge: state.steps ? Math.max(0, now - state.steps.at) : undefined,
    trace, startRecording, stopRecording, discardTrace, shareTrace,
    rawFix: fresh ? fix : undefined, proximity: hint, readerEnabled,
    readings: state.readings,
    lastReadingAge: lastReading ? Math.max(0, now - lastReading.receivedAt) : undefined,
    location: locationStatus(state.readings, fresh, hint.poorAccuracy, now),
  };
}
