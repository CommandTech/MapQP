import { useMemo, useState } from "react";
import type { Dispatch } from "react";
import { AccessibilityInfo, Keyboard, Platform, Pressable, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { useAccessibilityPreferences } from "../hooks/use-accessibility-preferences";
import { buildRoomCatalog, normalizeDestinationQuery, searchIndoorEntrances, searchRooms } from "../indoor/destination-search";
import type { BuildingPackage, OutdoorBuilding } from "../indoor/building-types";
import { INDOOR_WALK_METERS_PER_SECOND, routeIndoors } from "../indoor/indoor-routing";
import type {
  IndoorEndpoint, IndoorRoute, IndoorRouteFailure, IndoorRouteLeg, IndoorRouteWarning, IndoorRoutingMode,
} from "../indoor/indoor-routing";
import { routeTesterRequest, type RouteTesterAction, type RouteTesterState } from "../indoor/route-tester-state";

const MODES: { id: IndoorRoutingMode; label: string }[] = [
  { id: "shortest-time", label: "Shortest estimated time" },
  { id: "avoid-stairs", label: "Avoid stairs" },
  { id: "confirmed-accessible", label: "Confirmed accessible" },
];
const WARNING_TEXT: Record<IndoorRouteWarning, string> = {
  "preliminary-mapping": "The indoor mapping has not been field verified.",
  "unknown-access": "Permission to use one or more doors or connections is unknown.",
  "unknown-accessibility": "Physical accessibility is unknown along part of this route.",
  "unverified-accessibility-evidence": "Accessibility information along this route lacks field verification.",
  "preliminary-entrance": "An entrance location is preliminary.",
  "known-inaccessible-connection": "This route includes stairs or a known accessibility barrier.",
};

function failureText(result: IndoorRouteFailure) {
  if (result.reason === "restricted-access") return "Restricted access blocks the mapped paths between these endpoints.";
  if (result.reason === "unverified-permission-or-alignment") {
    return "The mapped paths require restricted or unverified access, or an unverified entrance location.";
  }
  if (result.reason === "unknown-physical-accessibility") return "The mapped paths include connections with unknown physical accessibility.";
  if (result.reason === "preliminary-mapping") return "The indoor mapping is preliminary, so accessible routing cannot be confirmed.";
  switch (result.status) {
    case "missing-package": return "No indoor building package is loaded.";
    case "invalid-graph": return `The building graph has invalid data. ${result.issues?.[0]?.message ?? ""}`.trim();
    case "invalid-endpoint": return `The selected ${result.endpoint === "origin" ? "start" : "destination"} is unavailable.`;
    case "unmapped-room": return `The ${result.endpoint === "origin" ? "starting" : "destination"} room has no mapped doorway.`;
    case "already-there": return "The selected endpoints are at the same indoor location.";
    case "disconnected": return "The mapped graph has no connection between these endpoints.";
    case "no-permitted-route": return "No route is allowed under the selected access and evidence policy.";
    case "no-stair-free-route": return "Stairs, accessibility barriers, or unverified conditions block a stair-free route under the selected policy.";
    case "no-confirmed-accessible-route": return "The available data cannot confirm an accessible route between these endpoints.";
    case "invalid-options": return "Enter an elevator waiting time of zero seconds or more.";
  }
}

function duration(seconds: number) {
  const rounded = Math.round(seconds);
  const minutes = Math.floor(rounded / 60);
  const remainder = rounded % 60;
  return minutes ? `${minutes} min ${remainder} sec` : `${remainder} sec`;
}

function endpointLabel(pkg: BuildingPackage, endpoint: IndoorEndpoint | undefined) {
  if (!endpoint) return "Choose a room or entrance";
  if (endpoint.kind === "room") {
    const room = pkg.rooms.find(({ id }) => id === endpoint.roomId);
    return room ? `Room ${room.number}` : "Unknown room";
  }
  return pkg.entrances.find(({ id }) => endpoint.entranceIds.includes(id))?.outdoorEntranceName ?? "Unknown entrance";
}

function resolvedLabel(pkg: BuildingPackage, endpoint: IndoorRoute["origin"]) {
  const { requested, node, entrance } = endpoint;
  const name = entrance?.outdoorEntranceName ?? (requested.kind === "node" || requested.kind === "edge"
    ? node.name ?? "Confirmed location" : endpointLabel(pkg, requested));
  const door = requested.kind === "room" ? `, doorway ${node.name ?? node.id}` : "";
  return `${name}${door}`;
}

function connectorLabel(leg: Extract<IndoorRouteLeg, { kind: "transition" }>) {
  return leg.traversals[0].from.name ??
    `${leg.connectorKind === "elevator" ? "Elevator" : "Stairs"}${leg.connectorId ? ` ${leg.connectorId}` : ""}`;
}

export default function IndoorRouteTester({ pkg, outdoorBuildings, state, dispatch, colors, fontSize, onSelectFloor }: {
  pkg: BuildingPackage;
  outdoorBuildings: readonly OutdoorBuilding[];
  state: RouteTesterState;
  dispatch: Dispatch<RouteTesterAction>;
  colors: { background: string; text: string; outline: string; danger: string };
  fontSize: number;
  onSelectFloor: (floorId: string) => void;
}) {
  const { boldTextEnabled, screenReaderEnabled, highTextContrastEnabled, darkerSystemColorsEnabled } =
    useAccessibilityPreferences();
  const [expanded, setExpanded] = useState(false);
  const [selecting, setSelecting] = useState<"origin" | "destination">();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(12);
  const catalog = useMemo(() => buildRoomCatalog([pkg]), [pkg]);
  const rooms = useMemo(() => searchRooms(query, catalog), [query, catalog]);
  const normalized = normalizeDestinationQuery(query);
  const entrances = searchIndoorEntrances(pkg, query);
  const contrast = highTextContrastEnabled || darkerSystemColorsEnabled;
  const border = { borderColor: contrast ? colors.text : colors.outline, borderWidth: contrast ? 2 : 1 };
  const text = { color: colors.text, fontSize: 15 * fontSize, fontWeight: boldTextEnabled ? "700" as const : "400" as const };
  const title = { ...text, fontWeight: "700" as const };
  const floorLabel = (id: string) => {
    const label = pkg.floors.find((floor) => floor.id === id)?.label ?? id;
    return /^floor\b/i.test(label) ? label : `Floor ${label}`;
  };
  const button = (label: string, press: () => void, disabled = false) =>
    <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={press}
      style={[styles.button, border, disabled && { opacity: 0.55 }]}>
      <Text style={title}>{label}</Text>
    </Pressable>;

  const closeSearch = () => { setSelecting(undefined); setQuery(""); setLimit(12); Keyboard.dismiss(); };
  const chooseEndpoint = (endpoint: IndoorEndpoint) => {
    if (!selecting) return;
    dispatch({ type: "endpoint", which: selecting, endpoint });
    closeSearch();
  };
  const calculate = () => {
    const request = routeTesterRequest(state);
    if (!request) return;
    closeSearch();
    const result = routeIndoors(pkg, request, outdoorBuildings);
    dispatch({ type: "result", result });
    if (screenReaderEnabled && Platform.OS === "ios") {
      AccessibilityInfo.announceForAccessibility(result.status === "route" ?
        `${result.preliminary ? "Preliminary route" : "Route found"}. ${Math.round(result.horizontalMeters)} metres walking.`
        : failureText(result));
    }
  };
  const result = state.result;

  const routeSummary = (route: IndoorRoute) => {
    const floors = new Set([route.origin.node.floor, route.destination.node.floor]);
    for (const leg of route.legs) for (const step of leg.traversals) {
      floors.add(step.from.floor);
      floors.add(step.to.floor);
    }
    return <>
      <Text accessibilityRole="header" accessibilityLiveRegion="polite" style={title}>
        {route.preliminary ? "Preliminary route" : "Route found"}
      </Text>
      <Text style={text}>From {resolvedLabel(pkg, route.origin)}, {floorLabel(route.origin.node.floor)}</Text>
      <Text style={text}>To {resolvedLabel(pkg, route.destination)}, {floorLabel(route.destination.node.floor)}</Text>
      <Text style={text}>{Math.round(route.horizontalMeters)} m walking. Estimated total {duration(route.totalSeconds)}.</Text>
      <Text style={text}>Walking estimate {duration(route.horizontalSeconds)}. Connector travel {duration(route.connectorSeconds)}.
        Elevator waiting allowance {duration(route.elevatorWaitSeconds)}.</Text>
      {route.legs.map((leg, index) => {
        if (leg.kind !== "transition") return null;
        const measured = leg.traversals.reduce((sum, step) => sum + (step.timingBasis === "measured" ? step.travelSeconds : 0), 0);
        const estimated = leg.traversals.reduce((sum, step) => sum + (step.timingBasis === "estimated" ? step.travelSeconds : 0), 0);
        return <Text key={index} style={text}>
          {connectorLabel(leg)} from {floorLabel(leg.fromFloorId)} to {floorLabel(leg.toFloorId)}.
          {measured ? ` ${duration(measured)} measured travel.` : ""}
          {estimated ? ` ${duration(estimated)} estimated travel.` : ""}
        </Text>;
      })}
      {route.warnings.map((warning) => <Text key={warning} style={text}>{WARNING_TEXT[warning]}</Text>)}
      {route.options.mode === "avoid-stairs" && <Text style={text}>Stair-free by the selected policy. Wheelchair accessibility requires separate confirmation.</Text>}
      <Text style={text}>The thick purple line shows the route. A filled dot marks the start, a solid ring marks the destination, and dashed rings mark connector stops.</Text>
      <View style={styles.row}>{[...floors].map((id) => <View key={id}>{button(`Show ${floorLabel(id)}`, () => onSelectFloor(id))}</View>)}</View>
    </>;
  };

  return <View style={[styles.panel, border, { backgroundColor: colors.background }]}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => {
      if (expanded) closeSearch();
      setExpanded(!expanded);
    }} style={styles.trigger}>
      <Text style={title}>Test indoor route</Text>
    </Pressable>
    {expanded && <View style={styles.content}>
      <Text style={text}>Development review only.</Text>
      <View style={styles.row}>
        {(["origin", "destination"] as const).map((which) => <View key={which} style={styles.endpoint}>
          {button(`${which === "origin" ? "Start" : "Destination"}: ${endpointLabel(pkg, state[which])}`,
            () => { setSelecting(which); setQuery(""); setLimit(12); })}
        </View>)}
        {button("Swap start and destination", () => { closeSearch(); dispatch({ type: "swap" }); }, !state.origin || !state.destination)}
      </View>
      {selecting && <View style={styles.section}>
        <Text accessibilityRole="header" style={title}>{selecting === "origin" ? "Choose starting location" : "Choose destination"}</Text>
        <TextInput accessibilityLabel="Find a room or entrance" placeholder="Room number, name, or entrance"
          placeholderTextColor={colors.text} value={query} onChangeText={(value) => { setQuery(value); setLimit(12); }}
          style={[styles.input, text, border]} autoCorrect={false} />
        {rooms.slice(0, limit).map((room) => <View key={room.destination.roomId}>
          {button([`Room ${room.room.number}`, room.meaningfulName, room.floorLabel,
            room.mapping === "unmapped" ? "Doorway not mapped" : undefined].filter(Boolean).join(", "),
          () => chooseEndpoint(room.destination))}
        </View>)}
        {rooms.length > limit && button("Show more rooms", () => setLimit(limit + 12))}
        {entrances.map((entrance) => <View key={entrance.id}>
          {button(entrance.outdoorEntranceName,
            () => chooseEndpoint({ kind: "entrance", buildingId: pkg.buildingId, entranceIds: [entrance.id] }))}
        </View>)}
        <Text style={text}>{normalized ? (!rooms.length && !entrances.length ? "No matching rooms or entrances." : "") : "Enter a room number or name to see rooms."}</Text>
        {button("Close endpoint search", closeSearch)}
      </View>}
      <Text accessibilityRole="header" style={title}>Routing preference</Text>
      <View style={styles.row}>{MODES.map(({ id, label }) =>
        <Pressable key={id} accessibilityRole="radio" accessibilityState={{ checked: state.mode === id }}
          onPress={() => dispatch({ type: "mode", mode: id })} style={[styles.button, border]}>
          <Text style={state.mode === id ? title : text}>{state.mode === id ? `${label} (selected)` : label}</Text>
        </Pressable>)}</View>
      <View style={styles.switchRow}>
        <Text accessible={false} style={[text, styles.switchText]}>Allow unverified connections for testing</Text>
        <Switch accessibilityLabel="Allow unverified connections for testing" value={state.preview}
          disabled={state.mode === "confirmed-accessible"} onValueChange={(enabled) => dispatch({ type: "preview", enabled })} />
      </View>
      {state.mode === "confirmed-accessible" && <Text style={text}>Confirmed accessible requires verified accessibility and public access.</Text>}
      <Text style={title}>Estimated elevator wait per boarding (seconds)</Text>
      <TextInput accessibilityLabel="Estimated elevator wait per boarding in seconds" keyboardType="decimal-pad"
        value={state.elevatorWait} onChangeText={(seconds) => dispatch({ type: "wait", seconds })}
        style={[styles.input, text, border]} />
      <Text style={text}>Walking assumes {INDOOR_WALK_METERS_PER_SECOND} m/s. The wait is charged each time you board an elevator.</Text>
      <View style={styles.row}>
        {button("Calculate route", calculate, !state.origin || !state.destination)}
        {button("Clear route", () => dispatch({ type: "clear" }), !result)}
      </View>
      {result?.status === "route" ? routeSummary(result) : result && (
        <Text accessibilityLiveRegion="polite" style={[text, { color: colors.danger }]}>{failureText(result)}</Text>
      )}
    </View>}
  </View>;
}

const styles = StyleSheet.create({
  panel: { borderRadius: 10, paddingHorizontal: 12 },
  trigger: { minHeight: 48, justifyContent: "center", paddingVertical: 10 },
  content: { paddingBottom: 12, gap: 10 },
  section: { gap: 8 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  endpoint: { flexGrow: 1, flexBasis: 140, minWidth: 0 },
  button: { minHeight: 48, maxWidth: "100%", borderRadius: 8, justifyContent: "center",
    paddingHorizontal: 10, paddingVertical: 8 },
  input: { minHeight: 48, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 8 },
  switchRow: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 12 },
  switchText: { flex: 1, minWidth: 0 },
});
