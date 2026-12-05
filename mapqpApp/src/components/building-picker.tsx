import { useAppTheme } from "../hooks/use-app-theme";
import { buildingPickerPresentation } from "../theme/building-picker-theme";
import { useColorVisionPalette, useColorVisionStyles } from "../hooks/use-color-vision-palette";
import Ionicons from "@expo/vector-icons/Ionicons";
import type { NavigationSpeech } from "../utils/navigation-speech";
import { parseVoiceRoutingCommand } from "../utils/voice-routing-command";
import { parseVoiceMapCommand, type VoiceMapCommand } from "../utils/voice-map-command";
import { useFocusEffect } from "expo-router";
import * as SecureStore from "expo-secure-store";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo,
  Alert,
  AppState,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  useWindowDimensions,
  ScrollView,
  SectionList,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";

import { Building, getSimilarityScore } from "../utils/map-logic";
import { useSettings } from "../context/settings-context";
import { useAccessibilityPreferences } from "../hooks/use-accessibility-preferences";
import { loadPrivateIndoorData } from "../indoor/private-data";
import { buildRoomCatalog, isRecognizedRoomNumber, normalizeDestinationQuery, searchRooms } from "../indoor/destination-search";
import type { Destination, RoomSearchResult } from "../indoor/destination-search";

let ExpoSpeechRecognitionModule: any = null;
let useSpeechRecognitionEvent: (
  event: string,
  listener: (event: any) => void
) => void = () => {};

try {
  const speechModule = require("expo-speech-recognition");
  ExpoSpeechRecognitionModule = speechModule.ExpoSpeechRecognitionModule;
  useSpeechRecognitionEvent = speechModule.useSpeechRecognitionEvent;
} catch {
  console.warn(
    "expo-speech-recognition is not available in this environment."
  );
}

const RECENT_SEARCHES_STORAGE_KEY = "wpi_map_recent_searches";
const SAVED_LOCATIONS_STORAGE_KEY = "wpi_map_saved_locations";
const SAVED_ROOMS_STORAGE_KEY = "wpi_map_saved_rooms";
const ROOM_RESULT_PAGE_SIZE = 12;
const ROOM_VOICE_HINT = "Use text search to find that room.";

type RecentDestination = string | { kind: "room"; buildingId: string; roomId: string };

function roomResultKey({ destination }: RoomSearchResult) {
  return JSON.stringify([destination.buildingId, destination.roomId]);
}

type BuildingPickerProps = {
  buildings: Building[];
  value: string;
  onChange: (buildingId: string) => void;
  onCancel: () => void;
  onPlanIndoor?: (destination: Extract<Destination, { kind: "room" }>) => boolean;
  // Combined journeys (development builds): selecting a mapped room starts planning directly. Returns false to fall
  // back to the room preview.
  onSelectRoom?: (result: RoomSearchResult) => boolean;
  // Shown instead of the building name while a room is the destination.
  valueLabel?: string;
  placeholder: string;
  accessibilityControls?: boolean;
  onOpenSettings?: () => void;
  onPickerTransition?: (dismissed: boolean) => void;
  dismissSignal?: number;
  onVoiceMapCommand?: (command: VoiceMapCommand) => Promise<string>;
  navigationSpeech: NavigationSpeech;
  onVoiceListeningChange: (listening: boolean) => Promise<void>;
};

