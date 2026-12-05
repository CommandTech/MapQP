import { AUTOMATION, AUTOMATION_REVISION } from "./indoor-automation";

const development = typeof __DEV__ !== "undefined" && __DEV__;
export const FIELD_EVENT_LIMIT = 12000;
export const FIELD_ANNOTATION_LIMIT = 512;
type Entry = { at: number; channel: string; data: unknown };
export type FieldCheckpoint = { id: string; label: string; floor?: string; event?: string; node?: string; instructionNode?: string;
  truth?: { lat: number; lng: number; source: string; bearing?: number } };
export type FieldScenario = { id: string; label: string; checkpoints: FieldCheckpoint[]; lookFor?: string };
type Setup = {
  scenario?: FieldScenario; category: "CAL" | "VAL"; carry: "held" | "pocket" | "other"; run: number;
  device?: { platform: string; version: string; model?: string; expo?: string };
};
type Annotation = { at: number; kind: "checkpoint" | "skip" | "unexpected" | "manual"; checkpoint?: string; note?: string };
const defaultSetup: Setup = { category: "VAL", carry: "held", run: 1 };
let setup = defaultSetup;
let annotations: Annotation[] = [];
let clock: { monotonicMs: number; wallMs: number; timezoneOffsetMinutes: number } | undefined;
let stoppedAt: number | undefined;
const gpsWatches = new Map<number, { status: string; owner: GpsWatchOwner; detail?: object }>();
let gpsSequence = 0;
let next = 0;
let enabled = false;
let events: Entry[] = [];
// Per-checkpoint mark (last one wins), for the field test card. Annotations are never sensor or replay inputs.
let marks: Record<string, "checkpoint" | "skip"> = {};
let info = { count: 0, recording: false, limited: false, annotations: 0, next, setup, marks };
const listeners = new Set<() => void>();
const traceListeners = new Set<() => void>();
const notify = (group: Set<() => void>) => { for (const listener of group) listener(); };
export const automationSession = {
  get: () => development && enabled,
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  set(value: boolean) {
    if (!development || value === enabled) return;
    enabled = value;
    recordAutomation("opt-in", value);
    notify(listeners);
  },
};
const publish = (recording: boolean, limited = false) => {
  info = { count: events.length, recording, limited, annotations: annotations.length, next, setup, marks };
  notify(traceListeners);
};
export const automationTrace = {
  get: () => info,
  subscribe(listener: () => void) { traceListeners.add(listener); return () => { traceListeners.delete(listener); }; },
  configure(value: Partial<Setup>) {
    if (!development || events.length) return;
    setup = { ...setup, ...value };
    publish(false);
  },
  start() {
    if (!development || info.recording || events.length) return;
    clock = { monotonicMs: performance.now(), wallMs: Date.now(), timezoneOffsetMinutes: new Date().getTimezoneOffset() };
    events = [{ at: clock.monotonicMs, channel: "opt-in", data: enabled }];
    for (const [watchId, state] of gpsWatches) events.push({
      at: clock.monotonicMs, channel: "gps-watch", data: { watchId, ...state, snapshot: true },
    });
    publish(true);
  },
  stop() {
    if (!info.recording) return;
    stoppedAt = performance.now();
    publish(false);
  },
  discard() {
    if (events.length) setup = { ...setup, run: setup.run + 1 };
    events = []; annotations = []; marks = {}; next = 0; clock = undefined; stoppedAt = undefined; publish(false);
  },
  elapsed: () => clock ? Math.max(0, (stoppedAt ?? performance.now()) - clock.monotonicMs) : 0,
  annotate(kind: Annotation["kind"], note?: string, index = next) {
    if (!development || !info.recording || annotations.length >= FIELD_ANNOTATION_LIMIT) return;
    const checkpoint = setup.scenario?.checkpoints[index];
    if ((kind === "checkpoint" || kind === "skip") && !checkpoint) return;
    annotations.push({ at: performance.now(), kind, checkpoint: checkpoint?.id, note: note?.trim().slice(0, 240) || undefined });
    if (kind === "checkpoint" || kind === "skip") {
      next = index + 1;
      marks = { ...marks, [checkpoint!.id]: kind };
    }
    publish(true);
  },
  filename: () => {
    const date = clock ? new Date(clock.wallMs - clock.timezoneOffsetMinutes * 60000).toISOString().slice(0, 10) : "undated";
    const scenario = setup.scenario?.id.replace(/[^a-z0-9-]/gi, "-").slice(0, 72) || "free-run";
    return `${date}_${setup.category}_${scenario}_${setup.carry}_r${String(setup.run).padStart(2, "0")}.json`;
  },
  payload: () => ({ format: "mapqp-automatic-journey-1", algorithm: AUTOMATION_REVISION, thresholds: AUTOMATION, events,
    field: { ...setup, clock, stoppedAt, truncated: info.limited, eventLimit: FIELD_EVENT_LIMIT,
      annotationsAtLimit: annotations.length >= FIELD_ANNOTATION_LIMIT, annotationLimit: FIELD_ANNOTATION_LIMIT, annotations } }),
};
export const automationRecording = () => info.recording;
// Running development GPS watches that are not stopped, so a diagnostic watch can avoid overlapping another.
export const activeGpsWatches = () => [...gpsWatches.values()].filter(watch => watch.status !== "watch-error").length;
export const activeGpsOwners = () => [...new Set([...gpsWatches.values()]
  .filter(watch => watch.status !== "watch-error").map(watch => watch.owner))];
// Owner: which screen or feature holds the native location watch (development trace only).
export type GpsWatchOwner = "outdoor-journey" | "landing-warm-up" | "indoor-diagnostics";
export function fieldGpsWatch(owner: GpsWatchOwner = "outdoor-journey") {
  if (!development) return undefined;
  const watchId = ++gpsSequence;
  let detail: object | undefined = { owner };
  return (status: string, update?: object) => {
    detail = update ? { ...detail, ...update } : detail;
    if (status === "stopped") gpsWatches.delete(watchId);
    else gpsWatches.set(watchId, { status, owner, detail });
    recordAutomation("gps-watch", { watchId, status, detail });
  };
}
export function recordAutomation(channel: string, data: unknown, notifyLive = true) {
  if (!info.recording) return;
  events.push({ at: performance.now(), channel, data });
  if (events.length >= FIELD_EVENT_LIMIT) { stoppedAt = events.at(-1)?.at; publish(false, true); }
  else if (notifyLive) publish(true);
}
