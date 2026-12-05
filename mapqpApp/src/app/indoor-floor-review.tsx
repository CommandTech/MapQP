import { REVIEW_LAYERS, floorReviewLayers, floorRouteFeatures, type IndoorReviewLayers, type ReviewLayer } from "../indoor/review-layers";
import { initialRouteTesterState, updateRouteTester } from "../indoor/route-tester-state";
import IndoorRouteTester from "../components/indoor-route-tester";
import { useAccessibilityPreferences } from "../hooks/use-accessibility-preferences";
// DEVELOPMENT ONLY: review private indoor floor plans on the campus map (Phase 2).
// Open in Expo Go with exp://<computer-ip>:8081/--/indoor-floor-review (the calibration tool shows a QR code).
// Production builds redirect away, and private data is never bundled there (see src/indoor/private-data.ts).
import { Redirect, router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { AccessibilityInfo, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Asset } from "expo-asset";
import { File } from "expo-file-system";
import * as Location from "expo-location";
import LocationMap, { type IndoorMapOverlay, type IndoorOverlayEvent } from "../components/location-map";
import FloorSelector from "../components/floor-selector";
import { useSettings } from "../context/settings-context";
import { useAppTheme } from "../hooks/use-app-theme";
import { COLOR_VISION_PALETTES } from "../theme/color-vision-palettes";
import { floorOverlayInput, loadPrivateIndoorData, outdoorBuildings, reviewBuildings } from "../indoor/private-data";

const isDevelopment = typeof __DEV__ !== "undefined" && __DEV__;
// How long the map may take to report the image before the screen says so.
const IMAGE_RESPONSE_TIMEOUT_MS = 10_000;

// The image is passed to the map as a data URI: on iOS the map's WebView may read only its own page file, so a file://
// image URI is blocked (WebKit shows a broken-image icon). Plans are small (tens of KB), and the original bytes are sent
// unchanged, so resolution and aspect ratio are preserved.
type PlanImage = { module: number; uri: string; width: number; height: number };
type ImageStatus =
  | { phase: "none" }
  | { phase: "reading" }
  | { phase: "waiting" | "loaded"; width: number; height: number }
  | { phase: "error"; reason: string; fromMap: boolean; width?: number; height?: number };

// Width and height from a base64 PNG's IHDR chunk (bytes 16–23), without decoding the image.
function pngSize(base64: string): { width: number; height: number } | undefined {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes: number[] = [];
  for (let i = 0; i + 4 <= 32 && i + 4 <= base64.length; i += 4) {
    const n = [0, 1, 2, 3].reduce((value, k) => (value << 6) | Math.max(0, alphabet.indexOf(base64[i + k])), 0);
    bytes.push((n >> 16) & 255, (n >> 8) & 255, n & 255);
  }
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 24 || signature.some((value, i) => bytes[i] !== value)) return undefined;
  const read = (offset: number) => ((bytes[offset] << 24) >>> 0) + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3];
  return { width: read(16), height: read(20) };
}

function statusMessage(status: ImageStatus): string | undefined {
  switch (status.phase) {
    case "reading": return "Loading floor plan image…";
    case "waiting": return `Floor plan image ready (${status.width}×${status.height} px); waiting for the map to draw it…`;
    case "loaded": return `Floor plan image loaded (${status.width}×${status.height} px).`;
    case "error": return `Floor plan image failed to load: ${status.reason}`;
    default: return undefined;
  }
}

export default function IndoorFloorReview() {
  if (!isDevelopment) return <Redirect href="/" />;
  return <FloorReview />;
}