export default React.memo(function BuildingPicker({
  buildings,
  value,
  onChange,
  onCancel,
  onPlanIndoor,
  onSelectRoom,
  valueLabel,
  placeholder,
  accessibilityControls = false,
  onOpenSettings,
  onPickerTransition,
  dismissSignal = 0,
  onVoiceMapCommand,
  navigationSpeech,
  onVoiceListeningChange,
}: BuildingPickerProps) {
  const vision = useColorVisionPalette();
  const legacyStyles = useColorVisionStyles(baseStyles, { listeningActiveText: "accentText", buildingSelectorText: "accentText", buildingRowTextSelected: "accentText", selectorTitle: "highlightedHeading", modalTabTextActive: "accentText" });
  const theme = useAppTheme();
  const presentation = buildingPickerPresentation(theme.preset, theme.increased, theme.resolvedTheme);
  const styles = presentation.styles(legacyStyles);
  const { fontSize, deviceAccessibility, configureRoutingPreferences } = useSettings();
  const {
    reduceMotionEnabled,
    boldTextEnabled,
    darkerSystemColorsEnabled,
    highTextContrastEnabled,
    screenReaderEnabled,
  } = useAccessibilityPreferences();
  const increasedContrast = darkerSystemColorsEnabled || highTextContrastEnabled;
  // iOS Bold Text can render wider glyphs than React Native measures for wrapping.
  // Break the known affected labels explicitly only when device Bold Text is on.
  const deviceBoldTextEnabled = deviceAccessibility.boldTextEnabled;
  const accessibleText = {
    fontWeight: boldTextEnabled ? ("700" as const) : undefined,
    color: presentation.color(vision.color(increasedContrast ? "#111" : undefined, "color"), "text"),
  };
  const accessibleAccentText = {
    fontWeight: boldTextEnabled ? ("700" as const) : undefined,
    color: presentation.color(vision.textColor(increasedContrast ? "#10434b" : undefined, "accentText"), "accent"),
  };
  const accessibleLightText = {
    fontWeight: boldTextEnabled ? ("800" as const) : undefined,
  };
  const accessibleBorder = {
    borderColor: presentation.color(vision.color(increasedContrast ? "#444" : undefined, "borderColor"), "outline"),
  };

  const { fontScale: systemFontScale, height: windowHeight } = useWindowDimensions();
  // A single-line destination field stays aligned with its action icons.
  // Use a responsive height, but never allow the selected name to wrap under the border.
  const searchTextScale = fontSize * Math.min(systemFontScale, 2.5);
  const stackedSearchActions = searchTextScale >= 1.3;
  const textBoxHeight = Math.max(48, Math.ceil(26 * searchTextScale) + 24);
  const selectedBuilding = buildings.find(
    (building) => building.id === value
  );

  const hasSelectedDestination = !!(value || valueLabel);
  const [query, setQuery] = useState(selectedBuilding?.name ?? "");
  const [auxiliarySearch, setAuxiliarySearch] = useState(false);
  const [auxiliaryQuery, setAuxiliaryQuery] = useState("");
  const [chooserBuilding, setChooserBuilding] = useState<Building | null>(null);
  const pendingModalRoom = useRef<RoomSearchResult | null>(null);
  const [roomPreview, setRoomPreview] = useState<RoomSearchResult | null>(null);
  const [roomLimit, setRoomLimit] = useState(ROOM_RESULT_PAGE_SIZE);
  const catalog = useMemo(() => buildRoomCatalog(loadPrivateIndoorData().packages), []);
  const roomsByBuilding = useMemo(() => {
    const buildings = new Map<string, Map<string, { title: string; data: RoomSearchResult[] }>>();
    for (const { rooms } of catalog) for (const room of rooms) {
      let floors = buildings.get(room.destination.buildingId);
      if (!floors) buildings.set(room.destination.buildingId, floors = new Map());
      let floor = floors.get(room.destination.floorId);
      if (!floor) floors.set(room.destination.floorId, floor = { title: room.floorLabel, data: [] });
      floor.data.push(room);
    }
    return new Map(Array.from(buildings, ([id, floors]) => [id, Array.from(floors.values(), (floor) => ({
      ...floor, data: floor.data.sort((a, b) => a.room.number.localeCompare(b.room.number, undefined, { numeric: true })),
    }))]));
  }, [catalog]);
  const hasRooms = roomsByBuilding.size > 0;
  const auxiliaryVisible = hasRooms && auxiliarySearch && !value && (accessibilityControls || hasSelectedDestination);
  const typedQuery = auxiliaryVisible ? auxiliaryQuery : query;
  const roomResults = useMemo(() => searchRooms(typedQuery, catalog), [typedQuery, catalog]);
  const [isOpen, setIsOpen] = useState(false);
  const [isBuildingSelectorOpen, setIsBuildingSelectorOpen] =
    useState(false);
  const [isInputFocused, setIsInputFocused] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [showSavedOnly, setShowSavedOnly] = useState(false);
  const [recentSearches, setRecentSearches] = useState<RecentDestination[]>([]);
  const [savedBuildingIds, setSavedBuildingIds] = useState<string[]>([]);
  const [savedRoomKeys, setSavedRoomKeys] = useState<string[]>([]);

  const blurTimeoutRef =
    useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchInputRef = useRef<React.ElementRef<typeof TextInput>>(null);
  const auxiliaryInputRef = useRef<React.ElementRef<typeof TextInput>>(null);
  const pendingModalSelection = useRef<Extract<Destination, { kind: "building" }> | null>(null);
  const resultsScroll = useRef<React.ElementRef<typeof ScrollView>>(null);
  const roomFocusTarget = useRef<React.ElementRef<typeof View>>(null);
  const pendingRoomFocus = useRef<{ key: string; ready: boolean } | null>(null);
  const roomFocusFrame = useRef<number | null>(null);
  const attemptRoomFocus = useCallback(() => {
    const request = pendingRoomFocus.current;
    if ((!screenReaderEnabled && Platform.OS !== "web") || !request?.ready || !roomFocusTarget.current ||
      (Platform.OS !== "web" && Keyboard.isVisible()) || roomFocusFrame.current !== null) return;
    roomFocusFrame.current = requestAnimationFrame(() => {
      roomFocusFrame.current = null;
      const target = roomFocusTarget.current;
      if (pendingRoomFocus.current !== request || !target ||
        (Platform.OS !== "web" && Keyboard.isVisible())) return;
      pendingRoomFocus.current = null;
      if (Platform.OS === "web") target.focus();
      else AccessibilityInfo.sendAccessibilityEvent(target, "focus");
    });
  }, [screenReaderEnabled]);
  useEffect(() => {
    if (!screenReaderEnabled) return;
    const subscription = Keyboard.addListener("keyboardDidHide", attemptRoomFocus);
    return () => subscription.remove();
  }, [attemptRoomFocus, screenReaderEnabled]);
  const resetRoomFocus = useCallback(() => {
    pendingRoomFocus.current = null;
    if (roomFocusFrame.current !== null) cancelAnimationFrame(roomFocusFrame.current);
    roomFocusFrame.current = null;
  }, []);
  const resetRoomSearch = useCallback(() => {
    resetRoomFocus();
    setRoomPreview(null);
    setAuxiliarySearch(false);
    setAuxiliaryQuery("");
    setRoomLimit(ROOM_RESULT_PAGE_SIZE);
  }, [resetRoomFocus]);

  const onRoomLayout = (key: string, y?: number) => {
    const request = pendingRoomFocus.current;
    if (!request || request.key !== key) return;
    if (y !== undefined) resultsScroll.current?.scrollTo({ y, animated: false });
    request.ready = true;
    attemptRoomFocus();
  };

  const selectRoom = (result: RoomSearchResult) => {
    if (blurTimeoutRef.current) {
      clearTimeout(blurTimeoutRef.current);
      blurTimeoutRef.current = null;
    }
    if (onSelectRoom && result.mapping !== "unmapped" && onSelectRoom(result)) {
      saveRecentSearch({ kind: "room", buildingId: result.destination.buildingId, roomId: result.destination.roomId });
      resetRoomSearch();
      setQuery(`${result.buildingName} Room ${result.room.number}`);
      setIsOpen(false);
      setIsInputFocused(false);
      setShowSavedOnly(false);
      Keyboard.dismiss();
      onPickerTransition?.(true);
      return;
    }
    resetRoomFocus();
    pendingRoomFocus.current = { key: "details", ready: false };
    setRoomPreview(result);
    Keyboard.dismiss();
  };

  const returnToRoomResults = () => {
    if (!roomPreview) return;
    if (blurTimeoutRef.current) {
      clearTimeout(blurTimeoutRef.current);
      blurTimeoutRef.current = null;
    }
    resetRoomFocus();
    pendingRoomFocus.current = { key: roomResultKey(roomPreview), ready: false };
    setRoomPreview(null);
    setIsInputFocused(true);
    setIsOpen(true);
  };

  const clearRoomPreview = () => {
    resetRoomFocus();
    setRoomPreview(null);
    setIsOpen(false);
    setRoomLimit(ROOM_RESULT_PAGE_SIZE);
    if (auxiliaryVisible) setAuxiliaryQuery("");
    else setQuery("");
    if (roomPreview) {
      roomFocusFrame.current = requestAnimationFrame(() => {
        roomFocusFrame.current = null;
        (auxiliaryVisible ? auxiliaryInputRef : searchInputRef).current?.focus();
      });
    }
  };

  const updateAuxiliarySearch = (text: string) => {
    resetRoomFocus();
    setRoomPreview(null);
    setVoiceStatus("");
    setAuxiliaryQuery(text);
    setRoomLimit(ROOM_RESULT_PAGE_SIZE);
    setShowSavedOnly(false);
    setIsOpen(true);
  };
  useEffect(() => {
    if (!dismissSignal) return;
    if (blurTimeoutRef.current) clearTimeout(blurTimeoutRef.current);
    setIsOpen(false);
    setIsInputFocused(false);
    setShowSavedOnly(false);
    resetRoomSearch();
  }, [dismissSignal, resetRoomSearch]);
  useEffect(() => {
    // Android does not deliver Modal.onDismiss.
    if (Platform.OS !== "ios" && !isBuildingSelectorOpen) onPickerTransition?.(true);
  }, [isBuildingSelectorOpen, onPickerTransition]);


  const handleSelectorDismiss = () => {
    // iOS keeps Modal content mounted during dismissal. Reset only after the
    // native transition is finished, without changing its outgoing title/list.
    setShowSavedOnly(false);
    const destination = pendingModalSelection.current;
    pendingModalSelection.current = null;
    onPickerTransition?.(true);
    if (destination) onChange(destination.buildingId);
    const room = pendingModalRoom.current;
    pendingModalRoom.current = null;
    if (room) selectRoom(room);
    setChooserBuilding(null);
  };

  const recentDestinations = recentSearches.flatMap((entry): ({ kind: "building"; building: Building } | { kind: "room"; room: RoomSearchResult })[] => {
    if (typeof entry === "string") {
      const building = buildings.find(item => item.id === entry);
      return building ? [{ kind: "building", building }] : [];
    }
    const room = catalog.flatMap(item => item.rooms).find(item => item.destination.buildingId === entry.buildingId && item.destination.roomId === entry.roomId);
    return room ? [{ kind: "room", room }] : [];
  });

  const savedBuildings = savedBuildingIds
    .map((id) => buildings.find((building) => building.id === id))
    .filter(
      (building): building is Building => building !== undefined
    );

  const savedRooms = catalog.flatMap(({ rooms }) => rooms.filter(room => savedRoomKeys.includes(roomResultKey(room))));
  const savedCount = savedBuildings.length + savedRooms.length;
  const isQueryEmpty = typedQuery.trim() === "";

  // Persistence helpers
  const saveRecentSearch = useCallback((destination: RecentDestination) => {
    setRecentSearches(previous => {
      const same = (entry: RecentDestination) => typeof destination === "string" ? entry === destination :
        typeof entry !== "string" && entry.buildingId === destination.buildingId && entry.roomId === destination.roomId;
      const updated = [destination, ...previous.filter(entry => !same(entry))].slice(0, 5);
      void SecureStore.setItemAsync(RECENT_SEARCHES_STORAGE_KEY, JSON.stringify(updated));
      return updated;
    });
  }, []);

  const toggleSaveBuilding = useCallback(
    async (buildingId: string) => {
      setSavedBuildingIds((prev) => {
        const isSaved = prev.includes(buildingId);
        const updated = isSaved
          ? prev.filter((id) => id !== buildingId)
          : [...prev, buildingId];

        void SecureStore.setItemAsync(
          SAVED_LOCATIONS_STORAGE_KEY,
          JSON.stringify(updated)
        );

        return updated;
      });
    },
    []
  );

  const toggleSaveRoom = useCallback((room: RoomSearchResult) => {
    const key = roomResultKey(room);
    setSavedRoomKeys(previous => {
      const updated = previous.includes(key) ? previous.filter(entry => entry !== key) : [...previous, key];
      void SecureStore.setItemAsync(SAVED_ROOMS_STORAGE_KEY, JSON.stringify(updated));
      return updated;
    });
  }, []);

  const selectBuilding = useCallback(
    (building: Building) => {
      resetRoomSearch();
      const destination: Extract<Destination, { kind: "building" }> = { kind: "building", buildingId: building.id };
      if (blurTimeoutRef.current) {
        clearTimeout(blurTimeoutRef.current);
      }

      Keyboard.dismiss();
      // iOS restores the modal launcher's accessibility focus at dismissal.
      // Start navigation afterward instead of racing the modal's focus restoration.
      const waitForModalDismissal = Platform.OS === "ios" && isBuildingSelectorOpen;
      if (waitForModalDismissal) {
        pendingModalSelection.current = destination;
      } else {
        pendingModalSelection.current = null;
        onChange(destination.buildingId);
      }
      setQuery(building.name);
      void saveRecentSearch(building.id);
      setIsOpen(false);
      if (!waitForModalDismissal) {
        setShowSavedOnly(false);
        onPickerTransition?.(true);
      }
      setIsBuildingSelectorOpen(false);
      setIsInputFocused(false);
    },
    [onChange, saveRecentSearch, isBuildingSelectorOpen, onPickerTransition, resetRoomSearch]
  );

  const voiceCommandHandled = useRef(false);
  const voiceSession = useRef({ generation: 0, phase: "idle" as "idle" | "starting" | "listening" | "stopping", focused: false });
  const [voiceStatus, setVoiceStatus] = useState("");
  const voiceFeedback = useRef<(message: string) => boolean>(() => false);
  const reportVoice = (message: string, generation = voiceSession.current.generation) => {
    if (!voiceSession.current.focused || AppState.currentState !== "active" || generation !== voiceSession.current.generation) return;
    if (voiceFeedback.current(message)) setVoiceStatus(message);
  };
  const invalidateVoice = useCallback(() => {
    const session = voiceSession.current;
    session.generation++;
    voiceCommandHandled.current = true;
    const wasListening = session.phase === "listening";
    session.phase = wasListening ? "stopping" : session.phase === "starting" ? "idle" : session.phase;
    setIsListening(false);
    if (wasListening) ExpoSpeechRecognitionModule?.abort?.();
    if (session.phase === "idle") void onVoiceListeningChange(false);
  }, [onVoiceListeningChange]);
  useFocusEffect(useCallback(() => {
    voiceSession.current.focused = true;
    return () => {
      pendingModalSelection.current = null;
      voiceSession.current.focused = false;
      resetRoomSearch();
      invalidateVoice();
      void onVoiceListeningChange(false);
    };
  }, [invalidateVoice, onVoiceListeningChange, resetRoomSearch]));
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") { invalidateVoice(); void onVoiceListeningChange(false); }
    });
    return () => subscription.remove();
  }, [invalidateVoice, onVoiceListeningChange]);

  // Speech recognition
  useSpeechRecognitionEvent("result", (event: any) => {
    const spokenText = event.results[0]?.transcript;
    if (!spokenText || voiceCommandHandled.current) return;
    if (voiceSession.current.phase !== "listening" || !voiceSession.current.focused || AppState.currentState !== "active") return;
    // Wait for the complete phrase so partial commands cannot match a building.
    if (!event.isFinal) return;
    voiceCommandHandled.current = true;
    voiceSession.current.phase = "stopping";
    ExpoSpeechRecognitionModule?.stop?.();
    setIsListening(false);
    const command = spokenText.toLowerCase().replace(/[^a-z\s]/g, "").trim().replace(/\s+/g, " ");
    if (accessibilityControls && /^(?:please )?(?:cancel|stop|end)(?: (?:the|my|current))? (?:route|navigation)(?: please)?$/.test(command)) {
      voiceCommandHandled.current = true;
      pendingModalSelection.current = null;
      resetRoomSearch();
      setIsListening(false);
      setQuery("");
      setIsOpen(false);
      setShowSavedOnly(false);
      setIsBuildingSelectorOpen(false);
      setIsInputFocused(false);
      Keyboard.dismiss();
      onCancel();
      return;
    }

    const routingCommand = accessibilityControls ? parseVoiceRoutingCommand(spokenText) : null;
    if (routingCommand) {
      voiceCommandHandled.current = true;
      setIsListening(false);
      setQuery("");
      setIsOpen(false);
      const labels = { avoidStairs: "Avoid stairs", avoidIndoorRoutes: "Avoid indoor routes",
        avoidInaccessibleCrosswalks: "Avoid inaccessible road crossings" };
      const generation = voiceSession.current.generation;
      void configureRoutingPreferences({ [routingCommand.preference]: routingCommand.enabled })
        .then(() => {
          reportVoice(`${labels[routingCommand.preference]} turned ${routingCommand.enabled ? "on" : "off"}. Changes apply when you start a new route.`, generation);
        })
        .catch(() => {
          reportVoice("Could not save the routing preference. Please try again.", generation);
        });
      return;
    }

    if (accessibilityControls && onVoiceMapCommand) {
      const mapCommand = parseVoiceMapCommand(spokenText);
      if (mapCommand) {
        const generation = voiceSession.current.generation;
        void Promise.resolve().then(() => {
          if (generation !== voiceSession.current.generation || !voiceSession.current.focused || AppState.currentState !== "active") return null;
          return onVoiceMapCommand(mapCommand);
        }).then((message) => { if (message) reportVoice(message, generation); })
          .catch(() => reportVoice("Could not move the map. Try again.", generation));
        return;
      }
      // Reject command-shaped phrases without consuming ordinary destination names.
      if (/^(?:please )?(?:zoom|move|recenter)\b/.test(command) &&
          !buildings.some((building) => building.name.toLowerCase().includes(spokenText.toLowerCase().trim()))) {
        reportVoice("That map command is not supported. Say zoom in, zoom out, move left, right, up, down, or recenter map.");
        return;
      }
    }

    const literal = normalizeDestinationQuery(spokenText.replace(/[.!?]+\s*$/, ""));
    if (!buildings.some((building) => normalizeDestinationQuery(building.name) === literal)
        && isRecognizedRoomNumber(spokenText, catalog)) {
      reportVoice(ROOM_VOICE_HINT);
      setVoiceStatus(ROOM_VOICE_HINT);
      return;
    }

    setQuery(spokenText);
    setIsOpen(true);

    const cleanSpoken = spokenText.toLowerCase().trim();

    let matched = buildings.find((building) =>
      building.name.toLowerCase().includes(cleanSpoken)
    );

    if (!matched) {
      let bestMatch: Building | null = null;
      let highestSimilarity = 0;

      for (const building of buildings) {
        const similarity = getSimilarityScore(
          cleanSpoken,
          building.name
        );

        if (similarity > highestSimilarity) {
          highestSimilarity = similarity;
          bestMatch = building;
        }
      }

      if (highestSimilarity >= 0.45) {
        matched = bestMatch ?? undefined;
      }
    }

    if (matched) {
      selectBuilding(matched);
    } else if (accessibilityControls) {
      reportVoice("No matching destination found. Try a building name or a map command.");
    }
  });

  useSpeechRecognitionEvent("end", () => {
    if (accessibilityControls) {
      if (voiceSession.current.phase === "listening" && !voiceCommandHandled.current) reportVoice("No command heard. Try again.");
    }
    voiceSession.current.phase = "idle";
    void onVoiceListeningChange(false);
    setIsListening(false);
  });

  useSpeechRecognitionEvent("error", (event: any) => {
    console.error("Speech recognition error:", event.error);
    if (accessibilityControls) {
      if (voiceSession.current.phase === "listening") reportVoice("Could not recognize a command. Try again.");
    }
    voiceCommandHandled.current = true;
    voiceSession.current.phase = "stopping";
    setIsListening(false);
  });

  // Load saved and recent locations
  useEffect(() => {
    SecureStore.getItemAsync(RECENT_SEARCHES_STORAGE_KEY)
      .then((val) => {
        if (val) {
          const parsed: unknown = JSON.parse(val);
          if (Array.isArray(parsed)) {
            setRecentSearches(parsed.filter((entry): entry is RecentDestination => typeof entry === "string" ||
              (!!entry && typeof entry === "object" && entry.kind === "room" &&
                typeof entry.buildingId === "string" && typeof entry.roomId === "string")));
          }
        }
      })
      .catch((err) =>
        console.error("Failed to load recent searches:", err)
      );

    SecureStore.getItemAsync(SAVED_ROOMS_STORAGE_KEY)
      .then(value => {
        if (!value) return;
        const parsed: unknown = JSON.parse(value);
        if (Array.isArray(parsed)) setSavedRoomKeys(parsed.filter((key): key is string => typeof key === "string"));
      }).catch(error => console.error("Failed to load saved rooms:", error));

    SecureStore.getItemAsync(SAVED_LOCATIONS_STORAGE_KEY)
      .then((val) => {
        if (val) {
          const parsed: unknown = JSON.parse(val);
          if (Array.isArray(parsed)) {
            setSavedBuildingIds(
              parsed.filter(
                (id): id is string => typeof id === "string"
              )
            );
          }
        }
      })
      .catch((err) =>
        console.error("Failed to load saved locations:", err)
      );
  }, []);

  useEffect(
    () => () => {
      pendingModalSelection.current = null;
      if (blurTimeoutRef.current) {
        clearTimeout(blurTimeoutRef.current);
      }
      ExpoSpeechRecognitionModule?.stop?.();
    },
    []
  );

  useEffect(() => {
    if (valueLabel) {
      setQuery(valueLabel);
    } else if (!value) {
      setQuery("");
    } else if (selectedBuilding) {
      setQuery(selectedBuilding.name);
    }
  }, [value, selectedBuilding, valueLabel]);

  const handleVoiceSearch = async () => {
    if (hasSelectedDestination && !accessibilityControls) return;
    if (!voiceSession.current.focused || AppState.currentState !== "active") return;
    if (voiceSession.current.phase !== "idle") { invalidateVoice(); return; }
    voiceSession.current.phase = "starting";
    voiceSession.current.generation++;
    setVoiceStatus("");
    const generation = voiceSession.current.generation;
    const canStart = () => generation === voiceSession.current.generation &&
      voiceSession.current.focused && AppState.currentState === "active" && voiceSession.current.phase === "starting";

    if (!ExpoSpeechRecognitionModule?.isRecognitionAvailable) {
      voiceSession.current.phase = "idle";
      Alert.alert(
        "Expo Go Limitation",
        "Voice search requires a custom development build and is disabled inside Expo Go."
      );
      return;
    }

    try {
      if (
        !(await ExpoSpeechRecognitionModule.isRecognitionAvailable())
      ) {
        if (!canStart()) return;
        voiceSession.current.phase = "idle";
        Alert.alert(
          "Unavailable",
          "Speech recognition is not available or supported on this device."
        );
        return;
      }
      if (!canStart()) return;

      if (
        !(await ExpoSpeechRecognitionModule.requestPermissionsAsync())
          .granted
      ) {
        if (!canStart()) return;
        voiceSession.current.phase = "idle";
        Alert.alert(
          "Permission required",
          "Microphone and speech recognition permissions are needed for voice search."
        );
        return;
      }
      if (!canStart()) return;

      if (isListening) {
        ExpoSpeechRecognitionModule.stop();
        setIsListening(false);
        return;
      }

      resetRoomSearch();
      setQuery("");
      setIsOpen(false);
      voiceCommandHandled.current = false;
      // Wait for app TTS to stop before opening the microphone. Do not release
      // suspension on a final result: the native recognizer must emit end first.
      await onVoiceListeningChange(true);
      if (!canStart()) return;
      voiceFeedback.current = navigationSpeech.feedbackReporter(() =>
        generation === voiceSession.current.generation && voiceSession.current.focused && AppState.currentState === "active");
      voiceSession.current.phase = "listening";
      setIsListening(true);

      ExpoSpeechRecognitionModule.start({
        lang: "en-US",
        interimResults: true,
        maxAlternatives: 1,
      });
    } catch (voiceError) {
      console.error(
        "Failed to start speech recognition:",
        voiceError
      );
      if (generation !== voiceSession.current.generation) return;
      voiceSession.current.phase = "idle";
      void onVoiceListeningChange(false);
      setIsListening(false);
      Alert.alert(
        "Error",
        "Could not start voice search on this device."
      );
    }
  };

  const clearRecentSearches = async () => {
    setRecentSearches([]);
    await SecureStore.deleteItemAsync(RECENT_SEARCHES_STORAGE_KEY);
  };

  const matchingBuildings = auxiliaryVisible && hasSelectedDestination ? [] : buildings.filter((building) =>
    normalizeDestinationQuery(building.name).includes(normalizeDestinationQuery(typedQuery))
  );
  const auxiliaryLabel = hasSelectedDestination ? "Search rooms" : "Search destinations";
  const roomText = { fontSize: 15 * fontSize, color: accessibleText.color, fontWeight: accessibleText.fontWeight };
  const roomSurface = presentation.dark ? presentation.tokens.surface : vision.color("#fff", "backgroundColor");
  const roomPanel = [
    styles.dropdown,
    accessibleBorder,
    { backgroundColor: roomSurface, borderWidth: increasedContrast ? 2 : 1 },
  ];
  const roomTitle = (result: RoomSearchResult) => `Room ${result.room.number}`;
  const roomLocation = (result: RoomSearchResult) => `${result.buildingName}, ${result.floorLabel}`;

  const chooseRoomFromModal = (room: RoomSearchResult) => {
    setIsBuildingSelectorOpen(false);
    if (Platform.OS === "ios") pendingModalRoom.current = room;
    else { setChooserBuilding(null); setShowSavedOnly(false); selectRoom(room); }
  };
  const roomUnavailable = (room: RoomSearchResult) => !room.entranceRouteMapped;
  const roomSaveButton = (room: RoomSearchResult) => {
    const saved = savedRoomKeys.includes(roomResultKey(room));
    return <TouchableOpacity style={styles.starIconButton} accessibilityRole="button" accessibilityState={{ selected: saved }}
      accessibilityLabel={`${saved ? "Remove" : "Save"} ${room.buildingName} ${roomTitle(room)}${saved ? " from saved locations" : ""}`}
      onPress={() => toggleSaveRoom(room)}>
      <Ionicons name={saved ? "star" : "star-outline"} size={22}
        color={presentation.color(vision.color(saved ? "#f1c40f" : "#888", "iconColor"), saved ? "saved" : "icon")} />
    </TouchableOpacity>;
  };
  const renderSavedRoom = (room: RoomSearchResult, modal: boolean) => <View key={roomResultKey(room)} style={styles.buildingRow}>
    <TouchableOpacity style={styles.buildingRowMain} accessibilityRole="button"
      accessibilityLabel={[room.buildingName, roomTitle(room), room.floorLabel, roomUnavailable(room) ? "No mapped route from an entrance" : ""].filter(Boolean).join(", ")}
      onPress={() => modal ? chooseRoomFromModal(room) : selectRoom(room)}>
      <View style={{ flex: 1 }}>
        <Text style={[styles.buildingRowText, accessibleText]}>{room.buildingName} {roomTitle(room)}</Text>
        <Text style={roomText}>{room.floorLabel}</Text>
        {roomUnavailable(room) && <Text style={[roomText, styles.unmappedLabel]}>No mapped route from an entrance</Text>}
      </View>
    </TouchableOpacity>
    {roomSaveButton(room)}
  </View>;

  const exactRoomQuery = roomResults.length > 0 && isRecognizedRoomNumber(typedQuery, catalog) &&
    !matchingBuildings.some((building) => normalizeDestinationQuery(building.name) === normalizeDestinationQuery(typedQuery));

  const renderRoomResults = () => (
    <>
      {roomResults.length > 0 && (
        <View style={styles.dropdownHeader}>
          <Text accessibilityRole="header" style={[styles.dropdownHeaderText, roomText]}>Rooms</Text>
        </View>
      )}
      {roomResults.slice(0, roomLimit).map((result) => {
        const key = roomResultKey(result);
        const restoring = pendingRoomFocus.current?.key === key;
        return (
          <Pressable key={key} ref={restoring ? roomFocusTarget : undefined}
            onLayout={restoring ? (event) => onRoomLayout(key, event.nativeEvent.layout.y) : undefined}
            accessibilityRole="button"
            accessibilityLabel={[roomTitle(result), result.meaningfulName, roomLocation(result),
              result.mapping === "unmapped" ? "Doorway not mapped" : undefined].filter(Boolean).join(", ")}
            onPress={() => selectRoom(result)}
            style={[styles.roomRow, accessibleBorder, { backgroundColor: roomSurface }]}>
            <Text style={[roomText, styles.roomTitle]}>{roomTitle(result)}</Text>
            {result.meaningfulName && <Text style={roomText}>{result.meaningfulName}</Text>}
            <Text style={roomText}>{roomLocation(result)}</Text>
            {result.mapping === "unmapped" && <Text style={roomText}>Doorway not mapped</Text>}
          </Pressable>
        );
      })}
      {roomResults.length > roomLimit && (
        <TouchableOpacity accessibilityRole="button" onPress={() => setRoomLimit(roomLimit + ROOM_RESULT_PAGE_SIZE)}
          style={[styles.roomAction, accessibleBorder]}>
          <Text style={roomText}>Show more rooms</Text>
        </TouchableOpacity>
      )}
    </>
  );

  const renderBuildingRow = (
    building: Building,
    isSelected = false
  ) => {
    const isSaved = savedBuildingIds.includes(building.id);
    const hasBuildingRooms = isBuildingSelectorOpen && roomsByBuilding.has(building.id);

    return (
      <View
        key={building.id}
        style={[
          styles.buildingRow,
          isSelected && styles.buildingRowSelected,
          isSelected && vision.monochrome && { backgroundColor: presentation.color(vision.palette.primary, "selected") },
          isSelected && increasedContrast && { borderLeftWidth: 4, borderLeftColor: presentation.color(vision.color("#10434b", "borderLeftColor"), "outline") },
          { borderBottomColor: presentation.color(vision.color(increasedContrast ? "#666" : undefined, "borderBottomColor"), "outline") },
        ]}
      >
        <TouchableOpacity
          style={styles.buildingRowMain}
          accessibilityRole="button"
          accessibilityState={{ selected: isSelected }}
          accessibilityHint={hasBuildingRooms ? "Shows rooms grouped by floor" : undefined}
          onPress={() => {
            if (hasBuildingRooms) {
              setChooserBuilding(building);
            } else selectBuilding(building);
          }}
          activeOpacity={0.7}
        >
          <Text key={`picker-text-1-${fontSize}-${systemFontScale}`}
            maxFontSizeMultiplier={2.5}
            style={[
              styles.buildingRowText,
              { fontSize: 16 * fontSize },
              isSelected && styles.buildingRowTextSelected,
              accessibleText,
              isSelected && theme.dark && { color: presentation.colors.onSelected },
              isSelected && vision.monochrome && { color: "#FFFFFF" },
            ]}
          >
            {building.name}
          </Text>

          {isSelected && (
            <Ionicons
              name="checkmark"
              size={20}
              color={isSelected && vision.monochrome ? "#FFFFFF" : presentation.color(vision.color("#1d5962", "iconColor"), "accent")}
              style={{ marginRight: 6 }}
            />
          )}
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.starIconButton, increasedContrast && { borderWidth: 1, borderColor: presentation.color(vision.color("#555", "borderColor"), "outline"), borderRadius: 8 }]}
          onPress={() => void toggleSaveBuilding(building.id)}
          hitSlop={{
            top: 10,
            bottom: 10,
            left: 10,
            right: 10,
          }}
          accessibilityRole="button"
          accessibilityState={{ selected: isSaved }}
          accessibilityLabel={
            isSaved
              ? `Remove ${building.name} from saved locations`
              : `Save ${building.name}`
          }
        >
          <Ionicons
            name={isSaved ? "star" : "star-outline"}
            size={22}
            color={isSelected && vision.monochrome ? "#FFFFFF" : presentation.color(vision.color(increasedContrast ? (isSaved ? "#805500" : "#333") : (isSaved ? "#f1c40f" : "#888"), "iconColor"), isSaved ? "saved" : "icon")}
          />
        </TouchableOpacity>
        {hasBuildingRooms && <Ionicons name="chevron-forward" size={20}
          color={presentation.color(vision.color(increasedContrast ? "#333" : "#888", "iconColor"), "icon")}
          accessible={false} style={{ marginRight: 8 }} />}
      </View>
    );
  };

  return (
    <View
      style={
        accessibilityControls
          ? styles.accessibilityContainer
          : styles.container
      }
    >
      {(accessibilityControls || voiceStatus === ROOM_VOICE_HINT) && voiceStatus !== "" && (
        <Text style={[{ fontSize: 14 * fontSize, color: presentation.color(vision.color("#111827", "color"), "text"), padding: 8 }, accessibleText]}>
          {voiceStatus}
        </Text>
      )}
      {accessibilityControls && (
        <View style={styles.accessibilityControls}>
          <TouchableOpacity
            style={styles.secondaryControl}
            onPress={onOpenSettings}
            accessibilityRole="button"
            accessibilityLabel="Open settings"
            activeOpacity={0.75}
          >
            <View style={[styles.secondaryControlCircle, increasedContrast && { borderColor: presentation.color(vision.color("#444", "borderColor"), "outline"), borderWidth: 2 }]}>
              <Ionicons
                name="settings-outline"
                size={27}
                color={presentation.color(vision.color("#333", "iconColor"), "icon")}
              />
            </View>

            <Text key={`picker-text-2-${fontSize}-${systemFontScale}`}
              maxFontSizeMultiplier={2.5}
              style={[
                styles.accessibilityControlLabel,
                { fontSize: 13 * fontSize },
                accessibleText,
              ]}
            >
              Settings
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[
              styles.voiceControl,
              isListening && styles.voiceControlListening,
              { backgroundColor: presentation.color(vision.controlSurface(isListening ? "#801f29" : "#D00000"), isListening ? "listening" : "primary") },
            ]}
            onPress={() => void handleVoiceSearch()}
            accessibilityRole="button"
            accessibilityLabel={
              isListening
                ? "Stop voice command"
                : "Speak a navigation or map command"
            }
            accessibilityHint={`Say a building name to navigate, say cancel route to stop navigation, or say avoid stairs, allow indoor routes, or turn on crosswalk avoidance to change routing preferences.${onVoiceMapCommand ? " You can also say zoom in, zoom out, move left, right, up, down, or recenter map." : ""}`}
            activeOpacity={0.8}
          >
            <Ionicons
              name={isListening ? "mic" : "mic-outline"}
              size={36}
              color={presentation.color(vision.color("#fff", "iconColor"), "onPrimary")}
            />

            <Text key={`picker-text-3-${fontSize}-${systemFontScale}`}
              maxFontSizeMultiplier={2.5}
              style={[
                styles.voiceControlLabel,
                { fontSize: 14 * fontSize, lineHeight: Math.ceil(21 * fontSize), paddingVertical: 2 },
                accessibleLightText,
              ]}
            >
              {isListening ? "Listening" : "Speak"}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.secondaryControl}
            onPress={() => {
              resetRoomSearch();
              setShowSavedOnly(true);
              onPickerTransition?.(false);
              setIsBuildingSelectorOpen(true);
            }}
            accessibilityRole="button"
            accessibilityLabel="View saved locations"
            activeOpacity={0.75}
          >
            <View style={[styles.secondaryControlCircle, increasedContrast && { borderColor: presentation.color(vision.color("#444", "borderColor"), "outline"), borderWidth: 2 }]}>
              <Ionicons name="star" size={27} color={presentation.color(vision.color(increasedContrast ? "#805500" : "#f1c40f", "iconColor"), "saved")} />
            </View>

            <Text key={`picker-text-4-${fontSize}-${systemFontScale}`}
              maxFontSizeMultiplier={2.5}
              style={[
                styles.accessibilityControlLabel,
                { fontSize: 13 * fontSize },
                accessibleText,
              ]}
            >
              Saved
            </Text>
          </TouchableOpacity>
        </View>
      )}

      {!accessibilityControls && (
        <View style={[styles.inputWrapper, {
          flexDirection: stackedSearchActions ? "column" : "row",
          alignItems: stackedSearchActions ? "stretch" : "center",
        }]}>
          {isListening ? (
            <TouchableOpacity
              style={[
                styles.listeningActiveContainer,
                { height: textBoxHeight, flex: 1 },
              ]}
              onPress={() => {
                ExpoSpeechRecognitionModule?.stop?.();
                setIsListening(false);
              }}
              accessibilityRole="button"
              accessibilityHint="Stops voice search."
            >
              <Ionicons
                name="mic"
                size={24 * fontSize}
                color={presentation.color(vision.color("#1d5962", "iconColor"), "accent")}
              />

              <Text key={`picker-text-5-${fontSize}-${systemFontScale}`}
                maxFontSizeMultiplier={2.5}
                style={[
                  styles.listeningActiveText,
                  {
                    fontSize: 16 * fontSize,
                    lineHeight: 20 * fontSize,
                  },
                  accessibleAccentText,
                ]}
              >
                Listening...
              </Text>
            </TouchableOpacity>
          ) : (
            <>
              <TextInput
                ref={searchInputRef}
                key={`picker-input-${fontSize}-${systemFontScale}`}
                maxFontSizeMultiplier={2.5}
                multiline={false}
                numberOfLines={1}
                style={[
                  styles.input,
                  {
                    height: textBoxHeight,
                    fontSize: 16 * fontSize,
                    lineHeight: Math.ceil(24 * fontSize),
                    paddingVertical: 12,
                    textAlignVertical: "center",
                  },
                  { flex: stackedSearchActions ? 0 : 1, minWidth: 0 },
                  hasSelectedDestination && {
                    backgroundColor: presentation.color(vision.color("#f9f9f9", "backgroundColor"), "inputSelected"),
                    color: presentation.color(vision.color("#333", "color"), "text"),
                  },
                  accessibleText,
                  accessibleBorder,
                ]}
                value={query}
                editable={!hasSelectedDestination}
                onChangeText={(text) => {
                  resetRoomFocus();
                  setRoomPreview(null);
                  setRoomLimit(ROOM_RESULT_PAGE_SIZE);
                  if (voiceStatus === ROOM_VOICE_HINT) setVoiceStatus("");
                  setQuery(text);
                  // Editing an unselected query must not cancel navigation.
                  if (hasSelectedDestination) onCancel();
                  setShowSavedOnly(false);
                  setIsOpen(
                    text.trim() === ""
                      ? recentDestinations.length > 0
                      : true
                  );
                }}
                onFocus={() => {
                  if (!accessibilityControls && blurTimeoutRef.current) {
                    clearTimeout(blurTimeoutRef.current);
                    blurTimeoutRef.current = null;
                  }
                  setIsInputFocused(true);
                  if (!hasSelectedDestination) {
                    setIsOpen(
                      (open) => (!accessibilityControls && open) || query.trim() !== "" ||
                        recentDestinations.length > 0 ||
                        showSavedOnly
                    );
                  }
                }}
                onBlur={() => {
                  blurTimeoutRef.current = setTimeout(() => {
                    setIsOpen(false);
                    setIsInputFocused(false);
                  }, 150);
                }}
                onSubmitEditing={() => setIsOpen(false)}
                accessibilityLabel={placeholder}
                placeholderTextColor={theme.dark ? presentation.colors.secondary : "#4B5563"}
                selectionColor={theme.dark ? presentation.colors.accent : undefined}
                keyboardAppearance={theme.dark ? "dark" : undefined}
                placeholder={stackedSearchActions ? "Search destinations" : placeholder}
              />

              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end",
                flexShrink: 0, marginTop: stackedSearchActions ? 4 : 0 }}>
                <TouchableOpacity
                  style={styles.actionIconButton}
                  onPress={() => {
                    if (blurTimeoutRef.current) {
                      clearTimeout(blurTimeoutRef.current);
                    }

                    resetRoomSearch();
                    const nextSavedState = !showSavedOnly;
                    setShowSavedOnly(nextSavedState);
                    setIsInputFocused(true);
                    setIsOpen(true);
                  }}
                  hitSlop={{
                    top: 10,
                    bottom: 10,
                    left: 6,
                    right: 6,
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Saved Locations"
                  accessibilityState={{ selected: showSavedOnly }}
                >
                  <Ionicons
                    name={
                      showSavedOnly ? "star" : "star-outline"
                    }
                    size={20}
                    color={presentation.color(vision.color(showSavedOnly ? "#f1c40f" : "#666", "iconColor"), showSavedOnly ? "saved" : "icon")}
                  />
                </TouchableOpacity>

                {/* Voice search */}
                <TouchableOpacity
                  style={[
                    styles.actionIconButton,
                    hasSelectedDestination && (theme.dark
                      ? { backgroundColor: presentation.tokens.raised, borderColor: presentation.tokens.outline, borderWidth: 1, borderStyle: "dashed" as const }
                      : vision.monochrome
                      ? { backgroundColor: vision.palette.disabledSurface, borderColor: vision.palette.outline, borderWidth: 1, borderStyle: "dashed" as const }
                      : { opacity: 0.4 }),
                  ]}
                  disabled={hasSelectedDestination}
                  onPress={() => void handleVoiceSearch()}
                  hitSlop={{
                    top: 10,
                    bottom: 10,
                    left: 6,
                    right: 6,
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Voice Search"
                  accessibilityState={{ disabled: hasSelectedDestination }}
                  accessibilityHint={vision.monochrome && hasSelectedDestination ? "Unavailable while a destination is selected. Clear the destination to use voice search." : undefined}
                >
                  <Ionicons
                    name="mic-outline"
                    size={20}
                    color={presentation.color(vision.color("#666", "iconColor"), "icon")}
                  />
                </TouchableOpacity>

                {/* Clear input */}
                {(hasSelectedDestination || query !== "") && (
                  <TouchableOpacity
                    style={styles.actionIconButton}
                    accessibilityRole="button"
                    accessibilityLabel="Clear destination"
                    onPress={() => {
                      if (!hasSelectedDestination) {
                        clearRoomPreview();
                        if (blurTimeoutRef.current) {
                          clearTimeout(blurTimeoutRef.current);
                          blurTimeoutRef.current = null;
                        }
                        setQuery("");
                        setShowSavedOnly(false);
                        setIsOpen(true);
                        setIsInputFocused(true);
                        // Preserve the keyboard if already editing; otherwise
                        // return to the native input without a dismiss/refocus cycle.
                        if (!searchInputRef.current?.isFocused()) searchInputRef.current?.focus();
                        return;
                      }
                      // A selected destination keeps its existing cancel behavior.
                      resetRoomSearch();
                      setQuery("");
                      setIsOpen(false);
                      setShowSavedOnly(false);
                      onCancel();
                      Keyboard.dismiss();
                    }}
                    hitSlop={{
                      top: 10,
                      bottom: 10,
                      left: 6,
                      right: 6,
                    }}
                  >
                    <Text key={`picker-text-6-${fontSize}-${systemFontScale}`}
                      maxFontSizeMultiplier={2.5}
                      style={[
                        styles.cancelButtonText,
                        { fontSize: 18 * fontSize },
                        accessibleText,
                      ]}
                    >
                      ✕
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
            </>
          )}
        </View>
      )}

      {hasRooms && !value && (accessibilityControls || hasSelectedDestination) && (
        <TouchableOpacity accessibilityRole="button"
          accessibilityState={{ expanded: auxiliaryVisible }}
          onPress={() => {
            if (auxiliaryVisible) {
              resetRoomSearch();
              setIsOpen(false);
              Keyboard.dismiss();
            } else {
              resetRoomFocus();
              setRoomPreview(null);
              setShowSavedOnly(false);
              setIsOpen(true);
              setAuxiliarySearch(true);
            }
          }}
          style={[styles.buildingSelectorButton, accessibleBorder, { backgroundColor: roomSurface }]}>
          <Text style={[styles.buildingSelectorText, roomText]}>{auxiliaryVisible ? "Close search" : auxiliaryLabel}</Text>
        </TouchableOpacity>
      )}

      {auxiliaryVisible && (
        <TextInput
          ref={auxiliaryInputRef}
          accessibilityLabel={auxiliaryLabel}
          placeholder={auxiliaryLabel}
          autoFocus
          value={auxiliaryQuery}
          editable={!roomPreview}
          onChangeText={updateAuxiliarySearch}
          returnKeyType="search"
          onSubmitEditing={() => Keyboard.dismiss()}
          placeholderTextColor={theme.dark ? presentation.colors.secondary : "#4B5563"}
          style={[styles.input, styles.auxiliaryInput, accessibleBorder, roomText,
            { height: textBoxHeight, backgroundColor: roomSurface, borderWidth: increasedContrast ? 2 : 1 },
            roomPreview && { display: "none" }]}
        />
      )}

      {roomPreview && (
        <ScrollView style={[...roomPanel, { maxHeight: Math.min(340, windowHeight * .4) }]}
          contentContainerStyle={styles.roomPreview} keyboardShouldPersistTaps="handled">
          <View ref={roomFocusTarget} accessible accessibilityRole="header"
            accessibilityLabel={`${roomTitle(roomPreview)}, ${roomLocation(roomPreview)}`}
            onLayout={() => onRoomLayout("details")}>
            <Text style={[roomText, styles.roomTitle]}>{roomTitle(roomPreview)}</Text>
            <Text style={roomText}>{roomLocation(roomPreview)}</Text>
          </View>
          {roomPreview.meaningfulName && <Text style={roomText}>{roomPreview.meaningfulName}</Text>}
          {!onPlanIndoor || roomPreview.mapping === "unmapped" ? (
            <Text style={roomText}>Indoor navigation is unavailable.</Text>
          ) : hasSelectedDestination ? (
            <Text style={roomText}>Finish or cancel your outdoor route before starting indoor guidance.</Text>
          ) : (
            <Text style={roomText}>Indoor guidance requires a manually selected starting location.</Text>
          )}
          <Text style={roomText}>{roomPreview.mapping === "unmapped" ? "Doorway not mapped." : "Doorway mapped."}</Text>
          <Text style={roomText}>{roomPreview.doorwayAccess === "restricted"
            ? "Mapped door access is restricted. Wheelchair access is unconfirmed."
            : roomPreview.doorwayAccess === "unknown"
            ? "Public and wheelchair access are unconfirmed."
            : "Wheelchair access is unconfirmed."}</Text>
          <View style={styles.roomActions}>
            {onPlanIndoor && !hasSelectedDestination && roomPreview.mapping !== "unmapped" && (
              <TouchableOpacity accessibilityRole="button"
                onPress={() => {
                  Keyboard.dismiss();
                  if (onPlanIndoor(roomPreview.destination)) saveRecentSearch({ kind: "room", buildingId: roomPreview.destination.buildingId,
                    roomId: roomPreview.destination.roomId });
                }}
                style={[styles.roomAction, accessibleBorder]}>
                <Text style={roomText}>Plan indoor route</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity accessibilityRole="button" accessibilityLabel="Back to results"
              onPress={returnToRoomResults} style={[styles.roomAction, accessibleBorder]}>
              <Text style={roomText}>Back to results</Text>
            </TouchableOpacity>
            <TouchableOpacity accessibilityRole="button" accessibilityLabel="Clear room selection"
              onPress={clearRoomPreview} style={[styles.roomAction, accessibleBorder]}>
              <Text style={roomText}>Clear room selection</Text>
            </TouchableOpacity>
          </View>
        </ScrollView>
      )}

      {!roomPreview && !auxiliaryVisible && isInputFocused && !hasSelectedDestination && (
        <TouchableOpacity
          style={[styles.buildingSelectorButton, increasedContrast && { borderColor: presentation.color(vision.color("#444", "borderColor"), "outline"), borderWidth: 2 }]}
          onPress={() => {
            Keyboard.dismiss();
            setIsOpen(false);
            onPickerTransition?.(false);
            setIsBuildingSelectorOpen(true);
          }}
          accessibilityRole="button"
          activeOpacity={0.75}
        >
          <Ionicons
            name="list-outline"
            size={18}
            color={presentation.color(vision.color("#1d5962", "iconColor"), "accent")}
          />

          <Text key={`picker-text-7-${fontSize}-${systemFontScale}`}
            maxFontSizeMultiplier={2.5}
            style={[
              styles.buildingSelectorText,
              { fontSize: 15 * fontSize },
              accessibleAccentText,
            ]}
          >
            {deviceBoldTextEnabled ? "Choose a\nbuilding" : "Choose a building"}
          </Text>
        </TouchableOpacity>
      )}

      {!roomPreview && isOpen && (auxiliaryVisible ? (!hasSelectedDestination || !!normalizeDestinationQuery(typedQuery)) : isInputFocused && !hasSelectedDestination) && (
        <ScrollView
          ref={resultsScroll}
          style={[styles.dropdown, styles.searchDropdown, accessibleBorder,
            auxiliaryVisible && { maxHeight: Math.min(340, windowHeight * .33), backgroundColor: roomSurface }]}
          nestedScrollEnabled
          keyboardShouldPersistTaps="always"
        >
          {showSavedOnly ? (
            <>
              <View style={styles.dropdownHeader}>
                <Text key={`picker-text-8-${fontSize}-${systemFontScale}`}
                  maxFontSizeMultiplier={2.5}
                  style={[
                    styles.dropdownHeaderText,
                    { fontSize: 12 * fontSize },
                    accessibleText,
                  ]}
                >
                  Saved Locations
                </Text>
              </View>

              {savedCount > 0 ? (
                <>{savedBuildings.map((building) => renderBuildingRow(building, value === building.id))}
                  {savedRooms.map((room) => renderSavedRoom(room, false))}</>
              ) : (
                <View style={styles.emptyState}>
                  <Text key={`picker-text-9-${fontSize}-${systemFontScale}`}
                    maxFontSizeMultiplier={2.5}
                    style={[
                      styles.emptyStateText,
                      { fontSize: 14 * fontSize },
                      accessibleText,
                    ]}
                  >
                    No saved locations yet.
                  </Text>
                </View>
              )}
            </>
          ) : isQueryEmpty ? (
            recentDestinations.length > 0 && (
              <View>
                <View style={styles.dropdownHeader}>
                  <Text key={`picker-text-10-${fontSize}-${systemFontScale}`}
                    maxFontSizeMultiplier={2.5}
                    style={[
                      styles.dropdownHeaderText,
                      { fontSize: 12 * fontSize },
                    accessibleText,
                    ]}
                  >
                    {deviceBoldTextEnabled ? "Recent\nSearches" : "Recent Searches"}
                  </Text>

                  <TouchableOpacity
                    style={styles.clearRecentButton}
                    accessibilityRole="button"
                    accessibilityLabel="Clear recent searches"
                    onPress={() =>
                      void clearRecentSearches()
                    }
                  >
                    <Text key={`picker-text-11-${fontSize}-${systemFontScale}`}
                      maxFontSizeMultiplier={2.5}
                      style={[
                        styles.clearRecentText,
                        { fontSize: 12 * fontSize },
                        accessibleText,
                        theme.dark && { color: presentation.colors.danger },
                      ]}
                    >
                      Clear
                    </Text>
                  </TouchableOpacity>
                </View>

                {recentDestinations.map((entry) => entry.kind === "building"
                  ? renderBuildingRow(entry.building, value === entry.building.id)
                  : renderSavedRoom(entry.room, false))}
              </View>
            )
          ) : (
            <>
              {exactRoomQuery && renderRoomResults()}
              {matchingBuildings.map((building) => renderBuildingRow(building, value === building.id))}
              {!exactRoomQuery && renderRoomResults()}
              {hasRooms && matchingBuildings.length === 0 && roomResults.length === 0 && (
                <Text style={[styles.emptyStateText, styles.roomEmpty, roomText]}>
                  {auxiliaryVisible && hasSelectedDestination ? "No matching rooms. Try a room number or name." : "No matching destinations."}
                </Text>
              )}
            </>
          )}
        </ScrollView>
      )}

      {/* Building selection modal */}
      <Modal
        visible={isBuildingSelectorOpen}
        onDismiss={handleSelectorDismiss}
        animationType={
          reduceMotionEnabled ? "none" : "slide"
        }
        onRequestClose={() =>
          { setIsBuildingSelectorOpen(false); if (Platform.OS !== "ios") setChooserBuilding(null); }
        }
      >
        <View style={styles.selectorModal}>
          <View style={styles.selectorHeader}>
            <Text key={`picker-text-12-${fontSize}-${systemFontScale}`}
              maxFontSizeMultiplier={2.5}
              style={[
                styles.selectorTitle,
                { fontSize: 24 * fontSize },
                accessibleAccentText,
              ]}
            >
              {chooserBuilding ? chooserBuilding.name : showSavedOnly
                ? "Saved Locations"
                : "Choose a building"}
            </Text>

            <TouchableOpacity
              style={{ minWidth: 48, minHeight: 48, alignItems: "center", justifyContent: "center" }}
              accessibilityRole="button"
              accessibilityLabel="Close building selector"
              onPress={() => {
                setIsBuildingSelectorOpen(false);
                if (Platform.OS !== "ios") { setShowSavedOnly(false); setChooserBuilding(null); }
              }}
              hitSlop={{
                top: 10,
                bottom: 10,
                left: 10,
                right: 10,
              }}
            >
              <Text key={`picker-text-13-${fontSize}-${systemFontScale}`}
                maxFontSizeMultiplier={2.5}
                style={[styles.selectorClose, accessibleText]}
              >
                ✕
              </Text>
            </TouchableOpacity>
          </View>

          {/* Modal tabs */}
          {!chooserBuilding && <View style={styles.modalTabs} accessibilityRole="tablist">
            <TouchableOpacity
              style={[
                styles.modalTab,
                !showSavedOnly && styles.modalTabActive,
                increasedContrast && !showSavedOnly && { borderBottomWidth: 4, borderBottomColor: presentation.color(vision.color("#10434b", "borderBottomColor"), "accent") },
              ]}
              accessibilityRole="tab"
              accessibilityState={{ selected: !showSavedOnly }}
              onPress={() => setShowSavedOnly(false)}
            >
              <Text key={`picker-text-14-${fontSize}-${systemFontScale}`}
                maxFontSizeMultiplier={2.5}
                style={[
                  styles.modalTabText,
                  !showSavedOnly &&
                    styles.modalTabTextActive,
                  { fontSize: 15 * fontSize },
                  accessibleText,
                  theme.dark && !showSavedOnly && { color: presentation.colors.accent },
                ]}
              >
                {deviceBoldTextEnabled ? "All\nLocations" : "All Locations"}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[
                styles.modalTab,
                showSavedOnly && styles.modalTabActive,
                increasedContrast && showSavedOnly && { borderBottomWidth: 4, borderBottomColor: presentation.color(vision.color("#10434b", "borderBottomColor"), "accent") },
              ]}
              accessibilityRole="tab"
              accessibilityState={{ selected: showSavedOnly }}
              onPress={() => setShowSavedOnly(true)}
            >
              <Ionicons
                name="star"
                size={16}
                color={presentation.color(vision.color(showSavedOnly ? "#1d5962" : "#666", "iconColor"), showSavedOnly ? "accent" : "icon")}
                style={{ marginRight: 6 }}
              />

              <Text key={`picker-text-15-${fontSize}-${systemFontScale}`}
                maxFontSizeMultiplier={2.5}
                style={[
                  styles.modalTabText,
                  showSavedOnly &&
                    styles.modalTabTextActive,
                  { fontSize: 15 * fontSize },
                  accessibleText,
                  theme.dark && showSavedOnly && { color: presentation.colors.accent },
                ]}
              >
                Saved ({savedCount})
              </Text>
            </TouchableOpacity>
          </View>}

          {chooserBuilding ? <SectionList
            sections={roomsByBuilding.get(chooserBuilding.id) ?? []}
            keyExtractor={roomResultKey}
            contentContainerStyle={styles.selectorList}
            keyboardShouldPersistTaps="always"
            stickySectionHeadersEnabled={false}
            initialNumToRender={12}
            ListHeaderComponent={<>
              <TouchableOpacity style={[styles.buildingRow, styles.buildingRowMain]} accessibilityRole="button" onPress={() => setChooserBuilding(null)}>
                <Ionicons name="chevron-back" size={20} color={presentation.colors.accent} accessible={false} />
                <Text style={[styles.buildingRowText, accessibleAccentText]}>All buildings</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.buildingRow, styles.buildingRowMain]} accessibilityRole="button" onPress={() => selectBuilding(chooserBuilding)}>
                <Text style={[styles.buildingRowText, accessibleText]}>Select {chooserBuilding.name}</Text>
              </TouchableOpacity>
            </>}
            renderSectionHeader={({ section }) => <View style={[styles.floorHeading, { backgroundColor: roomSurface,
              borderBottomColor: accessibleBorder.borderColor }]}>
              <Text accessibilityRole="header" style={[styles.floorHeadingText, accessibleAccentText, { fontSize: 19 * fontSize }]}>{section.title}</Text>
            </View>}
            renderItem={({ item: room }) => <View style={styles.buildingRow}>
              <TouchableOpacity style={styles.buildingRowMain} accessibilityRole="button"
                accessibilityLabel={[roomTitle(room), room.meaningfulName, roomUnavailable(room) ? "No mapped route from an entrance" : ""].filter(Boolean).join(", ")}
                onPress={() => chooseRoomFromModal(room)}>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.buildingRowText, accessibleText]}>{roomTitle(room)}</Text>
                  {room.meaningfulName && <Text style={[roomText, { marginTop: 2 }]}>{room.meaningfulName}</Text>}
                  {roomUnavailable(room) && <Text style={[roomText, styles.unmappedLabel]}>No mapped route from an entrance</Text>}
                </View>
              </TouchableOpacity>
              {roomSaveButton(room)}
            </View>}
          /> : <ScrollView contentContainerStyle={styles.selectorList} keyboardShouldPersistTaps="always">
            {(showSavedOnly
              ? savedBuildings
              : buildings
            ).map((building) =>
              renderBuildingRow(
                building,
                value === building.id
              )
            )}

            {showSavedOnly && savedRooms.map((room) => renderSavedRoom(room, true))}
            {showSavedOnly &&
              savedCount === 0 && (
                <View style={styles.emptyState}>
                  <Text key={`picker-text-16-${fontSize}-${systemFontScale}`}
                    maxFontSizeMultiplier={2.5}
                    style={[
                      styles.emptyStateText,
                      { fontSize: 15 * fontSize },
                      accessibleText,
                    ]}
                  >
                    No saved locations found.
                  </Text>
                </View>
              )}
          </ScrollView>}
        </View>
      </Modal>
    </View>
  );
});

