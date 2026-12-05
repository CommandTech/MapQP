import type { Access, BuildingPackage, Room } from "./building-types";

export type Destination =
  | { kind: "building"; buildingId: string }
  | { kind: "room"; buildingId: string; roomId: string; floorId: string; doorwayIds: readonly string[] };

export type RoomSearchResult = {
  destination: Extract<Destination, { kind: "room" }>;
  room: Room;
  buildingName: string;
  floorLabel: string;
  mapping: "unmapped" | "preliminary" | "field-verified";
  doorwayAccess: Access;
  entranceRouteMapped: boolean;
  meaningfulName?: string;
};

export type RoomCatalog = readonly {
  name: string;
  qualifier: string;
  initialism: string;
  rooms: readonly RoomSearchResult[];
}[];

export function normalizeDestinationQuery(value: string) {
  return value.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");
}

export function searchIndoorEntrances(pkg: BuildingPackage, query: string) {
  const term = normalizeDestinationQuery(query);
  return pkg.entrances.filter(({ outdoorEntranceName }) => normalizeDestinationQuery(outdoorEntranceName).includes(term));
}

export function buildRoomCatalog(packages: readonly BuildingPackage[]): RoomCatalog {
  return packages.flatMap((pkg) => {
    const name = normalizeDestinationQuery(pkg.name);
    const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const initialism = words.length > 1 ? words.map((word) => word[0]).join("") : "";
    const floors = new Map(pkg.floors.map((floor) => [floor.id, floor]));
    const nodes = new Map(pkg.nodes.map((node) => [node.id, node]));
    // Reachability is structural: user preferences and live conditions can still rule out a mapped route.
    const adjacency = new Map<string, { to: string; rooms?: string[] }[]>();
    const connect = (from: string, to: string, rooms?: string[]) => {
      const list = adjacency.get(from) ?? [];
      list.push({ to, rooms });
      adjacency.set(from, list);
    };
    for (const edge of pkg.edges) {
      const from = nodes.get(edge.from), to = nodes.get(edge.to);
      if (!from || !to || edge.access === "restricted" || from.access === "restricted" || to.access === "restricted") continue;
      connect(edge.from, edge.to, edge.destinationRooms);
      if (!edge.oneWay) connect(edge.to, edge.from, edge.destinationRooms);
    }
    const hasEntranceRoute = (roomId: string, doorIds: readonly string[]) => {
      const destinations = new Set(doorIds);
      const queue = pkg.entrances.flatMap(entrance => nodes.get(entrance.node)?.access === "restricted" ? [] :
        nodes.has(entrance.node) ? [{ id: entrance.node, scoped: false }] : []);
      const seen = new Set(queue.map(item => `${item.id}:0`));
      for (let index = 0; index < queue.length; index++) {
        const current = queue[index];
        if (destinations.has(current.id)) return true;
        for (const edge of adjacency.get(current.id) ?? []) {
          if (edge.rooms ? !edge.rooms.includes(roomId) : current.scoped) continue;
          const scoped = !!edge.rooms;
          const key = `${edge.to}:${scoped ? 1 : 0}`;
          if (!seen.has(key)) { seen.add(key); queue.push({ id: edge.to, scoped }); }
        }
      }
      return false;
    };
    const rooms = pkg.rooms.flatMap((room): RoomSearchResult[] => {
      const floor = floors.get(room.floor);
      if (!floor) return [];
      const doors = [...new Set(room.doors)].flatMap((id) => {
        const door = nodes.get(id);
        return door && door.floor === floor.id && (door.kind === "door" || door.kind === "entrance") ? [door] : [];
      });
      const doorwayAccess = doors.length && doors.every((door) => door.access === "restricted") ? "restricted"
        : doors.length && doors.every((door) => door.access === "public") ? "public" : "unknown";
      const number = normalizeDestinationQuery(room.number);
      const genericNames = [number, `room ${number}`, `${name} ${number}`, `${name} room ${number}`];
      const meaningfulName = room.name.trim() && !genericNames.includes(normalizeDestinationQuery(room.name))
        ? room.name.trim() : undefined;
      const floorLabel = /^floor\b/i.test(floor.label) ? floor.label : `Floor ${floor.label}`;
      return [{
        destination: { kind: "room", buildingId: pkg.buildingId, roomId: room.id, floorId: floor.id,
          doorwayIds: doors.map((door) => door.id) },
        room, buildingName: pkg.name, floorLabel, doorwayAccess, meaningfulName,
        entranceRouteMapped: hasEntranceRoute(room.id, doors.map(door => door.id)),
        mapping: doors.length ? pkg.mapping?.status ?? "preliminary" : "unmapped",
      }];
    });
    return [{ name: pkg.name, qualifier: name, initialism, rooms }];
  });
}

function roomQuery(value: string, catalog: RoomCatalog) {
  const query = normalizeDestinationQuery(value).replace(/^room\s+/, "");
  if (!query || query === "room" ||
    catalog.some(({ qualifier, initialism }) => query === qualifier || query === initialism)) {
    return { term: "", buildings: [] };
  }
  const qualifiers = catalog.flatMap((building) =>
    [building.qualifier, building.initialism].filter((name) => name && query.startsWith(`${name} `)));
  const longest = qualifiers.sort((a, b) => b.length - a.length)[0];
  if (!longest) return { term: query, buildings: catalog };
  const named = catalog.filter(({ qualifier }) => qualifier === longest);
  return {
    term: query.slice(longest.length + 1).replace(/^room\s+/, ""),
    buildings: named.length ? named : catalog.filter(({ initialism }) => initialism === longest),
  };
}

function scoreRoom(room: RoomSearchResult, term: string): number {
  const number = normalizeDestinationQuery(room.room.number);
  const names = [room.meaningfulName ?? "", ...(room.room.aliases ?? [])].map(normalizeDestinationQuery);
  if (number === term) return 0;
  if (names.includes(term)) return 1;
  if (number.startsWith(term)) return 2;
  if (number.includes(term)) return 3;
  if (term.split(" ").every((word) => names.some((name) => name.includes(word)))) return 4;
  return -1;
}

export function searchRooms(value: string, catalog: RoomCatalog): RoomSearchResult[] {
  const { term, buildings } = roomQuery(value, catalog);
  if (!term || term === "room") return [];
  return buildings.flatMap(({ rooms }) => rooms.flatMap((room) => {
    const rank = scoreRoom(room, term);
    return rank < 0 ? [] : [{ room, rank }];
  })).sort((a, b) => a.rank - b.rank
    || a.room.buildingName.localeCompare(b.room.buildingName)
    || a.room.room.number.localeCompare(b.room.room.number, undefined, { numeric: true })
    || a.room.destination.buildingId.localeCompare(b.room.destination.buildingId)
    || a.room.destination.roomId.localeCompare(b.room.destination.roomId))
    .map(({ room }) => room);
}

/** Guard only exact catalog numbers in literal room-number transcripts. */
export function isRecognizedRoomNumber(value: string, catalog: RoomCatalog): boolean {
  const { term, buildings } = roomQuery(value.replace(/[.!?]+\s*$/, ""), catalog);
  return /^\d+[a-z]?$/.test(term) && buildings.some(({ rooms }) =>
    rooms.some(({ room }) => normalizeDestinationQuery(room.number) === term));
}
