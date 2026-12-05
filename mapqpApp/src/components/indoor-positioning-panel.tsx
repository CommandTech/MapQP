import { useState, type ReactNode } from "react";
import { ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions, type TextStyle } from "react-native";
import type { IndoorNode } from "../indoor/building-types";
import { anchorDirections, type PositionAnchor, type PositionGraph, type PositionStatus } from "../indoor/indoor-positioning";
import type { useIndoorPositioning } from "../hooks/use-indoor-positioning";
import { IndoorDiagnosticScroll, IndoorTraceControls } from "./indoor-diagnostics";

const descriptions: Record<PositionStatus, string> = {
  "waiting-anchor": "Confirm a location to start estimating.",
  "waiting-motion": "Waiting for movement. Keep your phone steady as you start walking.",
  ambiguous: "More than one direction fits. Confirm your location if the estimate stays unavailable.",
  estimated: "Estimated location on the map.",
  withheld: "Estimate withheld. Recent steps could not be placed on the map, so the estimate is less certain.",
  paused: "Estimate paused. Confirm your location to resume.",
  unavailable: "Motion or step evidence is unavailable. Manual guidance is available.",
  "movement-unresolved": "The movement does not fit the permitted map. You may have left a mapped corridor.",
  uncertain: "Estimate unavailable. Confirm your location to resume.",
};
const compass = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];

