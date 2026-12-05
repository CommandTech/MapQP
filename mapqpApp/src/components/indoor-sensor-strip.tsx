// DEVELOPMENT ONLY (loaded through the private data module, absent from production bundles): a compact, collapsible
// sensor status line for field tests. It reads state only; it never feeds any estimator.
import { useEffect, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View, type TextStyle } from "react-native";
import { activeGpsOwners, automationTrace } from "../indoor/automation-session";
import type { PositionState } from "../indoor/indoor-positioning";

export type SensorStripInput = {
  motion?: string;                    // positioning sensor state: idle, starting, active, unavailable, denied
  stepAgeMs?: number;
  position?: PositionState;
  stepSource?: { session: number; joined: boolean };
  floor?: { status: string; estimate?: string; sampleHz?: number };
  gps?: { status: string; received: number };
  positioningTrace?: { recording: boolean; count: number };
};

const age = (at: number | undefined, now: number) => at === undefined ? "none" : `${Math.max(0, Math.round((now - at) / 1000))} s ago`;

export default function IndoorSensorStrip({ input, text, border }: { input: SensorStripInput; text: TextStyle; border: string }) {
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => performance.now());
  const trace = useSyncExternalStore(automationTrace.subscribe, automationTrace.get, automationTrace.get);
  useEffect(() => {
    const timer = setInterval(() => setNow(performance.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const { position, floor, gps } = input;
  const motion = position?.motion;
  const motionSpan = motion?.length ? motion.at(-1)!.at - motion[0].at : 0;
  const motionHz = motion && motionSpan > 0 ? (motion.length - 1) * 1000 / motionSpan : undefined;
  const owners = activeGpsOwners();
  const recording = trace.recording || input.positioningTrace?.recording;
  const callbackAge = input.stepAgeMs === undefined ? age(position?.lastCallbackAt, now) : `${Math.round(input.stepAgeMs / 1000)} s ago`;
  const parts = [
    input.motion ? `Motion ${input.motion}` : undefined,
    `steps ${callbackAge}`,
    position ? `estimate ${position.status}${position.anchor ? `, ${position.uncertaintyMeters.toFixed(1)} m modeled` : ""}` : undefined,
    floor ? `pressure ${floor.status}${floor.estimate ? `, possible floor ${floor.estimate}` : ""}` : undefined,
    gps && gps.status !== "off" ? `indoor GPS ${gps.status}, ${gps.received}` : undefined,
    recording ? "recording" : trace.count || input.positioningTrace?.count ? "recording stopped" : undefined,
  ].filter(Boolean);
  const summary = parts.join(" · ");
  return <View style={{ borderWidth: 1, borderColor: border, borderRadius: 8, paddingHorizontal: 8 }}>
    <Pressable accessibilityRole="button" accessibilityLabel={`Sensor status. ${summary}`}
      accessibilityHint={expanded ? "Hides sensor details" : "Shows sensor details"} accessibilityState={{ expanded }}
      onPress={() => setExpanded(!expanded)} style={{ minHeight: 44, justifyContent: "center" }}>
      <Text style={text} numberOfLines={expanded ? undefined : 2}>{summary}</Text>
    </Pressable>
    {expanded && <View style={{ paddingBottom: 8 }}>
      <Text style={text}>
        {input.stepSource ? `Step session ${input.stepSource.session}, ${input.stepSource.joined ? "joined an existing counter" : "fresh counter"}.` : "No active step session."}
        {" "}Motion {motionHz === undefined ? "rate unavailable" : `${motionHz.toFixed(1)} Hz`}.
        {" "}Pressure {floor?.sampleHz === undefined ? "rate unavailable" : `${floor.sampleHz.toFixed(1)} Hz`}.
        {" "}GPS watch {owners.length ? owners.map(owner => owner.replace(/-/g, " ")).join(", ") : "none"}.
      </Text>
      {position && <Text style={text}>
        Steps observed {position.steps.observed}, placed {position.steps.placed}, unplaced {position.steps.unattributed},
        while latched {position.steps.latched}, before anchor {position.steps.beforeAnchor}.
        Candidates {position.candidates.length}. Attitude jumps excluded {position.attitudeJumps}.
        {position.reason ? ` ${position.reason}.` : ""} Modeled uncertainty is not measured accuracy.
      </Text>}
    </View>}
  </View>;
}
