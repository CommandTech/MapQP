import { useEffect, useState } from "react";
import { useIsFocused } from "expo-router";
import * as Location from "expo-location";
import * as SecureStore from "expo-secure-store";
import * as Notifications from "expo-notifications";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";
import { fieldGpsWatch } from "../indoor/automation-session";

const LAST_LOCATION_STORAGE_KEY = "wpi_map_last_location";

let ExpoSpeechRecognitionModule: { requestPermissionsAsync?: () => Promise<unknown> } | null = null;
try {
  const speechModule = require("expo-speech-recognition");
  ExpoSpeechRecognitionModule = speechModule.ExpoSpeechRecognitionModule;
} catch {
  console.warn("expo-speech-recognition is not available in this environment.");
}

// Warm-up options are unchanged: the watch only refreshes the cached last location for faster navigation startup.
export const WARMUP_WATCH = { accuracy: Location.Accuracy.Balanced, timeInterval: 250, distanceInterval: 1,
  mayShowUserSettingsDialog: true } as const;

// Permissions are requested once when the screen mounts, as before. The warm-up location watch runs only while the
// screen is focused: navigation screens opened on top (outdoor navigation, indoor guidance) run their own watches,
// so the warm-up stops instead of overlapping them, and it resumes when the screen is focused again.
export function useLocationWarmup(requestNotifications = false): void {
  const focused = useIsFocused();
  const [locationGranted, setLocationGranted] = useState(false);

  useEffect(() => {
    let isMounted = true;

    const startLocationWarmup = async () => {
      try {
        const permissions = await Location.requestForegroundPermissionsAsync();
        if (permissions.status === "granted" && isMounted) setLocationGranted(true);
      } finally {
        if (ExpoSpeechRecognitionModule?.requestPermissionsAsync) {
          try {
            await ExpoSpeechRecognitionModule.requestPermissionsAsync();
          } catch (error) {
            console.warn("Unable to request microphone permission during startup:", error);
          }
        }
        if (requestNotifications && Platform.OS !== "web") {
          try {
            if (Platform.OS === "android") await Notifications.setNotificationChannelAsync("navigation-directions-silent-v2", {
              name: "Navigation directions", importance: Notifications.AndroidImportance.LOW,
              sound: null, enableVibrate: false, vibrationPattern: [],
              lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
            });
            const permission = await Notifications.getPermissionsAsync();
            const key = "mapqp-notification-permission-prompted-v1";
            if (!permission.granted && permission.canAskAgain && !await AsyncStorage.getItem(key)) {
              await AsyncStorage.setItem(key, "true");
              await Notifications.requestPermissionsAsync();
            }
          } catch (error) {
            console.warn("Unable to request notification permission during startup:", error);
          }
        }
      }
    };

    startLocationWarmup().catch((error) => {
      if (isMounted) console.warn("Unable to warm up location before navigation:", error);
    });

    return () => {
      isMounted = false;
    };
  }, [requestNotifications]);

  useEffect(() => {
    if (!focused || !locationGranted) return;
    let active = true;
    let subscription: Location.LocationSubscription | null = null;
    const log = fieldGpsWatch("landing-warm-up");
    log?.("subscribing", { request: WARMUP_WATCH });
    Location.watchPositionAsync(WARMUP_WATCH, (location) => {
      if (!active) return;
      SecureStore.setItemAsync(
        LAST_LOCATION_STORAGE_KEY,
        JSON.stringify({
          latitude: location.coords.latitude,
          longitude: location.coords.longitude,
        }),
      ).catch((error) => console.error("Failed to save warmup location", error));
    }).then((created) => {
      // Focus may have been lost while the native watch was being created.
      if (!active) { created.remove(); return; }
      subscription = created;
      log?.("watching");
    }).catch((error) => {
      if (!active) return;
      log?.("watch-error");
      console.warn("Unable to warm up location before navigation:", error);
    });
    return () => {
      active = false;
      subscription?.remove();
      log?.("stopped", { reason: "screen not focused or unmounted" });
    };
  }, [focused, locationGranted]);
}
