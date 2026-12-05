import type { Floor, IndoorNode } from "./building-types";
import type { IndoorRoute, IndoorTraversal } from "./indoor-routing";
import { toLocal } from "./plan-alignment";

export type IndoorInstruction = {
  id: number;
  kind: "walk" | "ramp" | "door" | "board" | "floor" | "arrive";
  from: IndoorNode;
  to: IndoorNode;
  completedTraversals: number;
  meters?: number;
  turn?: number;
  towardsDoorway?: boolean;
  direction: string;
  confirmLabel: string;
};

export function indoorFloorLabel(floor?: Floor, fallback = "") {
  const label = floor?.label ?? fallback;
  return /^floor\b/i.test(label) ? label : `Floor ${label}`;
}

function turnBetween(incoming: IndoorTraversal, outgoing: IndoorTraversal) {
  const pivot = outgoing.from;
  const a = toLocal({ lat0: incoming.from.lat, lng0: incoming.from.lng }, incoming.to);
  const b = toLocal({ lat0: pivot.lat, lng0: pivot.lng }, outgoing.to);
  return Math.atan2(a.y * b.x - a.x * b.y, a.x * b.x + a.y * b.y) * 180 / Math.PI;
}

function turnAt(incoming: IndoorTraversal, outgoing: IndoorTraversal) {
  const degrees = turnBetween(incoming, outgoing);
  return Math.abs(degrees) >= 35 ? degrees : undefined;
}

const isDoorway = (step: IndoorTraversal) => step.edge.kind === "door";

function walkingTurns(traversals: readonly IndoorTraversal[]) {
  const turns = traversals.map((step, index) => index ? turnAt(traversals[index - 1], step) : undefined);
  for (let index = 1; index + 1 < traversals.length; index++) {
    const offset = traversals[index];
    const turnIntoOffset = turns[index];
    const turnOutOfOffset = turns[index + 1];
    // A short sideways jog between parallel hallway runs is one walking action.
    // Keep the full traversal, and keep sharp reversals and semantic boundaries explicit.
    if (turnIntoOffset === undefined || turnOutOfOffset === undefined || turnIntoOffset * turnOutOfOffset >= 0 ||
        Math.max(Math.abs(turnIntoOffset), Math.abs(turnOutOfOffset)) >= 150 || offset.horizontalMeters > 0.75 ||
        offset.from.kind !== "hallway" || offset.to.kind !== "hallway" || offset.from.name || offset.to.name) continue;
    const before = traversals[index - 1];
    const after = traversals[index + 1];
    if ([before, offset, after].some(({ edge }) => edge.kind !== "walk") ||
        Math.min(before.horizontalMeters, after.horizontalMeters) < 1 ||
        Math.abs(turnBetween(before, after)) > 20) continue;
    turns[index] = turns[index + 1] = undefined;
  }
  return turns;
}

export function generateIndoorInstructions(route: IndoorRoute, floors: readonly Floor[]): IndoorInstruction[] {
  const instructions: IndoorInstruction[] = [];
  const floorById = new Map(floors.map((floor) => [floor.id, floor]));
  let completedTraversals = 0;
  const append = (instruction: Omit<IndoorInstruction, "id" | "completedTraversals">, count = 0) => {
    completedTraversals += count;
    instructions.push({ ...instruction, completedTraversals, id: instructions.length });
  };
  for (const leg of route.legs) {
    if (leg.kind === "transition") {
      const first = leg.traversals[0];
      const last = leg.traversals.at(-1);
      if (!first || !last) continue;
      const toFloor = floorById.get(leg.toFloorId);
      const fromFloor = floorById.get(leg.fromFloorId);
      const label = indoorFloorLabel(toFloor, leg.toFloorId);
      const elevator = leg.connectorKind === "elevator";
      const connector = first.from.name || (elevator ? "the elevator" : "the stairs");
      if (elevator) append({ kind: "board", from: first.from, to: first.from,
        direction: `Enter ${connector}`, confirmLabel: "I've boarded" });
      const up = (toFloor?.ordinal ?? 0) > (fromFloor?.ordinal ?? 0);
      append({ kind: "floor", from: first.from, to: last.to,
        direction: elevator ? `Take ${connector} to ${label}, then exit` :
          `Take ${connector} ${up ? "up" : "down"} to ${label}`,
        confirmLabel: `I'm on ${label}` }, leg.traversals.length);
      continue;
    }
    const turns = walkingTurns(leg.traversals);
    for (let index = 0; index < leg.traversals.length;) {
      const first = leg.traversals[index];
      const door = isDoorway(first);
      const ramp = first.edge.kind === "ramp";
      const turn = turns[index];
      let end = index + 1;
      let meters = first.horizontalMeters;
      if (!door) while (end < leg.traversals.length &&
        leg.traversals[end].edge.kind === first.edge.kind && turns[end] === undefined) {
        meters += leg.traversals[end].horizontalMeters;
        end++;
      }
      const last = leg.traversals[end - 1];
      const next = leg.traversals[end];
      const nextIsDoor = next && isDoorway(next) && next.to.kind === "door";
      const maneuver = turn === undefined ? undefined :
        Math.abs(turn) >= 150 ? "Turn around" : turn > 0 ? "Turn right" : "Turn left";
      const exitRoom = index === 0 && first.from.id === route.origin.node.id &&
        (route.origin.requested.kind === "room" || (route.origin.requested.kind === "node" && !!route.origin.requested.roomId)) &&
        first.from.kind === "door" && first.to.kind === "hallway";
      const passDoor = [first.from.kind, first.to.kind].some((kind) =>
        kind === "door" || kind === "entrance");
      const approachElevator = door && first.to.kind === "elevator";
      const action = approachElevator ? `Approach ${first.to.name ?? "the elevator"}` :
        door ? exitRoom ? "Exit the room and continue into the hallway" :
        passDoor ? "Go through the doorway" : "Follow the route" :
        ramp ? "Continue along the ramp" : index === 0 ? "Follow the route" : "Continue straight";
      const direction = maneuver && (door || ramp) ? `${maneuver} and ${action[0].toLowerCase()}${action.slice(1)}` : maneuver ?? action;
      append({ kind: door ? "door" : ramp ? "ramp" : "walk", from: first.from, to: last.to, meters, turn,
        direction, towardsDoorway: nextIsDoor,
        confirmLabel: approachElevator ? "I'm at the elevator" : door && passDoor ? "I've passed the doorway" :
          ramp ? "I've reached the end of this ramp section" : nextIsDoor ? "I've reached the doorway" : "I've reached this point" }, end - index);
      index = end;
    }
  }
  append({ kind: "arrive", from: route.destination.node, to: route.destination.node,
    direction: "Confirm that you are at the destination doorway", confirmLabel: "Confirm arrival" });
  return instructions;
}
