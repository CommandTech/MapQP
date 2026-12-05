import { Pedometer } from "expo-sensors";
import { AppState } from "react-native";

// One native cumulative step session shared by outdoor entrance detection and indoor positioning.
// On iOS, removing the last native listener restarts the counter, and a new session's first count can include
// steps from before it started. Keeping one session across the outdoor-to-indoor hand-off avoids both: the
// indoor screen joins with the last delivered total as its baseline. After the last listener leaves, the native
// subscription is kept for a short retention period so the next screen can join; then it is removed.
// JavaScript timers do not run while the app is suspended, so retention is also checked against the clock: a
// session whose retention has expired (for example after backgrounding) is never joined, and is closed instead.
export const STEP_SESSION = { handoffGraceMs: 6000 } as const;

export type StepUpdate = { session: number; total: number; at: number };
export type StepJoin = {
  session: number;
  // Last total delivered in this session before joining, and when it arrived (performance clock). Undefined for a
  // session started by this join, whose first count may include earlier steps.
  joined?: { total: number; at: number };
  leave: (reason: string) => void;
};
export type StepLifecycle = { phase: "native-started" | "native-stopped" | "joined" | "left" | "retaining"; session: number;
  reason?: string; total?: number; listeners: number };
type Listener = (update: StepUpdate) => void;
type Native = { remove: () => void };
export type StepSessionDependencies = { watch: (callback: (result: { steps: number }) => void) => Native; now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown; clearTimer: (timer: unknown) => void;
  onInactive?: (callback: () => void) => Native };

export function createStepSession(deps: StepSessionDependencies) {
  let native: Native | undefined;
  let lifecycle: Native | undefined;
  let session = 0;
  let last: { total: number; at: number } | undefined;
  let closing: { timer: unknown; since: number } | undefined;
  const listeners = new Set<Listener>();
  const observers = new Set<(event: StepLifecycle) => void>();
  const emit = (event: Omit<StepLifecycle, "session" | "listeners">) => {
    for (const observe of [...observers]) observe({ ...event, session, listeners: listeners.size });
  };
  const close = (reason: string) => {
    if (closing) deps.clearTimer(closing.timer);
    closing = undefined;
    const old = native;
    const total = last?.total;
    native = undefined;
    last = undefined;
    old?.remove();
    lifecycle?.remove();
    lifecycle = undefined;
    emit({ phase: "native-stopped", reason, total });
  };
  // Retention that outlived its period (the timer was delayed while suspended) ends now.
  const expire = () => {
    if (closing && deps.now() - closing.since >= STEP_SESSION.handoffGraceMs) close("retention expired");
  };
  const join = (listener: Listener): StepJoin => {
    expire();
    if (closing) { deps.clearTimer(closing.timer); closing = undefined; }
    let joined: StepJoin["joined"];
    if (native) joined = last ? { ...last } : undefined;
    else {
      session++;
      last = undefined;
      const current = session;
      const subscription = deps.watch(({ steps }) => {
        if (native !== subscription || current !== session) return;
        if (!listeners.size) { expire(); if (native !== subscription) return; }
        last = { total: steps, at: deps.now() };
        for (const notify of [...listeners]) notify({ session: current, ...last });
      });
      native = subscription;
      lifecycle = deps.onInactive?.(() => {
        // Counts spanning suspension cannot become a foreground handoff baseline, even within the grace period.
        listeners.clear();
        close("app inactive");
      });
      emit({ phase: "native-started" });
    }
    listeners.add(listener);
    emit({ phase: "joined", total: joined?.total });
    const mine = session;
    let left = false;
    return {
      session: mine, joined,
      leave: (reason: string) => {
        if (left) return;
        left = true;
        if (mine !== session || !listeners.delete(listener)) return;
        emit({ phase: "left", reason });
        if (listeners.size || !native || mine !== session || closing) return;
        const retention = { since: deps.now(), timer: undefined as unknown };
        closing = retention;
        retention.timer = deps.setTimer(() => {
          if (closing === retention) close(reason);
        }, STEP_SESSION.handoffGraceMs);
        emit({ phase: "retaining", reason });
      },
    };
  };
  return {
    join,
    info: () => { expire(); return { active: !!native, session, listeners: listeners.size, closing: !!closing, last: last ? { ...last } : undefined }; },
    observe: (observer: (event: StepLifecycle) => void) => { observers.add(observer); return () => { observers.delete(observer); }; },
  };
}

// The app's single shared session.
const shared = createStepSession({
  watch: callback => Pedometer.watchStepCount(callback),
  now: () => performance.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
  onInactive: callback => AppState.addEventListener("change", state => { if (state !== "active") callback(); }),
});
export const joinStepSession = shared.join;
export const stepSessionInfo = shared.info;
export const observeStepSession = shared.observe;
