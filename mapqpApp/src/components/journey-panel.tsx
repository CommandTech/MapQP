// Panel for a combined outdoor-to-indoor journey (Phase 7), shared by Standard and Accessible Navigation.
// Every state is described in text, so planning, consent, entrance confirmation and failures never depend on the map
// or colour. Focus moves to the panel only for decisions the user must make (consent, failures, changed settings).
import { useEffect, useRef, useState, useSyncExternalStore, type ComponentRef } from "react";
import { AccessibilityInfo, findNodeHandle, Keyboard, Pressable, ScrollView, StyleSheet, Switch, Text, useWindowDimensions, View } from "react-native";
import MaterialCommunityIcons from "@expo/vector-icons/MaterialCommunityIcons";
import { useSettings } from "../context/settings-context";
import { useAccessibilityPreferences } from "../hooks/use-accessibility-preferences";
import { useAppTheme } from "../hooks/use-app-theme";
import type { useCombinedJourney } from "../hooks/use-combined-journey";
import { automaticStartDescription, LOCATION_STATUS_TEXT, REJECTION_TEXT } from "../hooks/use-entrance-detection";
import { COLOR_VISION_PALETTES } from "../theme/color-vision-palettes";
import AutomaticNavigationControl from "./automatic-navigation-control";
import { automationTrace, FIELD_ANNOTATION_LIMIT } from "../indoor/automation-session";
import { loadPrivateIndoorData } from "../indoor/private-data";

type Journey = ReturnType<typeof useCombinedJourney>;
const RELAXED_LABELS: Record<string, string> = {
  avoidStairs: "avoid stairs outdoors", avoidIndoorRoutes: "avoid routes through other buildings",
  avoidInaccessibleCrosswalks: "avoid crosswalks without audible signals",
};
const isRecording = () => automationTrace.get().recording;
const nextRecordingCheckpoint = () => {
  const trace = automationTrace.get();
  return trace.recording && trace.annotations < FIELD_ANNOTATION_LIMIT ? trace.setup.scenario?.checkpoints[trace.next] : undefined;
};

