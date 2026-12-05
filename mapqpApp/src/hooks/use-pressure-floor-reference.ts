import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import Constants, { ExecutionEnvironment } from "expo-constants";
import { Barometer } from "expo-sensors";
import type { PressureProfile } from "../indoor/indoor-floor-detection";
import { estimateFloorFromPressure, stablePressure, type FloorPressureReference, type PressureSample } from "../indoor/pressure-floor-reference";

// A reference is only established from a user-confirmed floor in this foreground session.
export function usePressureFloorReference(focused: boolean) {
  const samples = useRef<PressureSample[]>([]);
  const reference = useRef<FloorPressureReference | undefined>(undefined);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!focused) { samples.current = []; reference.current = undefined; return; }
    let live = true;
    let subscription: ReturnType<typeof Barometer.addListener> | undefined;
    let lastUpdate = 0;
    const lifecycle = AppState.addEventListener("change", state => {
      if (state !== "active") { samples.current = []; reference.current = undefined; }
    });
    void (async () => {
      if ((Platform.OS !== "android" && (Platform.OS !== "ios" || Constants.executionEnvironment !== ExecutionEnvironment.StoreClient)) ||
          !(await Barometer.isAvailableAsync()) || !live) return;
      Barometer.setUpdateInterval(200);
      subscription = Barometer.addListener(({ pressure }) => {
        if (!live || AppState.currentState !== "active") return;
        const now = Date.now();
        samples.current = [...samples.current.filter(sample => now - sample.at <= 9000), { at: now, pressure }];
        if (now - lastUpdate >= 1000) { lastUpdate = now; setVersion(value => value + 1); }
      });
    })().catch(() => { samples.current = []; reference.current = undefined; });
    return () => { live = false; subscription?.remove(); lifecycle.remove(); samples.current = []; reference.current = undefined; };
  }, [focused]);
  const confirmFloor = useCallback((profile: PressureProfile | undefined, floorId: string) => {
    const now = Date.now(), pressure = stablePressure(samples.current, now);
    if (!profile || pressure === undefined || !profile.floors.some(floor => floor.floorId === floorId)) return;
    reference.current = { buildingId: profile.buildingId, revision: profile.mappingRevision, floorId, pressure, at: now };
  }, []);
  const estimateFloor = useCallback((profile: PressureProfile | undefined) => profile &&
    estimateFloorFromPressure(profile, reference.current, stablePressure(samples.current, Date.now()), Date.now()), []);
  return { confirmFloor, estimateFloor, version };
}
