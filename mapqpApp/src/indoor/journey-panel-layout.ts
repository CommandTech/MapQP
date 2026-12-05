// The map positions controls between the instruction card and the planner/recenter button.
export function combinedPlannerMaxHeight(viewportHeight: number, summaryBottom: number,
  keyboardHeight: number, recenterClearance: number, controlsHeight: number, mapControlsTop = 0) {
  return Math.max(0, viewportHeight - Math.max(150, summaryBottom + 12, mapControlsTop) -
    keyboardHeight - recenterClearance - controlsHeight);
}
