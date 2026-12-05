import type { BuildingPackage, IndoorEdge, IndoorNode } from "./building-types";

/** Private graph storage shares route-points.json's [id, latitude, longitude] nodes and connections-by-origin.
 * Indoor-only metadata remains alongside the graph so floors, access, evidence and connector timing are retained. */
export type IndoorRoutePointsPackage = Omit<BuildingPackage, "nodes" | "edges"> & {
  version: string;
  defaults?: {
    nodes?: Partial<Omit<IndoorNode, "id" | "lat" | "lng">>;
    connections?: Partial<Omit<IndoorEdge, "from" | "to">>;
  };
  nodes: [string, number, number][];
  nodeDetails: Record<string, Omit<IndoorNode, "id" | "lat" | "lng">>;
  connections: Record<string, (Omit<IndoorEdge, "from"> & { edgeIndex?: number })[]>;
};

// Factor out frequently repeated properties only when every record contains the property. That keeps
// omitted optional metadata distinct from a value inherited through the package defaults.
function commonDefaults(records: Record<string, unknown>[], excluded: ReadonlySet<string>): Record<string, unknown> {
  if (!records.length) return {};
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(records[0])) {
    if (excluded.has(key) || records.some(record => !Object.prototype.hasOwnProperty.call(record, key))) continue;
    const counts = new Map<string, { value: unknown; count: number }>();
    for (const record of records) {
      const value = record[key];
      const encoded = JSON.stringify(value);
      if (encoded === undefined) continue;
      const entry = counts.get(encoded) ?? { value, count: 0 };
      entry.count++;
      counts.set(encoded, entry);
    }
    const common = [...counts.values()].sort((a, b) => b.count - a.count)[0];
    if (common && common.count >= records.length * 0.75) result[key] = common.value;
  }
  return result;
}

function omitDefaults<T extends object>(value: T, defaults: Record<string, unknown>): T {
  return Object.fromEntries(Object.entries(value).filter(([key, entry]) =>
    !(Object.prototype.hasOwnProperty.call(defaults, key) && JSON.stringify(entry) === JSON.stringify(defaults[key])))) as T;
}

export function encodeIndoorPackage(pkg: BuildingPackage): IndoorRoutePointsPackage {
  const { nodes, edges, ...building } = pkg;
  const nodeDefaults = commonDefaults(nodes, new Set(["id", "lat", "lng"]));
  const connectionDefaults = commonDefaults(edges, new Set(["from", "to"]));
  const defaults = { ...(Object.keys(nodeDefaults).length ? { nodes: nodeDefaults } : {}),
    ...(Object.keys(connectionDefaults).length ? { connections: connectionDefaults } : {}) };
  const nodeDetails: IndoorRoutePointsPackage["nodeDetails"] = Object.create(null);
  const connections: IndoorRoutePointsPackage["connections"] = Object.create(null);
  const points: IndoorRoutePointsPackage["nodes"] = nodes.map(({ id, lat, lng, ...details }) => {
    nodeDetails[id] = omitDefaults(details, nodeDefaults);
    return [id, lat, lng];
  });
  edges.forEach(({ from, ...edge }, edgeIndex) => {
    (connections[from] ??= []).push({ ...omitDefaults(edge, connectionDefaults), edgeIndex });
  });
  return { ...building, version: "1.0", ...(Object.keys(defaults).length ? { defaults } : {}), nodes: points, nodeDetails, connections } as IndoorRoutePointsPackage;
}

// Defaults are JSON data. Copy nested values so edits to one decoded node or edge cannot mutate its neighbours.
function copyDefaults<T extends object>(value: T | undefined): Partial<T> {
  return value ? JSON.parse(JSON.stringify(value)) : {};
}

/** Restore the indoor graph, preserving edge indices used by route and positioning references. */
export function decodeIndoorPackage(pkg: BuildingPackage | IndoorRoutePointsPackage): BuildingPackage {
  if (!('connections' in pkg)) return pkg;
  const { nodes, nodeDetails, connections, defaults, version: _version, ...building } = pkg;
  const restoredNodes: IndoorNode[] = nodes.map(([id, lat, lng]) => {
    if (!nodeDetails[id]) throw new Error(`Missing indoor node metadata for ${id}`);
    return { ...copyDefaults(defaults?.nodes), ...nodeDetails[id], id, lat, lng } as IndoorNode;
  });
  const indexed = Object.entries(connections).flatMap(([from, links]) => links.map(({ edgeIndex, ...edge }) => ({ edgeIndex, edge: { ...copyDefaults(defaults?.connections), ...edge, from } as IndoorEdge })));
  const used = new Set<number>();
  for (const { edgeIndex } of indexed) {
    if (edgeIndex === undefined) continue;
    if (!Number.isSafeInteger(edgeIndex) || edgeIndex < 0 || used.has(edgeIndex)) throw new Error("Invalid indoor connection indices");
    used.add(edgeIndex);
  }
  // An editor can add or remove connections without renumbering the rest. Existing indices retain their relative
  // order; new unnumbered links come afterward in file order. Changes to a graph still require a new revision.
  indexed.sort((a, b) => (a.edgeIndex ?? Number.MAX_SAFE_INTEGER) - (b.edgeIndex ?? Number.MAX_SAFE_INTEGER));
  return { ...building, nodes: restoredNodes, edges: indexed.map(({ edge }) => edge) };
}
