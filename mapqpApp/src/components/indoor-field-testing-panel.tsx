import Constants from "expo-constants";
import * as Device from "expo-device";
import { File, Paths } from "expo-file-system";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Platform, Pressable, Share, Text, TextInput, View, type TextStyle } from "react-native";
import { automationTrace, FIELD_ANNOTATION_LIMIT, FIELD_EVENT_LIMIT, type FieldScenario } from "../indoor/automation-session";
import { IndoorDiagnosticScroll, type DiagnosticButton } from "./indoor-diagnostics";
import type { BuildingPackage } from "../indoor/building-types";
import { checkpointCard, describeCheckpoint, nextCheckpointDistance } from "../indoor/field-checkpoints";

export default function IndoorFieldTestingPanel({ scenarios, text, border, button, packages = [] }: {
  scenarios: FieldScenario[]; text: TextStyle; border: string; button: DiagnosticButton; packages?: BuildingPackage[];
}) {
  const info = useSyncExternalStore(automationTrace.subscribe, automationTrace.get, automationTrace.get);
  const [elapsed, setElapsed] = useState(0);
  const [options, setOptions] = useState(false);
  const [note, setNote] = useState("");
  const [shareStatus, setShareStatus] = useState("");
  const [sharing, setSharing] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [card, setCard] = useState(false);
  useEffect(() => {
    const update = () => setElapsed(Math.floor(automationTrace.elapsed() / 1000));
    update();
    if (!info.recording) return;
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [info.recording, info.count === 0]);
  const { setup, count, recording, limited, next } = info;
  const checkpoint = setup.scenario?.checkpoints[next];
  const checkpointMeters = card ? nextCheckpointDistance(setup.scenario, info.marks, next, packages) : undefined;
  const annotationsFull = info.annotations >= FIELD_ANNOTATION_LIMIT;
  const annotate = (kind: "checkpoint" | "skip" | "unexpected" | "manual", index?: number) => {
    automationTrace.annotate(kind, note, index);
    setNote("");
  };
  const share = async () => {
    if (sharing || recording || !count) return;
    setSharing(true);
    setShareStatus("");
    const filename = automationTrace.filename();
    const payload = JSON.stringify(automationTrace.payload());
    let file: File | undefined;
    try {
      if (Platform.OS === "ios") {
        file = new File(Paths.cache, filename);
        file.write(payload);
        await Share.share({ url: file.uri, title: filename });
      } else await Share.share({ title: filename, message: payload });
    } catch {
      setShareStatus("Could not share the trace. It is still available here.");
    } finally {
      try { if (file?.exists) file.delete(); } catch { /* The OS can clear its cache. */ }
      setSharing(false);
    }
  };

  return <View style={{ gap: 4 }}>
    <Text style={text}>{setup.scenario?.label ?? "Choose a field test"}
      {"\n"}{recording ? "Recording" : limited ? "Trace limit reached" : count ? "Recording stopped" : "Ready"}
      {count > 0 ? ` · ${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")} · ${FIELD_EVENT_LIMIT - count} events left` : ""}</Text>
    {recording && checkpoint && <Pressable accessibilityRole="button"
      accessibilityLabel={`Mark next checkpoint, ${describeCheckpoint(checkpoint, packages)}`}
      accessibilityHint="Adds a timestamp to the recording only."
      disabled={annotationsFull} accessibilityState={{ disabled: annotationsFull }}
      onPress={() => annotate("checkpoint")} style={{ minHeight: 56, borderWidth: 1, borderColor: border,
        justifyContent: "center", borderRadius: 10, padding: 8 }}>
      <Text style={[text, { fontWeight: "700" }]}>Mark next checkpoint</Text>
      <Text style={text}>{describeCheckpoint(checkpoint, packages)}</Text>
    </Pressable>}
    {recording && !checkpoint && <Text style={text}>All planned checkpoints marked or skipped.</Text>}
    {setup.scenario && button(card ? "Hide test card" : "Show test card", () => setCard(!card))}
    {card && setup.scenario && <View accessibilityLabel="Field test card" style={{ gap: 2 }}>
      {!!setup.scenario.lookFor && <Text style={text}>{setup.scenario.lookFor}</Text>}
      {checkpointCard(setup.scenario, info.marks, next).map(({ checkpoint: item, state }, index) =>
        <Text key={item.id} style={[text, state === "next" && { fontWeight: "700" }]}>
          {`${index + 1}. ${state === "done" ? "Done" : state === "skipped" ? "Skipped" : state === "next" ? "Next" : "Pending"}: ${describeCheckpoint(item, packages)}`}
        </Text>)}
      {checkpointMeters !== undefined && <Text style={text}>About {Math.round(checkpointMeters)} m in a straight line from the last marked checkpoint.</Text>}
      <Text style={text}>Marks only timestamp the recording. They never move the estimate or advance directions.</Text>
    </View>}
    {recording ? button("Stop recording", automationTrace.stop) :
      !count && button("Start recording", () => {
        automationTrace.configure({ device: { platform: Platform.OS, version: String(Platform.Version),
          model: Device.modelName ?? undefined, expo: Constants.expoVersion ?? undefined } });
        automationTrace.start();
        setOptions(false);
      }, { disabled: !setup.scenario })}
    {button(options ? "Hide field test options" : count ? "Show field test actions" : "Choose scenario and recording details",
      () => setOptions(!options))}
    {options && <IndoorDiagnosticScroll outline={border} compact>
      {!count && <>
        {scenarios.map(scenario => <View key={scenario.id}>
          {button(`${setup.scenario?.id === scenario.id ? "Selected. " : ""}${scenario.label}`,
            () => automationTrace.configure({ scenario }))}
        </View>)}
        {setup.scenario && <Text style={text}>{setup.scenario.checkpoints.map(item => item.label).join(" → ")}</Text>}
        {button(setup.category === "VAL" ? "Validation. Change to calibration" : "Calibration. Change to validation",
          () => automationTrace.configure({ category: setup.category === "VAL" ? "CAL" : "VAL" }))}
        {button(`Carrying position: ${setup.carry}. Change carrying position`, () => {
          automationTrace.configure({ carry: setup.carry === "held" ? "pocket" : setup.carry === "pocket" ? "other" : "held" });
        })}
        {button(`Run ${setup.run}. Use next run number`, () => automationTrace.configure({ run: setup.run + 1 }))}
      </>}
      {recording && <>
        <TextInput value={note} onChangeText={setNote} maxLength={240} accessibilityLabel="Optional field note"
          style={[text, { minHeight: 48, borderWidth: 1, borderColor: border, padding: 8 }]} />
        {button("Mark unexpected behavior", () => annotate("unexpected"), { disabled: annotationsFull })}
        {button("Mark manual intervention", () => annotate("manual"), { disabled: annotationsFull })}
        {checkpoint && button(`Skip checkpoint, ${checkpoint.label}`, () => annotate("skip"), { disabled: annotationsFull })}
        {setup.scenario?.checkpoints.map((item, index) => <View key={item.id}>
          {button(`Mark checkpoint, ${item.label}`, () => annotate("checkpoint", index), { disabled: annotationsFull })}
        </View>)}
      </>}
    </IndoorDiagnosticScroll>}
    {annotationsFull && <Text style={text}>Checkpoint limit reached.</Text>}
    {!recording && count > 0 && <>
      <Text style={text}>{automationTrace.filename()}</Text>
      {button("Share trace", () => { void share(); }, { disabled: sharing })}
      {!!shareStatus && <Text accessibilityRole="alert" style={text}>{shareStatus}</Text>}
      {button(confirmDiscard ? "Confirm discard trace" : "Discard trace", () => {
        if (confirmDiscard) automationTrace.discard();
        setConfirmDiscard(!confirmDiscard);
        setShareStatus("");
      }, { disabled: sharing })}
    </>}
  </View>;
}