function FloorReview() {
  const { packages, floorPlanImages } = loadPrivateIndoorData();
  const buildings = useMemo(() => reviewBuildings(packages), [packages]);
  const [buildingId, setBuildingId] = useState<string>();
  const [floorId, setFloorId] = useState<string>();
  const [opacity, setOpacity] = useState(0.85);
  const [showPoints, setShowPoints] = useState(false);
  const [visibleLayers, setVisibleLayers] = useState<ReviewLayer[]>([]);
  const [fitKey, setFitKey] = useState(1);
  const [image, setImage] = useState<PlanImage>();
  const [imageStatus, setImageStatus] = useState<ImageStatus>({ phase: "none" });
  const [position, setPosition] = useState<Location.LocationObjectCoords>();
  const { height } = useWindowDimensions();
  const theme = useAppTheme();
  const { boldTextEnabled, highTextContrastEnabled } = useAccessibilityPreferences();
  const { fontSize, avoidStairs } = useSettings();
  const [routeTester, dispatchRoute] = useReducer(updateRouteTester, avoidStairs, initialRouteTesterState);
  const palette = COLOR_VISION_PALETTES[theme.preset];
  const colors = theme.dark
    ? { background: theme.tokens.background, text: theme.tokens.text, outline: theme.tokens.outline, danger: theme.tokens.dangerText }
    : { background: palette.background, text: palette.text, outline: palette.outline, danger: palette.danger };

  const building = buildings.find((entry) => entry.pkg.buildingId === buildingId) ?? buildings[0];
  const floor = building?.floors.find((entry) => entry.id === floorId) ?? building?.floors[0];
  const reviewLayers = useMemo(() => building && floor ? floorReviewLayers(building.pkg, floor) : undefined, [building, floor]);
  const visibleReviewLayers = useMemo<IndoorReviewLayers | undefined>(() => {
    if (!reviewLayers || !floor) return undefined;
    const layers: IndoorReviewLayers = Object.fromEntries(visibleLayers.map((key) => [key, reviewLayers[key]]));
    const route = routeTester.result;
    if (route?.status === "route" && route.buildingId === building?.pkg.buildingId) {
      layers.route = floorRouteFeatures(route, floor.id);
    }
    return layers;
  }, [building, floor, reviewLayers, routeTester.result, visibleLayers]);
  const selectFloor = (id: string) => {
    if (floor?.id === id) return;
    setFloorId(id);
    setFitKey((key) => key + 1);
  };
  const floorIndex = building && floor ? building.pkg.floors.indexOf(floor) : -1;
  const overlayInput = useMemo(() => building && floor ? floorOverlayInput(building.pkg, floor) : undefined,
    [building, floor]);
  const assetKey = floor?.plan?.asset;
  const imageModule = assetKey ? floorPlanImages[assetKey] : undefined;

  // Map events about the image carry no identity. After a floor change, events are ignored until the map confirms the
  // previous overlay was removed ("cleared"); a "loaded" event must also match the current image's own size.
  const overlayShownRef = useRef(false);
  const awaitingClearRef = useRef(false);

  // Read and encode each floor's image once per selection; only the selected floor's image is kept.
  useEffect(() => {
    let active = true;
    awaitingClearRef.current = overlayShownRef.current;
    setImage(undefined);
    if (imageModule === undefined) {
      setImageStatus({ phase: "none" });
      return;
    }
    setImageStatus({ phase: "reading" });
    const fail = (reason: string) => { if (active) setImageStatus({ phase: "error", reason, fromMap: false }); };
    void (async () => {
      let localUri: string | null;
      try {
        localUri = (await Asset.fromModule(imageModule).downloadAsync()).localUri;
      } catch {
        fail("the image could not be downloaded from the development server (expo-asset).");
        return;
      }
      if (!active) return;
      if (!localUri) { fail("expo-asset returned no local file for the image."); return; }
      let base64: string;
      try {
        base64 = await new File(localUri).base64();
      } catch {
        fail("the downloaded image file could not be read.");
        return;
      }
      if (!active) return;
      const size = pngSize(base64);
      if (!size) { fail("the file is not a PNG image."); return; }
      setImage({ module: imageModule, uri: `data:image/png;base64,${base64}`, ...size });
      setImageStatus({ phase: "waiting", ...size });
    })();
    return () => { active = false; };
  }, [imageModule]);

  const handleOverlayEvent = useCallback((event: IndoorOverlayEvent) => {
    if (event.state === "cleared") { awaitingClearRef.current = false; return; }
    if (awaitingClearRef.current) return;
    setImageStatus((current) => {
      const size = current.phase === "waiting" || current.phase === "loaded" ? { width: current.width, height: current.height }
        : current.phase === "error" && current.fromMap && current.width !== undefined && current.height !== undefined
          ? { width: current.width, height: current.height } : undefined;
      if (!size) return current; // nothing sent to the map yet: a stale event
      if (event.state === "loaded") {
        if (event.naturalWidth !== size.width || event.naturalHeight !== size.height) return current; // another image
        return current.phase === "loaded" ? current : { phase: "loaded", width: size.width, height: size.height };
      }
      return { phase: "error", reason: "the map could not display the image (WebView image error).", fromMap: true,
        width: size.width, height: size.height };
    });
  }, []);

  useEffect(() => {
    if (imageStatus.phase !== "waiting") return;
    const { width, height } = imageStatus;
    const timer = setTimeout(() => setImageStatus((current) => current.phase === "waiting" ? {
      phase: "error", fromMap: true, width, height,
      reason: `the map did not report drawing the image within ${IMAGE_RESPONSE_TIMEOUT_MS / 1000} s (it may still be loading).`,
    } : current), IMAGE_RESPONSE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [imageStatus]);

  // Announce only final outcomes, once each: not progress, and not repeated loads from opacity or marker changes.
  const statusText = statusMessage(imageStatus);
  const lastAnnounced = useRef<string | undefined>(undefined);
  useEffect(() => {
    if ((imageStatus.phase !== "loaded" && imageStatus.phase !== "error") || !statusText || statusText === lastAnnounced.current) return;
    lastAnnounced.current = statusText;
    AccessibilityInfo.announceForAccessibility(`${floor?.label ?? "Floor"}: ${statusText}`);
  }, [imageStatus.phase, statusText, floor?.label]);

  useFocusEffect(useCallback(() => {
    let subscription: Location.LocationSubscription | undefined;
    let active = true;
    void (async () => {
      const permission = await Location.requestForegroundPermissionsAsync();
      if (!active || permission.status !== "granted") return;
      subscription = await Location.watchPositionAsync(
        { accuracy: Location.Accuracy.BestForNavigation, distanceInterval: 0, timeInterval: 1000 },
        (location) => setPosition(location.coords));
      if (!active) subscription.remove();
    })();
    return () => { active = false; subscription?.remove(); };
  }, []));

  const placed = overlayInput?.placed ? overlayInput : undefined;
  // An image is only used with the floor it was read for, so a floor change never shows the previous floor's image.
  const currentImage = image && image.module === imageModule ? image : undefined;
  const overlay = useMemo<IndoorMapOverlay | null>(() => placed && currentImage ? {
    imageUri: currentImage.uri, corners: placed.alignment.corners, widthPx: placed.plan.widthPx, heightPx: placed.plan.heightPx,
    opacity, fitKey, points: showPoints ? placed.points : [],
  } : null, [placed, currentImage, opacity, fitKey, showPoints]);
  const center = placed
    ? placed.alignment.pixelToLatLng([placed.plan.widthPx / 2, placed.plan.heightPx / 2])
    : { lat: position?.latitude ?? 42.2742, lng: position?.longitude ?? -71.8068 };

  const text = (size = 15, bold = false) => ({ color: colors.text, fontSize: size * fontSize, fontWeight: (bold || boldTextEnabled) ? "700" as const : "400" as const });
  const button = (label: string, onPress: () => void, options: { disabled?: boolean; hint?: string } = {}) => (
    <Pressable key={label} accessibilityRole="button" accessibilityLabel={label} accessibilityHint={options.hint}
      accessibilityState={{ disabled: options.disabled }} disabled={options.disabled} onPress={onPress}
      style={[styles.button, { borderColor: colors.outline, opacity: options.disabled ? 0.5 : 1 }]}>
      <Text style={text(15, true)}>{label}</Text>
    </Pressable>
  );
  const floorPath = floorIndex >= 0 ? `floors[${floorIndex}]` : undefined;
  const floorIssues = (issues: { path: string; message: string }[]) => floorPath
    ? issues.filter((issue) => issue.path === floorPath || issue.path.startsWith(`${floorPath}.`)) : [];
  const report = building?.validation.calibration.find((entry) => entry.floor === floor?.id);
  const sizeMismatch = currentImage && placed &&
    (currentImage.width !== placed.plan.widthPx || currentImage.height !== placed.plan.heightPx);
  useEffect(() => { overlayShownRef.current = !!overlay; });

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: colors.background }]} edges={["top", "bottom"]}>
      <View style={styles.header}>
        {button("Back", () => (router.canGoBack() ? router.back() : router.replace("/")))}
        <Text accessibilityRole="header" style={[text(19, true), styles.title]}>Indoor floor review (development)</Text>
      </View>
      {building && statusText && <Text style={[text(15, true), styles.status,
        imageStatus.phase === "error" && { color: colors.danger }]}>{statusText}</Text>}
      {!building ? (
        <ScrollView contentContainerStyle={styles.body}>
          <Text style={text()}>
            No private building data is loaded. Start the app with MAPQP_PRIVATE_DATA=1 after running
            {" "}node scripts/sync-private-data.cjs, and calibrate a floor with the floor-plan calibration tool.
          </Text>
        </ScrollView>
      ) : (
        <>
          <View style={{ height: Math.max(260, height * 0.48) }}>
            <LocationMap
              latitude={center.lat} longitude={center.lng}
              userLatitude={position?.latitude} userLongitude={position?.longitude}
              accuracy={position?.accuracy ?? 0} heading={position?.heading ?? null}
              indoorOverlay={overlay} indoorReviewLayers={visibleReviewLayers} onIndoorOverlayEvent={handleOverlayEvent}
            />
          </View>
          <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
            {buildings.length > 1 && <View style={styles.row}>
              {buildings.map((entry) => button(entry.pkg.name, () => {
                if (entry === building) return;
                setBuildingId(entry.pkg.buildingId);
                setFloorId(undefined);
                setFitKey((key) => key + 1);
                dispatchRoute({ type: "reset", avoidStairs });
              }))}
            </View>}
            <Text style={text(16, true)}>{building.pkg.name} · revision {building.pkg.revision} · package {building.validation.status}</Text>
            {button("Open positioning-only session", () => router.push({ pathname: "/indoor-positioning-session",
              params: { building: building.pkg.buildingId } }), { hint: "Experimental positioning without a destination" })}
            <FloorSelector floors={building.floors.map((entry) => ({ id: entry.id, label: entry.label }))} selectedId={floor?.id}
              onSelect={selectFloor} />
            <IndoorRouteTester key={building.pkg.buildingId} pkg={building.pkg} outdoorBuildings={outdoorBuildings}
              state={routeTester} dispatch={dispatchRoute} colors={colors} fontSize={fontSize} onSelectFloor={selectFloor} />
            <View style={styles.row}>
              {button("Fit floor plan", () => setFitKey((key) => key + 1), { disabled: !overlay })}
              {button("Less opaque", () => setOpacity((value) => Math.max(0.2, Math.round((value - 0.15) * 100) / 100)), { disabled: opacity <= 0.2 })}
              {button("More opaque", () => setOpacity((value) => Math.min(1, Math.round((value + 0.15) * 100) / 100)), { disabled: opacity >= 1 })}
              {button(showPoints ? "Hide markers" : "Show markers", () => setShowPoints((value) => !value))}
            </View>
            <Text style={text()} accessibilityLiveRegion="polite">Plan opacity {Math.round(opacity * 100)} %.</Text>
            {reviewLayers && <View style={styles.section}>
              <Text accessibilityRole="header" style={text(16, true)}>Mapping layers</Text>
              <View style={styles.row}>
                {REVIEW_LAYERS.map(([key, label]) => {
                  const selected = visibleLayers.includes(key);
                  const count = reviewLayers[key].length;
                  return <Pressable key={key} accessibilityRole="switch" accessibilityLabel={label}
                    accessibilityState={{ checked: selected }} accessibilityHint={`${count} features on this floor`}
                    onPress={() => setVisibleLayers((current) => selected ? current.filter((value) => value !== key) : [...current, key])}
                    style={[styles.button, { borderColor: highTextContrastEnabled ? colors.text : colors.outline,
                      borderWidth: selected || highTextContrastEnabled ? 2 : 1 }]}>
                    <Text style={text(15, true)}>{label} ? {selected ? "On" : "Off"}</Text>
                  </Pressable>;
                })}
              </View>
              {visibleLayers.includes("rooms") && <Text style={text()}>Select a room marker to show its number. Hollow markers have unresolved doorway access.</Text>}
              {visibleLayers.includes("edges") && <Text style={text()}>Dotted edges serve specific rooms. The network is preliminary.</Text>}
            </View>}
            {overlayInput && !overlayInput.placed && <Text style={text(15, true)}>{overlayInput.reason}</Text>}
            {assetKey && imageModule === undefined && <Text style={[text(15, true), { color: colors.danger }]}>
              No private image for "{assetKey}". Check private/floor-plans and run node scripts/sync-private-data.cjs.</Text>}
            {sizeMismatch && <Text style={[text(15, true), { color: colors.danger }]}>
              Image is {currentImage?.width}×{currentImage?.height} px but the package says
              {" "}{placed ? `${placed.plan.widthPx}×${placed.plan.heightPx}` : ""} px; the plan would be stretched.</Text>}
            {report && report.status !== "none" && <View style={styles.section}>
              <Text accessibilityRole="header" style={text(16, true)}>
                Calibration: {report.status}{report.valid ? ", within limits" : ", NOT within limits"}
              </Text>
              {report.metersPerPixel !== undefined && <Text style={text()}>
                Scale {report.metersPerPixel.toFixed(4)} m per pixel · rotation {report.rotationDegrees?.toFixed(1)}° from north
                {report.rmsMeters !== undefined && report.maxResidualMeters !== undefined && report.coverage !== undefined
                  ? ` · error ${report.rmsMeters.toFixed(2)} m RMS, worst ${report.maxResidualMeters.toFixed(2)} m · points cover ${(report.coverage * 100).toFixed(0)} % of the plan`
                  : ""}</Text>}
              {(report.residuals ?? []).map((residual) => <Text key={residual.id} style={text()}>
                Point {residual.id}: {residual.meters.toFixed(2)} m from the fit
                {residual.leaveOneOutMeters !== undefined ? `, ${residual.leaveOneOutMeters.toFixed(2)} m from the other points' fit` : ""}</Text>)}
              {(report.checks ?? []).map((check, index) => <Text key={index} style={text()}>
                Tape check {index + 1}: measured {check.measuredMeters.toFixed(2)} m, plan {check.mappedMeters.toFixed(2)} m ({check.ok ? "ok" : "too different"})</Text>)}
              {report.status === "preliminary" && <Text style={text()}>
                Preliminary calibration: for development and visual review only, not for navigation.</Text>}
            </View>}
            {floorIssues(building.validation.errors).map((issue, index) => <Text key={`e${index}`} style={[text(), { color: colors.danger }]}>
              Error ({issue.path}): {issue.message}</Text>)}
            {floorIssues(building.validation.warnings).map((issue, index) => <Text key={`w${index}`} style={text()}>
              Warning ({issue.path}): {issue.message}</Text>)}
            <Text style={text()}>Red markers: reference points, with a line to where the plan puts them; points labelled
              derived were calculated, not measured, so their error shows nothing about accuracy. Blue markers: outdoor entrance
              points for this floor from the campus data. Green markers: the package's entrance doors on this floor. Select a
              marker to display its label. The blue dot is your GPS position.</Text>
          </ScrollView>
        </>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 8 },
  title: { flexShrink: 1 },
  status: { paddingHorizontal: 16, paddingBottom: 8 },
  body: { padding: 16, gap: 12 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  section: { gap: 4 },
  button: { minHeight: 48, minWidth: 48, paddingHorizontal: 14, borderRadius: 10, borderWidth: 1, justifyContent: "center" },
});
