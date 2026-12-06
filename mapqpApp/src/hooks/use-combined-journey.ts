// Shared coordination of combined outdoor-to-indoor journeys for Standard and Accessible Navigation (Phase 7).
//
// The journey lives in `journeyStore`. Only the focused navigation screen that owns the journey plans it and drives its
// outdoor leg, so two mounted navigation screens never act on the same journey. Room destinations are available
// whenever the corresponding building data is present.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, AppState } from "react-native";
import { useSettings } from "../context/settings-context";
import {
  journeyActive, journeyStore, prepareHandoff, samePolicy,
  type CombinedJourney, type JourneyRoom,
} from "../indoor/combined-journey";
import { indoorStartCandidates, nearbyEntranceId, nearbyEntranceOrigin, possiblyNearEntrance } from "../indoor/indoor-start-location";
import type { ConfirmedIndoorOrigin } from "../indoor/indoor-routing";
import type { RoomSearchResult } from "../indoor/destination-search";
import { indoorOptionsFor, planCombinedJourney, type JourneyPolicy } from "../indoor/entrance-selection";
import { DEFAULT_ELEVATOR_WAIT_SECONDS, routeIndoors } from "../indoor/indoor-routing";
import { loadPrivateIndoorData, outdoorBuildings } from "../indoor/private-data";
import { type Building, type Coordinates, type JourneyNavigationEvent, type JourneyTarget } from "../utils/map-logic";
import { getRelaxedRoutingPreferences, routeBetween, type RoutingPreferences } from "../utils/routing";
import { useEntranceDetection } from "./use-entrance-detection";
import type { InferredEntry } from "../indoor/entrance-detection";
import { recordAutomation } from "../indoor/automation-session";
import { isFreshGpsFix, subscribeRawFixes, type RawFix } from "../indoor/raw-location";
import { clearRecentIndoorOrigin, getRecentIndoorOrigin, hasRecentIndoorContext } from "../indoor/recent-indoor-origin";
import { pressureProfileForPackage, type PressureProfile } from "../indoor/indoor-floor-detection";

const HANDOFF_TIMEOUT_MS = 8000;
let instances = 0;

// Passed to useMapNavigation. Events from the outdoor leg of the current journey only.
export function onJourneyNavigationEvent(event: JourneyNavigationEvent) {
  const journey = journeyStore.get();
  if (!journey.entrance || journey.phase !== "outdoor" || event.key !== targetKey(journey)) return;
  if (event.type === "exit-requested") journeyStore.dispatch({ type: "cancel", id: journey.id });
  else journeyStore.dispatch({ type: "replan", id: journey.id });
}

export const targetKey = (journey: CombinedJourney) => `${journey.id}:${journey.entrance?.id ?? ""}`;

type Navigation = {
  coordinates: Coordinates | null;
  activeTargetKey: string | null;
  handleDestinationChange: (buildingId: string, target?: JourneyTarget | null) => void;
  handleCancelRoute: () => void;
  navigationSpeech: { cancel: () => void; request: (text: string, kind: "startup" | "maneuver" | "urgent") => boolean };
};

