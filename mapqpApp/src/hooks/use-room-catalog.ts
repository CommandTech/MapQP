import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { fetchRoomCatalog, mergeRoomCatalog } from "../utils/building-rooms";
import type { Building } from "../utils/map-logic";
import { isServerOnline, subscribeServerStatus } from "../utils/server-status";

export function useRoomCatalog(enabled: boolean, setBuildings: Dispatch<SetStateAction<Building[]>>) {
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  const [attempt, setAttempt] = useState(0);
  useFocusEffect(useCallback(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setStatus("loading");
    const timeout = setTimeout(() => { controller.abort(); setStatus("unavailable"); }, 10000);
    void fetchRoomCatalog(controller.signal).then((catalog) => {
      if (controller.signal.aborted) return;
      if (!catalog) { setStatus("unavailable"); return; }
      setBuildings((previous) => mergeRoomCatalog(previous, catalog));
      setStatus(catalog.unavailable_buildings.length ? "unavailable" : "ready");
    }).catch(() => {
      if (!controller.signal.aborted) setStatus("unavailable");
    }).finally(() => clearTimeout(timeout));
    return () => { clearTimeout(timeout); controller.abort(); };
  }, [enabled, setBuildings, attempt]));
  useEffect(() => {
    if (!enabled || status !== "unavailable") return;
    return subscribeServerStatus(() => {
      if (isServerOnline()) setAttempt((previous) => previous + 1);
    });
  }, [enabled, status]);
  const retry = useCallback(() => setAttempt((previous) => previous + 1), []);
  return { status, retry };
}
