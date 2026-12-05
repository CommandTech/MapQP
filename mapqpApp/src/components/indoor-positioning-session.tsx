// DEVELOPMENT ONLY: a positioning-only field session (no destination, route, instructions, arrival, rerouting or
// speech). Loaded through the private data module, so it is absent from production bundles. It reuses the
// experimental estimator through useIndoorPositioning and the shared positioning panel. The estimate is never shown
// as a confirmed location; only the start or correction the user confirms is.
import { useIsFocused } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { AppState, Keyboard, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from "react-native";
import FloorSelector from "./floor-selector";
import IndoorGuidanceMap from "./indoor-guidance-map";
import IndoorPositioningPanel from "./indoor-positioning-panel";
import IndoorSensorStrip from "./indoor-sensor-strip";
import { useSettings } from "../context/settings-context";
import { useAccessibilityPreferences } from "../hooks/use-accessibility-preferences";
import { useAppTheme } from "../hooks/use-app-theme";
import { useIndoorPositioning } from "../hooks/use-indoor-positioning";
import type { BuildingPackage } from "../indoor/building-types";
import { correctionLocations } from "../indoor/indoor-correction";
import { indoorFloorLabel } from "../indoor/indoor-instructions";
import { POSITIONING, positioningGraph, type PositionAnchor } from "../indoor/indoor-positioning";
import type { IndoorCorrection } from "../indoor/indoor-progress";
import { candidateFeatures } from "../indoor/review-layers";
import { COLOR_VISION_PALETTES } from "../theme/color-vision-palettes";

export default function IndoorPositioningSession({ pkg, images, onClose }: {
  pkg: BuildingPackage; images: Record<string, number>; onClose: () => void;
}) {
  const settings = useSettings();
  const preferences = useAccessibilityPreferences();
  const theme = useAppTheme();
  const { height, width } = useWindowDimensions();
  const palette = COLOR_VISION_PALETTES[theme.preset];
  const colors = theme.dark ? theme.tokens : palette;
  const outline = colors.outline;
  const text = { fontSize: 16 * settings.fontSize, color: colors.text, fontWeight: preferences.boldTextEnabled ? "700" as const : "400" as const };
  const title = { ...text, fontSize: 20 * settings.fontSize, fontWeight: "700" as const };
  const focused = useIsFocused();
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  useEffect(() => {
    const listener = AppState.addEventListener("change", status => setForeground(status === "active"));
    return () => listener.remove();
  }, []);
  const labelForFloor = (id: string) => indoorFloorLabel(pkg.floors.find(floor => floor.id === id), id);
  // Positioning starts only from a node location confirmed by the user.
  const locations = useMemo(() => correctionLocations(pkg, labelForFloor).filter(location => location.endpoint.kind === "node"),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pkg]);
  const [confirmed, setConfirmed] = useState<IndoorCorrection>();
  const [choosing, setChoosing] = useState(true);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(12);
  const [running, setRunning] = useState(false);
  const [sequence, setSequence] = useState(0);
  const [anchor, setAnchor] = useState<PositionAnchor>();
  const [viewFloor, setViewFloor] = useState<string>();
  const [measuredStep, setMeasuredStep] = useState<number>();
  const [expanded, setExpanded] = useState(false);
  const [recenter, setRecenter] = useState<{ lat: number; lng: number; key: number }>();
  const stepMeters = measuredStep ?? POSITIONING.stepMeters;
  const policy = useMemo(() => ({ mode: settings.avoidStairs ? "avoid-stairs" as const : "shortest-time" as const, allowUnverified: true }),
    [settings.avoidStairs]);
  const floorId = confirmed?.node.floor;
  const graph = useMemo(() => floorId ? positioningGraph(pkg, floorId, policy) : undefined, [pkg, floorId, policy]);
  const tracker = useIndoorPositioning({
    active: running && focused && foreground, graph, anchor, anchorKey: `session:${sequence}`,
    anchorReason: sequence > 1 ? "manual correction" : "session start",
    inactiveReason: !running ? "session ended" : !focused ? "screen not focused" : !foreground ? "app not in foreground" : undefined,
    frameKey: `${pkg.revision}:${floorId}:${stepMeters}:${policy.mode}`, buildingId: pkg.buildingId, policy, stepMeters,
  });
  const matches = locations.filter(location => query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    .every(word => location.label.toLowerCase().includes(word)));
  const confirm = (location: IndoorCorrection) => {
    Keyboard.dismiss();
    setConfirmed(location);
    setViewFloor(location.node.floor);
    setAnchor({ nodeId: location.node.id, originRoom: location.endpoint.kind === "node" ? location.endpoint.roomId : undefined });
    setSequence(previous => previous + 1);
    setChoosing(false);
    setQuery("");
  };
  const shownFloor = pkg.floors.find(floor => floor.id === (viewFloor ?? floorId)) ?? pkg.floors[0];
  const extra = useMemo(() => candidateFeatures(graph, tracker.state, shownFloor.id), [graph, tracker.state, shownFloor.id]);
  const button = (label: string, onPress: () => void, options: { disabled?: boolean; primary?: boolean } = {}) =>
    <Pressable key={label} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: options.disabled }}
      disabled={options.disabled} onPress={onPress}
      style={[styles.button, { borderColor: outline, borderWidth: options.primary || theme.increased ? 2 : 1, opacity: options.disabled ? .5 : 1 }]}>
      <Text style={[text, { fontWeight: "700" }]}>{label}</Text>
    </Pressable>;
  const end = () => { setRunning(false); };
  const mapHeight = Math.max(220, Math.min(480, height * (width > height ? .5 : .4)));
  return <View style={styles.screen}>
    <View style={[styles.header, { borderColor: outline }]}>
      {button(running ? "End session" : "Back", running ? end : onClose)}
      <Text accessibilityRole="header" style={[title, { flex: 1 }]}>Positioning-only session (development)</Text>
    </View>
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" nestedScrollEnabled>
      <Text style={text}>{pkg.name} · mapping {pkg.mapping?.status ?? "unknown"} · revision {pkg.revision}. No destination,
        instructions, arrival or speech. The estimate is experimental and is never a confirmed location.</Text>
      {confirmed && <Text style={text} accessibilityLiveRegion="polite">Confirmed start: {confirmed.label}.
        {running ? " Positioning is running." : " Positioning is stopped."}</Text>}
      {confirmed && <IndoorSensorStrip text={text} border={outline}
        input={{ motion: tracker.sensor, position: tracker.state, stepSource: tracker.stepSource, positioningTrace: tracker.traceInfo }} />}
      <View style={{ height: mapHeight }}>
        <IndoorGuidanceMap pkg={pkg} floor={shownFloor} images={images} recenter={recenter}
          correctedLocation={confirmed?.node} estimate={tracker.state?.estimate} extraFeatures={extra}
          accessibilityMode={settings.navigationMode === "accessibility"} onOpenSettings={() => {}} onToggleMute={() => {}} />
      </View>
      <FloorSelector floors={pkg.floors.map(floor => ({ id: floor.id, label: labelForFloor(floor.id) }))} selectedId={shownFloor.id}
        onSelect={setViewFloor} compact />
      {floorId && shownFloor.id !== floorId && <Text style={text}>Viewing {labelForFloor(shownFloor.id)}. Positioning stays on{" "}
        {labelForFloor(floorId)} until you confirm a location on another floor.</Text>}
      <View style={styles.actions}>
        {confirmed && !running && button("Start positioning", () => setRunning(true), { primary: true })}
        {button(choosing ? "Close location search" : confirmed ? "Correct my location" : "Choose a starting location",
          () => { setChoosing(!choosing); setQuery(""); setLimit(12); })}
        {tracker.state?.estimate && button("Recenter on estimate", () => {
          const estimate = tracker.state!.estimate!;
          setViewFloor(estimate.floorId);
          setRecenter(previous => ({ ...estimate.point, key: (previous?.key ?? 0) + 1 }));
        })}
      </View>
      {choosing && <>
        <TextInput accessibilityLabel="Search for your current mapped location" placeholder="Room doorway, entrance, or landing"
          placeholderTextColor={text.color} value={query} onChangeText={value => { setQuery(value); setLimit(12); }}
          style={[styles.input, text, { borderColor: outline }]} autoCorrect={false} />
        {matches.slice(0, limit).map(location => <View key={JSON.stringify(location.endpoint)}>
          {button(`Confirm I am at ${location.label}`, () => confirm(location))}
        </View>)}
        {matches.length > limit && button("Show more locations", () => setLimit(limit + 12))}
        {!matches.length && <Text style={text}>No matching mapped locations.</Text>}
      </>}
      {confirmed && <IndoorPositioningPanel enabled={running} setEnabled={setRunning} paused={false} tracker={tracker} graph={graph}
        anchor={anchor} doors={[]} confirmed={confirmed.node} setAnchor={next => { setAnchor(next); setSequence(previous => previous + 1); }}
        recenter={() => {
          const estimate = tracker.state?.estimate;
          if (estimate) setRecenter(previous => ({ ...estimate.point, key: (previous?.key ?? 0) + 1 }));
        }}
        stepMeters={stepMeters} strideSource={measuredStep !== undefined ? "measured" : "default"} setStepMeters={setMeasuredStep}
        text={text} title={title} outline={outline} button={button} expanded={expanded} toggleDiagnostics={() => setExpanded(!expanded)} />}
    </ScrollView>
  </View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: { paddingHorizontal: 14, paddingVertical: 8, flexDirection: "row", alignItems: "center", gap: 12, borderBottomWidth: 1 },
  content: { padding: 16, gap: 12 },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  button: { minHeight: 48, minWidth: 48, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8, justifyContent: "center", maxWidth: "100%" },
  input: { minHeight: 48, borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
});
