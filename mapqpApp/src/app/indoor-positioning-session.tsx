// Route for the optional positioning-only field session provided by the configured data module.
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
  if (!Session || !pkg) return <Redirect href="/" />;
  const background = theme.dark ? theme.tokens.background : COLOR_VISION_PALETTES[theme.preset].background;
  return <SafeAreaView style={{ flex: 1, backgroundColor: background }} edges={["top", "bottom"]}>
    <Session pkg={pkg} images={data.floorPlanImages} onClose={() => (router.canGoBack() ? router.back() : router.replace("/"))} />
  </SafeAreaView>;
}
