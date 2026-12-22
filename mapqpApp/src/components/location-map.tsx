import { createPositionInterpolator } from "../utils/position-interpolation";
import { getDistanceFromLatLonInMeters } from "../utils/navigation-directions";
import { useSettings } from "../context/settings-context";
import { useFocusEffect } from "expo-router";
import { Asset } from "expo-asset";
import { File } from "expo-file-system";
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore, type Ref } from "react";
import { isServerOnline, subscribeServerStatus } from "../utils/server-status";
import { downloadIndoorFloor, isNearIndoorFloor, shouldDownloadIndoorFloor } from "../utils/indoor-floor-download";
import { useAppTheme } from "../hooks/use-app-theme";
import { navigationPresentation } from "../theme/navigation-theme";
import { COLOR_VISION_PALETTES } from "../theme/color-vision-palettes";
import type { VoiceMapCommand } from "../utils/voice-map-command";
import { Alert, AppState, Platform, ScrollView, StyleSheet, Text, TouchableOpacity, useWindowDimensions, View } from "react-native";
import type { RoutePlan } from "../utils/map-logic";
import {
  getIndoorFloorPlanAssetModule,
  getIndoorFloorRouteGeometry,
} from "../utils/indoor-routing";
import { Barometer } from "expo-sensors";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import WebView, { type WebViewMessageEvent } from "react-native-webview";
import MapControls, { MAP_CONTROLS_HEIGHT, MAP_CONTROLS_WIDTH, MAP_ZOOM_CONTROLS_WIDTH, type CameraAction, type CameraState } from "./map-controls";
import { useAccessibilityPreferences } from "../hooks/use-accessibility-preferences";

export type LocationMapHandle = {
  voiceCommand: (command: VoiceMapCommand, recenter: () => void) => Promise<string>;
};

type LocationMapProps = {
  ref?: Ref<LocationMapHandle>;
  latitude: number;
  longitude: number;
  userLatitude?: number;
  userLongitude?: number;
  accuracy: number;
  speed?: number | null;
  positionHeading?: number | null;
  positionTimestamp?: number;
  indoorPresenceFix?: { latitude: number; longitude: number; accuracy: number | null; timestamp: number };
  heading?: number | null;
  route?: RoutePlan | null;
  directionsExpanded?: boolean;
  accessibilityMode?: boolean;
  recenterSignal?: number;
  onUserDragged?: () => void;
  onHeadingModeChange?: (isFocused: boolean) => void;
  onIndoorPositionChange?: (active: boolean, floorId?: string) => void;
  onIndoorBuildingExit?: () => void;
  onToggleMute?: () => void;
  onOpenSettings?: () => void;
  onPanBack?: () => void;
  controlsTop?: number;
  controlsBottom?: number;
};