export default function JourneyPanel({ journey: controller, hasLocation, bounded = false }: {
  journey: Journey; hasLocation: boolean; bounded?: boolean;
}) {
  const { journey } = controller;
  const settings = useSettings();
  const preferences = useAccessibilityPreferences();
  const theme = useAppTheme();
  const palette = COLOR_VISION_PALETTES[theme.preset];
  const colors = theme.dark ? theme.tokens : palette;
  const increased = theme.increased || preferences.darkerSystemColorsEnabled || preferences.highTextContrastEnabled;
  const opaque = theme.opaque || preferences.reduceTransparencyEnabled;
  const header = useRef<ComponentRef<typeof View>>(null);
  const panelScroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const text = { color: colors.text, fontSize: 16 * settings.fontSize,
    fontWeight: preferences.boldTextEnabled ? "700" as const : "400" as const };
  const title = { ...text, fontSize: 19 * settings.fontSize, fontWeight: "700" as const };
  const labels = journey.labels;
  const detection = controller.detection;
  const prompt = detection.prompt;
  const decision = journey.phase === "consent" || journey.phase === "failed" || !!journey.handoffFailure || controller.policyChanged ||
    !!prompt || !!detection.switchMessage;
  // Entry prompts are decisions too; the countdown keeps one focus target and is not re-announced each second.
  const focusKey = decision ? `${journey.id}:${journey.phase}:${journey.handoffFailure?.message ?? ""}:${controller.policyChanged}:` +
    `${prompt ? `${prompt.kind}:${prompt.proposal.id}` : ""}:${detection.switchMessage ?? ""}` : "";
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [expandedJourney, setExpandedJourney] = useState<number>();
  const fieldRecording = useSyncExternalStore(automationTrace.subscribe, isRecording, () => false);
  const nextCheckpoint = useSyncExternalStore(automationTrace.subscribe, nextRecordingCheckpoint, () => undefined);
  const collapsible = journey.phase === "outdoor";
  const expanded = !collapsible || expandedJourney === journey.id;
  const compact = !expanded && !decision;
  // The expanded diagnostics scroll inside a capped area (about 35% of the screen, less with large text) so the panel
  // never grows under the instruction card at the top; prompts and journey controls stay outside the scroll area.
  const screen = useWindowDimensions();
  const largeText = screen.fontScale * settings.fontSize >= 1.5;
  const diagnosticsMaxHeight = Math.round(screen.height * (largeText ? 0.25 : 0.35));
  const focused = useRef("");
  useEffect(() => {
    if (bounded && (focusKey || journey.phase === "handoff")) {
      panelScroll.current?.scrollTo({ y: 0, animated: false });
    }
  }, [bounded, focusKey, journey.phase]);
  useEffect(() => {
    if (!focusKey || focused.current === focusKey || !controller.owns) return;
    focused.current = focusKey;
    const node = findNodeHandle(header.current);
    if (node) AccessibilityInfo.setAccessibilityFocus(node);
  }, [focusKey, controller.owns]);
  const automaticStatus = prompt?.kind === "countdown" ? "Active" :
    journey.handoffFailure || detection.readerEnabled ? "Paused" :
    detection.pedometer === "denied" || detection.pedometer === "unavailable" ? "Unavailable" : "Waiting for evidence";
  const automation = controller.automationAvailable && <AutomaticNavigationControl text={text} border={colors.outline}
    status={automaticStatus}
    reason={detection.readerEnabled ? "Confirm entry yourself when you are inside." : detection.state.note} />;
  if (!controller.active || !labels || !controller.owns || journey.phase === "arrived" || journey.phase === "indoor") {
    return automation ? <View style={[styles.panel, { backgroundColor: colors.surface }]}>{automation}</View> : null;
  }

  const button = (label: string, onPress: () => void, primary = false, hint?: string, accessibilityLabel = label) => (
    <Pressable key={label} accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityHint={hint} onPress={onPress}
      style={({ pressed }) => [styles.button, {
        borderColor: increased ? colors.text : colors.outline, borderWidth: increased ? 2 : 1,
        backgroundColor: primary ? (theme.dark ? theme.tokens.primary : palette.primary) : colors.surface,
        opacity: pressed ? 0.75 : 1,
      }]}>
      <Text style={[text, styles.buttonText, primary && { color: theme.dark ? theme.tokens.onSelected : palette.onPrimary }]}>{label}</Text>
    </Pressable>
  );
  const place = `${labels.building}, ${labels.floor}`;
  let heading: string;
  const lines: string[] = [];
  const actions: React.ReactNode[] = [];
  if (journey.phase === "planning") {
    heading = `Finding the best entrance for ${labels.room}`;
    lines.push(place);
    if (!hasLocation) lines.push("Waiting for your location. If you are already inside, you can start indoor directions instead.");
    actions.push(button("I'm already inside", controller.startInside), button("Cancel journey", controller.cancel));
  } else if (journey.phase === "consent" && journey.consent) {
    heading = `Confirm the route to ${labels.room}`;
    lines.push(`${place}, through the ${journey.entrance?.name ?? "selected entrance"}.`);
    if (journey.consent.relaxedOutdoor.length) {
      lines.push(`No outdoor route matches all your preferences. For this journey only, these would be turned off: ${
        journey.consent.relaxedOutdoor.map((key) => RELAXED_LABELS[key] ?? key).join(", ")}.`);
    }
    if (journey.consent.preliminary) {
      lines.push("The indoor directions use preliminary mapping. Public access and wheelchair accessibility inside the building are not verified.");
    }
    actions.push(button("Start journey", () => controller.answerConsent(true), true),
      button("Cancel journey", () => controller.answerConsent(false)));
  } else if (journey.phase === "failed") {
    heading = `No route to ${labels.room}`;
    lines.push(journey.failure?.message ?? "The journey could not be planned.");
    actions.push(button("Try again", controller.retryPlanning, true));
    if (journey.failure?.reason !== "no-indoor-data") actions.push(button("I'm already inside", controller.startInside));
    actions.push(button(`Navigate to ${labels.building} only`, controller.navigateToBuilding), button("Close", controller.cancel));
  } else if (journey.phase === "handoff") {
    heading = "Starting indoor directions";
    lines.push(`${labels.room}, ${place}`);
  } else {
    heading = `Outdoors to the ${journey.entrance?.name ?? "entrance"}`;
    lines.push(`Then indoors to ${labels.room}, ${place}.`);
    if (journey.handoffFailure) {
      lines.push(`Indoor directions could not start. ${journey.handoffFailure.message}`);
      actions.push(button("Try again", () => controller.confirmEntry(), true), button("I'm already inside", controller.startInside),
        button("Resume outdoor directions", controller.resumeOutdoor), button("Cancel journey", controller.cancel));
    } else {
      if (prompt?.kind === "countdown") {
        heading = `Starting indoor directions in ${detection.countdownSeconds} seconds`;
        lines.push(`It looks like you are entering through the ${journey.entrance?.name ?? "entrance"}. This is an estimate, not a confirmed location.`);
        actions.push(button("Start now", () => detection.startNow(), true), button("Not yet", detection.notYet,
          false, "Stays outdoors and continues outdoor directions."));
      } else if (prompt?.kind === "confirm") {
        lines.push(`You may have entered through the ${journey.entrance?.name ?? "entrance"}. This is an estimate. Confirm when you are inside.`);
        actions.push(button("Not yet", detection.notYet, false, "Stays outdoors and continues outdoor directions."));
      } else if (prompt?.kind === "switch") {
        lines.push(`It looks like you are entering through the ${prompt.name}, not the ${journey.entrance?.name ?? "selected entrance"}.`);
        actions.push(button(`Use the ${prompt.name}`, () => { void detection.useOtherEntrance(); }, true,
          "Plans indoor directions from that entrance with your accepted route preferences, then starts them."),
          button("Not now", detection.notYet));
      }
      if (detection.switchMessage) {
        lines.push(detection.switchMessage);
        actions.push(button("OK", detection.dismissSwitchMessage));
      }
      if (!prompt) {
        if (controller.proximity.proximity === "maybe-near") lines.push("You may be near the entrance.");
        if (detection.active && detection.location !== "ok") lines.push(LOCATION_STATUS_TEXT[detection.location]);
      }
      if (prompt?.kind !== "countdown") actions.push(button("I'm inside the building", () => controller.confirmEntry(), !prompt || prompt.kind === "confirm",
        "Starts indoor directions from this entrance. Your location is not detected indoors."));
      if (!compact) actions.push(button("Cancel journey", controller.cancel));
    }
  }
  if (controller.policyChanged) {
    lines.push("Your route preferences changed after this journey was planned. The journey still uses the preferences it was planned with.");
    actions.push(button("Recalculate with new preferences", controller.recalculate), button("Keep this journey", controller.keepPolicy));
  }
  // Field testing is development-only; the production build must not contain its controls.
  if (__DEV__ && collapsible && !expanded && nextCheckpoint) {
    actions.push(button("Mark checkpoint", () => automationTrace.annotate("checkpoint"), false,
      "Adds a timestamp to the recording.", `Mark next checkpoint, ${nextCheckpoint.label}`));
  }

  const trace = detection.trace;
  const SensorStrip = __DEV__ && diagnosticsOpen ? loadPrivateIndoorData().SensorStrip : undefined;
  const diagnostics = detection.active && <View style={styles.diagnostics}>
    {button(diagnosticsOpen ? "Hide entry detection details" : "Show entry detection details (development)", () => setDiagnosticsOpen(!diagnosticsOpen))}
    {trace.recording && <Text accessibilityRole="alert" style={[text, { fontWeight: "700" }]}>
      Recording a location trace: {trace.entries.length} entries. Stays on this device unless you share it.</Text>}
    {diagnosticsOpen && <ScrollView style={{ maxHeight: diagnosticsMaxHeight }} contentContainerStyle={styles.diagnostics}
      nestedScrollEnabled keyboardShouldPersistTaps="handled">
      {SensorStrip && <SensorStrip input={{ stepSource: detection.stepSource, stepAgeMs: detection.lastStepAge }} text={text} border={colors.outline} />}
      {!detection.unified && <><View style={styles.row}>
        <Text style={[text, styles.flex]} accessible={false}>Automatic indoor start (experimental)</Text>
        <Switch accessibilityLabel="Automatic indoor start, experimental" value={detection.automatic}
          onValueChange={detection.setAutomatic} />
      </View>
      <Text style={text}>{automaticStartDescription(detection.automatic, detection.readerEnabled)}</Text></>}
      <Text style={text}>Motion data: {detection.pedometer}. Steps support entry evidence but are never required.</Text>
      <Text style={text}>{lastReadingText(detection)}</Text>
      <Text style={text}>Readings: {detection.readings.received} received, {detection.readings.accepted} accepted, {
        detection.readings.rejected} rejected.{detection.readings.lastRejection ? ` Last rejected: ${
        REJECTION_TEXT[detection.readings.lastRejection.reason]}.` : ""}</Text>
      <Text style={text}>Location status: {detection.location}{detection.state.steps ? `. ${detection.state.steps.total} steps this session` : ""}</Text>
      {detection.gates.map((gate) => {
        const track = detection.state.tracks[gate.entranceId];
        const latest = track?.latest;
        return <Text key={gate.entranceId} style={text}>{gate.name}{gate.entranceId === journey.entrance?.id ? " (selected)" : ""}: {
          track?.status ?? "far"}{latest ? `, ${latest.d.toFixed(0)} m, ${latest.along.toFixed(1)} m along, ${latest.across.toFixed(1)} m across` : ""}{
          detection.state.suppressed[gate.entranceId] ? ", paused" : ""}</Text>;
      })}
      {detection.state.note && <Text style={text}>Last evidence: {detection.state.note}</Text>}
      <View style={styles.actions}>
        {trace.recording ? button("Stop recording", detection.stopRecording) : button("Start recording a trace", detection.startRecording)}
        {!trace.recording && trace.entries.length > 0 && <>
          {button("Share trace", () => { void detection.shareTrace(); })}
          {button("Discard trace", detection.discardTrace)}
        </>}
      </View>
    </ScrollView>}
  </View>;

  const panel = [styles.panel, compact && styles.compactPanel, { backgroundColor: opaque ? colors.background : colors.surface,
    borderColor: increased ? colors.text : colors.outline, borderWidth: increased ? 2 : 1 }];
  const details = lines.map((line) => <Text key={line} style={text}>{line}</Text>);
  const boundedDetails = bounded && <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
    {details}
  </View>;
  const destination = `${labels.room}, ${labels.floor}`;
  const entrance = journey.entrance?.name ?? "Selected entrance";
  const automaticLabel = detection.unified ? `Automatic navigation: ${automaticStatus.toLowerCase()}` :
    detection.automatic ? "Automatic entry only" : "Automatic navigation off";
  const recordingLabel = fieldRecording || trace.recording ? "Recording" : undefined;
  const secondaryText = { ...text, fontSize: 14 * settings.fontSize };
  const content = <>
      {collapsible && <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
        accessibilityLabel={[destination, entrance, automaticLabel, recordingLabel].filter(Boolean).join(". ")}
        accessibilityHint={expanded ? "Collapses journey details." : "Expands journey details."}
        style={({ pressed }) => [styles.summary, pressed && styles.pressed]}
        onPress={() => {
          if (expanded) {
            Keyboard.dismiss();
            panelScroll.current?.scrollTo({ y: 0, animated: false });
          }
          setExpandedJourney(expanded ? undefined : journey.id);
        }}>
        <View style={styles.flex}>
          <Text style={[text, styles.buttonText]}>{destination}</Text>
          <Text style={secondaryText}>{entrance}</Text>
          <Text style={secondaryText}>{[automaticLabel, recordingLabel].filter(Boolean).join(" · ")}</Text>
        </View>
        <MaterialCommunityIcons name={expanded ? "chevron-up" : "chevron-down"} size={24} color={text.color}
          accessible={false} importantForAccessibility="no" />
      </Pressable>}
      {!compact && <View ref={header} accessible accessibilityRole="header" accessibilityLabel={`${heading}. ${lines.join(" ")}`}>
        <Text style={title}>{heading}</Text>
        {!bounded && details}
      </View>}
      {!compact && decision && boundedDetails}
      <View style={styles.actions}>{actions}</View>
      {!compact && !decision && boundedDetails}
      <View style={!expanded && styles.hidden} accessibilityElementsHidden={!expanded}
        importantForAccessibility={expanded ? "auto" : "no-hide-descendants"}>
        {automation}
        {diagnostics}
      </View>
  </>;
  return bounded
    ? <ScrollView ref={panelScroll} style={styles.bounded} contentContainerStyle={panel} nestedScrollEnabled keyboardShouldPersistTaps="handled">
        {content}
      </ScrollView>
    : <View style={panel}>{content}</View>;
}

function lastReadingText(detection: Journey["detection"]) {
  const last = detection.readings.last;
  if (!last || detection.lastReadingAge === undefined) return "Last location reading: none yet.";
  const accuracy = last.accuracy === null ? "unknown accuracy" : `accuracy ${Math.round(last.accuracy)} m`;
  return `Last location reading: ${Math.round(detection.lastReadingAge / 1000)} s ago, ${accuracy}, ${
    last.accepted ? "used" : `not used (${REJECTION_TEXT[last.reason!]})`}.`;
}

const styles = StyleSheet.create({
  panel: { borderRadius: 12, padding: 12, gap: 8, marginBottom: 8 },
  compactPanel: { padding: 8, gap: 4 },
  summary: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 4 },
  pressed: { opacity: 0.75 },
  hidden: { display: "none" },
  bounded: { flexGrow: 0, flexShrink: 1, minHeight: 0 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  diagnostics: { gap: 6, marginTop: 4 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  flex: { flex: 1 },
  button: { minHeight: 48, minWidth: 48, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8, justifyContent: "center",
    maxWidth: "100%" },
  buttonText: { fontWeight: "700", flexShrink: 1 },
});
