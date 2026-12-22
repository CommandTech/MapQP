import { generateRouteDirections, formatDirectionInstruction } from "./navigation-directions";
export { generateDirections, formatDirectionInstruction } from "./navigation-directions";
import type { NavigationStartupSession } from "../hooks/use-navigation-start-focus";
import { useSettings } from "@/context/settings-context";
import * as SecureStore from "expo-secure-store";
import * as Haptics from "expo-haptics";
import * as Location from "expo-location";
import { managedSpeechEngine } from "./managed-speech";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Alert, AppState, Platform, Vibration } from "react-native";
import { getMotionHeading, getRelaxedRoutingPreferences, getRoutingPreferences, routeBetween, WalkingRoute, RoutingPreferences } from "./routing";
import { useFocusEffect } from "expo-router";

import { NavigationSpeech, initialSpeechStages, type StepSpeechStage } from "./navigation-speech";
import { syncBackgroundNavigation, stopBackgroundNavigation, getSavedBackgroundRoute } from "./background-navigation";
import { addNavigationExitListener, consumeNavigationExit } from "../../modules/navigation-notification";
import { getIndoorRoomRoute, getIndoorRoomRouteFromFloor, getNearbyIndoorStart, hasIndoorRoomRoutingData, type IndoorRouteDescriptor } from "./indoor-routing";
import { applyRemoteIndoorFloor, fetchRemoteIndoorFloor, type PendingIndoorRoute } from "./remote-indoor-route";
import { isNearIndoorFloor } from "./indoor-floor-download";
import { isServerOnline, subscribeServerStatus } from "./server-status";

export type Point = {
  latitude: number;
  longitude: number;
  label: string;
};

export type RoutePlan = WalkingRoute & {
  previewKey?: string;
  navigationId?: string;
  backgroundRevision?: number;
  arrivalTime: number;
  origin: Point;
  destination: Point;
  indoor?: IndoorRouteDescriptor;
  pendingIndoor?: PendingIndoorRoute;
};

export type Building = {
  id: string;
  name: string;
  entrances: readonly {
    latitude: number;
    longitude: number;
    name: string;
    floor?: number;
    accessibility: boolean;
  }[];
  indoorBuildingId?: string;
  indoorRoomId?: string;
  indoorFloor?: string;
  indoorFloorId?: string;
  indoorRooms?: readonly Building[];
};

export type Coordinates = {
  latitude: number;
  longitude: number;
  accuracy: number;
  altitude: number | null;
  altitudeAccuracy: number | null;
  heading: number | null;
  speed: number | null;
  timestamp: number;
  indoorPresenceFix?: { latitude: number; longitude: number; accuracy: number | null; timestamp: number };
};

type KalmanState = {
  lat: number;
  lng: number;
  variance: number;
  timestamp: number;
  consecutiveOutliers: number;
};

export type DirectionStep = {
  instruction: string;
  pointIndex: number;
  turnDegrees?: number;
  continuation?: string;
};

type OrientationPrompt = {
  direction: "left" | "right" | "around";
  timestamp: number;
};

type RouteCandidate = WalkingRoute & {
  origin: Point;
  destination: Point;
  indoor?: IndoorRouteDescriptor;
  pendingIndoor?: PendingIndoorRoute;
};

const BASE_MAX_SAMPLE_AGE_MS = 20_000;
const OFF_ROUTE_THRESHOLD_METERS = 7;
const CAMPUS_CENTER = { latitude: 42.2744, longitude: -71.8075 };
const LAST_LOCATION_STORAGE_KEY = "wpi_map_last_location";

export function parseBuildingData(rawBuildings: any[]): Building[] {
  if (!Array.isArray(rawBuildings)) {
    console.error("Expected an array for rawBuildings, but received:", typeof rawBuildings);
    return [];
  }

  return rawBuildings.map((building) => {
    const name = building.name || (Array.isArray(building) ? building[0] : "");
    const rawEntrances = building.entrances || (Array.isArray(building) ? building[1] : []);

    const entrances = (Array.isArray(rawEntrances) ? rawEntrances : []).map((entrance: any) => {
      if (Array.isArray(entrance)) {
        // Tuple format support: [latitude, longitude, name, floor, accessibility]
        return {
          latitude: entrance[0],
          longitude: entrance[1],
          name: entrance[2],
          floor: entrance[3],
          accessibility: entrance[4],
        };
      } else {
        // Object format support from wpi-buildings.json
        return {
          latitude: entrance.latitude,
          longitude: entrance.longitude,
          name: entrance.name || "Main Entrance",
          floor: entrance.floor,
          accessibility: !!entrance.accessibility,
        };
      }
    });

    return {
      id: name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, ''),
      name,
      entrances,
    };
  });
}