export function useCombinedJourney(navigation: Navigation, buildings: readonly Building[],
  focused: boolean, onStartInside: (destination: JourneyRoom, origins?: ConfirmedIndoorOrigin[]) => void,
  estimatePressureFloor?: (profile: PressureProfile | undefined) => string | undefined) {
  const journey = useSyncExternalStore(journeyStore.subscribe, journeyStore.get, journeyStore.get);
  const settings = useSettings();
  const owner = useRef(`navigation-screen-${++instances}`).current;
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;
  // The outdoor map position is filtered and snapped to the route; use the phone's actual reading and accuracy for
  // indoor-start and doorway decisions instead.
  const [rawFix, setRawFix] = useState<RawFix>();
  const rawFixRef = useRef(rawFix);
  rawFixRef.current = rawFix;
  useEffect(() => {
    if (!focused) { setRawFix(undefined); return; }
    return subscribeRawFixes(setRawFix);
  }, [focused]);
  useEffect(() => {
    if (!focused) return;
    const listener = AppState.addEventListener("change", state => {
      if (state !== "active") clearRecentIndoorOrigin();
    });
    return () => { listener.remove(); clearRecentIndoorOrigin(); };
  }, [focused]);
  const requested = useMemo<JourneyPolicy>(() => ({
    outdoor: { avoidStairs: !!settings.avoidStairs, avoidIndoorRoutes: !!settings.avoidIndoorRoutes,
      avoidInaccessibleCrosswalks: !!settings.avoidInaccessibleCrosswalks },
    indoor: indoorOptionsFor(!!settings.avoidStairs, DEFAULT_ELEVATOR_WAIT_SECONDS),
  }), [settings.avoidStairs, settings.avoidIndoorRoutes, settings.avoidInaccessibleCrosswalks]);
  const requestedRef = useRef(requested);
  requestedRef.current = requested;
  const owns = journey.owner === owner;
  const active = journeyActive(journey);

  // The focused screen takes over an active journey (for example after a navigation-mode change).
  useEffect(() => {
    if (focused && active && !owns && journey.phase !== "indoor" && journey.phase !== "handoff") {
      journeyStore.dispatch({ type: "claim", id: journey.id, owner });
    }
  }, [focused, active, owns, journey.id, journey.phase, owner]);

  const packageFor = useCallback((buildingId: string) =>
    loadPrivateIndoorData().packages.find((pkg) => pkg.buildingId === buildingId), []);
  const outdoorBuildingFor = useCallback((name: string) => buildings.find((building) => building.name === name), [buildings]);
  const indoorOriginsFor = useCallback((pkg: NonNullable<ReturnType<typeof packageFor>>) => {
    const data = loadPrivateIndoorData();
    const floor = estimatePressureFloor?.(pressureProfileForPackage(pkg, data.pressureProfiles));
    const fix = rawFixRef.current;
    const recent = getRecentIndoorOrigin(pkg, fix, floor);
    if (recent) return { origins: [recent], knownInside: true };
    const coordinates = fix && fix.accuracy != null ? { ...fix, accuracy: fix.accuracy } : null;
    const inside = hasRecentIndoorContext(pkg, fix);
    const candidates = coordinates && (inside || !possiblyNearEntrance(pkg, coordinates))
      ? indoorStartCandidates(pkg, coordinates) : [];
    // If the user was already inside, project the fresh location onto the pressure-estimated floor before
    // considering a nearby doorway. The entrance is not their current position merely because GPS is near it.
    if (inside) {
      const onFloor = floor ? candidates.filter(candidate => candidate.floorId === floor) : candidates;
      return { origins: onFloor, knownInside: true };
    }
    const entrance = coordinates && nearbyEntranceOrigin(pkg, coordinates);
    return { origins: entrance ? [entrance] : candidates, knownInside: false };
  }, [estimatePressureFloor]);

  // Selecting a room starts planning directly, like selecting a building.
  const startRoom = useCallback((result: RoomSearchResult) => {
    if (result.mapping === "unmapped") return false;
    const pkg = packageFor(result.destination.buildingId);
    if (!pkg) return false;
    navigationRef.current.handleCancelRoute();
    const destination: JourneyRoom = { kind: "room", buildingId: result.destination.buildingId, roomId: result.destination.roomId,
      floorId: result.destination.floorId, doorwayIds: result.destination.doorwayIds };
    const { origins, knownInside } = indoorOriginsFor(pkg);
    if (origins.length || knownInside) {
      journeyStore.dispatch({ type: "cancel", id: journeyStore.get().id });
      onStartInside(destination, origins.length ? origins : undefined);
      return true;
    }
    journeyStore.dispatch({ type: "start", destination, owner, requested: requestedRef.current,
      labels: { room: `Room ${result.room.number}`, building: result.buildingName, floor: result.floorLabel } });
    return true;
  }, [owner, packageFor, onStartInside, indoorOriginsFor]);

  // Planning: runs once per planning episode, in the owning focused screen, once a location is available.
  const planned = useRef<CombinedJourney | null>(null);
  useEffect(() => {
    if (!focused || !owns || journey.phase !== "planning" || planned.current === journey) return;
    const coordinates = navigation.coordinates;
    if (!coordinates) return;
    planned.current = journey;
    const id = journey.id;
    const pkg = journey.destination && packageFor(journey.destination.buildingId);
    const building = pkg && outdoorBuildingFor(pkg.outdoorBuildingName);
    if (!pkg || !building || !journey.destination) {
      journeyStore.dispatch({ type: "failed", id, failure: { reason: "no-indoor-data",
        message: "Indoor directions are not available for this building." } });
      return;
    }
    const { origins: indoorOrigins, knownInside } = indoorOriginsFor(pkg);
    if (indoorOrigins.length || knownInside) {
      const destination = journey.destination;
      journeyStore.dispatch({ type: "cancel", id });
      onStartInside(destination, indoorOrigins.length ? indoorOrigins : undefined);
      return;
    }
    const origin = { latitude: coordinates.latitude, longitude: coordinates.longitude, label: "Your current location" };
    const isCurrent = () => journeyStore.get().id === id && journeyStore.get().phase === "planning";
    void planCombinedJourney({
      pkg, outdoorEntrances: building.entrances, destination: journey.destination,
      policy: journey.policy ?? journey.requested ?? requestedRef.current,
      routeOutdoor: async (entrance, preferences) => {
        const route = await routeBetween(origin, { latitude: entrance.latitude, longitude: entrance.longitude,
          label: entrance.name }, preferences as RoutingPreferences);
        return { seconds: route.duration, meters: route.distance };
      },
      routeIndoor: (packageData, request) => routeIndoors(packageData, request, outdoorBuildings),
      relaxations: (preferences) => getRelaxedRoutingPreferences(preferences as RoutingPreferences),
      isCurrent,
    }).then((result) => {
      if (!isCurrent() || result.status === "stale") return;
      if (result.status === "ready") {
        journeyStore.dispatch({ type: "planned", id, choice: result.choice, outdoorBuildingId: building.id,
          policy: result.policy, consent: result.consent?.relaxedOutdoor.length ? result.consent : undefined });
      } else {
        journeyStore.dispatch({ type: "failed", id, failure: { reason: result.reason, message: failureMessage(result.reason) } });
      }
    }).catch(() => {
      if (isCurrent()) journeyStore.dispatch({ type: "failed", id, failure: { reason: "planning-error",
        message: "The journey could not be planned. Try again." } });
    });
  }, [focused, owns, journey, navigation.coordinates, packageFor, outdoorBuildingFor, onStartInside, indoorOriginsFor]);

  // Outdoor leg: the owning focused screen routes to the selected entrance with the accepted preferences. Ordinary
  // rerouting keeps this target; an unreachable entrance makes map-logic report back, and planning runs again.
  const driven = useRef<string | null>(null);
  useEffect(() => {
    // A new outdoor episode (after replanning or a failed hand-off) may drive the same entrance again.
    if (journey.phase !== "outdoor" || journey.handoffFailure) driven.current = null;
  }, [journey.phase, journey.handoffFailure]);
  useEffect(() => {
    if (!focused || !owns || journey.phase !== "outdoor" || journey.handoffFailure || !journey.entrance || !journey.policy ||
        !journey.labels) return;
    const key = targetKey(journey);
    if (navigation.activeTargetKey === key || driven.current === `${owner}:${key}:${navigation.activeTargetKey}`) return;
    driven.current = `${owner}:${key}:${navigation.activeTargetKey}`;
    if (journey.entranceChanged) {
      navigation.navigationSpeech.request(`The entrance changed. Continuing to ${journey.labels.room} through the ${journey.entranceChanged}.`, "maneuver");
      journeyStore.dispatch({ type: "acknowledge-entrance-change", id: journey.id });
    }
    navigation.handleDestinationChange(journey.entrance.outdoorBuildingId, { key, buildingId: journey.entrance.outdoorBuildingId,
      entranceName: journey.entrance.name, preferences: journey.policy.outdoor, label: journey.labels.room });
  }, [focused, owns, journey, navigation, owner]);

  const cancel = useCallback(() => {
    const current = journeyStore.get();
    navigationRef.current.handleCancelRoute();
    journeyStore.dispatch({ type: "cancel", id: current.id });
  }, []);

  // Validate the indoor leg before ending outdoor guidance.
  const handingOff = useRef(false);
  const handoffFocused = useRef(focused);
  handoffFocused.current = focused;
  const handoff = useCallback((expectedId: number, inferredEntry?: InferredEntry) => {
    const current = journeyStore.get();
    const source = inferredEntry ? "automatic" : "manual";
    recordAutomation("handoff-outcome", { phase: "requested", id: current.id, source, entrance: current.entrance?.id });
    const rejection = current.id !== expectedId ? "stale-journey" :
      handingOff.current || current.phase === "handoff" ? "handoff-pending" :
      current.phase !== "outdoor" ? "journey-not-outdoor" :
      !handoffFocused.current || current.owner !== owner ? "screen-not-focused-owner" :
      inferredEntry && inferredEntry.key !== `${current.id}:${current.entrance?.id}` ? "stale-entrance-evidence" : undefined;
    if (rejection) {
      if (inferredEntry) recordAutomation("handoff-outcome", { phase: "rejected", id: current.id, source, reason: rejection });
      return;
    }
    const fail = (failure: { message: string }, reason: string) => {
      journeyStore.dispatch({ type: "handoff-failed", id: current.id, failure });
      recordAutomation("handoff-outcome", { phase: "failed", id: current.id, source, reason, failure });
    };
    handingOff.current = true;
    try {
      const pkg = current.destination && packageFor(current.destination.buildingId);
      const prepared = prepareHandoff(current, pkg, (data, request) => routeIndoors(data, request, outdoorBuildings));
      if (prepared.status === "failed") {
        fail(prepared.failure, "indoor-route-validation");
        return;
      }
      recordAutomation("handoff", { id: current.id, revision: prepared.route.revision, inferredEntry });
      const next = journeyStore.dispatch({ type: "handoff", id: current.id, indoorRoute: prepared.route,
        packageRevision: prepared.route.revision, inferredEntry });
      if (next.phase !== "handoff") {
        recordAutomation("handoff-outcome", { phase: "rejected", id: current.id, source, reason: "journey-changed" });
        return;
      }
      recordAutomation("handoff-outcome", { phase: "accepted", id: current.id, source, entrance: current.entrance?.id });
      // End the outdoor leg quietly: queued speech, background guidance and the route are cleared first.
      navigationRef.current.navigationSpeech.cancel();
      navigationRef.current.handleCancelRoute();

      const id = current.id;
      setTimeout(() => {
        const latest = journeyStore.get();
        if (latest.id === id && latest.phase === "handoff" && latest.indoorRoute === prepared.route) {
          fail({ message: "Indoor guidance did not start." }, "handoff-timeout");
        }
      }, HANDOFF_TIMEOUT_MS);
    } catch {
      fail({ message: "Indoor directions could not be prepared. Try again or start inside manually." }, "handoff-error");
    } finally {
      handingOff.current = false;
    }
  }, [owner, packageFor]);
  const confirmEntry = useCallback(() => handoff(journey.id), [handoff, journey.id]);
  const confirmAutomaticEntry = useCallback((entry: InferredEntry) => handoff(journey.id, entry), [handoff, journey.id]);
  // A different entrance, after explicit confirmation: its indoor route is planned under the accepted policy only
  // (no relaxation, no new consent). If it is not permitted, the current journey is kept unchanged.
  const switchEntrance = useCallback(async (entranceId: string, automatically = false) => {
    const current = journeyStore.get();
    const pkg = current.destination && packageFor(current.destination.buildingId);
    const building = pkg && outdoorBuildingFor(pkg.outdoorBuildingName);
    const name = pkg?.entrances.find((entry) => entry.id === entranceId)?.outdoorEntranceName ?? "that entrance";
    const refused = { ok: false, message: `Indoor directions are not available from the ${name} with the route preferences ` +
      `accepted for this journey. Your journey still uses the ${current.entrance?.name ?? "selected entrance"}.` };
    if (current.phase !== "outdoor" || current.owner !== owner || !current.destination || !current.policy || !pkg || !building) return refused;
    const id = current.id;
    const result = await planCombinedJourney({ pkg, outdoorEntrances: building.entrances, destination: current.destination,
      policy: current.policy, entranceIds: [entranceId], routeOutdoor: async () => ({ seconds: 0, meters: 0 }),
      routeIndoor: (data, request) => routeIndoors(data, request, outdoorBuildings), relaxations: () => [],
      isCurrent: () => journeyStore.get().id === id && journeyStore.get().phase === "outdoor" &&
        journeyStore.get().owner === owner && handoffFocused.current });
    if (result.status !== "ready" || result.consent) return refused;
    const latest = journeyStore.get();
    const fix = rawFixRef.current;
    if (latest.id !== id || latest.phase !== "outdoor" || latest.owner !== owner || latest.entrance?.id !== current.entrance?.id ||
        !handoffFocused.current || (automatically && (!fix || fix.accuracy == null ||
        !isFreshGpsFix(fix, Date.now()) || nearbyEntranceId(pkg, { ...fix, accuracy: fix.accuracy }) !== entranceId))) return refused;
    journeyStore.dispatch({ type: "switch-entrance", id, choice: result.choice, outdoorBuildingId: building.id });
    handoff(id);
    return { ok: true };
  }, [owner, packageFor, outdoorBuildingFor, handoff]);

  // The user may use a different doorway than the one chosen during planning. Match a single mapped entrance,
  // validate its indoor route against the accepted policy, and only then use its known floor as the pressure anchor.
  const proximityAttempt = useRef<string | null>(null);
  const proximitySwitch = useRef<{ key: string; pending: boolean; retryAt: number } | null>(null);
  useEffect(() => {
    const location = rawFix;
    if (!focused || !owns || journey.phase !== "outdoor" || journey.handoffFailure || !location || !journey.entrance ||
        !journey.destination || location.accuracy == null || !isFreshGpsFix(location, Date.now())) return;
    const pkg = packageFor(journey.destination.buildingId);
    const entranceId = pkg && nearbyEntranceId(pkg, { ...location, accuracy: location.accuracy });
    if (!entranceId) { proximityAttempt.current = null; return; }
    const key = `${journey.id}:${entranceId}`;
    if (entranceId === journey.entrance.id) {
      if (proximityAttempt.current === key) return;
      proximityAttempt.current = key;
      handoff(journey.id);
      return;
    }
    const previous = proximitySwitch.current;
    if (previous?.pending || (previous?.key === key && Date.now() < previous.retryAt)) return;
    const attempt = { key, pending: true, retryAt: 0 };
    proximitySwitch.current = attempt;
    void switchEntrance(entranceId, true).catch(() => undefined).finally(() => {
      if (proximitySwitch.current === attempt) {
        attempt.pending = false;
        // A fresh fix can retry a transient failure, without repeatedly planning a disallowed route every GPS update.
        attempt.retryAt = Date.now() + 5000;
      }
    });
  }, [focused, owns, journey.id, journey.phase, journey.entrance, journey.destination, journey.handoffFailure, rawFix, handoff, packageFor, switchEntrance]);

  const resumeOutdoor = useCallback(() => journeyStore.dispatch({ type: "resume-outdoor", id: journeyStore.get().id }), []);
  const answerConsent = useCallback((accepted: boolean) => {
    const current = journeyStore.get();
    if (!accepted) navigationRef.current.handleCancelRoute();
    journeyStore.dispatch({ type: "consent", id: current.id, accepted });
  }, []);
  const retryPlanning = useCallback(() => journeyStore.dispatch({ type: "replan", id: journeyStore.get().id }), []);
  // The user already inside: the existing manual indoor start, with the same room.
  const startInside = useCallback(() => {
    const current = journeyStore.get();
    if (!current.destination) return;
    navigationRef.current.handleCancelRoute();
    journeyStore.dispatch({ type: "cancel", id: current.id });
    onStartInside(current.destination);
  }, [onStartInside]);
  const navigateToBuilding = useCallback(() => {
    const current = journeyStore.get();
    const pkg = current.destination && packageFor(current.destination.buildingId);
    const building = pkg && outdoorBuildingFor(pkg.outdoorBuildingName);
    journeyStore.dispatch({ type: "cancel", id: current.id });
    if (building) navigationRef.current.handleDestinationChange(building.id);
  }, [packageFor, outdoorBuildingFor]);
  // Settings changed after the journey was planned: recalculate explicitly, or keep the accepted policy.
  const policyChanged = active && journey.phase !== "indoor" && journey.phase !== "handoff" && journey.phase !== "arrived" &&
    !!journey.requested && !samePolicy(journey.requested, requested);
  const recalculate = useCallback(() => {
    const current = journeyStore.get();
    if (!current.destination || !current.labels) return;
    navigationRef.current.handleCancelRoute();
    journeyStore.dispatch({ type: "start", destination: current.destination, labels: current.labels, owner,
      requested: requestedRef.current });
  }, [owner]);
  const keepPolicy = useCallback(() => journeyStore.dispatch({ type: "keep-policy", id: journeyStore.get().id,
    requested: requestedRef.current }), []);

  // Destination changes from the picker always end the journey first.
  const onPickerChange = useCallback((buildingId: string) => {
    const current = journeyStore.get();
    if (journeyActive(current)) journeyStore.dispatch({ type: "cancel", id: current.id });
    navigationRef.current.handleDestinationChange(buildingId);
  }, []);
  const onPickerCancel = useCallback(() => cancel(), [cancel]);

  // Final arrival happens indoors; the survey is offered once, back on the focused map screen.
  const surveyVisible = focused && owns && journey.phase === "arrived" && journey.surveyPending;
  const dismissSurvey = useCallback(() => journeyStore.dispatch({ type: "clear", id: journeyStore.get().id }), []);
  useEffect(() => {
    // An arrived journey that cannot show the survey here (another screen owns it) is cleared by that screen.
    if (focused && journey.phase === "arrived" && !journey.surveyPending) journeyStore.dispatch({ type: "clear", id: journey.id });
  }, [focused, journey.phase, journey.surveyPending, journey.id]);

  // Screen-reader announcements for decisions and failures (TTS users see the panel; spoken route guidance is unchanged).
  const announced = useRef("");
  const reader = settings.deviceAccessibility.screenReaderEnabled;
  useEffect(() => {
    if (!focused || !owns || !reader || !journey.labels) return;
    const message = journey.phase === "planning" ? `Finding the best entrance for ${journey.labels.room}.`
      : journey.phase === "failed" ? journey.failure?.message
      : journey.handoffFailure ? `Indoor guidance could not start. ${journey.handoffFailure.message}` : undefined;
    const key = `${journey.id}:${journey.phase}:${message ?? ""}`;
    if (!message || announced.current === key) return;
    announced.current = key;
    AccessibilityInfo.announceForAccessibility(message);
  }, [focused, owns, reader, journey]);

  const detection = useEntranceDetection({ journey, owns, focused, readerEnabled: !!reader,
    readerKnown: settings.deviceAccessibility.detectionStatus.screenReaderEnabled === "available",
    speak: (text) => { navigationRef.current.navigationSpeech.request(text, "urgent"); }, confirmEntry, confirmAutomaticEntry, switchEntrance });
  useEffect(() => {
    if (focused && owns && journey.phase !== "idle") recordAutomation("outdoor-journey", {
      id: journey.id, phase: journey.phase, mode: settings.navigationMode, reader, entrance: journey.entrance?.id,
      destination: journey.destination, policy: journey.policy, failure: journey.handoffFailure,
    });
  }, [focused, owns, journey, reader, settings.navigationMode]);
  // Phase 7 hints use raw readings (accuracy as reported), not the filtered and route-snapped navigation position.
  const proximity = owns && journey.phase === "outdoor" ? detection.proximity : { proximity: "unknown" as const, poorAccuracy: false };
  const roomsAvailable = loadPrivateIndoorData().packages.length > 0;

  return {
    journey, active, owns, policyChanged, proximity, roomsAvailable, detection, rawLocation: !!detection.rawFix,
    destinationLabel: active && journey.labels ? `${journey.labels.building} ${journey.labels.room}` : undefined,
    startRoom, cancel, confirmEntry, resumeOutdoor, answerConsent, retryPlanning, startInside,
    navigateToBuilding, recalculate, keepPolicy, onPickerChange, onPickerCancel,
    surveyVisible, dismissSurvey,
  };
}

function failureMessage(reason: "no-permitted-entrance" | "no-indoor-route" | "no-outdoor-route") {
  switch (reason) {
    case "no-indoor-route": return "No entrance has an indoor route to this room that matches your route preferences.";
    case "no-outdoor-route": return "No entrance can be reached outdoors with your route preferences.";
    default: return "No entrance meets your route preferences for both the outdoor and indoor parts of the journey.";
  }
}
