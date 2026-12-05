import { useEffect, useState } from "react";
import { StyleSheet, Text, View, type TextStyle } from "react-native";
import { useIndoorFloorDetection } from "../hooks/use-indoor-floor-detection";
import { validPressureProfile, type FloorContext, type FloorState, type PressureProfile } from "../indoor/indoor-floor-detection";
import type { BuildingPackage } from "../indoor/building-types";
import { IndoorDiagnosticScroll, IndoorTraceControls, type DiagnosticButton } from "./indoor-diagnostics";

export type FloorDetectionSnapshot = {
  scope: object; anchorFloor: string; status: FloorState["status"]; estimate?: string; verticalMovement: boolean;
  sampleHz?: number;
};

export default function IndoorFloorDetectionPanel({
  profile, pkg, scope, floorId, active, finished, context, report, expanded, toggleDiagnostics, labelForFloor, automationConfirmation = 0,
  button, text, title, outline,
}: {
  profile: PressureProfile; pkg: BuildingPackage; scope: object; floorId: string; active: boolean; finished: boolean; context: FloorContext;
  automationConfirmation?: number;
  report: (snapshot?: FloorDetectionSnapshot) => void; expanded: boolean; toggleDiagnostics: () => void;
  labelForFloor: (id: string) => string; button: DiagnosticButton; text: TextStyle; title: TextStyle; outline: string;
}) {
  const [isolated, setEnabled] = useState(false);
  const enabled = isolated || automationConfirmation > 0;
  const [confirmation, setConfirmation] = useState({ sequence: 0, armed: false });
  const valid = validPressureProfile(profile, pkg);
  const tracker = useIndoorFloorDetection({ active: valid && active && enabled && !finished,
    profile: valid ? profile : undefined, scope, floorId,
    confirmation: automationConfirmation ? -automationConfirmation : confirmation.armed ? confirmation.sequence : 0, context });
  const state = tracker.state;
  const status = state?.status ?? "waiting";
  const estimate = state?.estimatedFloor;
  const verticalMovement = state?.tripAt !== undefined;
  const samples = state?.samples;
  const span = samples?.length ? samples.at(-1)!.at - samples[0].at : 0;
  const sampleHz = samples && span > 0 ? Math.round((samples.length - 1) * 10000 / span) / 10 : undefined;
  useEffect(() => {
    report(valid && enabled && active && !finished ? { scope, anchorFloor: floorId, status, estimate, verticalMovement,
      sampleHz } : undefined);
  }, [active, enabled, estimate, finished, floorId, report, scope, status, valid, verticalMovement, sampleHz]);
  useEffect(() => () => report(undefined), [report]);
  const trace = tracker.traceInfo;
  if (!valid || ((!active || finished) && !trace.count && !trace.recording)) return null;
  if (automationConfirmation) return null;
  return <View style={styles.section}>
    <Text accessibilityRole="header" style={title}>Experimental floor detection</Text>
    {active && !finished && button(enabled ? "Turn off floor detection" : "Enable experimental floor detection", () => {
      if (enabled) setConfirmation(previous => ({ ...previous, armed: false }));
      setEnabled(!enabled);
    })}
    {active && !finished && enabled && (status === "waiting" || status === "unavailable") &&
      button(`Confirm ${labelForFloor(floorId)} for detection`,
        () => setConfirmation(previous => ({ sequence: previous.sequence + 1, armed: true })))}
    {trace.recording && <Text style={text}>Recording floor detection trace</Text>}
    {trace.limited && <Text style={text}>Trace limit reached. Recording stopped.</Text>}
    {(enabled || trace.count > 0) && button(expanded ? "Hide floor detection diagnostics" : "Show floor detection diagnostics",
      toggleDiagnostics)}
    {expanded && <IndoorDiagnosticScroll outline={outline}>
      <Text style={text}>Pressure profile: {profile.profileRevision}.</Text>
      {state && <>
        <Text style={text}>{state.reason}.</Text>
        {state.lastPressure !== undefined && <Text style={text}>Pressure: {state.lastPressure.toFixed(3)} hPa.</Text>}
        {state.baseline && <Text style={text}>Baseline: {state.baseline.pressure.toFixed(3)} hPa.</Text>}
        {state.relativeHeight !== undefined && <Text style={text}>Estimated height change: {state.relativeHeight.toFixed(1)} m.</Text>}
        {state.lastRelativeAltitude !== undefined &&
          <Text style={text}>iOS relative altitude: {state.lastRelativeAltitude.toFixed(1)} m.</Text>}
        <Text style={text}>Candidates: {state.candidates.map(candidate => labelForFloor(candidate.floorId)).join(", ") || "none"}.
          Rejected readings: {state.stats.rejected}.</Text>
      </>}
      <IndoorTraceControls trace={tracker} canStart={active && enabled && !finished} button={button} text={text} />
    </IndoorDiagnosticScroll>}
  </View>;
}

const styles = StyleSheet.create({ section: { gap: 8 } });
