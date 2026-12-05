import * as Location from "expo-location";
import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { activeGpsWatches, fieldGpsWatch, recordAutomation } from "../indoor/automation-session";
import { classifyIndoorFix, INDOOR_GPS, readingOf, type IndoorGpsReading } from "../indoor/indoor-gps-diagnostics";

export type IndoorGpsStatus = "off" | "waiting-for-other-watch" | "no-permission" | "watching" | "error";

// Development only, opt-in, foreground and focused only. Records indoor GPS readings into the field trace for
// research. The readings are not passed to any indoor estimator, progress, rerouting or arrival logic.
// It never asks for permission: it uses the foreground permission already granted for outdoor navigation.
export function useIndoorGpsDiagnostics(input: { enabled: boolean; focused: boolean; context: () => object }) {
  const { enabled, focused } = input;
  const context = useRef(input.context);
  context.current = input.context;
  const [status, setStatus] = useState<IndoorGpsStatus>("off");
  const [counts, setCounts] = useState({ received: 0, usable: 0 });
  useEffect(() => {
    if (!__DEV__ || !enabled || !focused || AppState.currentState !== "active") { setStatus("off"); return; }
    let cancelled = false;
    let subscription: Location.LocationSubscription | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let log: ReturnType<typeof fieldGpsWatch>;
    let previous: IndoorGpsReading | undefined;
    const stop = (reason: string) => {
      if (cancelled) return;
      cancelled = true;
      if (retry) clearTimeout(retry);
      subscription?.remove();
      lifecycle.remove();
      log?.("stopped", { reason });
      recordAutomation("indoor-gps-session", { phase: "stopped", reason });
    };
    const lifecycle = AppState.addEventListener("change", next => { if (next !== "active") stop(`app ${next}`); });
    const deferIfBusy = () => {
      if (activeGpsWatches() === 0) return false;
      setStatus("waiting-for-other-watch");
      recordAutomation("indoor-gps-session", { phase: "deferred", reason: "another location watch is active" });
      retry = setTimeout(scan, INDOOR_GPS.overlapRetryMs);
      return true;
    };
    const start = async () => {
      if (cancelled) return;
      // Another development watch (the outdoor leg's) is still running: wait rather than overlap native watches.
      if (deferIfBusy()) return;
      const permission = await Location.getForegroundPermissionsAsync();
      if (cancelled) return;
      if (permission.status !== "granted") {
        setStatus("no-permission");
        recordAutomation("indoor-gps-session", { phase: "no-permission", status: permission.status });
        return;
      }
      if (deferIfBusy()) return;
      log = fieldGpsWatch("indoor-diagnostics");
      const startedAt = Date.now();
      const request = { accuracy: Location.Accuracy.BestForNavigation, timeInterval: INDOOR_GPS.watchIntervalMs, distanceInterval: 0 };
      log?.("subscribing", { request, purpose: "indoor-diagnostics" });
      const watch = await Location.watchPositionAsync(request, location => {
        if (cancelled) return;
        const reading = readingOf(location, Date.now());
        const classification = classifyIndoorFix(reading, previous, startedAt);
        if (!classification.flags.includes("out-of-order")) previous = reading;
        recordAutomation("indoor-gps", { reading, classification, context: context.current() }, false);
        setCounts(current => ({ received: current.received + 1, usable: current.usable + (classification.usable ? 1 : 0) }));
      });
      if (cancelled) { watch.remove(); return; }
      subscription = watch;
      log?.("watching", { purpose: "indoor-diagnostics" });
      recordAutomation("indoor-gps-session", { phase: "started", startedAt });
      setStatus("watching");
    };
    const scan = () => { void start().catch(() => {
      if (cancelled) return;
      log?.("watch-error");
      recordAutomation("indoor-gps-session", { phase: "error" });
      setStatus("error");
    }); };
    scan();
    return () => stop("turned off, screen inactive or route changed");
  }, [enabled, focused]);
  return { status, counts };
}
