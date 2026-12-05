import type { ReactNode } from "react";
import { ScrollView, StyleSheet, Text, useWindowDimensions, type TextStyle } from "react-native";

export type DiagnosticButton = (label: string, onPress: () => void, options?: { disabled?: boolean }) => ReactNode;
type TraceControls = {
  traceInfo: { count: number; recording: boolean; limited: boolean };
  start: () => void; stop: () => void; discard: () => void; share: () => Promise<void>;
};

export function IndoorDiagnosticScroll({ outline, children, compact = false }: { outline: string; children: ReactNode; compact?: boolean }) {
  const { height, fontScale } = useWindowDimensions();
  return <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled" style={[
    styles.scroll, { borderColor: outline, maxHeight: height * (compact ? (fontScale > 1.35 ? .15 : .20) : (fontScale > 1.35 ? .25 : .35)) },
  ]} contentContainerStyle={styles.content}>{children}</ScrollView>;
}

export function IndoorTraceControls({ trace, canStart, button, text }: {
  trace: TraceControls; canStart: boolean; button: DiagnosticButton; text: TextStyle;
}) {
  const { count, recording } = trace.traceInfo;
  return <>
    <Text style={text}>Trace events: {count}. Traces stay in memory unless you share them.</Text>
    {recording ? button("Stop recording", trace.stop) :
      button("Start recording", trace.start, { disabled: !canStart || count > 0 })}
    {button("Discard trace", trace.discard, { disabled: !recording && count === 0 })}
    {button("Share trace", () => { void trace.share(); }, { disabled: recording || count === 0 })}
  </>;
}

const styles = StyleSheet.create({
  scroll: { borderWidth: 1, borderRadius: 10, padding: 8 },
  content: { gap: 8 },
});
