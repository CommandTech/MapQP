// DEVELOPMENT ONLY: descriptions and test-card states for field checkpoints. Pure functions over the scenario,
// the mapping package and the recorder's marks. Nothing here is an estimator, routing or progress input.
import type { BuildingPackage } from "./building-types";
import type { FieldCheckpoint, FieldScenario } from "./automation-session";
import { indoorFloorLabel } from "./indoor-instructions";
import { distanceMeters } from "./plan-alignment";

export type CheckpointState = "done" | "skipped" | "next" | "pending";

const floorLabel = (pkg: BuildingPackage | undefined, floorId: string | undefined) => {
  if (!floorId) return undefined;
  return indoorFloorLabel(pkg?.floors.find(item => item.id === floorId), floorId.replace(/^floor-/i, ""));
};

const nodeName = (pkg: BuildingPackage | undefined, nodeId: string | undefined) => {
  if (!pkg || !nodeId) return undefined;
  const node = pkg.nodes.find(item => item.id === nodeId);
  if (!node) return undefined;
  if (node.name) return node.name;
  const room = pkg.rooms.find(item => item.doors.includes(nodeId));
  return room ? `Room ${room.number} doorway` : nodeId;
};

// "Label (Floor 2, mapped: Room 232 doorway)", or just the label when the package does not name the place.
// With several packages, the one that contains the checkpoint's node describes it.
export function describeCheckpoint(checkpoint: FieldCheckpoint, packages: BuildingPackage[] = []) {
  const id = checkpoint.node ?? checkpoint.instructionNode;
  const pkg = packages.find(item => id && item.nodes.some(node => node.id === id)) ?? (packages.length === 1 ? packages[0] : undefined);
  const node = nodeName(pkg, checkpoint.node ?? checkpoint.instructionNode);
  const details = [floorLabel(pkg, checkpoint.floor), node && `mapped: ${node}`].filter(Boolean);
  return details.length ? `${checkpoint.label} (${details.join(", ")})` : checkpoint.label;
}

export function checkpointCard(scenario: FieldScenario | undefined, marks: Record<string, "checkpoint" | "skip">, next: number) {
  return (scenario?.checkpoints ?? []).map((checkpoint, index) => ({
    checkpoint,
    state: (marks[checkpoint.id] === "checkpoint" ? "done" : marks[checkpoint.id] === "skip" ? "skipped" :
      index === next ? "next" : "pending") as CheckpointState,
  }));
}

export function nextCheckpointDistance(scenario: FieldScenario | undefined, marks: Record<string, "checkpoint" | "skip">,
  next: number, packages: BuildingPackage[]) {
  const target = scenario?.checkpoints[next];
  const previous = scenario?.checkpoints.slice(0, next).findLast(item => marks[item.id] === "checkpoint");
  if (!target || !previous) return;
  for (const pkg of packages) {
    const start = pkg.nodes.find(node => node.id === (previous.node ?? previous.instructionNode));
    const end = pkg.nodes.find(node => node.id === (target.node ?? target.instructionNode));
    if (start && end && start.floor === end.floor) return distanceMeters(start, end);
  }
}