export default function IndoorPositioningPanel({
  enabled, setEnabled, locked = false, paused, finished, tracker, graph, anchor: requested, doors, confirmed, setAnchor, recenter,
  stepMeters, strideSource = "default", setStepMeters, text, title, outline, button, expanded, toggleDiagnostics,
}: {
  enabled: boolean; setEnabled: (enabled: boolean) => void; locked?: boolean; paused: boolean; finished?: boolean;
  tracker: ReturnType<typeof useIndoorPositioning>; graph?: PositionGraph; anchor?: PositionAnchor;
  doors: IndoorNode[]; confirmed: IndoorNode; setAnchor: (anchor: PositionAnchor) => void; recenter: () => void;
  stepMeters: number; strideSource?: string; setStepMeters: (value: number) => void;
  text: TextStyle; title: TextStyle; outline: string;
  button: (label: string, onPress: () => void, options?: { disabled?: boolean }) => ReactNode;
  expanded: boolean; toggleDiagnostics: () => void;
}) {
  const [selectingLandmark, setSelectingLandmark] = useState(false);
  const [stepInput, setStepInput] = useState("");
  const { height } = useWindowDimensions();
  const state = tracker.state;
  // Directions belong to the anchor the estimator is using, which may predate later instruction confirmations.
  const anchor = state?.anchor ?? requested;
  const directions = graph && anchor && !anchor.directionId && (state?.traveled ?? 0) === 0 ? anchorDirections(graph, anchor) : [];
  const landmarks = graph && selectingLandmark ? [...graph.nodes.values()].filter(node => node.name &&
    ["entrance", "landmark", "stairs", "elevator"].includes(node.kind) && graph.outgoing.has(node.id)) : [];
  const anchorDoor = anchor ? doors.findIndex(door => door.id === anchor.nodeId) : -1;
  const anchorName = anchorDoor >= 0 ? `doorway ${anchorDoor + 1}` :
    anchor && graph?.nodes.get(anchor.nodeId)?.name ||
    (!anchor || anchor.nodeId === confirmed.id ? "the last confirmed waypoint" : "the positioning start point");
  const recorded = tracker.traceInfo;
  const customStep = Number(stepInput.replace(",", "."));
  return <View style={styles.section}>
    <Text accessibilityRole="header" style={title}>Experimental positioning</Text>
    {!finished && !locked && button(enabled ? "Turn off positioning" : "Enable experimental positioning", () => setEnabled(!enabled))}
    {enabled && !finished && <>
      <Text style={text}>{paused ? "Positioning pauses while you change floors." :
        state ? descriptions[state.status] : doors.length && !anchor ?
          "Confirm the doorway where you are standing. Doorway numbers are shown on the map." : descriptions["waiting-anchor"]}</Text>
      {state?.status === "estimated" && state.estimate?.heading !== undefined &&
        <Text style={text}>Estimated travel direction: {compass[Math.round(state.estimate.heading / 45) % 8]}</Text>}
      {state?.estimate && button("Recenter on estimate", recenter)}
      {!paused && !anchor && doors.map((door, index) => <View key={door.id}>
        {button(`Confirm doorway ${index + 1}`, () => setAnchor({ nodeId: door.id }))}
      </View>)}
      {!paused && (state?.needsAnchor || state?.status === "ambiguous") && state?.anchor?.nodeId !== confirmed.id &&
        button("I'm at the last confirmed waypoint", () => setAnchor({ nodeId: confirmed.id }))}
      {!paused && anchor && (state?.needsAnchor || !state) &&
        button(`I'm at ${anchorName}`, () => setAnchor(anchor))}
      {!paused && !anchor && doors.length === 0 &&
        button("Confirm last waypoint for positioning", () => setAnchor({ nodeId: confirmed.id }))}
      {!paused && (directions.length > 1 || state?.status === "ambiguous") && directions.map((arc, index) => <View key={arc.id}>
        {button(`Start toward ${compass[Math.round(arc.bearing / 45) % 8]}${arc.to.name ? `, toward ${arc.to.name}` : ""}, option ${index + 1}`,
          () => setAnchor({ ...anchor!, directionId: arc.id }))}
      </View>)}
      {!paused && button(selectingLandmark ? "Hide landmarks" : "Confirm a nearby landmark", () => setSelectingLandmark(!selectingLandmark))}
      {!paused && selectingLandmark && <ScrollView nestedScrollEnabled style={{ maxHeight: height * .24 }}>
        {landmarks.length ? landmarks.map(node => <View key={node.id} style={styles.item}>
          {button(`Confirm ${node.name} for positioning`, () => {
            setAnchor({ nodeId: node.id });
            setSelectingLandmark(false);
          })}
        </View>) : <Text style={text}>No mapped landmarks are available on this floor.</Text>}
      </ScrollView>}
    </>}
    {recorded.recording && <Text style={text}>Recording positioning trace</Text>}
    {recorded.limited && <Text style={text}>Trace limit reached. Recording stopped.</Text>}
    {(enabled || recorded.count > 0) && button(expanded ? "Hide positioning diagnostics" : "Show positioning diagnostics",
      toggleDiagnostics)}
    {expanded && <IndoorDiagnosticScroll outline={outline}>
      <Text style={text}>Motion and steps: {tracker.sensor}. Candidates: {state?.candidates.length ?? 0}.</Text>
      {state && <Text style={text}>Steps observed {state.steps.observed}, admitted {state.steps.admitted}, placed {state.steps.placed},
        not placed {state.steps.unattributed}. Attitude jumps excluded: {state.attitudeJumps}.</Text>}
      {state?.reason && <Text style={text}>{state.reason}</Text>}
      {state?.anchor && <Text style={text}>Modeled uncertainty: {state.uncertaintyMeters.toFixed(1)} m. This guide has not been field calibrated.</Text>}
      {state?.anchor && <Text style={text}>Uncertainty parts: mapping {state.uncertainty.mapping.toFixed(1)} m, along path{" "}
        {state.uncertainty.along.toFixed(1)} m, uncounted movement {state.uncertainty.pending.toFixed(1)} m, heading{" "}
        {state.uncertainty.heading.toFixed(1)} m, turns {state.uncertainty.turning.toFixed(1)} m, ambiguity{" "}
        {state.uncertainty.ambiguity.toFixed(1)} m. Unobserved movement {state.along.unobserved.toFixed(1)} m, narrowed at turns{" "}
        {state.along.narrowed.toFixed(1)} m.</Text>}
      {state?.lastCarry && <Text style={text}>Heading through the last floor change: {state.lastCarry.broken ? `not carried (${state.lastCarry.broken})` :
        state.lastCarry.used ? "used as a weak hint" : "not used"}.</Text>}
      <Text style={text}>Step length: {stepMeters.toFixed(2)} m ({strideSource}). Optional calibration: divide a measured walk by the number of steps.</Text>
      {enabled && !finished && !recorded.recording && <>
        <TextInput accessibilityLabel="Measured step length in metres" placeholder="0.35 to 1.10 m" placeholderTextColor={text.color}
          value={stepInput} onChangeText={setStepInput} keyboardType="decimal-pad" style={[text, styles.input, { borderColor: outline }]} />
        {button("Apply measured step length", () => { setStepMeters(customStep); setStepInput(""); },
          { disabled: !(customStep >= .35 && customStep <= 1.1) })}
      </>}
      <IndoorTraceControls trace={tracker} canStart={!finished && enabled && !!graph} button={button} text={text} />
    </IndoorDiagnosticScroll>}
  </View>;
}

const styles = StyleSheet.create({
  section: { gap: 8 }, item: { marginBottom: 6 },
  input: { minHeight: 48, borderWidth: 1, borderRadius: 8, padding: 8 },
});
