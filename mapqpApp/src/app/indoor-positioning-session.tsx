// DEVELOPMENT ONLY: route for the positioning-only field session. The session itself is provided by the private
// data module (scripts/sync-private-data.cjs), so production bundles contain neither its code nor its controls.
import { Redirect, router, useLocalSearchParams } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { useAppTheme } from "../hooks/use-app-theme";
import { loadPrivateIndoorData } from "../indoor/private-data";
import { COLOR_VISION_PALETTES } from "../theme/color-vision-palettes";

export default function IndoorPositioningSessionScreen() {
  const { building } = useLocalSearchParams<{ building?: string }>();
  const theme = useAppTheme();
  const data = loadPrivateIndoorData();
  const Session = data.PositioningSession;
  const pkg = data.packages.find(entry => entry.buildingId === building) ?? data.packages[0];
  if (typeof __DEV__ === "undefined" || !__DEV__ || !Session || !pkg) return <Redirect href="/" />;
  const background = theme.dark ? theme.tokens.background : COLOR_VISION_PALETTES[theme.preset].background;
  return <SafeAreaView style={{ flex: 1, backgroundColor: background }} edges={["top", "bottom"]}>
    <Session pkg={pkg} images={data.floorPlanImages} onClose={() => (router.canGoBack() ? router.back() : router.replace("/"))} />
  </SafeAreaView>;
}
