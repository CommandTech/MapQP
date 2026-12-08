import { createPositionInterpolator } from "../utils/position-interpolation";
import { useSettings } from "../context/settings-context";
import { useFocusEffect } from "expo-router";
import { Asset } from "expo-asset";
import { File } from "expo-file-system";
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { useAppTheme } from "../hooks/use-app-theme";
import { navigationPresentation } from "../theme/navigation-theme";
import { COLOR_VISION_PALETTES } from "../theme/color-vision-palettes";
import type { VoiceMapCommand } from "../utils/voice-map-command";
import { AppState, Platform, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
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
  heading?: number | null;
  route?: RoutePlan | null;
  directionsExpanded?: boolean;
  accessibilityMode?: boolean;
  recenterSignal?: number;
  onUserDragged?: () => void;
  onHeadingModeChange?: (isFocused: boolean) => void;
  onIndoorPositionChange?: (active: boolean, floorId?: string) => void;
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
  heading,
  route,
  directionsExpanded = false,
  accessibilityMode = false,
  recenterSignal,
  onUserDragged,
  onHeadingModeChange,
  onIndoorPositionChange,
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
    indoorFloorRef.current = route?.indoor?.startFloorId ?? route?.indoor?.entryFloorId;
    indoorPositionCallbackRef.current?.(false);
  }, [route?.indoor?.buildingId, route?.indoor?.roomId, route?.indoor?.entryNodeId]);

  useEffect(() => {
    const indoor = route?.indoor;
    if (!indoor) return;

    const pressureFloors = (indoor.pressureProfile?.floors ?? []).filter((floor) =>
      Number.isFinite(floor.relativePressureHpa) &&
      indoor.floors.some((candidate) => candidate.id === floor.floorId)
    );
    const entryPressureOffset = pressureFloors.find(
      (floor) => floor.floorId === (indoor.startFloorId ?? indoor.entryFloorId)
    )?.relativePressureHpa;
    if (entryPressureOffset === undefined) {
      console.warn(
        `${indoor.buildingName} has no calibrated pressure profile for the entrance floor; automatic floor changes are unavailable.`,
      );
      return;
    }

    let active = true;
    let baselinePressure: number | null = null;
    let currentFloorId = indoor.startFloorId ?? indoor.entryFloorId;
    let candidateFloorId: string | null = null;
    let candidateSamples = 0;
    let subscription: ReturnType<typeof Barometer.addListener> | null = null;
    const samples: number[] = [];

    const median = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };
    const setFloorPlan = (floorId: string) => {
      currentFloorId = floorId;
      indoorFloorRef.current = floorId;
      if (indoorNavigationActiveRef.current) indoorPositionCallbackRef.current?.(true, floorId);
      candidateFloorId = null;
      candidateSamples = 0;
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
        console.warn(`Barometer unavailable; ${indoor.buildingName} will stay on the entrance floor.`);
        return;
      }

      Barometer.setUpdateInterval(500);
      subscription = Barometer.addListener(({ pressure }) => {
        if (!Number.isFinite(pressure)) return;
        if (!indoorNavigationActiveRef.current) {
          samples.length = 0;
          return;
        }
        samples.push(pressure);
        if (samples.length > 9) samples.shift();
        if (samples.length < 9) return;

        const measuredPressure = median(samples);
        if (baselinePressure === null) {
          // Wait for a stable entrance-floor reading before using it as a reference.
          if (Math.max(...samples) - Math.min(...samples) > 0.15) return;
          baselinePressure = measuredPressure;
          return;
        }

        const referencePressure = baselinePressure;
        // The profile stores pressure-drop magnitudes above Floor 1.
        const expectedPressures = pressureFloors.map((floor) => ({
          floorId: floor.floorId,
          pressure: referencePressure - (floor.relativePressureHpa - entryPressureOffset),
        }));
        const closestFloor = expectedPressures.reduce((closest, candidate) =>
          Math.abs(measuredPressure - candidate.pressure) <
            Math.abs(measuredPressure - closest.pressure)
            ? candidate
            : closest
        );
        const currentPressure = expectedPressures.find(
          (floor) => floor.floorId === currentFloorId
        )?.pressure;
        if (closestFloor.floorId === currentFloorId || currentPressure === undefined) {
          candidateFloorId = null;
          candidateSamples = 0;
          return;
        }

        const closestError = Math.abs(measuredPressure - closestFloor.pressure);
        const currentError = Math.abs(measuredPressure - currentPressure);
        const nextClosestError = Math.min(...expectedPressures
          .filter((floor) => floor.floorId !== closestFloor.floorId)
          .map((floor) => Math.abs(measuredPressure - floor.pressure)));
        // Recorded Unity Hall windows varied by up to about 0.15 hPa from
        // their calibrated floor; reject readings farther from every floor.
        if (closestError > 0.17 || currentError - closestError < 0.18 ||
            nextClosestError - closestError < 0.18 ||
            Math.max(...samples) - Math.min(...samples) > 0.15) {
          candidateFloorId = null;
          candidateSamples = 0;
          return;
        }

        if (candidateFloorId === closestFloor.floorId) {
          candidateSamples++;
        } else {
          candidateFloorId = closestFloor.floorId;
          candidateSamples = 1;
        }
        // Require six seconds of consistent readings before changing the map.
        if (candidateSamples >= 12) setFloorPlan(closestFloor.floorId);
      });
    }).catch((sensorError) => {
      if (active) console.error(`Failed to start the ${indoor.buildingName} barometer:`, sensorError);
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
    route?.indoor?.startFloorId,
  ]);

  useEffect(() => {
    const indoor = route?.indoor;
    if (!indoor) {
      setIndoorPlanUris({});
      return;
    }

    let active = true;
    setIndoorPlanUris({});
    indoor.floors.forEach(async (floor) => {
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
        if (active) setIndoorPlanUris((previous) => ({ ...previous, [floor.id]: imageUri }));
      } catch (assetError) {
        if (active) console.error(`Failed to load ${indoor.buildingName} ${floor.id} floor plan:`, assetError);
      }
    });

    return () => { active = false; };
  }, [route?.indoor?.buildingId, route?.indoor?.floors]);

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
  const indoorRouteKey = route?.indoor
    ? `${route.indoor.buildingId}|${route.indoor.roomId}|${route.indoor.entryNodeId}` : null;
  const shownFloor = visibleIndoorFloor?.routeKey === indoorRouteKey
    ? route?.indoor?.floors.find((floor) => floor.id === visibleIndoorFloor.floorId) : undefined;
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
            indoorPositionCallbackRef.current?.(true, indoorFloorRef.current ?? route?.indoor?.entryFloorId);
          } else if (data === "INDOOR_ROUTE_INACTIVE") {
            indoorNavigationActiveRef.current = false;
            indoorPositionCallbackRef.current?.(false);
          } else if (data === "INDOOR_PLAN_IMAGE_ERROR") {
            console.error("The map could not display the indoor floor plan image.");
          }
        }}
      />
      {shownFloor && (
        <View pointerEvents="none" accessible accessibilityLabel={`Map showing ${shownFloor.label}`}
          accessibilityLiveRegion="polite" style={styles.floorAnnouncement} />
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
});
