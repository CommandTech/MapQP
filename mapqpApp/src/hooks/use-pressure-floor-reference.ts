import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import { Barometer } from "expo-sensors";
import type { PressureProfile } from "../indoor/indoor-floor-detection";
import { estimateFloorFromPressure, stablePressure, type FloorPressureReference, type PressureSample } from "../indoor/pressure-floor-reference";

// A reference comes from a known floor in this foreground session, such as a mapped entrance.
export function usePressureFloorReference(focused: boolean) {
  const samples = useRef<PressureSample[]>([]);
  const reference = useRef<FloorPressureReference | undefined>(undefined);
  const pending = useRef<{ profile: PressureProfile; floorId: string; at: number } | undefined>(undefined);
  const [version, setVersion] = useState(0);
  const resolvePending = useCallback((now: number) => {
    const request = pending.current;
    if (!request) return false;
    if (now - request.at > 12000 || now < request.at) { pending.current = undefined; return false; }
    // Require a reading near the known-floor event so a later stable reading on another floor cannot anchor it.
    if (!samples.current.some(sample => sample.at >= request.at - 2000 && sample.at <= request.at + 2000)) return false;
    const pressure = stablePressure(samples.current, now);
    if (pressure === undefined) return false;
    reference.current = { buildingId: request.profile.buildingId, revision: request.profile.mappingRevision,
      floorId: request.floorId, pressure, at: now };
    pending.current = undefined;
    return true;
  }, []);
  useEffect(() => {
    if (!focused) { samples.current = []; reference.current = undefined; pending.current = undefined; return; }
    let live = true;
    let subscription: ReturnType<typeof Barometer.addListener> | undefined;
    let lastUpdate = 0;
    const lifecycle = AppState.addEventListener("change", state => {
      if (state !== "active") { samples.current = []; reference.current = undefined; pending.current = undefined; }
    });
    void (async () => {
      if ((Platform.OS !== "android" && Platform.OS !== "ios") ||
          !(await Barometer.isAvailableAsync()) || !live) return;
      Barometer.setUpdateInterval(200);
      subscription = Barometer.addListener(({ pressure }) => {
        if (!live || AppState.currentState !== "active") return;
        const now = Date.now();
        samples.current = [...samples.current.filter(sample => now - sample.at <= 9000), { at: now, pressure }];
        if (resolvePending(now) || now - lastUpdate >= 1000) { lastUpdate = now; setVersion(value => value + 1); }
      });
    })().catch(() => { samples.current = []; reference.current = undefined; pending.current = undefined; });
    return () => { live = false; subscription?.remove(); lifecycle.remove(); samples.current = []; reference.current = undefined; pending.current = undefined; };
  }, [focused, resolvePending]);
  const confirmFloor = useCallback((profile: PressureProfile | undefined, floorId: string) => {
    if (!profile || !profile.floors.some(floor => floor.floorId === floorId)) return;
    const now = Date.now();
    // Replacing the request prevents an old building/floor from being anchored after a later confirmation.
    reference.current = undefined;
    pending.current = { profile, floorId, at: now };
    if (resolvePending(now)) setVersion(value => value + 1);
  }, [resolvePending]);
  const estimateFloor = useCallback((profile: PressureProfile | undefined) => profile &&
    estimateFloorFromPressure(profile, reference.current, stablePressure(samples.current, Date.now()), Date.now()), []);
  const getReference = useCallback((profile: PressureProfile | undefined) => {
    const value = reference.current;
    const now = Date.now();
    return profile && value && value.buildingId === profile.buildingId && value.revision === profile.mappingRevision &&
      profile.floors.some(floor => floor.floorId === value.floorId) && now >= value.at && now - value.at <= 15 * 60 * 1000
      ? value : undefined;
  }, []);
  return { confirmFloor, estimateFloor, getReference, version };
}