export default function LocationMap({
  ref,
  latitude,
  longitude,
  userLatitude,
  userLongitude,
  accuracy,
  speed,
  positionHeading,
  positionTimestamp,
  indoorPresenceFix,
  heading,
  route,
  directionsExpanded = false,
  accessibilityMode = false,
  recenterSignal,
  onUserDragged,
  onHeadingModeChange,
  onIndoorPositionChange,
  onIndoorBuildingExit,
  onToggleMute,
  onOpenSettings,
  onPanBack,
  controlsTop = 132,
  controlsBottom = 160,
}: LocationMapProps) {
  const { batterySaverEnabled, deviceAccessibility, customAccessibilityPreferences, fontSize } = useSettings();
  const { fontScale } = useWindowDimensions();
  const [focused, setFocused] = useState(false);
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  useFocusEffect(useCallback(() => {
    setFocused(true);
    setForeground(AppState.currentState === "active");
    return () => setFocused(false);
  }, []));
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => setForeground(state === "active"));
    return () => subscription.remove();
  }, []);
  // Battery saver reduces decorative motion, but only explicit user/device
  // Reduce Motion settings suppress this position smoothing.
  const smoothPosition = batterySaverEnabled && focused && foreground &&
    !deviceAccessibility.reduceMotionEnabled && !customAccessibilityPreferences.reduceMotionEnabled;
  const insets = useSafeAreaInsets();
  const webViewRef = useRef<WebView<{}>>(null);
  const [mapHeight, setMapHeight] = useState(0);
  const [controlLayout, setControlLayout] = useState<{
    hasRoute: boolean; expanded: boolean; clearance: number; top: number; leftBottom: number;
  } | null>(null);
  const [isHeadingFocused, setIsHeadingFocused] = useState(false);
  const [camera, setCamera] = useState<CameraState>({ ready: false, zoom: 16, minZoom: 0, maxZoom: 19 });
  const [visibleIndoorFloor, setVisibleIndoorFloor] = useState<{ floorId: string; routeKey: string } | null>(null);
  const indoorNavigationActiveRef = useRef(false);
  const [activeIndoorFloor, setActiveIndoorFloor] = useState<{ routeKey: string; floorId: string } | null>(null);
  const [needsManualFloor, setNeedsManualFloor] = useState(false);
  const serverOnline = useSyncExternalStore(subscribeServerStatus, isServerOnline, isServerOnline);
  const [indoorPresenceSession, setIndoorPresenceSession] = useState(0);
  const indoorFloorRef = useRef<string | undefined>(undefined);
  const indoorPreferencesRef = useRef({
    avoidStairs: route?.indoor?.avoidStairs,
    preferElevator: route?.indoor?.preferElevator,
  });
  indoorPreferencesRef.current = {
    avoidStairs: route?.indoor?.avoidStairs,
    preferElevator: route?.indoor?.preferElevator,
  };
  const indoorPositionCallbackRef = useRef(onIndoorPositionChange);
  indoorPositionCallbackRef.current = onIndoorPositionChange;
  const cameraReady = useRef(camera.ready);
  const voiceSequence = useRef(0);
  const pendingVoice = useRef<{ id: number; resolve: (message: string) => void; timer: ReturnType<typeof setTimeout> } | null>(null);
  const pendingRecenter = useRef<number | null>(null);
  const finishVoice = (message: string) => {
    const pending = pendingVoice.current;
    pendingVoice.current = null;
    pendingRecenter.current = null;
    if (pending) { clearTimeout(pending.timer); pending.resolve(message); }
  };
  useEffect(() => () => finishVoice("Map command cancelled."), []);
  useImperativeHandle(ref, () => ({
    voiceCommand: (command, recenter) => {
      if (!accessibilityMode || !cameraReady.current || !webViewRef.current) return Promise.resolve("Map is still loading.");
      if (pendingVoice.current) return Promise.resolve("Map is still moving. Try again.");
      if (command === "recenter" && (!Number.isFinite(userLatitude) || !Number.isFinite(userLongitude))) return Promise.resolve("Current location is unavailable.");
      if (command === "zoom-in" && camera.zoom >= camera.maxZoom) return Promise.resolve("Maximum zoom reached.");
      if (command === "zoom-out" && camera.zoom <= camera.minZoom) return Promise.resolve("Minimum zoom reached.");
      return new Promise<string>((resolve) => {
        const id = ++voiceSequence.current;
        pendingVoice.current = { id, resolve, timer: setTimeout(() => finishVoice("Map command timed out. Try again."), 4500) };
        cancelPreview();
        try {
          if (command === "recenter") { pendingRecenter.current = id; recenter(); }
          else {
            beginManualExploration();
            webViewRef.current?.injectJavaScript(`window.voiceCameraCommand && window.voiceCameraCommand(${JSON.stringify(command)}, ${id}); true;`);
          }
        } catch { finishVoice("Could not move the map. Try again."); }
      });
    },
  }));
  const previewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewGeneration = useRef(0);
  const hasUserPannedAwayRef = useRef(false);
  const cancelPreview = () => {
    previewGeneration.current += 1;
    if (previewTimer.current !== null) clearTimeout(previewTimer.current);
    previewTimer.current = null;
  };
  const beginManualExploration = () => {
    cancelPreview();
    hasUserPannedAwayRef.current = true;
    setIsHeadingFocused(false);
    onUserDragged?.();
  };
  const sendCameraCommand = (action: CameraAction) => {
    if (!camera.ready) return;
    beginManualExploration();
    webViewRef.current?.injectJavaScript(`window.cameraCommand && window.cameraCommand(${JSON.stringify(action)}); true;`);
  };
  const [mapUri, setMapUri] = useState<string>("");
  const [indoorPlanUris, setIndoorPlanUris] = useState<Record<string, string>>({});
  // Appearance changes must never change the WebView source or its identity.
  const mapSource = useMemo(() => ({ uri: mapUri }), [mapUri]);
  const theme = useAppTheme();
  const presentation = navigationPresentation(theme.preset, theme.increased, theme.resolvedTheme);
  const mapBackground = theme.dark ? { backgroundColor: presentation.tokens.background } : undefined;

  const {
    reduceMotionEnabled,
    boldTextEnabled,
    darkerSystemColorsEnabled,
    highTextContrastEnabled,
    reduceTransparencyEnabled,
    loaded: accessibilityLoaded,
  } = useAccessibilityPreferences();
  const increasedContrast = darkerSystemColorsEnabled || highTextContrastEnabled;
  const visualPreferencesScript = `
    if (window.setRouteColor) {
      window.setRouteColor(${JSON.stringify(theme.preset === "default" ? "#1d5962" : COLOR_VISION_PALETTES[theme.preset].primary)});
    }
    if (window.setMapUIPresentation) {
      window.setMapUIPresentation(${JSON.stringify(presentation.mapUI)});
    }
    if (window.setVisualAccessibility) {
      window.setVisualAccessibility(${boldTextEnabled}, ${increasedContrast}, ${reduceTransparencyEnabled});
    }
    if (window.setFloorLabelFontScale) {
      window.setFloorLabelFontScale(${fontSize * fontScale});
    }
    true;
  `;

  useEffect(() => {
    webViewRef.current?.injectJavaScript(visualPreferencesScript);
  }, [visualPreferencesScript]);

  useEffect(() => {
    webViewRef.current?.injectJavaScript(`
      if (window.setReduceMotion) {
        window.setReduceMotion(${!accessibilityLoaded || reduceMotionEnabled});
      }
      true;
    `);
  }, [accessibilityLoaded, reduceMotionEnabled]);

  const currentMarkerLat = userLatitude ?? latitude;
  const currentMarkerLng = userLongitude ?? longitude;
  const currentPositionRef = useRef({
    latitude: currentMarkerLat,
    longitude: currentMarkerLng,
  });
  currentPositionRef.current = {
    latitude: currentMarkerLat,
    longitude: currentMarkerLng,
  };
  const motionScript = `
    if (window.updateMotionSample) window.updateMotionSample(${JSON.stringify({
      latitude: currentMarkerLat, longitude: currentMarkerLng,
      accuracy, speed, heading: positionHeading != null && positionHeading >= 0 ? positionHeading : heading,
      timestamp: positionTimestamp,
    })}, ${JSON.stringify(route?.geometry ?? null)}, ${smoothPosition});
    true;
  `;
  useEffect(() => {
    if (camera.ready) webViewRef.current?.injectJavaScript(motionScript);
  }, [motionScript, camera.ready]);


  // Robust asset loader ensuring the file is downloaded locally before passing URI to WebView
  useEffect(() => {
    async function loadMapAsset() {
      try {
        const asset = Asset.fromModule(require("./leaflet.html"));
        if (!asset.downloaded) {
          await asset.downloadAsync();
        }
        if (asset.localUri) {
          setMapUri(asset.localUri);
        }
      } catch (error) {
        console.error("Failed to load Leaflet asset URI:", error);
      }
    }
    loadMapAsset();
  }, []);

  const hasRoute = !!route;
  useEffect(() => {
    indoorNavigationActiveRef.current = false;
    setActiveIndoorFloor(null);
    indoorFloorRef.current = route?.indoor?.startFloorId ?? route?.indoor?.entryFloorId;
    indoorPositionCallbackRef.current?.(false);
  }, [route?.indoor?.buildingId, route?.indoor?.roomId, route?.indoor?.entryNodeId]);

  useEffect(() => {
    const indoor = route?.indoor;
    setNeedsManualFloor(false);
    if (!indoor) return;

    const pressureFloors = (indoor.pressureProfile?.floors ?? []).filter((floor) =>
      Number.isFinite(floor.relativePressureHpa) &&
      (!!indoor.remoteFloorId || indoor.floors.some((candidate) => candidate.id === floor.floorId))
    );
    const startingPressureFloor = pressureFloors.find(
      (floor) => floor.floorId === (indoorFloorRef.current ?? indoor.startFloorId ?? indoor.entryFloorId)
    );
    if (!startingPressureFloor) {
      if (indoor.remoteFloorId) setNeedsManualFloor(true);
      console.warn(
        `${indoor.buildingName} has no calibrated pressure profile for the entrance floor; automatic floor changes are unavailable.`,
      );
      return;
    }

    let active = true;
    let baselinePressure: number | null = null;
    let currentFloorId = indoorFloorRef.current ?? indoor.startFloorId ?? indoor.entryFloorId;
    let candidateFloorId: string | null = null;
    let candidateSamples = 0;
    let candidateSince: number | null = null;
    let lastSampleTime: number | null = null;
    let subscription: ReturnType<typeof Barometer.addListener> | null = null;
    const samples: number[] = [];

    const median = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };
    const setFloorPlan = (floorId: string) => {
      currentFloorId = floorId;
      indoorFloorRef.current = floorId;
      if (indoorNavigationActiveRef.current) setActiveIndoorFloor({
        routeKey: `${indoor.buildingId}|${indoor.roomId}|${indoor.entryNodeId}`, floorId,
      });
      if (indoorNavigationActiveRef.current) indoorPositionCallbackRef.current?.(true, floorId);
      candidateFloorId = null;
      candidateSamples = 0;
      candidateSince = null;
      if (indoor.remoteFloorId) {
        webViewRef.current?.injectJavaScript(
          `if (window.setIndoorFloor) window.setIndoorFloor(${JSON.stringify(floorId)}); true;`,
        );
        return;
      }
      try {
        const floorGeometry = getIndoorFloorRouteGeometry(
          indoor.buildingId,
          indoor.roomId,
          floorId,
          currentPositionRef.current,
          indoorPreferencesRef.current.avoidStairs ?? indoor.avoidStairs,
          indoorPreferencesRef.current.preferElevator,
        );
        webViewRef.current?.injectJavaScript(
          `if (window.setIndoorFloor) window.setIndoorFloor(${JSON.stringify(floorId)}, ${JSON.stringify(floorGeometry)}); true;`,
        );
      } catch (routeError) {
        console.warn(`Unable to reroute ${indoor.buildingName} from the detected floor:`, routeError);
        webViewRef.current?.injectJavaScript(
          `if (window.setIndoorFloor) window.setIndoorFloor(${JSON.stringify(floorId)}); true;`,
        );
      }
    };

    Barometer.isAvailableAsync().then((available) => {
      if (!active) return;
      if (!available) {
        if (indoor.remoteFloorId) setNeedsManualFloor(true);
        console.warn(indoor.remoteFloorId
          ? `Barometer unavailable; choose the current floor in ${indoor.buildingName}.`
          : `Barometer unavailable; ${indoor.buildingName} will stay on the entrance floor.`);
        return;
      }

      Barometer.setUpdateInterval(100);
      subscription = Barometer.addListener(({ pressure, timestamp }) => {
        if (!Number.isFinite(pressure)) return;
        // Sensor timestamps are monotonic seconds on Android and iOS.
        const sampleTime = Number.isFinite(timestamp) ? Math.round(timestamp * 1000) : Date.now();
        if (lastSampleTime !== null && sampleTime <= lastSampleTime) return;
        const elapsed = lastSampleTime === null ? 0 : (sampleTime - lastSampleTime) / 1000;
        lastSampleTime = sampleTime;
        if (elapsed > 2) {
          samples.length = 0;
          candidateFloorId = null;
          candidateSamples = 0;
          candidateSince = null;
        }
        if (!indoorNavigationActiveRef.current) {
          const position = currentPositionRef.current;
          const entry = indoor.entryPoint;
          const nearEntrance = entry && Number.isFinite(position.latitude) && Number.isFinite(position.longitude) &&
            Number.isFinite(entry.latitude) && Number.isFinite(entry.longitude) &&
            getDistanceFromLatLonInMeters(position.latitude, position.longitude, entry.latitude, entry.longitude) <= 20;
          // Capture a baseline as soon as the starting floor is known, even if
          // the WebView has not yet activated the indoor overlay. Do not track
          // floor changes until the indoor route is active.
          if (baselinePressure !== null || (indoor.requiresEntry !== false && !nearEntrance)) {
            samples.length = 0;
            return;
          }
        }
        samples.push(pressure);
        if (samples.length > 5) samples.shift();
        if (samples.length < 5) return;

        const measuredPressure = median(samples);
        const sampleRange = Math.max(...samples) - Math.min(...samples);
        const sampleMean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
        const sampleVariance = samples.reduce((sum, value) => sum + (value - sampleMean) ** 2, 0) / samples.length;
        const stableForFloor = (floor: typeof startingPressureFloor) => {
          const rangeLimit = floor.windowRangeP95Hpa != null && Number.isFinite(floor.windowRangeP95Hpa) && floor.windowRangeP95Hpa >= 0
            ? Math.max(0.1, floor.windowRangeP95Hpa * 1.5) : 0.15;
          const varianceLimit = floor.windowVarianceP95Hpa2 != null && Number.isFinite(floor.windowVarianceP95Hpa2) && floor.windowVarianceP95Hpa2 >= 0
            ? Math.max(0.0016, floor.windowVarianceP95Hpa2 * 2.25) : 0.0025;
          return sampleRange <= rangeLimit && sampleVariance <= varianceLimit;
        };
        if (baselinePressure === null) {
          // Wait for a stable entrance-floor reading before using it as a reference.
          if (!stableForFloor(startingPressureFloor)) return;
          baselinePressure = measuredPressure;
          return;
        }

        const referencePressure = baselinePressure;
        // The profile stores pressure-drop magnitudes above Floor 1.
        const expectedPressures = pressureFloors.map((floor) => ({
          ...floor,
          pressure: referencePressure - (floor.relativePressureHpa - startingPressureFloor.relativePressureHpa),
        }));
        const closestFloor = expectedPressures.reduce((closest, candidate) =>
          Math.abs(measuredPressure - candidate.pressure) <
            Math.abs(measuredPressure - closest.pressure)
            ? candidate
            : closest
        );
        const currentFloor = expectedPressures.find(
          (floor) => floor.floorId === currentFloorId
        );
        if (closestFloor.floorId === currentFloorId || !currentFloor) {
          // Allow small sensor/weather drift to settle while the reading still
          // clearly belongs to the current floor. Stop adapting near a change.
          if (currentFloor && Math.abs(measuredPressure - currentFloor.pressure) < 0.15 && stableForFloor(currentFloor)) {
            // Preserve the previous drift rate per second at faster sensor rates.
            const driftGain = 1 - Math.exp(-0.0609 * Math.min(elapsed, 1));
            baselinePressure += driftGain * (measuredPressure - currentFloor.pressure);
          }
          candidateFloorId = null;
          candidateSamples = 0;
          candidateSince = null;
          return;
        }

        const closestError = Math.abs(measuredPressure - closestFloor.pressure);
        const currentError = Math.abs(measuredPressure - currentFloor.pressure);
        const nextClosestError = Math.min(...expectedPressures
          .filter((floor) => floor.floorId !== closestFloor.floorId)
          .map((floor) => Math.abs(measuredPressure - floor.pressure)));
        // Shift the recorded low/high range by the known starting floor. The
        // starting reading can itself lie anywhere within its recorded range.
        const stats = [closestFloor.lowDeltaHpa, closestFloor.highDeltaHpa,
          closestFloor.varianceHpa2, startingPressureFloor.lowDeltaHpa,
          startingPressureFloor.highDeltaHpa, startingPressureFloor.varianceHpa2];
        let low = -0.22, high = 0.22;
        if (stats.every((value) => value != null && Number.isFinite(value)) &&
            closestFloor.varianceHpa2! >= 0 && startingPressureFloor.varianceHpa2! >= 0) {
          // The recordings come from one visit; HVAC and device differences
          // can shift a floor outside the observed sample extremes.
          const allowance = 0.1 + 0.5 * Math.sqrt(closestFloor.varianceHpa2! + startingPressureFloor.varianceHpa2!);
          low = Math.min(-0.1, closestFloor.lowDeltaHpa! - startingPressureFloor.highDeltaHpa! - allowance);
          high = Math.max(0.1, closestFloor.highDeltaHpa! - startingPressureFloor.lowDeltaHpa! + allowance);
        }
        const delta = measuredPressure - closestFloor.pressure;
        if (delta < low || delta > high || currentError - closestError < 0.08 ||
            nextClosestError - closestError < 0.08 ||
            !stableForFloor(closestFloor)) {
          candidateFloorId = null;
          candidateSamples = 0;
          candidateSince = null;
          return;
        }

        if (candidateFloorId === closestFloor.floorId) {
          candidateSamples++;
        } else {
          candidateFloorId = closestFloor.floorId;
          candidateSamples = 1;
          candidateSince = sampleTime;
        }
        // Wait for both consecutive samples and a short time span, so a fast
        // sensor cannot switch floors on a burst or a single pressure spike.
        if (candidateSamples >= 3 && candidateSince !== null && sampleTime - candidateSince >= 400) {
          setFloorPlan(closestFloor.floorId);
        }
      });
    }).catch((sensorError) => {
      if (active) {
        if (indoor.remoteFloorId) setNeedsManualFloor(true);
        console.error(`Failed to start the ${indoor.buildingName} barometer:`, sensorError);
      }
    });

    return () => {
      active = false;
      subscription?.remove();
    };
  }, [
    route?.indoor?.buildingId,
    route?.indoor?.roomId,
    route?.indoor?.entryNodeId,
    route?.indoor?.entryFloorId,
    indoorPresenceSession,
    // A reroute updates startFloorId after a detected floor change. Keeping the
    // existing baseline avoids calibrating on a staircase or in an elevator.
  ]);

  const indoorRouteKey = route?.indoor
    ? `${route.indoor.buildingId}|${route.indoor.roomId}|${route.indoor.entryNodeId}` : null;
  const currentIndoorFloorId = activeIndoorFloor?.routeKey === indoorRouteKey ? activeIndoorFloor.floorId : undefined;
  const currentFloor = route?.indoor?.floors.find((floor) => floor.id === currentIndoorFloorId);
  const nearIndoorBuilding = isNearIndoorFloor(userLatitude, userLongitude, currentFloor?.plan.placement);

  useEffect(() => {
    const indoor = route?.indoor;
    const floor = indoor?.floors.find((candidate) => candidate.id === currentIndoorFloorId);
    if (!indoor || !floor) {
      setIndoorPlanUris({});
      return;
    }

    let active = true;
    setIndoorPlanUris({});
    if (indoor.remoteFloorId) {
      if (floor.id === indoor.remoteFloorId && indoor.remotePlanDataUri) {
        setIndoorPlanUris({ [floor.id]: indoor.remotePlanDataUri });
      }
      return () => { active = false; };
    }
    (async () => {
      try {
        const moduleId = getIndoorFloorPlanAssetModule(floor.plan.asset);
        if (moduleId === undefined) throw new Error(`The ${indoor.buildingName} ${floor.id} floor plan asset is missing.`);
        let asset = Asset.fromModule(moduleId);
        if (Platform.OS === "android" && asset.localUri && !asset.localUri.includes(":")) {
          asset = new Asset({ name: asset.name, type: asset.type, uri: asset.localUri });
        }
        if (!asset.downloaded) await asset.downloadAsync();
        const uri = Platform.OS === "web" ? asset.uri : asset.localUri;
        if (!uri) throw new Error(`The ${indoor.buildingName} ${floor.id} floor plan could not be loaded.`);
        const imageUri = Platform.OS === "web" ? uri :
          `data:image/${asset.type === "jpg" ? "jpeg" : asset.type};base64,${await new File(uri).base64()}`;
        if (active) setIndoorPlanUris((previous) => previous[floor.id] ? previous : { [floor.id]: imageUri });
      } catch (assetError) {
        if (active) console.error(`Failed to load ${indoor.buildingName} ${floor.id} floor plan:`, assetError);
      }
    })();

    return () => { active = false; };
  }, [route?.indoor?.buildingId, route?.indoor?.floors, route?.indoor?.remoteFloorId, route?.indoor?.remotePlanDataUri, currentIndoorFloorId]);

  useEffect(() => {
    const indoor = route?.indoor;
    if (!indoor || indoor.remoteFloorId || !currentIndoorFloorId || !shouldDownloadIndoorFloor({
      online: serverOnline, routeKey: indoorRouteKey, activeRouteKey: activeIndoorFloor?.routeKey,
      floorId: currentIndoorFloorId, nearBuilding: nearIndoorBuilding,
    })) return;
    const controller = new AbortController();
    void downloadIndoorFloor(indoor.buildingId, currentIndoorFloorId, controller.signal).then((data) => {
      if (data && !controller.signal.aborted) setIndoorPlanUris({ [currentIndoorFloorId]: data.plan_data_uri });
    }).catch((error) => {
      if (!controller.signal.aborted) console.warn("Unable to download the current indoor floor:", error);
    });
    return () => controller.abort();
  }, [route?.indoor?.buildingId, indoorRouteKey, activeIndoorFloor?.routeKey, currentIndoorFloorId, nearIndoorBuilding, serverOnline]);

  const indoorNavigationScript = `
    if (window.setIndoorNavigation) {
      window.setIndoorNavigation(
        ${JSON.stringify(route?.indoor ?? null)},
        ${JSON.stringify(indoorPlanUris)}
      );
    }
    true;
  `;
  useEffect(() => {
    if (camera.ready) webViewRef.current?.injectJavaScript(indoorNavigationScript);
  }, [indoorNavigationScript, camera.ready]);

  useEffect(() => {
    if (!camera.ready || !indoorPresenceFix) return;
    webViewRef.current?.injectJavaScript(
      `if (window.updateIndoorPresence) window.updateIndoorPresence(${JSON.stringify(indoorPresenceFix)}); true;`,
    );
  }, [camera.ready, indoorPresenceFix]);

  // Geometry and navigation IDs change on reroutes; the chosen destination does not.
  const routePreviewKey = route ? (route.previewKey ?? "active-route") : null;
  const summaryClearance = hasRoute ? controlsTop : 0;
  const controlPositionScript = `
    if (window.updateDirectionsExpanded) {
      window.updateDirectionsExpanded(${directionsExpanded}, ${hasRoute}, ${summaryClearance});
    }
    if (window.map) window.map.invalidateSize();
    true;
  `;
  useEffect(() => {
    webViewRef.current?.injectJavaScript(controlPositionScript);
  }, [controlPositionScript, camera.ready, mapHeight]);

  const layoutCurrent = controlLayout?.hasRoute === hasRoute &&
    controlLayout?.expanded === directionsExpanded && controlLayout?.clearance === summaryClearance;
  // Both screens supply measured planner + keyboard + recenter clearance.
  // Use max rather than adding the bottom inset again to that measured clearance.
  const panelBottom = Math.max(controlsBottom, insets.bottom + 12);
  const upperBoundary = Math.max(insets.top + 12, hasRoute ? Math.max(150, controlsTop) : 132,
    layoutCurrent ? controlLayout.leftBottom + 8 : 0);
  const shownFloor = visibleIndoorFloor?.routeKey === indoorRouteKey
    ? route?.indoor?.floors.find((floor) => floor.id === visibleIndoorFloor.floorId) : undefined;
  const chooseRemoteFloor = () => {
    const levels = route?.indoor?.remoteFloorLevels ?? [];
    const show = (index: number) => {
      const remaining = levels.slice(index);
      const shown = remaining.length > 3 ? remaining.slice(0, 2) : remaining;
      const buttons = shown.map((floor) => ({ text: floor.label, onPress: () => {
        if (!indoorRouteKey || !indoorNavigationActiveRef.current || floor.id === indoorFloorRef.current) return;
        indoorFloorRef.current = floor.id;
        setActiveIndoorFloor({ routeKey: indoorRouteKey, floorId: floor.id });
        indoorPositionCallbackRef.current?.(true, floor.id);
        webViewRef.current?.injectJavaScript(`if (window.setIndoorFloor) window.setIndoorFloor(${JSON.stringify(floor.id)}); true;`);
      } }));
      if (remaining.length > shown.length) buttons.push({ text: "More floors", onPress: () => show(index + shown.length) });
      Alert.alert("Choose your current floor", "Select the floor you are on.", buttons, { cancelable: true });
    };
    if (levels.length) show(0);
  };
  const availableControlsHeight = mapHeight > 0
    ? Math.max(0, mapHeight - upperBoundary - panelBottom) : MAP_CONTROLS_HEIGHT;
  const controlsHeight = Math.min(MAP_CONTROLS_HEIGHT, availableControlsHeight);


  const handleLoadEnd = () => {
    webViewRef.current?.injectJavaScript(`
      window.positionInterpolator = (${createPositionInterpolator.toString()})();
      true;
    `);
    webViewRef.current?.injectJavaScript(visualPreferencesScript);
    webViewRef.current?.injectJavaScript(`
      if (window.setReduceMotion) {
        window.setReduceMotion(${!accessibilityLoaded || reduceMotionEnabled});
      }
      if (window.initMap) {
        window.initMap(
          ${latitude},
          ${longitude},
          ${currentMarkerLat},
          ${currentMarkerLng},
          ${accuracy},
          ${JSON.stringify(route || null)},
          ${accessibilityMode}
        );
      }
      setTimeout(function() {
        if (window.map) {
          window.map.invalidateSize();
        }
      }, 300);
      true;
    `);
    webViewRef.current?.injectJavaScript(controlPositionScript);
    webViewRef.current?.injectJavaScript(motionScript);
  };

  const latestPosition = useRef({ currentMarkerLat, currentMarkerLng, accuracy, route });
  latestPosition.current = { currentMarkerLat, currentMarkerLng, accuracy, route };

  /**
   * Preview a newly selected destination, then switch to
   * heading-focused navigation and zoom into the user after 4 seconds.
   */
  useEffect(() => {
    cancelPreview();
    if (camera.ready && route && route.geometry && route.geometry.length > 0) {
      hasUserPannedAwayRef.current = false;

      const entryIndex = route.indoor?.entryPointIndex;
      const previewGeometry = entryIndex !== undefined && entryIndex >= 0 && entryIndex < route.geometry.length
        ? route.geometry.slice(0, entryIndex + 1) : route.geometry;
      const routeCoords = previewGeometry.map(
        (pt: [number, number]) => [pt[0], pt[1]]
      );

      webViewRef.current?.injectJavaScript(`
        window.manualCameraExploration = false;
        if (window.map) {
          if (window.smoothRotateToZero) {
            window.smoothRotateToZero();
          } else {
            window.map.setBearing(0);
          }

          var bounds = L.latLngBounds(
            ${JSON.stringify(routeCoords)}
          );

          window.map.fitBounds(bounds, {
            padding: [60, 60],
            maxZoom: 16,
            animate: !window.reduceMotionEnabled
          });
          window.map.invalidateSize();
        }
        true;
      `);

      const generation = previewGeneration.current;
      previewTimer.current = setTimeout(() => {
        if (hasUserPannedAwayRef.current || generation !== previewGeneration.current) return;
        previewTimer.current = null;
        const latest = latestPosition.current;

        setIsHeadingFocused(true);
        onHeadingModeChange?.(true);
        onPanBack?.();

        webViewRef.current?.injectJavaScript(`
          if (!window.manualCameraExploration) {
            if (window.setHeadingFocus) {
              window.setHeadingFocus(true);
            }

            if (window.updateMap) {
              window.updateMap(
                ${latest.currentMarkerLat},
                ${latest.currentMarkerLng},
                ${latest.accuracy},
                ${JSON.stringify(latest.route)}
              );
            }
            if (window.map) {
              window.map.invalidateSize();
            }
          }
          true;
        `);
      }, 4000);
    }
    return cancelPreview;
  }, [routePreviewKey, camera.ready]);

  useEffect(() => {
    if (!isHeadingFocused || heading === null || heading === undefined) return;
    webViewRef.current?.injectJavaScript(`
      if (window.setTargetHeading) {
        window.setTargetHeading(${heading});
      }
      true;
    `);
  }, [heading, isHeadingFocused]);

  useEffect(() => {
    if (recenterSignal !== undefined && recenterSignal > 0) {
      cancelPreview();
      const voiceId = pendingRecenter.current;
      pendingRecenter.current = null;
      webViewRef.current?.injectJavaScript(`
        if (${voiceId !== null} && window.voiceCameraCommand) {
          window.voiceCameraCommand('recenter', ${voiceId});
        } else if (window.resetView) {
          window.resetView();
        }
        if (window.map) {
          window.map.invalidateSize();
        }
        true;
      `);
    }
  }, [recenterSignal]);

  useEffect(() => {
    webViewRef.current?.injectJavaScript(`
      if (window.updateMap) {
        window.updateMap(
          ${currentMarkerLat},
          ${currentMarkerLng},
          ${accuracy},
          ${JSON.stringify(route || null)}
        );
      }
      true;
    `);
  }, [currentMarkerLat, currentMarkerLng, accuracy, route]);

  if (!mapUri) {
    return <View style={[styles.container, mapBackground]} />;
  }

  return (
    <View style={[styles.container, mapBackground]} onLayout={(event) => setMapHeight(event.nativeEvent.layout.height)}>
      <WebView<{}>
        ref={webViewRef}
        originWhitelist={["*"]}
        source={mapSource}
        style={styles.map}
        allowFileAccess={true}
        allowUniversalAccessFromFileURLs={true}
        allowFileAccessFromFileURLs={true}
        onLoadStart={() => {
          cameraReady.current = false;
          setVisibleIndoorFloor(null);
          finishVoice("Map reloaded. Try again.");
          cancelPreview();
          setCamera((previous) => ({ ...previous, ready: false }));
        }}
        onError={() => {
          cameraReady.current = false;
          setVisibleIndoorFloor(null);
          finishVoice("Map is unavailable. Try again.");
          cancelPreview();
          setCamera((previous) => ({ ...previous, ready: false }));
        }}
        onLoadEnd={handleLoadEnd}
        onMessage={(event: WebViewMessageEvent) => {
          const data = event.nativeEvent.data;
          if (data.startsWith("{")) {
            try {
              const state = JSON.parse(data);
              if (state.type === "INDOOR_FLOOR_VISIBLE") {
                if (typeof state.floorId === "string" && typeof state.routeKey === "string") {
                  setVisibleIndoorFloor({ floorId: state.floorId, routeKey: state.routeKey });
                } else if (state.floorId === null) {
                  setVisibleIndoorFloor(null);
                }
              }
              if (state.type === "VOICE_CAMERA_RESULT" && state.id === pendingVoice.current?.id && typeof state.message === "string") {
                finishVoice(state.message);
              }
              if (state.type === "MAP_CONTROLS_LAYOUT" &&
                  [state.top, state.leftBottom, state.clearance].every(Number.isFinite)) {
                setControlLayout(state);
              }
              if (["MAP_READY", "CAMERA_STATE", "CAMERA_COMMAND_COMPLETE"].includes(state.type) &&
                  [state.zoom, state.minZoom, state.maxZoom].every(Number.isFinite)) {
                cameraReady.current = true;
                setCamera({ ready: true, zoom: state.zoom, minZoom: state.minZoom, maxZoom: state.maxZoom });
              }
            } catch { /* Ignore messages outside the camera protocol. */ }
          } else if (data === "USER_DRAGGED") {
            beginManualExploration();
          } else if (data === "HEADING_LOCKED") {
            cancelPreview();
            hasUserPannedAwayRef.current = false;
            setIsHeadingFocused(true);
            onHeadingModeChange?.(true);
          } else if (data === "HEADING_UNLOCKED") {
            cancelPreview();
            hasUserPannedAwayRef.current = false;
            setIsHeadingFocused(false);
            onHeadingModeChange?.(false);
          } else if (data === "TOGGLE_MUTE") {
            onToggleMute?.();
          } else if (data === "OPEN_SETTINGS") {
            onOpenSettings?.();
          } else if (data === "INDOOR_ROUTE_ACTIVE") {
            indoorNavigationActiveRef.current = true;
            if (route?.indoor && indoorRouteKey) setActiveIndoorFloor({
              routeKey: indoorRouteKey,
              floorId: indoorFloorRef.current ?? route.indoor.startFloorId ?? route.indoor.entryFloorId,
            });
            indoorPositionCallbackRef.current?.(true, indoorFloorRef.current ?? route?.indoor?.entryFloorId);
            if (indoorFloorRef.current) {
              webViewRef.current?.injectJavaScript(
                `if (window.setIndoorFloor) window.setIndoorFloor(${JSON.stringify(indoorFloorRef.current)}); true;`,
              );
            }
          } else if (data === "INDOOR_ROUTE_INACTIVE") {
            indoorNavigationActiveRef.current = false;
            setActiveIndoorFloor(null);
            indoorPositionCallbackRef.current?.(false);
          } else if (data === "INDOOR_BUILDING_EXITED") {
            indoorFloorRef.current = route?.indoor?.entryFloorId;
            setIndoorPresenceSession((session) => session + 1);
            onIndoorBuildingExit?.();
          } else if (data === "INDOOR_PLAN_IMAGE_ERROR") {
            console.error("The map could not display the indoor floor plan image.");
          }
        }}
      />
      {shownFloor && (
        <View pointerEvents="none" accessible accessibilityLabel={`Map showing ${shownFloor.label}`}
          accessibilityLiveRegion="polite" style={styles.floorAnnouncement} />
      )}
      {needsManualFloor && currentIndoorFloorId && !!route?.indoor?.remoteFloorLevels?.length && (
        <TouchableOpacity accessibilityRole="button" accessibilityLabel="Choose your current floor"
          accessibilityHint="Select your floor to load its indoor directions." onPress={chooseRemoteFloor}
          style={[styles.floorButton, { top: controlsTop, right: insets.right + 12 },
            theme.dark && { backgroundColor: presentation.tokens.surface, borderColor: presentation.tokens.outline }]}>
          <Text style={[styles.floorButtonText, theme.dark && { color: presentation.tokens.text }]}>Choose floor</Text>
        </TouchableOpacity>
      )}
      <View pointerEvents="box-none" style={[styles.controls,
        { left: insets.left + 12, bottom: panelBottom, width: accessibilityMode ? MAP_CONTROLS_WIDTH : MAP_ZOOM_CONTROLS_WIDTH, height: controlsHeight }]}>
        <ScrollView style={styles.controlsViewport} contentContainerStyle={styles.controlsContent}
          scrollEnabled={availableControlsHeight < MAP_CONTROLS_HEIGHT}
          showsVerticalScrollIndicator={availableControlsHeight < MAP_CONTROLS_HEIGHT}
          keyboardShouldPersistTaps="handled" nestedScrollEnabled>
          <MapControls accessibilityMode={accessibilityMode} camera={camera} onCommand={sendCameraCommand} />
        </ScrollView>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  map: { width: "100%", height: "100%" },
  controlsViewport: { flex: 1 },
  controlsContent: { alignItems: "flex-start" },
  controls: { position: "absolute", maxWidth: "94%" },
  floorAnnouncement: { position: "absolute", width: 1, height: 1 },
  floorButton: { position: "absolute", minHeight: 48, paddingHorizontal: 14, justifyContent: "center",
    backgroundColor: "#fff", borderColor: "#666", borderWidth: 1, borderRadius: 8 },
  floorButtonText: { color: "#173e45", fontSize: 16, fontWeight: "600" },
});
