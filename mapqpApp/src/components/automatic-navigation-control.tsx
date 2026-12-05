import { useState, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, Share, StyleSheet, Switch, Text, View, type TextStyle } from "react-native";
import { automationSession, automationTrace } from "../indoor/automation-session";
import { IndoorTraceControls, type DiagnosticButton } from "./indoor-diagnostics";
import { loadPrivateIndoorData } from "../indoor/private-data";

export default function AutomaticNavigationControl({ text, border, status, reason, button, extra }: {
  text: TextStyle; border: string; status: string; reason?: string; button?: DiagnosticButton;
  // Additional development diagnostics shown with the expanded automation diagnostics.
  extra?: ReactNode;
}) {
  const enabled = useSyncExternalStore(automationSession.subscribe, automationSession.get, () => false);
  const traceInfo = useSyncExternalStore(automationTrace.subscribe, automationTrace.get, automationTrace.get);
  const [expanded, setExpanded] = useState(() => automationTrace.get().recording);
  const privateData = expanded && typeof __DEV__ !== "undefined" && __DEV__ ? loadPrivateIndoorData() : undefined;
  const FieldPanel = privateData?.FieldPanel;
  const control: DiagnosticButton = button ?? ((label, onPress, options) =>
    <Pressable accessibilityRole="button" disabled={options?.disabled} onPress={onPress}
      accessibilityState={{ disabled: options?.disabled }} style={{ minHeight: 48, justifyContent: "center" }}>
      <Text style={[text, options?.disabled && { opacity: .55 }]}>{label}</Text>
    </Pressable>);
  return <View style={{ gap: 4, borderColor: border, borderTopWidth: StyleSheet.hairlineWidth }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 48 }}>
      <Text accessible={false} style={[text, { flex: 1 }]}>Experimental Automatic Navigation</Text>
      <Switch value={enabled} onValueChange={automationSession.set} accessibilityLabel="Experimental Automatic Navigation"
        accessibilityHint="Applies for this app session. Manual guidance remains available." />
    </View>
    {enabled && <Text style={text}>{status}</Text>}
    {control(expanded ? "Hide automation diagnostics" : "Show automation diagnostics", () => setExpanded(!expanded))}
    {expanded && <>
      {enabled && !!reason && <Text style={text}>{reason}</Text>}
      {traceInfo.limited && <Text style={text}>Trace limit reached. Recording stopped.</Text>}
      {extra}
      {FieldPanel && privateData?.fieldScenarios?.length ? <FieldPanel scenarios={privateData.fieldScenarios} packages={privateData.packages}
        button={control} text={text} border={border} /> : <IndoorTraceControls button={control} text={text} canStart trace={{ traceInfo, start: automationTrace.start,
        stop: automationTrace.stop, discard: automationTrace.discard, share: async () => {
          try { await Share.share({ title: "MapQP automatic journey trace", message: JSON.stringify(automationTrace.payload()) }); }
          catch { /* The share sheet can be dismissed. */ }
        } }} />}
    </>}
  </View>;
}
