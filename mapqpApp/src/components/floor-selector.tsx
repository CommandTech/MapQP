// Accessible floor selector for indoor floor plans. The displayed floor is a viewing choice and is never presented as
// the user's physical floor; the physical floor is shown only when one is actually known.
import Ionicons from "@expo/vector-icons/Ionicons";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useAppTheme } from "../hooks/use-app-theme";
import { useAccessibilityPreferences } from "../hooks/use-accessibility-preferences";
import { useSettings } from "../context/settings-context";
import { COLOR_VISION_PALETTES } from "../theme/color-vision-palettes";

export type FloorOption = { id: string; label: string };

const floorLabel = (label: string) => /^floor\b/i.test(label) ? label : `Floor ${label}`;

export default function FloorSelector({ floors, selectedId, onSelect, physicalFloorLabel, compact = false }: {
  floors: FloorOption[];
  selectedId: string | undefined;
  onSelect: (floorId: string) => void;
  // Only when the user's floor is actually known (confirmed or detected).
  physicalFloorLabel?: string;
  compact?: boolean;
}) {
  const theme = useAppTheme();
  const { fontSize } = useSettings();
  const { boldTextEnabled } = useAccessibilityPreferences();
  const palette = COLOR_VISION_PALETTES[theme.preset];
  const colors = theme.dark
    ? { text: theme.tokens.text, surface: theme.tokens.surface, outline: theme.tokens.outline, primary: theme.tokens.primary, onPrimary: theme.tokens.onSelected }
    : { text: palette.text, surface: palette.surface, outline: palette.outline, primary: palette.primary, onPrimary: palette.onPrimary };
  const selected = floors.find((floor) => floor.id === selectedId);
  return (
    <View style={styles.container}>
      <Text accessibilityRole="header" style={[styles.heading, { color: colors.text, fontSize: 17 * fontSize }]}>
        {compact && selected ? `Viewing ${floorLabel(selected.label)}` : "Displayed floor"}
      </Text>
      <View style={styles.row}>
        {floors.map((floor, index) => {
          const isSelected = floor.id === selectedId;
          const label = floorLabel(floor.label);
          const shortLabel = compact ? label.match(/^Floor\s+(\d+[a-z]?)$/i)?.[1] : undefined;
          return (
            <Pressable
              key={floor.id}
              accessibilityRole="button"
              accessibilityState={{ selected: isSelected }}
              accessibilityLabel={`${label}, ${index + 1} of ${floors.length}`}
              accessibilityHint="Shows this floor's plan on the map"
              onPress={() => onSelect(floor.id)}
              style={({ pressed }) => [styles.option, compact && styles.compact, {
                borderColor: isSelected ? colors.primary : colors.outline,
                borderWidth: isSelected ? 3 : theme.increased ? 2 : 1,
                backgroundColor: isSelected ? colors.primary : colors.surface,
                opacity: pressed ? 0.8 : 1,
              }]}
            >
              {isSelected && <Ionicons name="checkmark" size={compact ? 15 : 18 * fontSize} color={colors.onPrimary}
                accessible={false} importantForAccessibility="no" />}
              <Text style={{ color: isSelected ? colors.onPrimary : colors.text, fontSize: (compact ? 16 : 18) * fontSize,
                fontWeight: isSelected || boldTextEnabled ? "700" : "500", flexShrink: 1 }}>
                {shortLabel ?? floor.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {!compact && <Text accessibilityLiveRegion="polite" style={{ color: colors.text, fontSize: 15 * fontSize,
        fontWeight: boldTextEnabled ? "700" : "400" }}>
        {selected ? `Viewing ${floorLabel(selected.label)}. ` : "No floor selected. "}
        {physicalFloorLabel ? `Current location: ${floorLabel(physicalFloorLabel)}.` : "Your floor is not detected."}
      </Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: 8 },
  heading: { fontWeight: "700" },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  option: { minWidth: 56, minHeight: 48, maxWidth: "100%", paddingHorizontal: 12, paddingVertical: 6,
    borderRadius: 10, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4 },
  compact: { minWidth: 48, paddingHorizontal: 7 },
});
