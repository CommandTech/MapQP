export type PressureFloorMemory = { scope: object; floor: string };

// Keep the last map floor across a temporary sensor outage; it is not a fresh position estimate.
export function rememberDisplayedPressureFloor(previous: PressureFloorMemory | undefined, scope: object | undefined,
  displayFloor: string | undefined): PressureFloorMemory | undefined {
  if (!scope) return undefined;
  if (!displayFloor) return previous?.scope === scope ? previous : undefined;
  return previous?.scope === scope && previous.floor === displayFloor ? previous : { scope, floor: displayFloor };
}

// Correction previews take priority, then the pressure-based display floor, then the route's last floor.
export function visibleIndoorFloor<T extends { id: string }>(floors: readonly T[], previewFloor?: string,
  pressureFloor?: string, routeFloor?: string): T | undefined {
  for (const id of [previewFloor, pressureFloor, routeFloor]) {
    const floor = id && floors.find(entry => entry.id === id);
    if (floor) return floor;
  }
  return undefined;
}
