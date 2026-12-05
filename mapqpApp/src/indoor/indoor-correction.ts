import type { BuildingPackage, IndoorNode } from "./building-types";
import type { IndoorCorrection } from "./indoor-progress";
import { resolveConfirmedIndoorOrigin, type ConfirmedIndoorOrigin } from "./indoor-routing";
import { distanceMeters } from "./plan-alignment";

export function correctionLocations(pkg: BuildingPackage, floorLabel: (id: string) => string): IndoorCorrection[] {
  const nodes = new Map(pkg.nodes.map(node => [node.id, node]));
  const locations: IndoorCorrection[] = [];
  function add(endpoint: ConfirmedIndoorOrigin, label: string) {
    const location = resolveConfirmedIndoorOrigin(pkg, endpoint);
    if (location) locations.push({ endpoint, node: location.node, label: `${label}, ${floorLabel(location.node.floor)}` });
  }
  function addNode(node: IndoorNode, label: string, roomId?: string) {
    add({ kind: "node", buildingId: pkg.buildingId, revision: pkg.revision, floorId: node.floor, nodeId: node.id, roomId }, label);
  }
  for (const room of pkg.rooms) {
    room.doors.forEach((id, index) => {
      const node = nodes.get(id);
      if (node) addNode(node, `Room ${room.number} doorway${room.doors.length > 1 ? ` ${index + 1} of ${room.doors.length}` : ""}`, room.id);
    });
  }
  const vertical = new Set(pkg.edges.filter(edge => edge.kind === "stairs" || edge.kind === "elevator")
    .flatMap(edge => [edge.from, edge.to]));
  const horizontal = new Set(pkg.edges.filter(edge => nodes.get(edge.from)?.floor === nodes.get(edge.to)?.floor)
    .flatMap(edge => [edge.from, edge.to]));
  for (const entrance of pkg.entrances) {
    const node = nodes.get(entrance.node);
    if (node && horizontal.has(node.id)) addNode(node, entrance.outdoorEntranceName);
  }
  const namedHallway = (node: IndoorNode) => !!node.name && ["hallway", "junction", "landmark"].includes(node.kind);
  for (const node of pkg.nodes) {
    if (node.name && horizontal.has(node.id) && (namedHallway(node) || vertical.has(node.id))) addNode(node, node.name);
  }
  pkg.edges.forEach((edge, edgeIndex) => {
    const from = nodes.get(edge.from), to = nodes.get(edge.to);
    if (!from || !to || from.floor !== to.floor || from.name === to.name || !namedHallway(from) || !namedHallway(to) ||
        edge.destinationRooms?.length || edge.access === "restricted" || (edge.kind !== "walk" && edge.kind !== "ramp")) return;
    const length = distanceMeters(from, to);
    if (length < 1) return;
    add({ kind: "edge", buildingId: pkg.buildingId, revision: pkg.revision, floorId: from.floor, edgeIndex,
      offsetMeters: length / 2 }, `Midpoint between ${from.name} and ${to.name}`);
  });
  return locations;
}
