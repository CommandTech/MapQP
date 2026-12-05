import * as Speech from "expo-speech";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, AppState } from "react-native";
import { useSettings } from "../context/settings-context";
import { NavigationSpeech, type PoliteAnnouncement } from "../utils/navigation-speech";
import { recordAutomation } from "../indoor/automation-session";

type Cue = { key: string; text: string; arrival?: boolean };

export function useIndoorGuidanceSpeech(cue: Cue | undefined, muted: boolean, repeat: boolean, announceWithReader = false,
  alreadyAnnounced?: string) {
  const settings = useSettings();
  const reader = settings.deviceAccessibility.screenReaderEnabled;
  const known = settings.deviceAccessibility.detectionStatus.screenReaderEnabled === "available";
  const [focused, setFocused] = useState(false);
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const [announcement, setAnnouncement] = useState<PoliteAnnouncement>({ text: "", revision: 0 });
  const speech = useMemo(() => new NavigationSpeech(Speech, (text) => {
    setAnnouncement((previous) => ({ text, revision: previous.revision + 1 }));
  }, event => recordAutomation("speech-lifecycle", { source: "indoor", ...event })), []);
  const lastSpoken = useRef<string | undefined>(undefined);
  const latest = useRef(cue);
  latest.current = cue;

  useFocusEffect(useCallback(() => {
    setFocused(true);
    setForeground(AppState.currentState === "active");
    const appState = AppState.addEventListener("change", (state) => {
      if (state !== "active") {
        speech.setMode(null);
        speech.setEnabled(false);
      }
      setForeground(state === "active");
    });
    const readerState = AccessibilityInfo.addEventListener("screenReaderChanged", (enabled) => {
      speech.setMode(enabled ? "screen-reader" : "tts");
    });
    return () => {
      setFocused(false);
      speech.setEnabled(false);
      appState.remove();
      readerState.remove();
    };
  }, [speech]));

  useEffect(() => {
    speech.setVoiceSettings(settings.guidanceRate, settings.guidanceVolume, settings.guidanceVoice, settings.manageSpeechAudio);
    speech.setMuted(muted);
    speech.setMode(foreground && known ? reader ? "screen-reader" : "tts" : null);
    speech.setEnabled(focused && foreground && !!cue);
  }, [cue, focused, foreground, known, muted, reader, settings.guidanceRate, settings.guidanceVoice,
    settings.guidanceVolume, settings.manageSpeechAudio, speech]);

  useEffect(() => {
    if (!cue || !focused || !foreground || !known || (reader && !announceWithReader) || muted ||
        lastSpoken.current === cue.key || alreadyAnnounced === cue.key) return;
    if (cue.arrival && !settings.arrivalSpeech) return;
    if (speech.request(cue.text, cue.arrival ? "arrival" : "urgent", () => latest.current?.key === cue.key)) {
      lastSpoken.current = cue.key;
      recordAutomation("speech", { key: cue.key, kind: cue.arrival ? "arrival" : "current", text: cue.text });
    }
  }, [cue, focused, foreground, known, muted, reader, announceWithReader, alreadyAnnounced, settings.arrivalSpeech, speech]);

  useEffect(() => {
    if (!focused || !foreground || !repeat || reader || !known || muted || !settings.repeatGuidanceEnabled) return;
    // An optional reminder repeats the current manual instruction. It never touches progress.
    const timer = setInterval(() => {
      const current = latest.current;
      if (current && !current.arrival) speech.request(current.text, "optional", () => latest.current?.key === current.key);
    }, settings.repeatGuidanceSeconds * 1000);
    return () => clearInterval(timer);
  }, [focused, foreground, repeat, reader, known, muted, settings.repeatGuidanceEnabled, settings.repeatGuidanceSeconds, speech]);

  return { speech, announcement, focused, foreground, reader: known && reader,
    repeatInstruction: () => {
      if (cue && speech.request(cue.text, "maneuver", () => latest.current?.key === cue.key)) {
        recordAutomation("speech", { key: cue.key, kind: "manual-repeat", text: cue.text });
      }
    } };
}
