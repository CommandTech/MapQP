// Shared by the startup check and the foreground availability monitor.
let online = false;
const listeners = new Set<() => void>();

export function isServerOnline() {
  return online;
}

export function setServerOnline(value: boolean) {
  if (online === value) return;
  online = value;
  listeners.forEach((listener) => listener());
}

export function subscribeServerStatus(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