export function getSimilarityScore(str1: string, str2: string): number {
  const a = str1.toLowerCase().trim();
  const b = str2.toLowerCase().trim();
  if (a.length === 0) return b.length === 0 ? 1 : 0;
  if (b.length === 0) return 0;

  const matrix = Array.from({ length: b.length + 1 }, () => new Array(a.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) matrix[0][i] = i;
  for (let j = 0; j <= b.length; j++) matrix[j][0] = j;
  for (let j = 1; j <= b.length; j++) {
    for (let i = 1; i <= a.length; i++) {
      matrix[j][i] = b[j - 1] === a[i - 1]
        ? matrix[j - 1][i - 1]
        : Math.min(matrix[j - 1][i - 1] + 1, matrix[j][i - 1] + 1, matrix[j - 1][i] + 1);
    }
  }
  const distance = matrix[b.length][a.length];
  return (Math.max(a.length, b.length) - distance) / Math.max(a.length, b.length);
}

function deg2rad(deg: number): number {
  return deg * (Math.PI / 180);
}

export function getDistanceFromLatLonInMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = deg2rad(lat2 - lat1);
  const dLon = deg2rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(deg2rad(lat1)) * Math.cos(deg2rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function getBearing(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLon = deg2rad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(deg2rad(lat2));
  const x = Math.cos(deg2rad(lat1)) * Math.sin(deg2rad(lat2)) - Math.sin(deg2rad(lat1)) * Math.cos(deg2rad(lat2)) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function formatDistance(meters: number, units: "imperial" | "metric" = "metric"): string {
  if (units === "imperial") {
    const feet = meters * 3.28084;
    if (feet < 5280) return `${Math.round(feet)} ft`;
    return `${(feet / 5280).toFixed(1)} mi`;
  }
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(1)} km`;
}

export function formatArrivalTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatDuration(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
}

export function formatInstructionWithDistance(instruction: string, distMeters: number, units: "imperial" | "metric" = "metric", isCurrentStep = true): string {
  const message = instruction === "Arrive at destination"
    ? "You will arrive at your destination"
    : instruction;
  return isCurrentStep && distMeters <= 5 ? `${message} now` : `${message} in ${formatDistance(distMeters, units)}`;
}

export function getDistanceToStepPoint(geometry: [number, number][], currentIndex: number, targetIndex: number, userLat?: number, userLng?: number): number {
  if (!geometry || currentIndex >= targetIndex) return 0;
  let totalMeters = 0;
  let startSegment = currentIndex;
  if (userLat !== undefined && userLng !== undefined && currentIndex + 1 < geometry.length) {
    totalMeters += getDistanceFromLatLonInMeters(userLat, userLng, ...geometry[currentIndex + 1]);
    startSegment = currentIndex + 1;
  }
  for (let i = startSegment; i < targetIndex && i < geometry.length - 1; i++) totalMeters += getDistanceFromLatLonInMeters(...geometry[i], ...geometry[i + 1]);
  return Math.round(totalMeters);
}

export function getSegmentDistance(geometry: [number, number][], startIndex: number, endIndex: number): number {
  if (!geometry || startIndex >= endIndex) return 0;
  let totalMeters = 0;
  for (let i = startIndex; i < endIndex && i < geometry.length - 1; i++) totalMeters += getDistanceFromLatLonInMeters(...geometry[i], ...geometry[i + 1]);
  return Math.round(totalMeters);
}

function getClosestPointOnSegment(p: { lat: number; lng: number }, a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const cosLat = Math.cos(deg2rad(a.lat));
  const px = (p.lng - a.lng) * cosLat;
  const py = p.lat - a.lat;
  const bx = (b.lng - a.lng) * cosLat;
  const by = b.lat - a.lat;
  const lengthSquared = bx * bx + by * by;
  if (lengthSquared === 0) return { lat: a.lat, lng: a.lng, distance: getDistanceFromLatLonInMeters(p.lat, p.lng, a.lat, a.lng) };
  const t = Math.max(0, Math.min(1, (px * bx + py * by) / lengthSquared));
  const lat = a.lat + t * by;
  const lng = a.lng + t * (b.lng - a.lng);
  return { lat, lng, distance: getDistanceFromLatLonInMeters(p.lat, p.lng, lat, lng) };
}

function snapToRouteGeometry(userLat: number, userLng: number, geometry: [number, number][], snapThresholdMeters = 3) {
  if (!geometry || geometry.length < 2) return { lat: userLat, lng: userLng, index: 0 };
  let bestPoint = { lat: userLat, lng: userLng };
  let minDistance = Infinity;
  let bestIndex = 0;
  for (let i = 0; i < geometry.length - 1; i++) {
    const closest = getClosestPointOnSegment({ lat: userLat, lng: userLng }, { lat: geometry[i][0], lng: geometry[i][1] }, { lat: geometry[i + 1][0], lng: geometry[i + 1][1] });
    if (closest.distance < minDistance) {
      minDistance = closest.distance;
      bestPoint = closest;
      bestIndex = i;
    }
  }
  return minDistance <= snapThresholdMeters ? { ...bestPoint, index: bestIndex } : { lat: userLat, lng: userLng, index: bestIndex };
}

// Latitude and longitude alone cannot distinguish stacked indoor floors.
function routeProgressRange(route: RoutePlan, floorId?: string): { start: number; end: number } {
  const last = Math.max(0, route.geometry.length - 1);
  const indoor = route.indoor;
  if (!indoor) return { start: 0, end: last };
  const entry = Math.max(0, Math.min(last, indoor.entryPointIndex));
  if (!floorId) return { start: 0, end: entry };
  const changes = indoor.floorChanges ?? [];
  let start = entry;
  let currentFloor = indoor.startFloorId ?? indoor.entryFloorId;
  for (const change of changes) {
    const boundary = Math.max(start, Math.min(last, change.pointIndex));
    if (currentFloor === floorId) return { start, end: boundary };
    start = boundary;
    currentFloor = change.floorId;
  }
  return currentFloor === floorId ? { start, end: last } : { start: entry, end: entry };
}

function isAtIndoorRoom(route: RoutePlan, location: Coordinates | null, floorId: string | undefined, now: number): boolean {
  if (!route.indoor || !floorId || floorId !== route.indoor.destinationFloorId || !location ||
      !Number.isFinite(location.latitude) || !Number.isFinite(location.longitude) ||
      !Number.isFinite(location.timestamp) || now - location.timestamp > BASE_MAX_SAMPLE_AGE_MS ||
      !Number.isFinite(route.destination.latitude) || !Number.isFinite(route.destination.longitude)) return false;
  return getDistanceFromLatLonInMeters(location.latitude, location.longitude,
    route.destination.latitude, route.destination.longitude) <= 5;
}

function isUserOffRoute(userLat: number, userLng: number, geometry: [number, number][], accuracy?: number | null): boolean {
  if (!geometry.length) return false;
  let distance = getDistanceFromLatLonInMeters(userLat, userLng, ...geometry[0]);
  for (let i = 0; i < geometry.length - 1; i++) {
    distance = Math.min(distance, getClosestPointOnSegment({ lat: userLat, lng: userLng },
      { lat: geometry[i][0], lng: geometry[i][1] }, { lat: geometry[i + 1][0], lng: geometry[i + 1][1] }).distance);
  }
  // Allow extra room for imprecise fixes while keeping accurate fixes responsive.
  const threshold = Number.isFinite(accuracy) ? Math.max(OFF_ROUTE_THRESHOLD_METERS, Math.min(15, accuracy!)) : OFF_ROUTE_THRESHOLD_METERS;
  return distance > threshold;
}

function processAdvancedCoordinates(incomingSample: Coordinates, previousStateRef: React.MutableRefObject<KalmanState | null>, indoor = false): Coordinates | null {
  const accuracy = Math.max(incomingSample.accuracy || 2, 2);
  if (accuracy > (indoor ? 60 : 20) && !previousStateRef.current) return null;
  if (!previousStateRef.current) {
    previousStateRef.current = { lat: incomingSample.latitude, lng: incomingSample.longitude, variance: accuracy ** 2, timestamp: incomingSample.timestamp, consecutiveOutliers: 0 };
    return incomingSample;
  }
  const previous = previousStateRef.current;
  const dt = Math.max(0.1, (incomingSample.timestamp - previous.timestamp) / 1000);
  if (dt > BASE_MAX_SAMPLE_AGE_MS / 1000) {
    previousStateRef.current = { lat: incomingSample.latitude, lng: incomingSample.longitude, variance: accuracy ** 2, timestamp: incomingSample.timestamp, consecutiveOutliers: 0 };
    return incomingSample;
  }
  const distanceMoved = getDistanceFromLatLonInMeters(previous.lat, previous.lng, incomingSample.latitude, incomingSample.longitude);
  if (distanceMoved / dt > 6.5 && distanceMoved > 15 && accuracy > 8) {
    previous.consecutiveOutliers += 1;
    if (previous.consecutiveOutliers < 3) return { ...incomingSample, latitude: previous.lat, longitude: previous.lng, accuracy: Math.sqrt(previous.variance) };
  }
  previous.consecutiveOutliers = 0;
  // Indoor fixes tend to be less accurate. Account for movement over time
  // without letting frequent fixes drive the gain toward zero and leave the
  // marker far behind the user. Scale measurement variance by elapsed time
  // so higher fix rates do not cause additional GPS jitter. Preserve the
  // outdoor filter as it was.
  const predictedVariance = previous.variance + (indoor ? 36 * dt : (1.5 * dt) ** 2);
  const measurementVariance = indoor ? accuracy ** 2 / dt : accuracy ** 2;
  const gain = predictedVariance / (predictedVariance + measurementVariance);
  const latitude = previous.lat + gain * (incomingSample.latitude - previous.lat);
  const longitude = previous.lng + gain * (incomingSample.longitude - previous.lng);
  const variance = (1 - gain) * predictedVariance;
  previousStateRef.current = { lat: latitude, lng: longitude, variance, timestamp: incomingSample.timestamp, consecutiveOutliers: 0 };
  return { ...incomingSample, latitude, longitude, accuracy: Math.max(2, Math.min(Math.sqrt(variance), 2)) };
}

function fastestRoute(routes: RouteCandidate[]): RouteCandidate {
  return routes.reduce((fastest, candidate) => (candidate.routingCost ?? candidate.distance) < (fastest.routingCost ?? fastest.distance) ? candidate : fastest);
}

export function useMapNavigation(buildings: Building[]) {
  const [isFocused, setIsFocused] = useState(false);
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const foregroundRef = useRef(AppState.currentState === "active");
  const [speechListening, setSpeechListening] = useState(false);
  const [politeAnnouncement, setPoliteAnnouncement] = useState({ text: "", revision: 0 });
  const speechRef = useRef<NavigationSpeech | null>(null);
  if (!speechRef.current) speechRef.current = new NavigationSpeech(managedSpeechEngine, (text) => {
    setPoliteAnnouncement((previous) => ({ text, revision: previous.revision + 1 }));
  });
  const navigationSpeech = speechRef.current;
  const audioMutedRef = useRef(false);
  const [startupSession, setStartupSession] = useState<NavigationStartupSession | null>(null);
  const startupSessionRef = useRef<NavigationStartupSession | null>(null);
  const [pickerDismissed, setPickerDismissed] = useState(true);
  const pickerDismissedRef = useRef(true);
  const onPickerTransition = useCallback((dismissed: boolean) => {
    pickerDismissedRef.current = dismissed;
    setPickerDismissed(dismissed);
  }, []);
  const [focusSpeechSession, setFocusSpeechSession] = useState<NavigationStartupSession | null>(null);
  const spokenDestinationRef = useRef<string | null>(null);
  const speechGeometryRef = useRef<[number, number][] | null>(null);

  useFocusEffect(
    useCallback(() => {
      foregroundRef.current = AppState.currentState === "active";
      setForeground(foregroundRef.current);
      navigationSpeech.setEnabled(foregroundRef.current);
      setIsFocused(true);
      // Stop incompatible speech immediately on the native event, before React
      // finishes rendering the provider's corresponding preference update.
      const reader = AccessibilityInfo.addEventListener("screenReaderChanged", (enabled) => {
        navigationSpeech.setMode(enabled ? "screen-reader" : "tts");
      });
      const appState = AppState.addEventListener("change", (state) => {
        foregroundRef.current = state === "active";
        setForeground(foregroundRef.current);
        // Foreground detection is refreshed by SettingsProvider. Wait for it
        // rather than reviving speech using a potentially stale OFF reading.
        if (state !== "active") {
          if (startupSessionRef.current) startupSessionRef.current.cancelled = true;
          navigationSpeech.setMode(null);
        }
        navigationSpeech.setEnabled(state === "active");
      });
      return () => {
        if (startupSessionRef.current) startupSessionRef.current.cancelled = true;
        setIsFocused(false);
        navigationSpeech.setEnabled(false);
        reader.remove();
        appState.remove();
      };
    }, [navigationSpeech])
  );
  const onVoiceListeningChange = useCallback((listening: boolean) => {
    setSpeechListening(listening);
    return navigationSpeech.setListening(listening);
  }, [navigationSpeech]);

  const kalmanStateRef = useRef<KalmanState | null>(null);
  const initialLocationSet = useRef(false);
  const spokenStagesRef = useRef<Record<number, StepSpeechStage>>({});
  const orientationPromptRef = useRef<OrientationPrompt | null>(null);
  const [coordinates, setCoordinates] = useState<Coordinates | null>(null);
  const [mapCenter, setMapCenter] = useState(CAMPUS_CENTER);
  const [error, setError] = useState("");
  const [isAudioMuted, setIsAudioMuted] = useState(false);
  const [destinationBuilding, setDestinationBuilding] = useState("");
  const [route, setRoute] = useState<RoutePlan | null>(null);
  const completedIndoorRouteRef = useRef<RoutePlan | null>(null);
  const activeRouteRef = useRef(route);
  activeRouteRef.current = route;
  const indoorPositionRef = useRef<{ buildingId: string; roomId: string; floorId: string } | null>(null);
  const [indoorNavigationActive, setIndoorNavigationActive] = useState(false);
  const [detectedIndoorFloor, setDetectedIndoorFloor] = useState<string | undefined>();
  const [remoteRefresh, setRemoteRefresh] = useState(0);
  const remoteAppliedRefresh = useRef(0);
  const lastRemoteRerouteAttempt = useRef(0);
  const serverOnline = useSyncExternalStore(subscribeServerStatus, isServerOnline, isServerOnline);
  const onIndoorPositionChange = useCallback((active: boolean, floorId?: string) => {
    const indoor = activeRouteRef.current?.indoor;
    const previousPosition = indoorPositionRef.current;
    indoorPositionRef.current = active && indoor && floorId
      ? { buildingId: indoor.buildingId, roomId: indoor.roomId, floorId }
      : null;
    setIndoorNavigationActive(indoorPositionRef.current !== null);
    setDetectedIndoorFloor(indoorPositionRef.current?.floorId);
    if (previousPosition && indoorPositionRef.current &&
        previousPosition.buildingId === indoorPositionRef.current.buildingId &&
        previousPosition.roomId === indoorPositionRef.current.roomId &&
        previousPosition.floorId !== indoorPositionRef.current.floorId) {
      offRouteCountRef.current = 0;
      if (!indoor?.remoteFloorId) void planRouteRef.current(latestLocationRef.current ?? undefined);
    }
  }, []);
  const [routeDestinationBuilding, setRouteDestinationBuilding] = useState<string | null>(null);
  const [, setRouteLoading] = useState(false);
  const [routeError, setRouteError] = useState("");
  // A journey starts with an explicit destination selection, not each reroute.
  const surveyJourneyRef = useRef<{ completed: boolean } | null>(null);
  const surveyRouteJourneyRef = useRef<{ completed: boolean } | null>(null);
  const [surveyVisible, setSurveyVisible] = useState(false);
  const dismissSurvey = useCallback(() => setSurveyVisible(false), []);
  const [routeAlternative, setRouteAlternative] = useState<(keyof RoutingPreferences)[] | null>(null);
  const alternativeAnswerRef = useRef<((accepted: boolean) => void) | null>(null);
  const answerRouteAlternative = useCallback((accepted: boolean) => {
    const answer = alternativeAnswerRef.current;
    alternativeAnswerRef.current = null;
    setRouteAlternative(null);
    answer?.(accepted);
  }, []);
  const indoorStartAnswerRef = useRef<((value: string | null) => void) | null>(null);
  useEffect(() => () => { alternativeAnswerRef.current?.(false); }, []);
  const [routeSteps, setRouteSteps] = useState<DirectionStep[]>([]);
  const [currentRouteIndex, setCurrentRouteIndex] = useState(0);
  const [showRecenter, setShowRecenter] = useState(false);
  const [recenterSignal, setRecenterSignal] = useState(0);
  const [routeLoadingProgress, setRouteLoadingProgress] = useState(0);
  const [currentHeading, setCurrentHeading] = useState<number | null>(null);

  const progressAnimationRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const autoRouteKeyRef = useRef("");
  const routeGeometryRef = useRef<[number, number][] | null>(null);
  const isReroutingRef = useRef(false);
  const destinationBuildingRef = useRef(destinationBuilding);
  const isRouteCancelledRef = useRef(false);
  const offRouteCountRef = useRef(0);
  const lastOffRouteFixRef = useRef(0);
  const motionFixRef = useRef<Coordinates | null>(null);
  const latestLocationRef = useRef<Coordinates | null>(null);
  const motionHeadingRef = useRef<number | undefined>(undefined);
  const showRecenterRef = useRef(showRecenter);
  const {
    navigationMode,
    repeatGuidanceEnabled,
    repeatGuidanceSeconds, guidanceDistance, guidanceRate, guidanceVolume, guidanceVoice, manageSpeechAudio, arrivalSpeech, arrivalVibration, turnVibration, rerouteVibration,
    distanceUnits,
    directionStyle,
    avoidIndoorRoutes,
    avoidInaccessibleCrosswalks,
    avoidStairs = false,
    deviceAccessibility,
    batterySaverEnabled = false,
  } = useSettings();
  navigationSpeech.setVoiceSettings(guidanceRate, guidanceVolume, guidanceVoice, manageSpeechAudio);
  const rerouteVibrationRef = useRef(rerouteVibration);
  rerouteVibrationRef.current = rerouteVibration;
  const trackingEnabled = isFocused && foreground;
  const hasActiveRoute = route !== null;
  const needsPreciseLocation = hasActiveRoute || coordinates === null;
  const lastLocationSave = useRef(0);
  const readerStatus = deviceAccessibility.detectionStatus.screenReaderEnabled;
  const readerEnabled = deviceAccessibility.screenReaderEnabled;
  useEffect(() => {
    navigationSpeech.setMode(foreground && readerStatus === "available"
      ? readerEnabled ? "screen-reader" : "tts" : null);
  }, [foreground, readerStatus, readerEnabled, navigationSpeech]);
  const routingPreferencesRef = useRef({ navigationMode, avoidStairs, avoidIndoorRoutes, avoidInaccessibleCrosswalks });
  routingPreferencesRef.current = { navigationMode, avoidStairs, avoidIndoorRoutes, avoidInaccessibleCrosswalks };
  const routePolicyRef = useRef<{ buildingId: string; accessibleOnly: boolean; avoidIndoorRoutes: boolean; avoidInaccessibleCrosswalks: boolean } | null>(null);
  const routeRequestIdRef = useRef(0);
  useEffect(() => () => { routeRequestIdRef.current += 1; }, []);

  useEffect(() => { destinationBuildingRef.current = destinationBuilding; }, [destinationBuilding]);
  useEffect(() => { showRecenterRef.current = showRecenter; }, [showRecenter]);
  useEffect(() => { routeGeometryRef.current = route?.geometry ?? null; }, [route]);

  const clearRoute = useCallback((completed = false) => {
    indoorStartAnswerRef.current?.(null);
    indoorStartAnswerRef.current = null;
    indoorPositionRef.current = null;
    setIndoorNavigationActive(false);
    surveyJourneyRef.current = null;
    surveyRouteJourneyRef.current = null;
    if (!completed) setSurveyVisible(false);
    void stopBackgroundNavigation().catch(error => console.warn("Unable to stop background navigation", error));
    answerRouteAlternative(false);
    isRouteCancelledRef.current = true;
    routeRequestIdRef.current += 1;
    routePolicyRef.current = null;
    setRouteLoading(false);
    destinationBuildingRef.current = "";
    autoRouteKeyRef.current = "";
    routeGeometryRef.current = null;
    isReroutingRef.current = false;
    if (!completed) {
      completedIndoorRouteRef.current = null;
      navigationSpeech.cancel();
    }
    if (startupSessionRef.current) startupSessionRef.current.cancelled = true;
    startupSessionRef.current = null;
    setStartupSession(null);
    spokenDestinationRef.current = null;
    speechGeometryRef.current = null;
    spokenStagesRef.current = {};
    orientationPromptRef.current = null;
    if (progressAnimationRef.current) clearInterval(progressAnimationRef.current);
    setRouteLoadingProgress(0);
    setRoute(null);
    setRouteDestinationBuilding(null);
    setDestinationBuilding("");
    setRouteError("");
    setRouteSteps([]);
    setCurrentRouteIndex(0);
  }, [navigationSpeech, answerRouteAlternative]);
  const handleCancelRoute = useCallback(() => clearRoute(), [clearRoute]);

  useEffect(() => {
    const checkExit = () => { void consumeNavigationExit().then(exited => { if (exited) handleCancelRoute(); }); };
    const exitListener = addNavigationExitListener(checkExit);
    const stateListener = AppState.addEventListener("change", state => { if (state === "active") checkExit(); });
    checkExit();
    return () => { exitListener?.remove(); stateListener.remove(); };
  }, [handleCancelRoute]);

  const prevNavigationModeRef = useRef(navigationMode);
  
  useEffect(() => {
    if (prevNavigationModeRef.current !== navigationMode) {
      prevNavigationModeRef.current = navigationMode;
      if (route || routePolicyRef.current) {
        handleCancelRoute();
      }
    }
  }, [navigationMode, route, handleCancelRoute]);

  useEffect(() => {
    SecureStore.getItemAsync(LAST_LOCATION_STORAGE_KEY).then((savedLocation) => {
      if (!savedLocation || initialLocationSet.current) return;
      const parsed = JSON.parse(savedLocation);
      if (parsed.latitude && parsed.longitude) setMapCenter({ latitude: parsed.latitude, longitude: parsed.longitude });
    }).catch((loadError) => console.error("Failed to load last known location:", loadError));
  }, []);

  const toggleMute = useCallback(() => {
    const muted = !audioMutedRef.current;
    audioMutedRef.current = muted;
    navigationSpeech.setMuted(muted);
    setIsAudioMuted(muted);
  }, [navigationSpeech]);

  const startRoutePreviewCountdown = useCallback(() => {
    setRouteLoadingProgress(0);
    if (progressAnimationRef.current) clearInterval(progressAnimationRef.current);
    const startTime = Date.now();
    progressAnimationRef.current = setInterval(() => {
      const progress = Math.min((Date.now() - startTime) / 4000, 1);
      setRouteLoadingProgress(progress);
      if (progress >= 1 && progressAnimationRef.current) clearInterval(progressAnimationRef.current);
    }, 50);
  }, []);

  const planRoute = useCallback(async (currentCoords?: Coordinates, newRoute = false, settingsReroute = false) => {
    const targetBuilding = destinationBuildingRef.current;
    const requestId = ++routeRequestIdRef.current;
    const requestMode = navigationMode;
    const requestedSettings = { ...routingPreferencesRef.current };
    const isCurrentRequest = () => requestId === routeRequestIdRef.current &&
      destinationBuildingRef.current === targetBuilding && !isRouteCancelledRef.current &&
      routingPreferencesRef.current.navigationMode === requestMode &&
      routingPreferencesRef.current.avoidStairs === requestedSettings.avoidStairs &&
      routingPreferencesRef.current.avoidIndoorRoutes === requestedSettings.avoidIndoorRoutes &&
      routingPreferencesRef.current.avoidInaccessibleCrosswalks === requestedSettings.avoidInaccessibleCrosswalks;
    setRouteError("");
    
    const selectedBuilding = buildings.find((building) => building.id === targetBuilding);
    const activeCoords = currentCoords || (newRoute ? latestLocationRef.current : null) || coordinates;
    
    if (!targetBuilding) return;
    if (!selectedBuilding) return setRouteError("Choose a WPI destination building.");
    if (!activeCoords) return setRouteError("Waiting for your current location before planning.");
    
    if (!routePolicyRef.current || routePolicyRef.current.buildingId !== targetBuilding) {
      const { avoidStairs, avoidIndoorRoutes, avoidInaccessibleCrosswalks } = routingPreferencesRef.current;
      const accessibleOnly = avoidStairs;
      routePolicyRef.current = { buildingId: targetBuilding, accessibleOnly, avoidIndoorRoutes, avoidInaccessibleCrosswalks };
    }
    const { accessibleOnly, avoidIndoorRoutes, avoidInaccessibleCrosswalks } = routePolicyRef.current;
    navigationSpeech.cancel();
    setRouteLoading(true);
    isReroutingRef.current = true;
    try {
      const origin = { latitude: activeCoords.latitude, longitude: activeCoords.longitude, label: "Your current location" };
      let startingIndoor: { floorId: string; entranceNodeId: string } | null = null;
      let remoteStartingFloor: string | undefined;
      const previousIndoorPosition = indoorPositionRef.current;
      const previousIndoorRoute = activeRouteRef.current?.indoor;
      if (newRoute && selectedBuilding.indoorBuildingId && selectedBuilding.indoorRoomId &&
          !hasIndoorRoomRoutingData(selectedBuilding.indoorBuildingId, selectedBuilding.indoorRoomId)) {
        if (previousIndoorPosition?.buildingId === selectedBuilding.indoorBuildingId) {
          remoteStartingFloor = previousIndoorPosition.floorId;
        } else if (selectedBuilding.entrances.some((entrance) =>
          getDistanceFromLatLonInMeters(origin.latitude, origin.longitude, entrance.latitude, entrance.longitude) <= 20)) {
          const floors = Array.from(new Map(buildings.filter((building) =>
            building.indoorBuildingId === selectedBuilding.indoorBuildingId && building.indoorFloorId)
            .map((building) => [building.indoorFloorId!, { id: building.indoorFloorId!, label: building.indoorFloor ?? building.indoorFloorId! }])).values())
            .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
          if (floors.length) {
            const choice = await new Promise<string | null>((resolve) => {
              const finish = (value: string | null) => {
                if (indoorStartAnswerRef.current !== finish) return;
                indoorStartAnswerRef.current = null;
                resolve(value);
              };
              indoorStartAnswerRef.current = finish;
              const chooseFloor = (index: number) => {
                const remaining = floors.slice(index);
                const shown = remaining.length > 3 ? remaining.slice(0, 2) : remaining;
                const buttons = shown.map((floor) => ({ text: floor.label, onPress: () => finish(floor.id) }));
                if (remaining.length > shown.length) buttons.push({ text: "More floors", onPress: () => chooseFloor(index + shown.length) });
                Alert.alert("Choose your current floor", "Which floor are you on?", buttons,
                  { cancelable: true, onDismiss: () => finish(null) });
              };
              Alert.alert("Are you inside the building?", "Choose your starting location for this room route.", [
                { text: "Cancel", style: "cancel", onPress: () => finish(null) },
                { text: "Outside", onPress: () => finish("outside") },
                { text: "Inside", onPress: () => chooseFloor(0) },
              ], { cancelable: true, onDismiss: () => finish(null) });
            });
            if (!isCurrentRequest()) return;
            if (choice === null) { handleCancelRoute(); return; }
            if (choice !== "outside") remoteStartingFloor = choice;
          }
        }
      }
      if (newRoute && selectedBuilding.indoorBuildingId && selectedBuilding.indoorRoomId &&
          hasIndoorRoomRoutingData(selectedBuilding.indoorBuildingId, selectedBuilding.indoorRoomId)) {
        if (previousIndoorPosition?.buildingId === selectedBuilding.indoorBuildingId && previousIndoorRoute) {
          startingIndoor = { floorId: previousIndoorPosition.floorId, entranceNodeId: previousIndoorRoute.entryNodeId };
        } else {
          const nearby = getNearbyIndoorStart(selectedBuilding.indoorBuildingId, origin);
          if (nearby) {
            const chosen = await new Promise<string | null>((resolve) => {
              const finish = (value: string | null) => {
                if (indoorStartAnswerRef.current !== finish) return;
                indoorStartAnswerRef.current = null;
                resolve(value);
              };
              indoorStartAnswerRef.current = finish;
              const chooseFloor = (index: number) => {
                const remaining = nearby.floors.slice(index);
                const shown = remaining.length > 3 ? remaining.slice(0, 2) : remaining;
                const buttons = shown.map((floor) => ({ text: floor.label, onPress: () => finish(floor.id) }));
                if (remaining.length > shown.length) buttons.push({ text: "More floors", onPress: () => chooseFloor(index + shown.length) });
                Alert.alert("Choose your current floor", `Which floor of ${nearby.buildingName} are you on?`, buttons,
                  { cancelable: true, onDismiss: () => finish(null) });
              };
              Alert.alert(`Are you inside ${nearby.buildingName}?`, "Choose your starting location for this room route.", [
                { text: "Cancel", style: "cancel", onPress: () => finish(null) },
                { text: "Outside", onPress: () => finish("outside") },
                { text: "Inside", onPress: () => chooseFloor(0) },
              ], { cancelable: true, onDismiss: () => finish(null) });
            });
            if (!isCurrentRequest()) return;
            if (chosen === null) { handleCancelRoute(); return; }
            if (chosen !== "outside") startingIndoor = { floorId: chosen, entranceNodeId: nearby.entranceNodeId };
          }
        }
      }
      let preferences = getRoutingPreferences({
        avoidStairs: accessibleOnly,
        avoidIndoorRoutes,
        avoidInaccessibleCrosswalks,
      });
      const findCandidates = async (options: RoutingPreferences) => {
        const indoorPosition = indoorPositionRef.current;
        const previousIndoor = activeRouteRef.current?.indoor;
        if (remoteStartingFloor && selectedBuilding.indoorBuildingId && selectedBuilding.indoorRoomId) {
          const parent = buildings.find((building) => building.id === selectedBuilding.indoorBuildingId && !building.indoorRoomId);
          const point: [number, number] = [origin.latitude, origin.longitude];
          return [{ origin, destination: origin, geometry: [point, point],
            navigationPath: [{ coordinate: point, connectionCount: 1 }, { coordinate: point, connectionCount: 1 }],
            distance: 0, duration: 0,
            pendingIndoor: { buildingId: selectedBuilding.indoorBuildingId, roomId: selectedBuilding.indoorRoomId,
              buildingName: parent?.name ?? selectedBuilding.name, roomName: selectedBuilding.name,
              entryFloorId: remoteStartingFloor, entryPoint: origin, alreadyInside: true } }];
        }
        if (startingIndoor && selectedBuilding.indoorBuildingId && selectedBuilding.indoorRoomId) {
          try {
            const indoor = getIndoorRoomRouteFromFloor(selectedBuilding.indoorBuildingId, selectedBuilding.indoorRoomId,
              startingIndoor.floorId, origin, options.avoidStairs, startingIndoor.entranceNodeId);
            return [{ ...indoor, origin }];
          } catch { return []; }
        }
        if (indoorPosition && previousIndoor &&
            indoorPosition.buildingId === selectedBuilding.indoorBuildingId &&
            indoorPosition.roomId === selectedBuilding.indoorRoomId) {
          try {
            const indoor = getIndoorRoomRouteFromFloor(
              indoorPosition.buildingId, indoorPosition.roomId, indoorPosition.floorId,
              origin, options.avoidStairs, previousIndoor.entryNodeId,
            );
            return [{ ...indoor, origin }];
          } catch {
            return [];
          }
        }
        const entrances = selectedBuilding.entrances.filter(
          (entrance) => !options.avoidStairs || entrance.accessibility
        );
        const candidates = await Promise.all(entrances.map(async (entrance) => {
        const destination = {
          latitude: entrance.latitude,
          longitude: entrance.longitude,
          label: `${selectedBuilding.name} ${entrance.name}`,
        };
        try {
          const outdoorRoute = await routeBetween(
            origin,
            destination,
            options,
            currentCoords ? motionHeadingRef.current : undefined,
          );
          if (!selectedBuilding.indoorRoomId && !selectedBuilding.indoorBuildingId) {
            return {
              ...outdoorRoute,
              origin,
              destination,
            };
          }
          if (!selectedBuilding.indoorRoomId || !selectedBuilding.indoorBuildingId) {
            throw new Error("Indoor room destination data is incomplete.");
          }

          if (!hasIndoorRoomRoutingData(selectedBuilding.indoorBuildingId, selectedBuilding.indoorRoomId)) {
            const parent = buildings.find((building) => building.id === selectedBuilding.indoorBuildingId && !building.indoorRoomId);
            return {
              ...outdoorRoute, origin, destination,
              pendingIndoor: {
                buildingId: selectedBuilding.indoorBuildingId, roomId: selectedBuilding.indoorRoomId,
                buildingName: parent?.name ?? selectedBuilding.name, roomName: selectedBuilding.name,
                entryFloorId: Number.isFinite(entrance.floor) ? `floor-${entrance.floor}` : null,
                entryPoint: destination,
              },
            };
          }

          const indoorRoute = getIndoorRoomRoute(
            selectedBuilding.indoorBuildingId,
            selectedBuilding.indoorRoomId,
            entrance,
            options.avoidStairs,
            outdoorRoute.geometry.length,
          );
          return {
            ...outdoorRoute,
            geometry: outdoorRoute.geometry.concat(indoorRoute.geometry.slice(1)),
            navigationPath: outdoorRoute.navigationPath.concat(indoorRoute.navigationPath.slice(1)),
            distance: outdoorRoute.distance + indoorRoute.distance,
            duration: outdoorRoute.duration + indoorRoute.duration,
            origin,
            destination: indoorRoute.destination,
            indoor: indoorRoute.indoor,
          };
        } catch {
          return null;
        }
        }));
        return candidates.filter((candidate): candidate is RouteCandidate => candidate !== null);
      };
      let availableRoutes = await findCandidates(preferences);
      if (!isCurrentRequest()) return;
      if (!availableRoutes.length) {
        setRouteError("A route couldn't be found with your current settings.");
        for (const alternative of getRelaxedRoutingPreferences(preferences)) {
          const candidates = await findCandidates(alternative.options);
          if (!isCurrentRequest()) return;
          if (!candidates.length) continue;
          const accepted = await new Promise<boolean>((resolve) => {
            alternativeAnswerRef.current = resolve;
            setRouteAlternative(alternative.relaxed);
          });
          if (!isCurrentRequest()) return;
          if (!accepted) {
            handleCancelRoute();
            return;
          }
          preferences = alternative.options;
          routePolicyRef.current = {
            buildingId: targetBuilding,
            accessibleOnly: preferences.avoidStairs,
            avoidIndoorRoutes: preferences.avoidIndoorRoutes,
            avoidInaccessibleCrosswalks: preferences.avoidInaccessibleCrosswalks,
          };
          availableRoutes = candidates;
          setRouteError("");
          break;
        }
      }
      if (!availableRoutes.length) {
        Alert.alert("Route not found", "A route couldn't be found, even with routing restrictions turned off.");
        throw new Error("A route couldn't be found, even with routing restrictions turned off.");
      }
      const fastest = fastestRoute(availableRoutes);
      const selectedRoute = {
        ...fastest,
        previewKey: targetBuilding,
        navigationId: `${Date.now()}-${requestId}`,
        arrivalTime: Date.now() + fastest.duration * 1000,
      };
      // Associate only an accepted route with its journey. A previous route
      // remaining visible during planning must never complete the new journey.
      surveyJourneyRef.current ??= { completed: false };
      surveyRouteJourneyRef.current = surveyJourneyRef.current;
      setRoute(selectedRoute);
      setRouteDestinationBuilding(targetBuilding);
      const steps = generateRouteDirections(selectedRoute.geometry, selectedRoute.navigationPath, selectedRoute.indoor)
        .map((step) => selectedRoute.pendingIndoor && step.instruction === "Arrive at destination"
          ? { ...step, instruction: "Continue to the building entrance" } : step);
      setRouteSteps(steps);
      setCurrentRouteIndex(0);
      const newNavigation = spokenDestinationRef.current !== targetBuilding;
      if (newRoute || newNavigation) startRoutePreviewCountdown();
      const previousGeometry = speechGeometryRef.current;
      const geometryChanged = !previousGeometry || previousGeometry.length !== selectedRoute.geometry.length ||
        selectedRoute.geometry.some((point, index) =>
          point[0] !== previousGeometry[index][0] || point[1] !== previousGeometry[index][1]);
      if (newNavigation || geometryChanged) spokenStagesRef.current = {};
      speechGeometryRef.current = selectedRoute.geometry;
    } catch (routeRequestError) {
      if (isCurrentRequest()) {
        // A failed new request must not leave an older route looking like its result.
        if (newRoute) handleCancelRoute();
        else if (settingsReroute) {
          indoorPositionRef.current = null;
          setIndoorNavigationActive(false);
          routeGeometryRef.current = null;
          setRoute(null);
          setRouteDestinationBuilding(null);
          setRouteSteps([]);
          setCurrentRouteIndex(0);
        }
        // Do not silently retry a failed settings change as a fresh outdoor
        // route on every location update, particularly after entering a building.
        if (!settingsReroute) autoRouteKeyRef.current = "";
        setRouteError(routeRequestError instanceof Error ? routeRequestError.message : "The route could not be planned. Try again.");
      }
    } finally {
      if (isCurrentRequest()) {
        setRouteLoading(false);
        isReroutingRef.current = false;
      }
    }
  }, [
    coordinates,
    buildings,
    navigationSpeech,
    distanceUnits,
    directionStyle,
    startRoutePreviewCountdown,
    handleCancelRoute,
    isFocused,
    buildings,
    handleCancelRoute,
  ]);

  const planRouteRef = useRef(planRoute);
  const currentRouteIndexRef = useRef(currentRouteIndex);
  useEffect(() => { planRouteRef.current = planRoute; }, [planRoute]);
  useEffect(() => { currentRouteIndexRef.current = currentRouteIndex; }, [currentRouteIndex]);

  const [remoteAttempt, setRemoteAttempt] = useState(0);
  const [confirmedPendingFloorFor, setConfirmedPendingFloorFor] = useState<string | null>(null);
  const pendingReachedEntranceRef = useRef<string | null>(null);
  const indoorFix = coordinates?.indoorPresenceFix;
  const fixUsable = !!indoorFix && Number.isFinite(indoorFix.latitude) && Number.isFinite(indoorFix.longitude) &&
    Number.isFinite(indoorFix.timestamp) && Date.now() - indoorFix.timestamp <= BASE_MAX_SAMPLE_AGE_MS &&
    indoorFix.timestamp <= Date.now() + 5000 && Number.isFinite(indoorFix.accuracy) && indoorFix.accuracy! >= 0 && indoorFix.accuracy! <= 30;
  const pendingNear = !!route?.pendingIndoor && !!indoorFix && fixUsable &&
    getDistanceFromLatLonInMeters(indoorFix.latitude, indoorFix.longitude,
      route.pendingIndoor.entryPoint.latitude, route.pendingIndoor.entryPoint.longitude) <= 30;
  const pendingAtEntrance = !!route?.pendingIndoor && !!indoorFix && fixUsable &&
    getDistanceFromLatLonInMeters(indoorFix.latitude, indoorFix.longitude,
      route.pendingIndoor.entryPoint.latitude, route.pendingIndoor.entryPoint.longitude) <= 8;
  useEffect(() => {
    if (route?.pendingIndoor && !route.pendingIndoor.alreadyInside && pendingAtEntrance && route.navigationId) {
      pendingReachedEntranceRef.current = route.navigationId;
    }
  }, [route?.navigationId, route?.pendingIndoor?.alreadyInside, pendingAtEntrance]);
  const requiresPendingFloorConfirmation = !!route?.pendingIndoor && !route.pendingIndoor.alreadyInside &&
    !!route.navigationId && confirmedPendingFloorFor !== route.navigationId &&
    (!pendingAtEntrance && pendingReachedEntranceRef.current === route.navigationId);
  const remoteCurrentFloor = route?.indoor?.remoteFloorId
    ? route.indoor.floors.find((floor) => floor.id === route.indoor?.remoteFloorId) : undefined;
  const remoteNear = !!indoorFix && fixUsable && isNearIndoorFloor(indoorFix.latitude, indoorFix.longitude, remoteCurrentFloor?.plan.placement);
  const requestedRemoteFloor = route?.pendingIndoor?.entryFloorId ??
    (route?.indoor?.remoteFloorId && detectedIndoorFloor &&
      (detectedIndoorFloor !== route.indoor.remoteFloorId || remoteRefresh !== remoteAppliedRefresh.current)
      ? detectedIndoorFloor : null);
  const shouldFetchRemoteFloor = !!route && !!requestedRemoteFloor && serverOnline && trackingEnabled &&
    !requiresPendingFloorConfirmation && (route.pendingIndoor ? pendingNear : remoteNear);

  useEffect(() => {
    if (!route?.pendingIndoor || !route.navigationId || !requiresPendingFloorConfirmation ||
        !pendingNear || !serverOnline || !trackingEnabled || !indoorFix) return;
    const navigationId = route.navigationId;
    const pending = route.pendingIndoor;
    let active = true;
    const floors = Array.from(new Map(buildings.filter((building) =>
      building.indoorBuildingId === pending.buildingId && building.indoorFloorId)
      .map((building) => [building.indoorFloorId!, { id: building.indoorFloorId!, label: building.indoorFloor ?? building.indoorFloorId! }])).values())
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
    const confirm = (floorId: string, inside: boolean) => {
      const current = activeRouteRef.current;
      if (!active || !current?.pendingIndoor || current.navigationId !== navigationId || isRouteCancelledRef.current) return;
      if (inside) {
        const fix = latestLocationRef.current;
        if (!fix) return;
        setRoute({ ...current, pendingIndoor: { ...current.pendingIndoor, entryFloorId: floorId,
          entryPoint: { latitude: fix.latitude, longitude: fix.longitude, label: "Your current location" }, alreadyInside: true } });
      }
      setConfirmedPendingFloorFor(navigationId);
    };
    const chooseFloor = (index: number) => {
      const remaining = floors.slice(index);
      const shown = remaining.length > 3 ? remaining.slice(0, 2) : remaining;
      const buttons = shown.map((floor) => ({ text: floor.label, onPress: () => confirm(floor.id, true) }));
      if (remaining.length > shown.length) buttons.push({ text: "More floors", onPress: () => chooseFloor(index + shown.length) });
      Alert.alert("Choose your current floor", "Which floor are you on?", buttons, { cancelable: true });
    };
    const options = [];
    if (pending.entryFloorId) options.push({ text: "At the entrance", onPress: () => confirm(pending.entryFloorId!, false) });
    if (floors.length) options.push({ text: "Inside", onPress: () => chooseFloor(0) });
    if (options.length) Alert.alert("Where are you now?", "Indoor directions are ready. Confirm your floor before loading its plan.", options, { cancelable: true });
    return () => { active = false; };
  }, [route?.navigationId, requiresPendingFloorConfirmation, pendingNear, serverOnline, trackingEnabled]);

  useEffect(() => {
    if (!route || !requestedRemoteFloor || !shouldFetchRemoteFloor || !indoorFix) return;
    const pending = route.pendingIndoor;
    const indoor = route.indoor;
    const buildingId = pending?.buildingId ?? indoor?.buildingId;
    const roomId = pending?.roomId ?? indoor?.roomId;
    if (!buildingId || !roomId) return;
    const expectedRequestId = routeRequestIdRef.current;
    const requestPosition = pending ? pending.entryPoint : { latitude: indoorFix.latitude, longitude: indoorFix.longitude };
    const avoidStairs = routePolicyRef.current?.accessibleOnly ?? routingPreferencesRef.current.avoidStairs;
    const controller = new AbortController();
    let disposed = false, applied = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = setTimeout(() => controller.abort(), 10000);
    void fetchRemoteIndoorFloor(buildingId, requestedRemoteFloor, roomId, requestPosition, avoidStairs, controller.signal)
      .then((data) => {
        const current = activeRouteRef.current;
        if (!data || controller.signal.aborted || disposed || !current || current !== route ||
            routeRequestIdRef.current !== expectedRequestId || isRouteCancelledRef.current ||
            destinationBuildingRef.current !== route.previewKey ||
            (!pending && indoorPositionRef.current?.floorId !== requestedRemoteFloor)) return;
        const updated = applyRemoteIndoorFloor(current, data, requestPosition, avoidStairs);
        remoteAppliedRefresh.current = remoteRefresh;
        setRoute(updated);
        setRouteSteps(generateRouteDirections(updated.geometry, updated.navigationPath, updated.indoor));
        setCurrentRouteIndex(pending ? Math.min(currentRouteIndexRef.current, updated.indoor!.entryPointIndex) : 0);
        offRouteCountRef.current = 0;
        spokenStagesRef.current = {};
        applied = true;
      }).catch((error) => {
        if (!controller.signal.aborted && !disposed) console.warn("Unable to load the current indoor route:", error);
      }).finally(() => {
        clearTimeout(timeout);
        if (!disposed && !applied) retryTimer = setTimeout(() => setRemoteAttempt((value) => value + 1), 15000);
      });
    return () => { disposed = true; clearTimeout(timeout); if (retryTimer) clearTimeout(retryTimer); controller.abort(); };
    // Position changes within the same proximity region must not cancel the request.
  }, [route?.navigationId, route?.pendingIndoor?.roomId, route?.indoor?.remoteFloorId,
    requestedRemoteFloor, shouldFetchRemoteFloor, remoteRefresh, remoteAttempt]);

  const onIndoorBuildingExit = useCallback(() => {
    const current = activeRouteRef.current;
    if (!current?.indoor || isRouteCancelledRef.current ||
        current.previewKey !== destinationBuildingRef.current) return;
    // Invalidate an indoor calculation before dismissing its pending prompt.
    routeRequestIdRef.current += 1;
    answerRouteAlternative(false);
    indoorPositionRef.current = null;
    setIndoorNavigationActive(false);
    setDetectedIndoorFloor(undefined);
    offRouteCountRef.current = 0;
    lastOffRouteFixRef.current = 0;
    void planRouteRef.current(latestLocationRef.current ?? undefined);
  }, [answerRouteAlternative]);

  const previousRouteSettingsRef = useRef({ avoidStairs, avoidIndoorRoutes, avoidInaccessibleCrosswalks });
  useEffect(() => {
    const previous = previousRouteSettingsRef.current;
    previousRouteSettingsRef.current = { avoidStairs, avoidIndoorRoutes, avoidInaccessibleCrosswalks };
    if (previous.avoidStairs === avoidStairs && previous.avoidIndoorRoutes === avoidIndoorRoutes &&
        previous.avoidInaccessibleCrosswalks === avoidInaccessibleCrosswalks) return;
    if (!destinationBuildingRef.current || !routePolicyRef.current || isRouteCancelledRef.current) return;

    // Invalidate old work before dismissing its prompt, so its answer cannot
    // cancel or overwrite the replacement route. A previously accepted
    // relaxed policy applies only until the user changes a preference.
    routeRequestIdRef.current += 1;
    answerRouteAlternative(false);
    routePolicyRef.current = null;
    navigationSpeech.cancel();
    void stopBackgroundNavigation().catch(error => console.warn("Unable to stop background navigation", error));
    offRouteCountRef.current = 0;
    if (activeRouteRef.current?.indoor?.remoteFloorId) {
      setRemoteRefresh((value) => value + 1);
      return;
    }
    void planRouteRef.current(latestLocationRef.current ?? undefined, false, true);
  }, [avoidStairs, avoidIndoorRoutes, avoidInaccessibleCrosswalks, answerRouteAlternative, navigationSpeech]);

  useEffect(() => {
    let subscription: Location.LocationSubscription | null = null;
    let isMounted = true;
    if (!trackingEnabled) return;
    const initializeLocation = async () => {
      const permissions = await Location.requestForegroundPermissionsAsync();
      if (permissions.status !== "granted") { if (isMounted) setError("Location permission is required to plan a route."); return; }
      if (!isMounted) return;
      subscription = await Location.watchPositionAsync({
        accuracy: batterySaverEnabled ? needsPreciseLocation ? Location.Accuracy.High : Location.Accuracy.Balanced : Location.Accuracy.BestForNavigation,
        timeInterval: batterySaverEnabled ? indoorNavigationActive ? 500 : hasActiveRoute ? 2000 : 10000 : 250,
        distanceInterval: batterySaverEnabled ? indoorNavigationActive ? 0 : needsPreciseLocation ? 2 : 10 : 0,
        mayShowUserSettingsDialog: true,
      }, (location) => {
        if (!isMounted) return;
        const processed = processAdvancedCoordinates({ ...location.coords, accuracy: location.coords.accuracy || 0, timestamp: location.timestamp } as Coordinates, kalmanStateRef, indoorPositionRef.current !== null);
        if (!processed) return;
        latestLocationRef.current = processed;
        const motionFix = { ...location.coords, timestamp: location.timestamp } as Coordinates;
        motionHeadingRef.current = getMotionHeading(motionFix, motionFixRef.current);
        if (!motionFixRef.current || motionFix.timestamp - motionFixRef.current.timestamp > 30000 ||
            motionHeadingRef.current !== undefined) motionFixRef.current = motionFix;
        let displayLat = processed.latitude;
        let displayLng = processed.longitude;
        let newRouteIndex = currentRouteIndexRef.current;
        if (routeGeometryRef.current && !isReroutingRef.current && destinationBuildingRef.current) {
          const activeRoute = activeRouteRef.current;
          const range = activeRoute ? routeProgressRange(activeRoute, indoorPositionRef.current?.floorId)
            : { start: 0, end: routeGeometryRef.current.length - 1 };
          const snapped = snapToRouteGeometry(displayLat, displayLng,
            routeGeometryRef.current.slice(range.start, range.end + 1));
          displayLat = snapped.lat;
          displayLng = snapped.lng;
          newRouteIndex = range.start + snapped.index;
        }
        const displayedCoordinates = { ...processed, latitude: displayLat, longitude: displayLng,
          indoorPresenceFix: { latitude: location.coords.latitude, longitude: location.coords.longitude,
            accuracy: location.coords.accuracy, timestamp: location.timestamp } };
        setCoordinates(displayedCoordinates);
        if (!showRecenterRef.current) setMapCenter({ latitude: displayLat, longitude: displayLng });
        if (!batterySaverEnabled || Date.now() - lastLocationSave.current >= 30000) {
          lastLocationSave.current = Date.now();
          SecureStore.setItemAsync(LAST_LOCATION_STORAGE_KEY, JSON.stringify({ latitude: displayLat, longitude: displayLng })).catch((saveError) => console.error("Failed to save location", saveError));
        }
        if (newRouteIndex !== currentRouteIndexRef.current) setCurrentRouteIndex(newRouteIndex);
        if (!initialLocationSet.current) { setMapCenter({ latitude: displayLat, longitude: displayLng }); initialLocationSet.current = true; }
        if (routeGeometryRef.current && !isReroutingRef.current && destinationBuildingRef.current) {
          const activeRoute = activeRouteRef.current;
          if (activeRoute?.indoor?.remoteFloorId && indoorPositionRef.current &&
              activeRoute.indoor.remoteFloorId !== indoorPositionRef.current.floorId) {
            // The previous floor is intentionally hidden while the new one loads.
            offRouteCountRef.current = 0;
            setError("");
            return;
          }
          const range = activeRoute && indoorPositionRef.current ? routeProgressRange(activeRoute, indoorPositionRef.current.floorId)
            : { start: 0, end: routeGeometryRef.current.length - 1 };
          const currentGeometry = routeGeometryRef.current.slice(range.start, range.end + 1);
          const offRoute = isUserOffRoute(processed.latitude, processed.longitude, currentGeometry, location.coords.accuracy);
          if (offRoute && location.timestamp > lastOffRouteFixRef.current) {
            lastOffRouteFixRef.current = location.timestamp;
            offRouteCountRef.current += 1;
            if (offRouteCountRef.current >= 2) {
              offRouteCountRef.current = 0;
              if (activeRoute?.indoor?.remoteFloorId) {
                if (Date.now() - lastRemoteRerouteAttempt.current >= 15000) {
                  lastRemoteRerouteAttempt.current = Date.now();
                  setRemoteRefresh((value) => value + 1);
                }
                return;
              }
              isReroutingRef.current = true;
              if (rerouteVibrationRef.current && Platform.OS !== "web") {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => Vibration.vibrate(150));
              }
              void planRouteRef.current(processed);
            }
          } else if (!offRoute) {
            offRouteCountRef.current = 0;
            lastOffRouteFixRef.current = 0;
          }
        }
        setError("");
      });
      if (!isMounted) subscription.remove();
    };
    initializeLocation().catch((locationError) => { if (isMounted) setError(locationError instanceof Error ? locationError.message : "Unable to access your location."); });
    return () => { isMounted = false; subscription?.remove(); };
  }, [trackingEnabled, batterySaverEnabled, batterySaverEnabled && needsPreciseLocation, batterySaverEnabled && hasActiveRoute, batterySaverEnabled && indoorNavigationActive]);

  useEffect(() => {
    let subscription: Location.LocationSubscription | null = null;
    let isMounted = true;

    if (!trackingEnabled || (batterySaverEnabled && (navigationMode !== "accessibility" || !hasActiveRoute))) return;
    Location.watchHeadingAsync((headingData) => {
      if (!isMounted) return;
      const heading = headingData.trueHeading >= 0 ? headingData.trueHeading : headingData.magHeading;
      if (Number.isFinite(heading) && heading >= 0) {
        setCurrentHeading(heading % 360);
      }
    }).then((nextSubscription) => {
      if (isMounted) subscription = nextSubscription;
      else nextSubscription.remove();
    }).catch((headingError) => {
      console.warn("Unable to track heading for route guidance:", headingError);
    });

    return () => {
      isMounted = false;
      subscription?.remove();
    };
  }, [trackingEnabled, batterySaverEnabled, batterySaverEnabled && navigationMode, batterySaverEnabled && hasActiveRoute]);

  useEffect(() => {
    if (!destinationBuilding || !coordinates) return;
    const routeKey = `current::${destinationBuilding}`;
    if (autoRouteKeyRef.current === routeKey) return;
    isRouteCancelledRef.current = false;
    autoRouteKeyRef.current = routeKey;
    void planRoute(undefined, routeDestinationBuilding !== destinationBuilding);
  }, [coordinates, destinationBuilding, routeDestinationBuilding, planRoute]);

  const handleDestinationChange = useCallback((buildingId: string) => {
    if (!buildingId) { handleCancelRoute(); return; }
    completedIndoorRouteRef.current = null;
    indoorStartAnswerRef.current?.(null);
    indoorStartAnswerRef.current = null;
    surveyJourneyRef.current = { completed: false };
    surveyRouteJourneyRef.current = null;
    setSurveyVisible(false);
    routeRequestIdRef.current += 1;
    answerRouteAlternative(false);
    isRouteCancelledRef.current = false;
    if (destinationBuildingRef.current !== buildingId || !startupSessionRef.current) {
      if (startupSessionRef.current) startupSessionRef.current.cancelled = true;
      const session = { handled: false, cancelled: false };
      startupSessionRef.current = session;
      setStartupSession(session);
    }
    destinationBuildingRef.current = buildingId;
    const { avoidStairs, avoidIndoorRoutes, avoidInaccessibleCrosswalks } = routingPreferencesRef.current;
    const accessibleOnly = avoidStairs;
    routePolicyRef.current = { buildingId, accessibleOnly, avoidIndoorRoutes, avoidInaccessibleCrosswalks };
    // The explicit request below owns this selection; avoid a duplicate effect request.
    autoRouteKeyRef.current = coordinates ? `current::${buildingId}` : "";
    setDestinationBuilding(buildingId);
    void planRoute(undefined, true);
  }, [coordinates, planRoute, handleCancelRoute, answerRouteAlternative]);

  const handleRecenter = useCallback(() => { setShowRecenter(false); setRecenterSignal((previous) => previous + 1); }, []);
  const progressRange = route ? routeProgressRange(route, detectedIndoorFloor) : null;
  const safeRouteIndex = progressRange ? Math.max(progressRange.start, Math.min(currentRouteIndex, progressRange.end)) : currentRouteIndex;
  const upcomingSteps = useMemo(() => {
    const steps = routeSteps.filter((step) => step.pointIndex >= safeRouteIndex &&
      (step.instruction !== "Arrive at destination" || !route?.indoor ||
        detectedIndoorFloor === route.indoor.destinationFloorId));
    if (route?.indoor && !steps.length && detectedIndoorFloor !== route.indoor.destinationFloorId) {
      const indoor = route.indoor;
      const floor = indoor.floors?.find((item) => item.id === indoor.destinationFloorId);
      steps.push({ pointIndex: safeRouteIndex, instruction: `Continue to ${floor?.label ?? "the destination floor"}` });
    }
    return steps;
  }, [routeSteps, safeRouteIndex, route, detectedIndoorFloor]);
  const nextStep = upcomingSteps[0] ?? null;
  const nextStepInstruction = nextStep
    ? formatDirectionInstruction(nextStep, directionStyle)
    : null;
  useEffect(() => {
    // Settings can enable battery saver while this screen is unfocused.
    // Stop the service and dismiss its notifications before any route checks.
    if (batterySaverEnabled) {
      void stopBackgroundNavigation().catch(error => console.warn("Unable to stop background navigation", error));
      return;
    }
    if (!route || !routeSteps.length || !isFocused || isReroutingRef.current) return;
    void syncBackgroundNavigation({
      geometry: route.geometry,
      steps: routeSteps.map(step => ({ ...step, instruction: formatDirectionInstruction(step, directionStyle) })),
      indoor: route.indoor ? {
        entryPointIndex: route.indoor.entryPointIndex,
        buildingName: route.indoor.buildingName,
        entryFloorId: route.indoor.entryFloorId,
        destinationFloorId: route.indoor.destinationFloorId,
      } : undefined,
      indoorEntryReached: !!route.indoor &&
        (route.indoor.requiresEntry === false || currentRouteIndexRef.current > route.indoor.entryPointIndex),
      pendingIndoor: !!route.pendingIndoor,
      destination: route.destination.label,
      units: distanceUnits,
      guidanceDistance, arrivalVibration,
      duration: route.duration,
      navigationId: route.navigationId,
      revision: route.backgroundRevision ?? 0,
      destinationPoint: route.destination,
      directionStyle,
      preferences: {
        avoidStairs: routePolicyRef.current?.accessibleOnly ?? avoidStairs,
        avoidIndoorRoutes: routePolicyRef.current?.avoidIndoorRoutes ?? avoidIndoorRoutes,
        avoidInaccessibleCrosswalks: routePolicyRef.current?.avoidInaccessibleCrosswalks ?? avoidInaccessibleCrosswalks,
      },
      expiresAt: Date.now() + Math.max(route.duration * 3000, 2 * 60 * 60 * 1000),
    }, batterySaverEnabled).catch(error => {
      console.warn("Background navigation unavailable", error);
      Alert.alert("Background directions unavailable", "Navigation will continue while the app is open. Background guidance could not be started on this device.");
    });
  }, [route, routeSteps, distanceUnits, directionStyle, guidanceDistance, arrivalVibration, isFocused, batterySaverEnabled]);
  useEffect(() => {
    if (!foreground || !isFocused) return;
    let active = true;
    const requestId = routeRequestIdRef.current;
    void getSavedBackgroundRoute().then(saved => {
      const current = activeRouteRef.current;
      if (!active || requestId !== routeRequestIdRef.current || isReroutingRef.current ||
          !current || !saved?.reroutePlan || !saved.navigationId ||
          saved.navigationId !== current.navigationId ||
          (saved.revision ?? 0) <= (current.backgroundRevision ?? 0)) return;
      navigationSpeech.clearGuidance();
      setRoute({ ...current, ...saved.reroutePlan,
        backgroundRevision: saved.revision,
        arrivalTime: Date.now() + saved.reroutePlan.duration * 1000 });
      setRouteSteps(saved.steps);
      setCurrentRouteIndex(0);
      spokenStagesRef.current = {};
      offRouteCountRef.current = 0;
    }).catch(error => console.warn("Unable to restore background reroute", error));
    return () => { active = false; };
  }, [foreground, isFocused, navigationSpeech]);
  const routeDistanceToNextStep = route && nextStep && coordinates ? getDistanceToStepPoint(route.geometry, safeRouteIndex, nextStep.pointIndex, coordinates.latitude, coordinates.longitude) : 0;
  const actualLocation = latestLocationRef.current;
  const distToNextStepMeters = route?.indoor && nextStep?.instruction === "Arrive at destination" && actualLocation &&
    Number.isFinite(actualLocation.latitude) && Number.isFinite(actualLocation.longitude)
    ? Math.max(routeDistanceToNextStep, getDistanceFromLatLonInMeters(actualLocation.latitude, actualLocation.longitude,
      route.destination.latitude, route.destination.longitude)) : routeDistanceToNextStep;
  const arrivalConfirmed = !!route && !route.pendingIndoor && nextStep?.instruction === "Arrive at destination" && !!coordinates &&
    distToNextStepMeters <= 5 && (!route.indoor || isAtIndoorRoom(route, actualLocation, detectedIndoorFloor, Date.now()));

  const currentGuidanceRef = useRef({ route, nextStep, arrivalConfirmed });
  currentGuidanceRef.current = { route, nextStep, arrivalConfirmed };

  // Moving to a different maneuver or route invalidates speech that described
  // the old one, even when a newer urgent threshold has not yet been reached.
  useEffect(() => () => navigationSpeech.clearGuidance(!!route && completedIndoorRouteRef.current === route), [route, nextStep, navigationSpeech]);

  useEffect(() => {
    let active = true;
    setFocusSpeechSession(null);
    if (startupSession && isFocused && foreground && !speechListening && readerStatus === "available" && readerEnabled && !isAudioMuted) {
      void navigationSpeech.readyForFocusGuidance().then((ready) => {
        if (active && ready) setFocusSpeechSession(startupSession);
      });
    }
    return () => { active = false; };
  }, [startupSession, isFocused, foreground, speechListening, readerStatus, readerEnabled, isAudioMuted, navigationSpeech]);

  const startupReady = !!startupSession && !startupSession.handled && !startupSession.cancelled &&
    isFocused && foreground && !speechListening && readerStatus === "available" && readerEnabled &&
    !isAudioMuted && focusSpeechSession === startupSession && pickerDismissed && !!route && !!routeDestinationBuilding &&
    routeDestinationBuilding === destinationBuilding && !isRouteCancelledRef.current && !isReroutingRef.current;
  const onStartupHandoff = useCallback(() => {
    if (!startupReady || !startupSession || startupSession !== startupSessionRef.current ||
        startupSession.handled || startupSession.cancelled || isRouteCancelledRef.current || !foregroundRef.current ||
        audioMutedRef.current || !pickerDismissedRef.current || isReroutingRef.current ||
        currentGuidanceRef.current.route !== route || destinationBuildingRef.current !== routeDestinationBuilding) return false;
    startupSession.handled = true;
    spokenDestinationRef.current = routeDestinationBuilding;
    if (nextStep) {
      const previous = spokenStagesRef.current[nextStep.pointIndex];
      const stages = initialSpeechStages(distToNextStepMeters, guidanceDistance);
      stages.haptics = previous?.haptics;
      if (nextStep.instruction === "Arrive at destination") stages.turn = arrivalConfirmed && (arrivalSpeech || !arrivalVibration);
      spokenStagesRef.current[nextStep.pointIndex] = stages;
    }
    navigationSpeech.noteFocusGuidance();
    return true;
  }, [startupReady, startupSession, routeDestinationBuilding, route, nextStep, distToNextStepMeters, arrivalConfirmed, guidanceDistance, arrivalSpeech, arrivalVibration, navigationSpeech]);

  // Recompute startup from current location once detection/recognition is ready.
  // No captured startup string waits through asynchronous detection or recording.
  useEffect(() => {
    if (!isFocused || !foreground || speechListening || readerStatus !== "available" ||
        !route || !routeDestinationBuilding || isRouteCancelledRef.current || isReroutingRef.current ||
        spokenDestinationRef.current === routeDestinationBuilding) return;
    // Screen-reader startup belongs exclusively to the visible summary focus.
    if (readerEnabled && !isAudioMuted) {
      if (startupSession && !startupSession.guidancePrepared && !startupSession.cancelled) {
        startupSession.guidancePrepared = true;
        if (nextStep) {
          const stages = initialSpeechStages(distToNextStepMeters, guidanceDistance);
          stages.haptics = spokenStagesRef.current[nextStep.pointIndex]?.haptics;
          if (nextStep.instruction === "Arrive at destination") stages.turn = arrivalConfirmed && (arrivalSpeech || !arrivalVibration);
          spokenStagesRef.current[nextStep.pointIndex] = stages;
        }
      }
      return;
    }
    const instruction = nextStep
      ? `${formatDirectionInstruction(nextStep, directionStyle)} in ${formatDistance(distToNextStepMeters, distanceUnits)}`
      : `Route distance ${formatDistance(route.distance, distanceUnits)}`;
    const name = buildings.find((building) => building.id === routeDestinationBuilding)?.name ?? "your destination";
    const accepted = isAudioMuted || (arrivalConfirmed && !arrivalSpeech) || navigationSpeech.request(`Navigating to ${name}. ${instruction}.`,
      nextStep && distToNextStepMeters <= 5
        ? nextStep.instruction === "Arrive at destination" ? "arrival" : "urgent" : "startup",
      () => (currentGuidanceRef.current.route === route && currentGuidanceRef.current.nextStep === nextStep) || completedIndoorRouteRef.current === route);
    if (accepted) {
      if (startupSession) startupSession.handled = true;
      spokenDestinationRef.current = routeDestinationBuilding;
      if (nextStep && !isAudioMuted) {
        const stages = initialSpeechStages(distToNextStepMeters, guidanceDistance);
        stages.haptics = spokenStagesRef.current[nextStep.pointIndex]?.haptics;
        if (nextStep.instruction === "Arrive at destination") stages.turn = arrivalConfirmed && (arrivalSpeech || !arrivalVibration);
        spokenStagesRef.current[nextStep.pointIndex] = stages;
      }
    }
  }, [isFocused, foreground, speechListening, readerStatus, readerEnabled, route, routeDestinationBuilding,
    nextStep, distToNextStepMeters, arrivalConfirmed, directionStyle, distanceUnits, buildings, isAudioMuted, navigationSpeech, startupSession, guidanceDistance, arrivalSpeech, arrivalVibration]);

  useEffect(() => {
    if (!isFocused || !foreground || speechListening || isReroutingRef.current || navigationMode !== "accessibility") {
      return;
    }

    if (!route || !coordinates || isRouteCancelledRef.current) {
      return;
    }

    const activeHeading = currentHeading !== null ? currentHeading : coordinates.heading;

    if (activeHeading === null || activeHeading === undefined) {
      return;
    }

    const lookAheadIndex = Math.min(currentRouteIndex + 1, route.geometry.length - 1);
    if (lookAheadIndex <= currentRouteIndex) return;

    const routeBearing = getBearing(
      coordinates.latitude,
      coordinates.longitude,
      route.geometry[lookAheadIndex][0],
      route.geometry[lookAheadIndex][1],
    );
    
    const diff = (routeBearing - activeHeading + 360) % 360;

    let direction: "left" | "right" | "around" | "facing";
    if (diff <= 15 || diff >= 345) {
      direction = "facing";
    } else if (diff >= 135 && diff <= 225) {
      direction = "around";
    } else if (diff < 180) {
      direction = "right";
    } else {
      direction = "left";
    }

    if (isAudioMuted || (readerEnabled && startupSession && !startupSession.handled && !startupSession.cancelled)) return;
    if (arrivalConfirmed) return;
    if (diff <= 15 || diff >= 345) return;

    const now = Date.now();
    const previousPrompt = orientationPromptRef.current;
    
    if (previousPrompt && now - previousPrompt.timestamp < 8_000) return;

    const promptDir = direction === "around" ? "around" : direction === "right" ? "right" : "left";
    const orientationMessage = promptDir === "around"
      ? "Turn around to face the route"
      : `Turn ${promptDir} to face the route`;

    if (navigationSpeech.request(orientationMessage, "optional")) {
      orientationPromptRef.current = { direction: promptDir, timestamp: now };
    }
  }, [route, coordinates, currentHeading, currentRouteIndex, isAudioMuted, navigationMode, isFocused, foreground, speechListening, readerStatus, readerEnabled, nextStep, arrivalConfirmed, navigationSpeech, startupSession]);

  const repeatGuidanceRef = useRef({ nextStep, distToNextStepMeters, distanceUnits, directionStyle, arrivalConfirmed });
  useEffect(() => {
    repeatGuidanceRef.current = { nextStep, distToNextStepMeters, distanceUnits, directionStyle, arrivalConfirmed };
  }, [nextStep, distToNextStepMeters, distanceUnits, directionStyle, arrivalConfirmed]);

  // Repeat only while idle; a stable interval reads the latest GPS distance.
  useEffect(() => {
    if (!isFocused || !foreground || speechListening || navigationMode !== "accessibility" || !route || isAudioMuted || !repeatGuidanceEnabled) return;
    const intervalId = setInterval(() => {
      if (isRouteCancelledRef.current || isReroutingRef.current ||
          (readerEnabled && startupSession && !startupSession.handled && !startupSession.cancelled)) return;
      const current = repeatGuidanceRef.current;
      if (!current.nextStep) return;
      if (current.arrivalConfirmed) return;
      navigationSpeech.request(formatInstructionWithDistance(
        formatDirectionInstruction(current.nextStep, current.directionStyle),
        current.distToNextStepMeters, current.distanceUnits,
      ), "optional");
    }, repeatGuidanceSeconds * 1000);
    return () => clearInterval(intervalId);
  }, [isFocused, foreground, speechListening, navigationMode, route, isAudioMuted, navigationSpeech, repeatGuidanceEnabled, repeatGuidanceSeconds, readerEnabled, startupSession]);

  useEffect(() => {
    if (!isFocused || !foreground || !route || !nextStep || !coordinates || isRouteCancelledRef.current || isReroutingRef.current) return;
    const stages = spokenStagesRef.current[nextStep.pointIndex] ?? {};
    spokenStagesRef.current[nextStep.pointIndex] = stages;
    
    const speakPrompt = (text: string, stage: "m25" | "m5" | "turn") => {
      if (!isFocused) return;
      const haptics = stages.haptics ??= {};
      if (!haptics[stage] && Platform.OS !== "web" && (nextStep.instruction === "Arrive at destination" ? arrivalVibration : turnVibration)) {
        haptics[stage] = true;
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => Vibration.vibrate(150));
      }
      if (isRouteCancelledRef.current) return;
      if (nextStep.instruction === "Arrive at destination" && !arrivalSpeech) return true;
      // Still consume each haptic stage once while muted, as before. Muting
      // must not make every subsequent GPS sample vibrate/retry the same stage.
      if (audioMutedRef.current) return true;
      if (readerEnabled && startupSession && !startupSession.handled && !startupSession.cancelled) {
        if (stage === "m25" || readerStatus !== "available" || speechListening) return false;
        startupSession.cancelled = true;
      }
      return navigationSpeech.request(text, nextStep.instruction === "Arrive at destination" ? "arrival"
        : stage === "m25" ? "maneuver" : "urgent",
        () => (currentGuidanceRef.current.route === route && currentGuidanceRef.current.nextStep === nextStep &&
          (nextStep.instruction !== "Arrive at destination" || currentGuidanceRef.current.arrivalConfirmed)) ||
          (nextStep.instruction === "Arrive at destination" && completedIndoorRouteRef.current === route));
    };

    if (nextStep.instruction === "Arrive at destination") {
      // Startup guidance can consume the speech stage; arrival vibration still
      // needs its own once-per-step marker, including when audio is muted.
      if (arrivalConfirmed && arrivalVibration && Platform.OS !== "web") {
        const haptics = stages.haptics ??= {};
        if (!haptics.turn) {
          haptics.turn = true;
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => Vibration.vibrate(150));
        }
      }
      if (arrivalConfirmed && !stages.turn) {
        const destinationName = route.destination?.label || "your destination";
        if (speakPrompt(`You have arrived at ${destinationName}`, "turn")) stages.turn = true;
      }
      return;
    }

    if (distToNextStepMeters <= guidanceDistance && distToNextStepMeters > 5 && !stages.m25) {
      const distance = formatDistance(distToNextStepMeters, distanceUnits);
      if (speakPrompt(`In ${distance}, ${nextStepInstruction}`, "m25")) stages.m25 = true;
    } else if (distToNextStepMeters <= 5 && distToNextStepMeters > 2 && !stages.m5) {
      const distance = distanceUnits === "imperial" ? "15 feet" : "5 meters";
      if (speakPrompt(`In ${distance}, ${nextStepInstruction}`, "m5")) stages.m5 = true;
    } else if (distToNextStepMeters <= 2 && !stages.turn) {
      if (speakPrompt(`${nextStepInstruction} now`, "turn")) stages.turn = true;
    }
  }, [isFocused, foreground, speechListening, readerStatus, readerEnabled, route, nextStep, nextStepInstruction, coordinates, distToNextStepMeters, arrivalConfirmed, isAudioMuted, distanceUnits, guidanceDistance, arrivalSpeech, arrivalVibration, turnVibration, navigationSpeech, startupSession]);

  // Additive foreground invitation: leave arrival speech, haptics, thresholds
  // and route state above untouched. There is no speech-duration timeout.
  useEffect(() => {
    if (!isFocused || !foreground || speechListening || !pickerDismissed || routeAlternative) {
      if (route) setSurveyVisible(false);
      return;
    }
    const journey = surveyJourneyRef.current;
    if (!journey || journey.completed || surveyRouteJourneyRef.current !== journey ||
        !route || !coordinates || !nextStep || isRouteCancelledRef.current ||
        isReroutingRef.current || routeDestinationBuilding !== destinationBuildingRef.current ||
        !arrivalConfirmed) return;
    journey.completed = true;
    setSurveyVisible(true);
  }, [isFocused, foreground, route, coordinates, nextStep, arrivalConfirmed,
    routeDestinationBuilding, speechListening, pickerDismissed, routeAlternative]);

  useEffect(() => {
    if (!route?.indoor || !arrivalConfirmed || isRouteCancelledRef.current || isReroutingRef.current) return;
    const journey = surveyJourneyRef.current;
    if (journey && surveyRouteJourneyRef.current === journey && !journey.completed) {
      journey.completed = true;
      setSurveyVisible(true);
    }
    completedIndoorRouteRef.current = route;
    clearRoute(true);
  }, [route, arrivalConfirmed, clearRoute]);

  return {
    surveyVisible: surveyVisible && isFocused && foreground && !speechListening && pickerDismissed && !routeAlternative,
    dismissSurvey,
    navigationSpeech, onVoiceListeningChange, onIndoorPositionChange, onIndoorBuildingExit, politeAnnouncement,
    startupSession, startupReady, onStartupHandoff, onPickerTransition,
    coordinates, 
    mapCenter, 
    error, 
    isAudioMuted, 
    destinationBuilding, 
    route, 
    routeDestinationBuilding,
    routeError, 
    routeAlternative,
    answerRouteAlternative,
    routeSteps, 
    currentRouteIndex: safeRouteIndex, 
    showRecenter, 
    recenterSignal, 
    routeLoadingProgress, 
    upcomingSteps, 
    nextStep, 
    distToNextStepMeters,
    currentHeading,
    toggleMute, 
    handleDestinationChange, 
    handleCancelRoute, 
    handleRecenter, 
    setShowRecenter 
  };
}