const baseStyles = StyleSheet.create({
  container: {
    zIndex: 10,
    position: "relative",
  },
  accessibilityContainer: {
    zIndex: 10,
    width: "100%",
  },
  accessibilityControls: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    width: "100%",
  },
  secondaryControl: {
    flex: 1.2,
    minWidth: 0,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 96,
    paddingVertical: 8,
  },
  secondaryControlCircle: {
    width: 68,
    height: 68,
    borderRadius: 34,
    backgroundColor: "#f1f3f4",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "#d9dddf",
  },
  accessibilityControlLabel: {
    width: "100%",
    maxWidth: "100%",
    textAlign: "center",
    color: "#333",
    fontWeight: "600",
    marginTop: 4,
  },
  voiceControl: {
    flex: 0.85,
    minWidth: 0,
    minHeight: 82,
    marginHorizontal: 4,
    paddingVertical: 8,
    paddingHorizontal: 4,
    borderRadius: 16,
    backgroundColor: "#D00000",
    alignItems: "center",
    justifyContent: "center",
    elevation: 4,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.22,
    shadowRadius: 4,
  },
  voiceControlListening: {
    backgroundColor: "#801f29",
  },
  voiceControlLabel: {
    width: "100%",
    maxWidth: "100%",
    textAlign: "center",
    color: "#fff",
    fontWeight: "700",
    marginTop: 1,
  },
  auxiliaryInput: { marginTop: 8, minHeight: 48, paddingVertical: 8 },
  roomPreview: { padding: 12, gap: 8 },
  roomTitle: { fontWeight: "700" },
  roomRow: { minHeight: 48, paddingHorizontal: 12, paddingVertical: 10, borderBottomWidth: 1, gap: 2 },
  roomActions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  roomAction: { minHeight: 48, paddingHorizontal: 12, paddingVertical: 10, borderWidth: 1,
    borderRadius: 8, justifyContent: "center", maxWidth: "100%" },
  roomEmpty: { padding: 12 },
  inputWrapper: {
    position: "relative",
    justifyContent: "center",
  },
  input: {
    height: 48,
    borderColor: "#ccc",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    backgroundColor: "#fff",
    fontSize: 16,
  },
  actionIconButton: {
    minWidth: 44,
    minHeight: 48,
    paddingHorizontal: 6,
    paddingVertical: 8,
    justifyContent: "center",
    alignItems: "center",
  },
  cancelButtonText: {
    fontSize: 18,
    fontWeight: "bold",
    color: "#666",
  },
  dropdown: {
    backgroundColor: "#fff",
    borderColor: "#ccc",
    borderWidth: 1,
    borderRadius: 8,
    marginTop: 12,
    marginBottom: 8,
  },
  searchDropdown: {
    maxHeight: 340,
  },
  dropdownHeader: {
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: 8,
    rowGap: 4,
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: "#f7f7f7",
    borderBottomWidth: 1,
    borderBottomColor: "#eee",
  },
  dropdownHeaderText: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
    fontSize: 12,
    fontWeight: "bold",
    color: "#666",
    textTransform: "uppercase",
  },
  listeningActiveContainer: {
    height: 48,
    flexDirection: "row",
    borderColor: "#1d5962",
    borderWidth: 2,
    borderRadius: 8,
    backgroundColor: "#e8f4f5",
    justifyContent: "center",
    alignItems: "center",
  },
  listeningActiveText: {
    fontSize: 16,
    fontWeight: "600",
    color: "#1d5962",
    marginLeft: 8,
  },
  buildingSelectorButton: {
    minHeight: 48,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginTop: 8,
    borderWidth: 1,
    borderColor: "#b8d1d4",
    borderRadius: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: "#f4fafb",
  },
  buildingSelectorText: {
    // Shrink only when needed, reserving the icon, gap and button padding.
    // Without flexGrow, short labels and the icon remain centered together.
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
    textAlign: "center",
    color: "#1d5962",
    fontSize: 15,
    fontWeight: "600",
  },
  clearRecentButton: {
    minHeight: 48,
    minWidth: 48,
    maxWidth: "100%",
    flexShrink: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  clearRecentText: {
    maxWidth: "100%",
    textAlign: "center",
    fontSize: 12,
    color: "#d9534f",
    fontWeight: "600",
  },
  buildingRow: {
    flexDirection: "row",
    alignItems: "center",
    borderBottomWidth: 1,
    borderBottomColor: "#eee",
    minHeight: 48,
    paddingHorizontal: 12,
  },
  buildingRowSelected: {
    backgroundColor: "#e8f4f5",
  },
  buildingRowMain: {
    flex: 1,
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 12,
  },
  buildingRowText: {
    fontSize: 16,
    color: "#333",
    flex: 1,
  },
  buildingRowTextSelected: {
    color: "#1d5962",
    fontWeight: "700",
  },
  floorHeading: { marginTop: 12, paddingHorizontal: 12, paddingVertical: 12, borderBottomWidth: 2 },
  floorHeadingText: { fontWeight: "700" },
  unmappedLabel: { marginTop: 4, fontStyle: "italic" },
  starIconButton: {
    minWidth: 48,
    minHeight: 48,
    padding: 8,
    justifyContent: "center",
    alignItems: "center",
  },
  emptyState: {
    padding: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyStateText: {
    maxWidth: "100%",
    textAlign: "center",
    color: "#595959",
    fontStyle: "italic",
  },
  selectorModal: {
    flex: 1,
    backgroundColor: "#fff",
    paddingTop: 56,
  },
  selectorHeader: {
    paddingHorizontal: 20,
    paddingBottom: 16,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderBottomWidth: 1,
    borderBottomColor: "#e5e5e5",
  },
  selectorTitle: {
    flex: 1,
    flexShrink: 1,
    fontSize: 24,
    fontWeight: "700",
    color: "#1d5962",
    paddingRight: 12,
  },
  selectorClose: {
    fontSize: 22,
    fontWeight: "700",
    color: "#666",
  },
  modalTabs: {
    flexDirection: "row",
    // Stretch both tabs to the taller label so their bottom borders align.
    alignItems: "stretch",
    borderBottomWidth: 1,
    borderBottomColor: "#e5e5e5",
    backgroundColor: "#f9f9f9",
  },
  modalTab: {
    flex: 1,
    minWidth: 0,
    minHeight: 48,
    paddingHorizontal: 8,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    flexWrap: "wrap",
  },
  modalTabActive: {
    borderBottomWidth: 2,
    borderBottomColor: "#1d5962",
    backgroundColor: "#fff",
  },
  modalTabText: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
    textAlign: "center",
    color: "#666",
    fontWeight: "600",
  },
  modalTabTextActive: {
    color: "#1d5962",
    fontWeight: "700",
  },
  selectorList: {
    padding: 16,
  },
});
