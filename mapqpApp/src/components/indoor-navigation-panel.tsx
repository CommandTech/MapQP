import { router } from "expo-router";
import { useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ComponentRef } from "react";
import { AppState, Keyboard, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import IndoorPositioningPanel from "../components/indoor-positioning-panel";
import IndoorFloorDetectionMonitor, { type FloorDetectionSnapshot } from "../components/indoor-floor-detection-monitor";
import { pressureProfileForPackage } from "../indoor/indoor-floor-detection";
import IndoorGuidanceMap from "../components/indoor-guidance-map";
import type { IndoorMapOverlay } from "../components/location-map";
import type { IndoorReviewLayers } from "../indoor/review-layers";
import { indoorMapPosition, type IndoorMapPosition } from "../indoor/indoor-map-position";
import NavigationAnnouncements from "../components/navigation-announcements";
import { NavigationKeepAwake } from "../components/navigation-keep-awake";
import { useSettings } from "../context/settings-context";
import { useAccessibilityPreferences } from "../hooks/use-accessibility-preferences";
import { useAppTheme } from "../hooks/use-app-theme";
import { useIndoorGuidanceSpeech } from "../hooks/use-indoor-guidance-speech";
import { useIndoorGpsDiagnostics } from "../hooks/use-indoor-gps-diagnostics";
import { useIndoorPositioning } from "../hooks/use-indoor-positioning";
import { useNavigationStartFocus } from "../hooks/use-navigation-start-focus";
import type { BuildingPackage, IndoorNode } from "../indoor/building-types";
import { buildRoomCatalog, searchIndoorEntrances, searchRooms } from "../indoor/destination-search";
import { journeyStore, type CombinedJourney } from "../indoor/combined-journey";
import { prepareIndoorHandoff } from "../indoor/indoor-handoff";
import { generateIndoorInstructions, indoorFloorLabel } from "../indoor/indoor-instructions";
import { rememberDisplayedPressureFloor, visibleIndoorFloor, type PressureFloorMemory } from "../indoor/visible-indoor-floor";
import type { Destination } from "../indoor/destination-search";
import { indoorFailureMessage, indoorInstructionText, indoorWarnings } from "../indoor/indoor-presentation";
import { POSITIONING, positioningGraph, startingDoors, type PositionAnchor } from "../indoor/indoor-positioning";
import { initialIndoorProgress, remainingIndoorRoute, updateIndoorProgress, type IndoorCorrection } from "../indoor/indoor-progress";
import { correctionLocations } from "../indoor/indoor-correction";
import { deviationObservation, initialDeviation, updateDeviation } from "../indoor/indoor-deviation";
import { DEFAULT_ELEVATOR_WAIT_SECONDS, routeIndoors, type ConfirmedIndoorOrigin, type IndoorEndpoint, type IndoorRoutingMode } from "../indoor/indoor-routing";
import { automationRecording, automationTrace, recordAutomation } from "../indoor/automation-session";
import { AUTOMATION, initialAutomation } from "../indoor/indoor-automation";
import { automationRoute, entryAnchor } from "../indoor/automation-evidence";
import { captureConnectorApproach, landingFromConnectorApproach, type ConnectorApproach } from "../indoor/indoor-vertical-reroute";
import { applyAutomationStatus, automationStep, calculateRecovery, initialAutomationMemory, positioningGates } from "../indoor/indoor-pipeline";
import { DETECTION_THRESHOLDS } from "../indoor/entrance-detection";
import { approachCalibration } from "../indoor/outdoor-calibration";
import { loadPrivateIndoorData, outdoorBuildings } from "../indoor/private-data";
import { checkpointFeatures } from "../indoor/review-layers";
import { forgetRecentIndoorPosition, recordTrackedIndoorOrigin, rememberIndoorOrigin } from "../indoor/recent-indoor-origin";
import { COLOR_VISION_PALETTES } from "../theme/color-vision-palettes";

export type IndoorLaunch = { destination: Extract<Destination, { kind: "room" }>; mode: "standard" | "accessibility"; origins?: ConfirmedIndoorOrigin[] };
type Launch = IndoorLaunch;
const modes: ReadonlyArray<{ value: IndoorRoutingMode; label: string }> = [
  { value: "shortest-time", label: "Shortest estimated time" },
  { value: "avoid-stairs", label: "Avoid stairs" },
  { value: "confirmed-accessible", label: "Confirmed accessible" },
];

export type IndoorSummary = { instruction: string; directions: string[]; currentIndex: number; meters: number; seconds: number };

export function EmbeddedIndoorGuidance({ combined, launch, onMapData, onMapPosition, onClose, onSummary, estimatePressureFloor, confirmPressureFloor, getPressureReference, pressureVersion }: {
  estimatePressureFloor: (profile: import("../indoor/indoor-floor-detection").PressureProfile | undefined) => string | undefined;
  confirmPressureFloor: (profile: import("../indoor/indoor-floor-detection").PressureProfile | undefined, floorId: string) => void;
  getPressureReference: (profile: import("../indoor/indoor-floor-detection").PressureProfile | undefined) => import("../indoor/pressure-floor-reference").FloorPressureReference | undefined;
  pressureVersion: number;
  onSummary: (summary: IndoorSummary | null) => void;
  combined?: CombinedJourney;
  launch?: IndoorLaunch;
  onMapData: (overlay: IndoorMapOverlay | null, layers?: IndoorReviewLayers) => void;
  onMapPosition: (position: IndoorMapPosition | undefined) => void;
  onClose: () => void;
}) {
  const [initialJourney] = useState(combined);
  const destination = launch?.destination ?? initialJourney?.destination;
  const data = loadPrivateIndoorData();
  const pkg = data.packages.find(({ buildingId }) => buildingId === destination?.buildingId);
  if (!pkg || !destination) return null;
  const pressureProfile = pressureProfileForPackage(pkg, data.pressureProfiles);
  return <IndoorGuidance pkg={pkg} launch={launch ?? { destination, mode: "standard" }} combined={initialJourney}
    images={data.floorPlanImages} pressureProfile={pressureProfile}
    SensorStrip={data.SensorStrip} onMapData={onMapData} onMapPosition={onMapPosition} onClose={onClose} onSummary={onSummary} estimatePressureFloor={estimatePressureFloor}
    confirmPressureFloor={confirmPressureFloor} pressureReference={getPressureReference(pressureProfile)} pressureVersion={pressureVersion} />;
}

function IndoorGuidance({ pkg, launch, images, combined, pressureProfile, pressureReference, SensorStrip, onMapData, onMapPosition, onClose, onSummary, estimatePressureFloor, confirmPressureFloor, pressureVersion }: {
  estimatePressureFloor: (profile: import("../indoor/indoor-floor-detection").PressureProfile | undefined) => string | undefined;
  confirmPressureFloor: (profile: import("../indoor/indoor-floor-detection").PressureProfile | undefined, floorId: string) => void;
  pressureVersion: number;
  onSummary: (summary: IndoorSummary | null) => void;
  onClose: () => void;
  onMapData?: (overlay: IndoorMapOverlay | null, layers?: IndoorReviewLayers) => void;
  onMapPosition?: (position: IndoorMapPosition | undefined) => void;
  pkg: BuildingPackage;
  launch: Launch;
  images: Record<string, number>;
  combined?: CombinedJourney;
  pressureProfile?: import("../indoor/indoor-floor-detection").PressureProfile;
  pressureReference?: import("../indoor/pressure-floor-reference").FloorPressureReference;
  SensorStrip?: ReturnType<typeof loadPrivateIndoorData>["SensorStrip"];
}) {
  const { height, width } = useWindowDimensions();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const settings = useSettings();
  const preferences = useAccessibilityPreferences();
  const theme = useAppTheme();
  const palette = COLOR_VISION_PALETTES[theme.preset];
  const colors = theme.dark ? theme.tokens : palette;
  const selection = theme.dark ? theme.tokens.primary : theme.preset === "default" ? "#741B2B" : palette.primary;
  const selectedText = theme.dark ? theme.tokens.onSelected : palette.onPrimary;
  const text = { fontSize: 16 * settings.fontSize, color: colors.text,
    fontWeight: preferences.boldTextEnabled ? "700" as const : "400" as const };
  const title = { ...text, fontSize: 20 * settings.fontSize, fontWeight: "700" as const };
  const destinationRoom = pkg.rooms.find(({ id }) => id === launch.destination.roomId);
  const destinationName = destinationRoom ? `Room ${destinationRoom.number}` : "Indoor destination";
  const [state, dispatch] = useReducer(updateIndoorProgress, launch.destination, initialIndoorProgress);
  const priorProgress = useRef(state);
  useEffect(() => {
    const before = priorProgress.current;
    priorProgress.current = state;
    if (!automationRecording() || before === state) return;
    const previous = before.journey, current = state.journey;
    if (current && previous?.route === current.route && current.next > previous.next) {
      const instruction = current.instructions[current.next - 1];
      const automatic = current.lastAutomatic !== previous?.lastAutomatic ? current.lastAutomatic : undefined;
      recordAutomation("progress-outcome", { instruction: instruction.id, instructionKind: instruction.kind, node: instruction.to.id,
        floor: instruction.to.floor, generation: current.generation, next: current.next, source: automatic ? "automatic" : "manual",
        automatic, arrived: current.arrived });
    }
    if (state.recovery?.pending && state.recovery !== before.recovery) {
      recordAutomation("reroute-outcome", { phase: "requested", generation: state.recovery.generation,
        source: state.recovery.inferred ? "automatic" : "manual", policy: state.recovery.policy, location: state.recovery.location.endpoint });
    }
    if (before.recovery?.pending && state.recovery !== before.recovery && !state.recovery?.pending) {
      recordAutomation("reroute-outcome", { phase: current ? "committed" : state.failure ? "failed" : "cancelled",
        generation: before.recovery.generation, routeGeneration: current?.generation, failure: state.failure,
        source: before.recovery.inferred ? "automatic" : "manual", location: before.recovery.location.endpoint,
        policy: current?.route.options, meters: current?.route.horizontalMeters });
    }
    if (state.correcting !== before.correcting || state.automaticConflict !== before.automaticConflict || current?.reviewing !== previous?.reviewing) {
      recordAutomation("guidance-state", { generation: state.generation, correcting: state.correcting,
        conflict: !!state.automaticConflict, reviewing: current?.reviewing });
    }
    if (current && current.route !== previous?.route) {
      recordAutomation("indoor-route", { generation: current.generation, revision: current.route.revision,
        destination: current.route.destination.node.id, origin: current.route.origin.requested, policy: current.route.options,
        instructions: current.instructions.map(item => ({ id: item.id, kind: item.kind, node: item.to.id, floor: item.to.floor })) });
    }
  }, [state]);
  // Indoor guidance advances from sensor evidence in every build.
  const automatic = true;
  // A combined journey keeps its accepted indoor policy; its presentation follows the current navigation mode.
  const presentationMode = combined ? settings.navigationMode : launch.mode;
  const [mode, setMode] = useState<IndoorRoutingMode>(combined?.policy?.indoor.mode ??
    (settings.avoidStairs ? "avoid-stairs" : "shortest-time"));
  const [preview, setPreview] = useState(combined?.policy?.indoor.allowUnverified ?? false);
  const [origin, setOrigin] = useState<{ endpoint: IndoorEndpoint; label: string } | undefined>(() => combined?.entrance ? {
    endpoint: { kind: "entrance", buildingId: pkg.buildingId, entranceIds: [combined.entrance.id] }, label: combined.entrance.name,
  } : undefined);
  const [startFailure, setStartFailure] = useState<string>();
  const [choosing, setChoosing] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(12);
  const [muted, setMuted] = useState(false);
  const [alreadyArrived, setAlreadyArrived] = useState(false);
  const [correctionDraft, setCorrectionDraft] = useState<IndoorCorrection>();
  const [proposedMode, setProposedMode] = useState<IndoorRoutingMode>();
  const [showCorrectionPreferences, setShowCorrectionPreferences] = useState(false);
  const [deviation, setDeviation] = useState(() => ({ epoch: "", evidence: initialDeviation() }));
  const [lastFloor, setLastFloor] = useState<string>();
  const [recenter, setRecenter] = useState<{ lat: number; lng: number; key: number }>();
  const catalog = useMemo(() => buildRoomCatalog([pkg]), [pkg]);
  const roomResults = useMemo(() => searchRooms(query, catalog), [query, catalog]);
  const entrances = searchIndoorEntrances(pkg, query);
  const journey = state.journey;
  const recovery = state.recovery;
  const acceptedPolicy = state.acceptedPolicy ?? combined?.policy?.indoor;
  const scope = combined ? `combined:${combined.id}` : `indoor:${launch.destination.buildingId}:${launch.destination.roomId}`;
  const invalidRevision = !!journey && journey.route.revision !== pkg.revision;
  const step = journey?.instructions[journey.next];
  const reviewed = journey?.reviewing === undefined ? undefined : journey.instructions[journey.reviewing];
  const active = !!journey && !state.correcting && !invalidRevision && !alreadyArrived;
  const arrived = alreadyArrived || (active && !!journey?.arrived);
  const reviewing = reviewed !== undefined;
  useEffect(() => { scroll.current?.scrollTo({ y: 0, animated: false }); }, [active, arrived, reviewing, state.correcting]);
  const confirmedFloor = pkg.floors.find(({ id }) => id === journey?.lastManual?.floor);
  const describe = (instruction: NonNullable<typeof step>) =>
    indoorInstructionText(instruction, settings.distanceUnits, settings.directionStyle);
  const announced = useRef("");
  const activeMessage = arrived ? journey?.lastAutomatic?.kind === "arrive" ?
    `Estimated arrival at the mapped doorway for ${destinationName}` : `Arrival confirmed at ${destinationName}` :
    active && step ? describe(step) : undefined;
  const cue = useMemo(() => activeMessage ? { key: `${state.generation}:${journey?.next ?? "arrival"}`,
    text: activeMessage, arrival: arrived } : undefined, [activeMessage, arrived, journey?.next, state.generation]);
  const voice = useIndoorGuidanceSpeech(cue, muted, active && !reviewed && presentationMode === "accessibility",
    automatic && !!journey?.lastAutomatic, announced.current);
  const [floorSnapshot, setFloorSnapshot] = useState<FloorDetectionSnapshot>();
  const [lastPressureDisplay, setLastPressureDisplay] = useState<PressureFloorMemory>();
  const [diagnostics, setDiagnostics] = useState<"position" | "floor">();
  const floorSignal = floorSnapshot?.scope === journey?.route && floorSnapshot?.anchorFloor === pressureReference?.floorId &&
    voice.focused && voice.foreground ? floorSnapshot : undefined;
  const floorScope = active ? journey?.route : undefined;
  useEffect(() => {
    setLastPressureDisplay(previous => rememberDisplayedPressureFloor(previous, floorScope, floorSignal?.displayFloor));
  }, [floorScope, floorSignal?.displayFloor]);
  const toggleDiagnostics = (tab: "position" | "floor") => setDiagnostics(previous => previous === tab ? undefined : tab);
  const [isolatedPosition, setPositionEnabled] = useState(false);
  const positionEnabled = automatic || isolatedPosition;
  // Stride: a measured value entered by the user, else an experimental calibration from this journey's outdoor
  // approach when it was sufficient, else the default. The outdoor course is only a weak direction prior.
  const [outdoor] = useState(() => combined?.entrance ? approachCalibration(
    { lat: combined.entrance.latitude, lng: combined.entrance.longitude }, Date.now(), POSITIONING.stepMeters) : undefined);
  const [measuredStep, setStepMeters] = useState<number>();
  const calibratedStep = outdoor?.stride.status === "calibrated" ? outdoor.stride.strideMeters : undefined;
  const stepMeters = measuredStep ?? calibratedStep ?? POSITIONING.stepMeters;
  const strideSource = measuredStep !== undefined ? "measured" : calibratedStep !== undefined ? "outdoor calibration" : "default";
  useEffect(() => {
    if (outdoor) recordAutomation("outdoor-calibration", { stride: outdoor.stride, course: outdoor.course, fixes: outdoor.fixes,
      steps: outdoor.steps });
  }, [outdoor]);
  const [anchorChoice, setAnchorChoice] = useState<{ epoch: string; sequence: number; anchor: PositionAnchor }>();
  const positionEpoch = `${journey?.generation}:${journey?.anchorEpoch}:${automatic}`;
  const positionChoice = anchorChoice?.epoch === positionEpoch ? anchorChoice : undefined;
  const confirmed = journey?.confirmed;
  const positionFloor = confirmed?.floor;
  const positionPolicy = journey?.route.options;
  // The starting room and its doors apply only until the user confirms another waypoint.
  const atOrigin = journey?.anchorEpoch === 0 && journey.confirmed.id === journey.route.origin.node.id;
  const startingRoom = atOrigin && journey.route.origin.requested.kind === "room"
    ? journey.route.origin.requested.roomId : undefined;
  const confirmedOriginRoom = atOrigin && journey.route.origin.requested.kind === "node"
    ? journey.route.origin.requested.roomId : undefined;
  const doors = useMemo(() => positionEnabled && startingRoom ? startingDoors(pkg, startingRoom) : [],
    [pkg, positionEnabled, startingRoom]);
  const initialAnchor = useMemo(() => journey?.inferredStart ?? (confirmed && !startingRoom && !journey?.inferredOrigin ?
    { nodeId: confirmed.id, originRoom: confirmedOriginRoom } : undefined),
  [confirmed, startingRoom, confirmedOriginRoom, journey?.inferredStart, journey?.inferredOrigin]);
  // The outdoor course orders candidates at the entrance anchor only; it never selects a direction.
  const atEntrance = !!combined?.entrance && journey?.anchorEpoch === 0 && !journey.inferredStart;
  const startAnchor = useMemo((): PositionAnchor | undefined => initialAnchor && atEntrance && outdoor?.course.status === "available"
    ? { ...initialAnchor, prior: { bearing: outdoor.course.bearing, errorDegrees: outdoor.course.errorDegrees, source: "outdoor-course" } }
    : initialAnchor, [initialAnchor, atEntrance, outdoor]);
  const positionAnchor = positionChoice?.anchor ?? startAnchor;
  const graph = useMemo(() => positionEnabled && positionFloor && positionPolicy ?
    positioningGraph(pkg, positionFloor, positionPolicy, launch.destination.roomId) : undefined,
  [pkg, positionEnabled, positionFloor, positionPolicy, launch.destination.roomId]);
  const { changingFloors, suspendPosition, inactiveReason: positionInactive } = positioningGates({ automatic, positionEnabled,
    correcting: state.correcting, active, arrived, focused: voice.focused, foreground: voice.foreground, step, floorSignal });
  const tracker = useIndoorPositioning({
    active: positionEnabled && active && !arrived && voice.focused && voice.foreground,
    suspended: suspendPosition, graph, anchor: positionAnchor, anchorKey: `${positionEpoch}:${positionChoice?.sequence ?? 0}:${positionAnchor ? "anchor" : "none"}`,
    anchorReason: positionChoice ? "explicit location or direction" : !journey?.anchorEpoch ? "route start" :
      journey.inferredStart ? "inferred landing" : "confirmed floor or waypoint",
    inactiveReason: positionInactive,
    frameKey: `${pkg.revision}:${positionFloor}:${stepMeters}`, buildingId: pkg.buildingId,
    policy: positionPolicy ?? { mode, allowUnverified: preview }, stepMeters, adaptiveStep: measuredStep === undefined,
  });
  // Keep the last credible indoor position briefly after cancelling so a new room route starts where the person
  // was, even when indoor GPS has degraded. A pressure floor change invalidates the old floor's position.
  useEffect(() => {
    if (!active || arrived) return;
    if (!voice.focused || !voice.foreground || suspendPosition || tracker.sensor === "unavailable" || tracker.sensor === "denied" ||
        (graph && floorSignal?.estimate && floorSignal.estimate !== graph.floorId)) { forgetRecentIndoorPosition(); return; }
    if (graph && tracker.state) recordTrackedIndoorOrigin(pkg, graph, tracker.state, tracker.sensor);
  }, [active, arrived, voice.focused, voice.foreground, suspendPosition, graph, tracker.state, tracker.sensor, floorSignal?.estimate, pkg]);
  // Research only: indoor GPS readings go to the field trace and nowhere else.
  const indoorGps = false;
  const gpsDiagnostics = useIndoorGpsDiagnostics({ enabled: indoorGps && !arrived, focused: voice.focused && voice.foreground,
    context: () => ({ instruction: journey?.next, floor: journey?.confirmed.floor, suspended: suspendPosition,
      vertical: changingFloors ? step?.kind : undefined, positioning: tracker.state?.status }) });
  const observation = active && !arrived && !reviewing && !suspendPosition &&
    positionEnabled && voice.focused && voice.foreground && graph && tracker.state && journey
    ? deviationObservation(graph, tracker.state, journey, performance.now()) : undefined;
  const deviationEpoch = `${positionEpoch}:${positionChoice?.sequence ?? 0}:${positionEnabled}`;
  const autoScope = `${scope}:${pkg.revision}:${positionEpoch}:${positionChoice?.sequence ?? 0}:${stepMeters}`;
  const autoMemory = useRef(initialAutomationMemory());
  const autoInvalidation = useRef(0);
  const autoRerouteValidity = useRef<{ token: number; scope: string; at: number } | undefined>(undefined);
  const [, setAutoStatus] = useState({ status: "Waiting for evidence", reason: "" });
  const evidenceRoute = useMemo(() => graph && journey ? automationRoute(pkg, graph, journey) : undefined,
    [pkg, graph, journey]);
  const latest = useRef({ focused: voice.focused, foreground: voice.foreground });
  latest.current = { focused: voice.focused, foreground: voice.foreground };
  const connectorApproach = useRef<ConnectorApproach | undefined>(undefined);
  const connectorTrip = useRef<ConnectorApproach | undefined>(undefined);
  useEffect(() => {
    if (!active || arrived || reviewing || !journey || !step || !voice.focused || !voice.foreground ||
        (combined && (journeyStore.get().id !== combined.id || journeyStore.get().phase !== "indoor"))) {
      connectorApproach.current = undefined;
      connectorTrip.current = undefined;
      return;
    }
    if (connectorApproach.current?.scope !== autoScope) connectorApproach.current = undefined;
    if (connectorTrip.current?.scope !== autoScope) connectorTrip.current = undefined;
    const now = performance.now();
    if (!suspendPosition) {
      connectorTrip.current = undefined;
      connectorApproach.current = graph && tracker.state && tracker.sensor === "active"
        ? captureConnectorApproach(pkg, graph, tracker.state, autoScope, now) : undefined;
    }
    if (!floorSignal?.verticalMovement) return;
    if (!connectorTrip.current && connectorApproach.current && now - connectorApproach.current.at <= 10_000) {
      connectorTrip.current = connectorApproach.current;
    }
    // A changing display floor is provisional. Wait until pressure has settled to a unique floor estimate.
    if (floorSignal.status !== "possible" || !floorSignal.estimate || !connectorTrip.current) return;
    const landing = landingFromConnectorApproach(pkg, connectorTrip.current, autoScope, floorSignal.estimate, now);
    if (!landing) return;
    connectorTrip.current = undefined;
    connectorApproach.current = undefined;
    const evidence = { kind: "reroute" as const, at: now, scope: autoScope, instruction: step.id,
      uncertainty: landing.endpoint.uncertaintyMeters ?? 0 };
    autoRerouteValidity.current = { token: autoInvalidation.current, scope: autoScope, at: now };
    voice.speech.cancel();
    dispatch({ type: "automatic-recalculate", generation: journey.generation, revision: pkg.revision, evidence,
      anchor: { nodeId: landing.node.id, uncertaintyMeters: landing.endpoint.uncertaintyMeters },
      location: { endpoint: landing.endpoint, node: landing.node, label: "Estimated connector landing" } });
  }, [active, arrived, reviewing, journey, step, voice.focused, voice.foreground, voice.speech, combined, autoScope,
    suspendPosition, graph, tracker.state, tracker.sensor, floorSignal, pkg]);
  // A routine confirmation keeps the coordinator's progress along the anchored route: the estimator was not re-anchored.
  const invalidateAutomation = (reason: string, resetProgress = true) => {
    autoInvalidation.current++;
    if (resetProgress) autoMemory.current = { ...autoMemory.current, automation: initialAutomation() };
    autoRerouteValidity.current = undefined;
    if (announced.current) {
      announced.current = "";
      voice.speech.cancel();
    }
    recordAutomation("manual", { scope: autoScope, generation: state.generation, instruction: step?.id, reason });
  };
  useEffect(() => {
    const result = automationStep(autoMemory.current, { automatic, recovery, automaticConflict: !!state.automaticConflict,
      journey, step, graph, evidenceRoute, active, arrived, reviewing, focused: voice.focused, foreground: voice.foreground,
      journeyCurrent: !combined || (journeyStore.get().id === combined.id && journeyStore.get().phase === "indoor"),
      hasAnchor: !!positionAnchor, position: tracker.state, sensor: tracker.sensor, observation, scope: autoScope,
      now: performance.now(), changingFloors, suspendPosition, floorSignal, announced: announced.current, pkg });
    autoMemory.current = result.memory;
    if (result.clearRerouteValidity) autoRerouteValidity.current = undefined;
    for (const command of result.commands) {
      if (command.kind === "record") {
        recordAutomation(command.channel, command.data, command.notifyLive ?? true);
        if (command.channel === "decision") setAutoStatus(previous => applyAutomationStatus(previous, result.status));
      } else if (command.kind === "cancel-speech") voice.speech.cancel();
      else if (command.kind === "dispatch") dispatch(command.action);
      else if (command.kind === "reroute-validity") {
        autoRerouteValidity.current = { token: autoInvalidation.current, scope: command.scope, at: command.at };
      } else {
        const message = describe(command.instruction);
        if (voice.speech.request(message, "maneuver", () => automatic &&
          autoMemory.current.automation.scope === command.scope && autoMemory.current.automation.lastInstruction !== command.instruction.id)) {
          announced.current = command.key;
          recordAutomation("speech", { key: command.key, kind: "lookahead", text: message });
        }
      }
    }
    if (!result.commands.some(command => command.kind === "record" && command.channel === "decision") && result.status) {
      setAutoStatus(previous => applyAutomationStatus(previous, result.status));
    }
  }, [automatic, recovery, state.automaticConflict, journey, step, graph, evidenceRoute, active, arrived, reviewing, voice.focused, voice.foreground,
    tracker.state, tracker.sensor, autoScope, positionAnchor, observation?.at, floorSignal, changingFloors, suspendPosition, combined, pkg, voice.speech,
    settings.distanceUnits, settings.directionStyle]);
  useEffect(() => {
    if (!automatic || !active || reviewing || !voice.focused || !voice.foreground ||
        tracker.state?.needsAnchor || tracker.sensor === "unavailable" || tracker.sensor === "denied") {
      if (announced.current) {
        announced.current = "";
        voice.speech.cancel();
      }
    }
  }, [automatic, active, reviewing, tracker.state?.needsAnchor, tracker.sensor, voice.focused, voice.foreground, voice.speech]);
  useEffect(() => {
    setDeviation(previous => {
      const start = previous.epoch === deviationEpoch ? previous.evidence : initialDeviation();
      const evidence = updateDeviation(start, observation);
      return previous.epoch === deviationEpoch && evidence === previous.evidence ? previous : { epoch: deviationEpoch, evidence };
    });
  }, [deviationEpoch, observation?.at, observation?.onRoute]);
  const possibleDeviation = observation?.onRoute === false && deviation.epoch === deviationEpoch && deviation.evidence.prompt;
  const confirmPositionAnchor = (anchor: PositionAnchor) => {
    invalidateAutomation("position anchor selected");
    // "I'm at the last confirmed waypoint" moves the positioning anchor (and the route it is compared with) there.
    if (journey && anchor.nodeId === confirmed?.id && !anchor.directionId && journey.anchorNode?.id !== confirmed.id) {
      recordAutomation("manual-request", { action: "reanchor", generation: journey.generation, node: confirmed.id });
      dispatch({ type: "reanchor", generation: journey.generation, nodeId: confirmed.id });
      return;
    }
    setAnchorChoice(previous => ({ epoch: positionEpoch, sequence: (previous?.sequence ?? 0) + 1,
      anchor: { ...anchor, originRoom: doors.some(door => door.id === anchor.nodeId) ? startingRoom :
        anchor.nodeId === confirmed?.id ? confirmedOriginRoom : undefined } }));
  };

  const positionAnchorFromEntry = (entry: NonNullable<CombinedJourney["inferredEntry"]>, node: IndoorNode) => {
    const age = Date.now() - entry.committedAt;
    if (age < 0 || age > AUTOMATION.maxAgeMs || !combined?.policy?.indoor) return undefined;
    const entranceGraph = positioningGraph(pkg, node.floor, combined.policy.indoor, launch.destination.roomId);
    const gapAllowance = age / 1000 * DETECTION_THRESHOLDS.maxSpeed;
    const anchor = entryAnchor(entry, entranceGraph, node.id, gapAllowance);
    recordAutomation("anchor-provenance", { node: node.id, floor: node.floor, gapMs: age, gapAllowance,
      gpsAccuracy: entry.inside.accuracy, crossTrack: entry.inside.across, stepsSinceFix: entry.stepsSinceReading,
      afterFixAllowance: entry.stepsSinceReading * AUTOMATION.entryStepAllowanceMeters, anchor });
    return anchor;
  };

  // Combined journey: start at the entrance with the route validated before outdoor guidance ended.
  const started = useRef(false);
  useEffect(() => {
    if (!combined?.indoorRoute || started.current) return;
    started.current = true;
    const prepared = prepareIndoorHandoff(combined, pkg, launch.destination.roomId);
    if (!prepared) {
      const message = "Indoor directions could not be prepared.";
      journeyStore.dispatch({ type: "handoff-failed", id: combined.id, failure: { message } });
      setStartFailure(message);
      return;
    }
    // The selected entrance has a mapped floor. Capture a pressure reference here, while the user is at that floor,
    // so subsequent floor changes can be estimated rather than trying to infer an absolute floor from pressure alone.
    const { route, instructions, floor, knownFloor } = prepared;
    if (knownFloor) confirmPressureFloor(pressureProfile, knownFloor);
    if (knownFloor && route.origin.node.floor === knownFloor) {
      rememberIndoorOrigin({ kind: "node", buildingId: pkg.buildingId, revision: pkg.revision,
        floorId: knownFloor, nodeId: route.origin.node.id, uncertaintyMeters: 5 }, route.origin.node);
    }
    setLastFloor(floor);
    const inferred = combined.inferredEntry;
    const inferredStart = inferred && positionAnchorFromEntry(inferred, route.origin.node);
    dispatch({ type: "route", route, instructions, inferredStart, inferredOrigin: !!inferred });
    const handedOver = journeyStore.dispatch({ type: "indoor-started", id: combined.id });
    recordAutomation("handoff-outcome", { phase: handedOver.phase === "indoor" ? "committed" : "ignored",
      id: combined.id, source: inferred ? "automatic" : "manual", entrance: combined.entrance?.id });
  }, [combined, pkg, launch.destination.roomId, confirmPressureFloor, pressureProfile]);
  // Final arrival is reported once, after the user confirms the destination room.
  const reported = useRef(false);
  useEffect(() => {
    if (combined && (journey?.arrived || alreadyArrived) && !reported.current) {
      reported.current = true;
      journeyStore.dispatch({ type: "arrived", id: combined.id });
    }
  }, [combined, journey?.arrived, alreadyArrived]);
  const settingsMode = settings.avoidStairs ? "avoid-stairs" : "shortest-time";
  const preferencesChanged = !!combined && !!acceptedPolicy && settingsMode !== acceptedPolicy.mode;
  const focusKey = reviewed ? `review:${state.generation}:${reviewed.id}` :
    (automatic && active && !arrived ? `active:${positionEpoch}:${positionChoice?.sequence ?? 0}` : cue?.key) ??
    (state.failure ? `failure:${state.generation}` : recovery?.pending ? `recovery:${state.generation}` :
      `setup:${state.correcting}:${correctionDraft?.label ?? origin?.label ?? ""}`);
  const focusSession = useMemo(() => ({ handled: false, cancelled: false, key: focusKey }), [focusKey]);
  const { summaryRef, onSummaryLayout } = useNavigationStartFocus(focusSession,
    voice.focused && voice.foreground && voice.reader && !choosing, () => {
      if (focusSession.handled) return false;
      focusSession.handled = true;
      return true;
    });

  const choose = (endpoint: IndoorEndpoint, label: string) => {
    setOrigin({ endpoint, label });
    setChoosing(false);
    Keyboard.dismiss();
    dispatch({ type: "clear-failure" });
  };
  const openPicker = () => { setQuery(""); setLimit(12); setChoosing(true); };
  useEffect(() => {
    if (!recovery?.pending || (!recovery.inferred && recovery.scope !== scope)) return;
    const timer = setTimeout(() => {
      if (combined && (journeyStore.get().id !== combined.id || journeyStore.get().phase !== "indoor")) return;
      const stillValid = () => !recovery.inferred || (automatic && latest.current.focused &&
        latest.current.foreground && AppState.currentState === "active" && autoRerouteValidity.current?.scope === recovery.scope &&
        autoRerouteValidity.current.token === autoInvalidation.current &&
        performance.now() - autoRerouteValidity.current.at <= AUTOMATION.maxAgeMs);
      const { record, action } = calculateRecovery(pkg, recovery, state.destination, outdoorBuildings, stillValid, () => performance.now());
      recordAutomation("reroute-calculation", record);
      dispatch(action);
    }, 0);
    return () => clearTimeout(timer);
  }, [combined, pkg, recovery, scope, state.destination]);
  const calculate = () => {
    if (!origin) return;
    Keyboard.dismiss();
    voice.speech.cancel();
    setAlreadyArrived(false);
    const result = routeIndoors(pkg, { origin: origin.endpoint, destination: state.destination, options: {
      mode, allowUnverified: preview && mode !== "confirmed-accessible", elevatorWaitSeconds: DEFAULT_ELEVATOR_WAIT_SECONDS,
    } }, outdoorBuildings);
    if (result.status === "route") {
      setLastFloor(result.origin.node.floor);
      dispatch({ type: "route", route: result, instructions: generateIndoorInstructions(result, pkg.floors) });
    } else dispatch({ type: "failure", failure: result });
  };
  const [detectedOrigin, setDetectedOrigin] = useState<ConfirmedIndoorOrigin | undefined>(() =>
    launch.origins?.length === 1 ? launch.origins[0] : undefined);
  useEffect(() => {
    if (detectedOrigin || !launch.origins?.length) return;
    const floor = estimatePressureFloor(pressureProfile);
    const candidate = launch.origins.find(origin => origin.floorId === floor);
    if (candidate) setDetectedOrigin(candidate);
  }, [detectedOrigin, launch.origins, pressureProfile, estimatePressureFloor, pressureVersion]);
  useEffect(() => {
    if (!detectedOrigin) return;
    const result = routeIndoors(pkg, { origin: detectedOrigin, destination: launch.destination, options: {
      mode: settings.avoidStairs ? "avoid-stairs" : "shortest-time", allowUnverified: true,
      elevatorWaitSeconds: DEFAULT_ELEVATOR_WAIT_SECONDS,
    } }, outdoorBuildings);
    if (result.status === "route") {
      rememberIndoorOrigin(detectedOrigin, result.origin.node);
      // A mapped entrance supplies a floor reference; an estimated indoor corridor does not.
      if (detectedOrigin.kind === "node" && detectedOrigin.uncertaintyMeters === undefined &&
          pkg.entrances.some(entry => entry.node === detectedOrigin.nodeId) &&
          result.origin.node.id === detectedOrigin.nodeId && result.origin.node.floor === detectedOrigin.floorId) {
        confirmPressureFloor(pressureProfile, detectedOrigin.floorId);
      }
      setLastFloor(result.origin.node.floor);
      // The origin may be in the middle of an edge, where the route uses a synthetic node. Anchor the tracker on
      // the real edge instead and retain both possible directions until motion distinguishes them.
      const sourceEdge = detectedOrigin.kind === "edge" ? pkg.edges[detectedOrigin.edgeIndex] : undefined;
      const inferredStart: PositionAnchor | undefined = detectedOrigin.kind === "node"
        ? { nodeId: detectedOrigin.nodeId, originRoom: detectedOrigin.roomId, uncertaintyMeters: detectedOrigin.uncertaintyMeters }
        : sourceEdge && (result.origin.node.id === sourceEdge.from || result.origin.node.id === sourceEdge.to)
          ? { nodeId: result.origin.node.id, uncertaintyMeters: detectedOrigin.uncertaintyMeters }
        : sourceEdge ? { nodeId: sourceEdge.from, edge: { edgeIndex: detectedOrigin.edgeIndex,
          offsetMeters: detectedOrigin.offsetMeters }, uncertaintyMeters: detectedOrigin.uncertaintyMeters } : undefined;
      dispatch({ type: "route", route: result, instructions: generateIndoorInstructions(result, pkg.floors), inferredStart, inferredOrigin: true });
    } else if (result.status === "already-there") setAlreadyArrived(true);
    else dispatch({ type: "failure", failure: result });
  }, [detectedOrigin, pkg, launch.destination, settings.avoidStairs, confirmPressureFloor, pressureProfile]);
  const confirmAlreadyThere = () => {
    recordAutomation("manual-request", { action: "confirm-arrival", generation: state.generation, reason: "already-there" });
    voice.speech.cancel();
    setAlreadyArrived(true);
  };
  useEffect(() => {
    if (alreadyArrived) recordAutomation("progress-outcome", { source: "manual", arrived: true, reason: "already-there" });
  }, [alreadyArrived]);
  const end = () => {
    invalidateAutomation("guidance ended");
    voice.speech.cancel();
    if (combined) {
      if (!journey?.arrived && !alreadyArrived) journeyStore.dispatch({ type: "cancel", id: combined.id });
      else journeyStore.dispatch({ type: "clear", id: combined.id });
    }
    dispatch({ type: "end" });
    onClose();
  };
  const outline = theme.increased ? colors.text : colors.outline;
  const button = (label: string, onPress: () => void, options: { primary?: boolean; disabled?: boolean; checked?: boolean } = {}) => {
    const emphasized = options.primary || options.checked;
    return <Pressable accessibilityRole={options.checked === undefined ? "button" : "radio"}
      accessibilityLabel={label} accessibilityState={{ disabled: options.disabled, checked: options.checked }}
      disabled={options.disabled} onPress={onPress}
      style={({ pressed }) => [styles.button, { borderColor: outline, borderWidth: theme.increased ? 2 : 1,
        backgroundColor: emphasized ? selection : colors.surface }, (pressed || options.disabled) && styles.pressed]}>
      {options.checked && <Text accessible={false} importantForAccessibility="no" style={[text, { color: selectedText }]}>✓</Text>}
      <Text style={[text, styles.buttonText, emphasized && { color: selectedText }]}>{label}</Text>
    </Pressable>;
  };
  const labelForFloor = (id: string) => indoorFloorLabel(pkg.floors.find((entry) => entry.id === id), id);
  const correctionOptions = useMemo(() => state.correcting ? correctionLocations(pkg,
    id => indoorFloorLabel(pkg.floors.find(entry => entry.id === id), id)) : [], [pkg, state.correcting]);
  const matchedCorrections = correctionOptions.filter(location => query.trim().toLowerCase().split(/\s+/)
    .every(term => location.label.toLowerCase().includes(term)));
  const firstMatch = matchedCorrections[0]?.endpoint;
  const searchedRoom = choosing && firstMatch?.kind === "node" && firstMatch.roomId &&
    matchedCorrections.every(item => item.endpoint.kind === "node" && item.endpoint.roomId === firstMatch.roomId) ? firstMatch.roomId : undefined;
  const correctionDoors = searchedRoom ? startingDoors(pkg, searchedRoom) : undefined;
  const previewFloorId = correctionDraft?.node.floor ?? correctionDoors?.[0]?.floor;
  // The displayed floor follows barometric changes independently of the planned connector. Provisional
  // floors only affect the map; route advancement still needs independent evidence at the connector.
  const pressureFloor = active ? floorSignal?.displayFloor ??
    (lastPressureDisplay?.scope === floorScope ? lastPressureDisplay?.floor : undefined) : undefined;
  const visibleFloor = visibleIndoorFloor(pkg.floors, previewFloorId, pressureFloor, journey?.viewedFloor ?? lastFloor);
  const mapPosition = useMemo(() => indoorMapPosition(tracker.state, tracker.sensor, visibleFloor?.id,
    active && !arrived && voice.focused && voice.foreground && !suspendPosition),
  [tracker.state, tracker.sensor, visibleFloor?.id, active, arrived, voice.focused, voice.foreground, suspendPosition]);
  useEffect(() => { onMapPosition?.(mapPosition); }, [onMapPosition, mapPosition]);
  useEffect(() => () => { onMapPosition?.(undefined); }, [onMapPosition]);
  const floorMessage = floorSignal?.estimate ? `Possible ${labelForFloor(floorSignal.estimate)}. Verify the floor sign or announcement after you exit.` :
    floorSignal?.status === "moving" ? "Changing floors" :
    floorSignal?.status === "settling" ? "Waiting for pressure to settle" :
    floorSignal?.status === "measuring" ? "Measuring pressure" :
    floorSignal?.status === "ready" ? "Monitoring floor changes" :
    floorSignal?.status === "waiting" ? "Confirm your floor to start measuring" :
    floorSignal?.status === "unavailable" ? "Floor estimate unavailable" : undefined;
  const correction = (requestedMode?: IndoorRoutingMode) => {
    invalidateAutomation("location correction");
    voice.speech.cancel();
    if (journey) setLastFloor(journey.viewedFloor);
    setCorrectionDraft(undefined);
    setProposedMode(requestedMode);
    setShowCorrectionPreferences(false);
    dispatch({ type: "correct" });
    openPicker();
  };
  useEffect(() => {
    if (invalidRevision && !state.correcting) correction();
    // Run only when the route becomes invalid, not when picker state changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invalidRevision, state.correcting]);
  const recalculate = (location: IndoorCorrection, retry = false) => {
    if (!acceptedPolicy) return;
    const policy = retry && recovery ? recovery.policy : proposedMode ? { ...acceptedPolicy, mode: proposedMode,
      allowUnverified: proposedMode !== "confirmed-accessible" && acceptedPolicy.allowUnverified } : acceptedPolicy;
    voice.speech.cancel();
    setChoosing(false);
    setCorrectionDraft(undefined);
    Keyboard.dismiss();
    setLastFloor(location.node.floor);
    setAlreadyArrived(false);
    dispatch({ type: "recalculate", scope, revision: pkg.revision, location, policy });
  };
  const mapHeight = Math.max(240, Math.min(520, height * (width > height ? .58 : .46)));
  // Development field tests: highlight the next checkpoint while recording. Display only; never an estimator input.
  const fieldTrace = useSyncExternalStore(automationTrace.subscribe, automationTrace.get, automationTrace.get);
  const fieldCheckpoint = fieldTrace.recording ? fieldTrace.setup.scenario?.checkpoints[fieldTrace.next] : undefined;
  const checkpointHighlight = useMemo(() => fieldCheckpoint && visibleFloor ? checkpointFeatures(pkg, visibleFloor.id, fieldCheckpoint) : undefined,
    [fieldCheckpoint, pkg, visibleFloor]);
  const remaining = active && journey && !arrived ? remainingIndoorRoute(journey) : undefined;
  const map = visibleFloor && <View style={{ height: onMapData ? 0 : state.correcting ? 240 : mapHeight }}>
    <IndoorGuidanceMap onMapData={onMapData} pkg={pkg} floor={visibleFloor} images={images} journey={invalidRevision || arrived ? undefined : journey} recenter={recenter}
      correctedLocation={state.recovery && !state.recovery.inferred ? state.recovery.location.node : undefined}
      estimate={onMapPosition ? undefined : tracker.state?.estimate} positioningDoors={correctionDoors ?? (active && positionEnabled && !positionAnchor ? doors : undefined)}
      extraFeatures={checkpointHighlight} accessibilityMode={presentationMode === "accessibility"} onOpenSettings={() => router.push("/settings")}
      onToggleMute={() => setMuted((current) => !current)} />
  </View>;
  const floorMonitor = pressureProfile && pressureReference && (journey || recovery) && <IndoorFloorDetectionMonitor
    profile={pressureProfile} pkg={pkg} scope={journey?.route ?? recovery!}
    floorId={pressureReference.floorId} pressureReference={pressureReference}
    confirmation={automatic && journey ? 1 : 0}
    active={active && voice.focused && voice.foreground} finished={arrived}
    context={changingFloors && step ? step.from.kind === "elevator" ? "elevator" : "stairs" : "ordinary"}
    report={setFloorSnapshot} />;

  useEffect(() => {
    if (!active || !journey || !activeMessage) { onSummary(null); return; }
    onSummary({ instruction: activeMessage, directions: journey.instructions.map(describe), currentIndex: journey.next,
      meters: remaining?.meters ?? 0, seconds: remaining?.seconds ?? 0 });
  }, [active, activeMessage, arrived, journey, step, onSummary]);
  useEffect(() => () => onSummary(null), [onSummary]);

  if (active && journey && !arrived && !state.correcting) return <View>
    <NavigationAnnouncements message={voice.announcement} />
    <NavigationKeepAwake />
    {floorMonitor}
    {map}
  </View>;

  return (
    <SafeAreaView style={[styles.screen, onMapData && styles.embedded, { backgroundColor: colors.background }]}>
      <NavigationAnnouncements message={voice.announcement} />
      {active && !arrived && <NavigationKeepAwake />}

      <ScrollView ref={scroll} style={styles.body} contentContainerStyle={[styles.content, onMapData && { padding: 4 }]} keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets={choosing} nestedScrollEnabled>
        {launch.origins && !detectedOrigin && <View style={styles.section}>
          <Text accessibilityRole="header" style={title}>Floor could not be detected</Text>
          <Text style={text}>Choose your current floor to start from the nearest mapped corridor. Pressure needs a recent known-floor reference.</Text>
          <View style={styles.actions}>{launch.origins.map((candidate) => <View key={candidate.floorId}>
            {button(indoorFloorLabel(pkg.floors.find((entry) => entry.id === candidate.floorId), candidate.floorId), () => { confirmPressureFloor(pressureProfile, candidate.floorId); setDetectedOrigin(candidate); })}
          </View>)}</View>
        </View>}
        {(!launch.origins || detectedOrigin) && <View style={[styles.section, (active || arrived) && [styles.instructionPanel, {
          backgroundColor: colors.surface, borderColor: outline, borderWidth: theme.increased ? 2 : 1,
          shadowOpacity: theme.opaque ? 0 : .15, elevation: theme.opaque ? 0 : 3,
        }]]}>
          <View ref={summaryRef} onLayout={onSummaryLayout} accessible accessibilityRole="header">
            {reviewed || arrived || !active ? <Text style={title}>{reviewed ? "Review directions" :
              arrived ? activeMessage : state.correcting ? "Update my location" : `Navigate to ${destinationName}`}</Text> :
              <Text style={[title, { fontSize: 22 * settings.fontSize }]}>{activeMessage}</Text>}
            {reviewed && <Text style={text}>{describe(reviewed)}</Text>}
            {recovery?.pending && <Text style={text}>Recalculating indoor route</Text>}
            {state.failure && !active && !arrived && !choosing && <Text style={text}>{indoorFailureMessage(state.failure)}</Text>}
          </View>
          {active && !arrived && journey?.route.preliminary && <Text style={text}>Preliminary route for testing</Text>}
          {active && !arrived && journey?.originLabel && journey.next === 0 && <Text style={text}>Indoor route updated</Text>}
          {combined && startFailure && <>
            <Text accessibilityRole="alert" style={text}>Indoor directions could not start. {startFailure}</Text>
            {button("Return to the map", end, { primary: true })}
          </>}
          {arrived ? button("Done", end, { primary: true }) : active && journey && (reviewed ? <>
            <Text style={text}>Instruction {reviewed.id + 1} of {journey.instructions.length}</Text>
            <View style={styles.actions}>
              {button("Previous instruction", () => dispatch({ type: "review", index: reviewed.id - 1 }), { disabled: reviewed.id === 0 })}
              {button("Next instruction to review", () => dispatch({ type: "review", index: reviewed.id + 1 }),
                { disabled: reviewed.id + 1 === journey.instructions.length })}
              {button("Return to current instruction", () => dispatch({ type: "review" }))}
            </View>
          </> : step && <View style={styles.actions}>
            {button(step.confirmLabel, () => {
              invalidateAutomation("instruction confirmed", step.kind === "floor");
              recordAutomation("manual-request", { action: "confirm", generation: journey.generation,
                instruction: step.id, node: step.to.id, floor: step.to.floor });
              dispatch({ type: "confirm", generation: journey.generation, instructionId: step.id, nodeId: step.to.id });
            }, { primary: true })}
            {button("Repeat instruction", voice.repeatInstruction, { disabled: muted })}
          </View>)}
          {active && !arrived && floorMessage && <Text style={text}>{floorMessage}</Text>}
          {active && !arrived && floorSignal?.estimate && (!changingFloors || floorSignal.estimate !== step?.to.floor) &&
            <Text style={text}>If you exited on this floor, use Update my location.</Text>}
          {possibleDeviation && <View style={styles.section}>
            <Text style={text}>Your location may have changed.</Text>
            <View style={styles.actions}>
              {button("Update my location", () => correction())}
              {button("Dismiss location suggestion", () => setDeviation(previous => ({ ...previous,
                evidence: { ...previous.evidence, prompt: false, dismissed: true } })))}
            </View>
          </View>}
        </View>}
        {map}
        {active && journey && !arrived ? <>
          <Text style={text}>Destination: {destinationName}, {labelForFloor(launch.destination.floorId)}</Text>
          {combined?.entrance && <Text style={text}>Indoor part of your journey, from the {combined.entrance.name}.</Text>}
          {preferencesChanged && <>
            <Text style={text}>Your route preferences changed. These directions keep the preferences accepted for this journey.</Text>
            {button("Recalculate with new preferences", () => correction(settingsMode))}
          </>}
          {journey.lastManual ? <Text style={text}>Last confirmed location: {journey.lastManual.name ??
            (journey.next === 0 ? journey.originLabel ?? origin?.label ?? "Selected starting point" : "Along the route")}{!(journey.next === 0 && journey.originLabel && !journey.lastManual.name) &&
              `, ${indoorFloorLabel(confirmedFloor, journey.lastManual.floor)}`}</Text> :
            <Text style={text}>No indoor location confirmed yet.</Text>}
          {remaining && <Text style={text}>Remaining: {Math.round(settings.distanceUnits === "metric" ? remaining.meters : remaining.meters * 3.28084)}
            {settings.distanceUnits === "metric" ? " m" : " ft"} · estimated {Math.ceil(remaining.seconds / 60)} min</Text>}
          <View style={styles.actions}>
            {journey.lastManual && button("Recenter on confirmed location", () => {
              const confirmed = journey.lastManual!;
              dispatch({ type: "recenter" });
              setRecenter((previous) => ({ lat: confirmed.lat, lng: confirmed.lng, key: (previous?.key ?? 0) + 1 }));
            })}
            {button("Update my location", () => correction())}
            {!reviewed && button("Review directions", () => dispatch({ type: "review", index: Math.max(0, journey.next - 1) }))}
            {button(muted ? "Unmute guidance" : "Mute guidance", () => setMuted(!muted))}
          </View>
          {journey.route.warnings.map((warning) => <Text key={warning} style={text}>{indoorWarnings[warning]}</Text>)}
        </> : launch.origins && !detectedOrigin ? null : !arrived && state.correcting ? <>
          <Text style={text}>Destination: {destinationName}, {labelForFloor(launch.destination.floorId)}</Text>
          {acceptedPolicy && <Text style={text}>Accepted preference: {modes.find(item => item.value === acceptedPolicy.mode)?.label}</Text>}
          {recovery && recovery.policy.mode !== acceptedPolicy?.mode &&
            <Text style={text}>Requested preference: {modes.find(item => item.value === recovery.policy.mode)?.label}</Text>}
          {(recovery?.inferred || state.automaticConflict) && <Text style={text}>Route paused. Confirm your location to continue.</Text>}
          {recovery && !recovery.inferred && <Text style={text}>{
            `Confirmed location: ${recovery.location.label}`}</Text>}
          {!choosing && button("Update my location", () => correction())}
          {!recovery?.pending && <>
            {button(showCorrectionPreferences ? "Hide route preferences" : "Change indoor route preference",
              () => setShowCorrectionPreferences(previous => !previous))}
            {showCorrectionPreferences && <View style={styles.section} accessibilityRole="radiogroup">
              {modes.map(({ value, label }) => <View key={value}>
                {button(label, () => setProposedMode(value === acceptedPolicy?.mode ? undefined : value),
                  { checked: (proposedMode ?? acceptedPolicy?.mode) === value })}
              </View>)}
            </View>}
          </>}
          {choosing && <>
            <TextInput autoFocus accessibilityLabel="Search for your current indoor location"
              placeholder="Room doorway, entrance, or landing" placeholderTextColor={colors.text} value={query}
              onChangeText={value => { setQuery(value); setLimit(12); }} style={[styles.input, text, { borderColor: outline }]} autoCorrect={false} />
            {matchedCorrections.slice(0, limit).map(location => <View key={JSON.stringify(location.endpoint)}>
              {button(location.label, () => {
                setCorrectionDraft(location); setChoosing(false); Keyboard.dismiss();
              }, { checked: correctionDraft === location })}
            </View>)}
            {matchedCorrections.length > limit && button("Show more locations", () => setLimit(limit + 12))}
            {!matchedCorrections.length && <Text style={text}>No matching mapped locations.</Text>}
            {button("Close search", () => { setChoosing(false); Keyboard.dismiss(); })}
          </>}
          {correctionDraft && <Text style={text}>Confirm you are at {correctionDraft.label}.</Text>}
          {correctionDraft && (!recovery?.pending || choosing) && button(proposedMode ?
            `Confirm location and use ${modes.find(item => item.value === proposedMode)?.label}` : "Confirm location and recalculate",
          () => recalculate(correctionDraft), { primary: true })}
          {recovery && !recovery.inferred && !recovery.pending && !choosing && state.failure?.status !== "already-there" &&
            button("Retry", () => recalculate(recovery.location, true))}
          {recovery && !recovery.inferred && !recovery.pending && !choosing && (proposedMode ?? acceptedPolicy?.mode) !== recovery.policy.mode &&
            button(`Use ${modes.find(item => item.value === (proposedMode ?? acceptedPolicy?.mode))?.label} from confirmed location`,
              () => recalculate(recovery.location))}
          {recovery && !recovery.inferred && !recovery.pending && state.failure?.status === "already-there" &&
            button("Confirm arrival", confirmAlreadyThere, { primary: true })}
          {journey && !invalidRevision && button("Return to guidance", () => {
            setChoosing(false); setCorrectionDraft(undefined); setProposedMode(undefined); Keyboard.dismiss();
            dispatch({ type: "back-from-correction" });
          })}
        </> : !arrived && <>
          <Text style={text}>{pkg.name} · {destinationName} · {labelForFloor(launch.destination.floorId)}</Text>
          <Text style={text}>Confirm your location as you go. The app does not detect it indoors.</Text>
          {button(origin ? `Starting location: ${origin.label}` : "Choose starting location", openPicker)}
          <View style={styles.section} accessibilityRole="radiogroup">
            <Text accessibilityRole="header" style={title}>Route preference</Text>
            {modes.map(({ value, label }) => <View key={value}>
              {button(label, () => {
                if (choosing) Keyboard.dismiss();
                setMode(value);
                if (value === "confirmed-accessible") setPreview(false);
                dispatch({ type: "clear-failure" });
              }, { checked: mode === value })}
            </View>)}
          </View>
          <View style={styles.actions}>
            <Text accessible={false} style={[text, styles.switchText]}>Allow unverified connections for testing</Text>
            <Switch accessibilityLabel="Allow unverified connections for testing" value={preview}
              disabled={mode === "confirmed-accessible"} onValueChange={(enabled) => {
                setPreview(enabled); dispatch({ type: "clear-failure" });
              }} />
          </View>
          {choosing && <>
            <TextInput autoFocus accessibilityLabel="Search rooms and entrances" placeholder="Room number, name, or entrance"
              placeholderTextColor={colors.text} value={query} onChangeText={(value) => { setQuery(value); setLimit(12); }}
              style={[styles.input, text, { borderColor: outline }]} autoCorrect={false} />
            {roomResults.slice(0, limit).map((room) => <View key={room.destination.roomId}>
              {button([`Room ${room.room.number}`, room.meaningfulName, room.floorLabel].filter(Boolean).join(", "),
                () => choose(room.destination, `Room ${room.room.number}`), { disabled: room.mapping === "unmapped" })}
            </View>)}
            {roomResults.length > limit && button("Show more rooms", () => setLimit(limit + 12))}
            {entrances.map((entry) => <View key={entry.id}>
              {button(entry.outdoorEntranceName, () => choose({ kind: "entrance", buildingId: pkg.buildingId,
                entranceIds: [entry.id] }, entry.outdoorEntranceName))}
            </View>)}
            {query.trim() && !roomResults.length && !entrances.length && <Text style={text}>No matching starting locations.</Text>}
            {button("Close search", () => { setChoosing(false); Keyboard.dismiss(); })}
          </>}
          {state.failure?.status === "already-there" ?
            button("Confirm arrival", confirmAlreadyThere, { primary: true }) :
            button("Start indoor guidance", calculate, { primary: true, disabled: !origin })}
        </>}
        {SensorStrip && (positionEnabled || indoorGps || floorSnapshot || fieldTrace.recording) && <SensorStrip
          text={text} border={outline} input={{ motion: positionEnabled ? tracker.sensor : undefined, position: positionEnabled ? tracker.state : undefined,
            stepSource: tracker.stepSource, positioningTrace: tracker.traceInfo,
            floor: floorSnapshot && { status: floorSnapshot.status, sampleHz: floorSnapshot.sampleHz,
              estimate: floorSnapshot.estimate ? labelForFloor(floorSnapshot.estimate) : undefined },
            gps: indoorGps ? { status: gpsDiagnostics.status, received: gpsDiagnostics.counts.received } : undefined }} />}
        {floorMonitor}
        {SensorStrip && journey && (active && !arrived || arrived && (tracker.traceInfo.count > 0 || tracker.traceInfo.recording)) &&
          <IndoorPositioningPanel enabled={positionEnabled} setEnabled={setPositionEnabled} locked={automatic} finished={arrived}
            paused={suspendPosition} tracker={tracker} graph={graph} anchor={positionAnchor} doors={doors}
            expanded={diagnostics === "position"} toggleDiagnostics={() => toggleDiagnostics("position")}
            confirmed={journey.confirmed} setAnchor={confirmPositionAnchor} stepMeters={stepMeters} strideSource={strideSource} setStepMeters={setStepMeters}
            text={text} title={title} outline={outline} button={button} recenter={() => {
              const estimate = tracker.state?.estimate;
              if (!estimate) return;
              // This changes the map view alone. The estimated floor always comes from a manual confirmation.
              dispatch({ type: "floor", floor: estimate.floorId });
              setRecenter(previous => ({ ...estimate.point, key: (previous?.key ?? 0) + 1 }));
            }} />}
        {button(active || state.correcting ? "End guidance" : "Back", end)}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  embedded: { flex: 0, height: 220, overflow: "hidden" },
  header: { paddingHorizontal: 14, paddingVertical: 8, flexDirection: "row", alignItems: "center", gap: 12, borderBottomWidth: 1 },
  heading: { flex: 1, flexShrink: 1 },
  body: { flex: 1 },
  content: { padding: 16, gap: 12 },
  section: { gap: 8 },
  instructionPanel: { borderRadius: 12, paddingHorizontal: 16, paddingVertical: 14,
    shadowColor: "#000", shadowOffset: { width: 0, height: 2 }, shadowRadius: 6 },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  switchText: { flex: 1 },
  button: { minHeight: 48, minWidth: 48, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8,
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, maxWidth: "100%" },
  buttonText: { flexShrink: 1, fontWeight: "700" },
  input: { minHeight: 48, borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  pressed: { opacity: .75 },
});
