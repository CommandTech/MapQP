import * as Speech from "expo-speech";
import type { SpeechOptions } from "expo-speech";
import { requireOptionalNativeModule } from "expo-modules-core";
import { Platform } from "react-native";

const focus = Platform.OS === "android"
  ? requireOptionalNativeModule<{ acquire(id: string): boolean; release(id: string): void }>("SpeechAudioFocus")
  : null;
let nextId = 0;
let owner: string | null = null;
let focusTimeout: ReturnType<typeof setTimeout> | null = null;

export const androidSpeechAudioAvailable = Platform.OS !== "android" || focus !== null;

function release(id: string | null) {
  if (!id || owner !== id) return;
  owner = null;
  if (focusTimeout !== null) clearTimeout(focusTimeout);
  focusTimeout = null;
  try { focus?.release(id); } catch (error) { console.warn("Unable to release speech audio focus", error); }
}

export function speakManaged(text: string, options: SpeechOptions, manageAudio = false) {
  const id = `speech-${++nextId}`;
  if (Platform.OS === "android") {
    if (manageAudio && focus) {
      try {
        if (focus.acquire(id)) {
          owner = id;
          if (focusTimeout !== null) clearTimeout(focusTimeout);
          // Native TTS may fail without a completion callback. Do not leave
          // another app's audio paused indefinitely in that case.
          focusTimeout = setTimeout(() => release(id), 60_000);
        }
      } catch (error) { console.warn("Unable to request speech audio focus", error); }
    } else {
      release(owner);
    }
  }
  const finish = (callback: (() => void) | undefined) => () => {
    release(id);
    callback?.();
  };
  try {
    Speech.speak(text, { ...options, onDone: finish(options.onDone), onStopped: finish(options.onStopped),
      onError: (error) => { release(id); options.onError?.(error); } });
  } catch (error) {
    release(id);
    throw error;
  }
}

export async function stopManagedSpeech() {
  const previous = owner;
  try { await Speech.stop(); } finally { release(previous); }
}

export const managedSpeechEngine = { speak: speakManaged, stop: stopManagedSpeech };
