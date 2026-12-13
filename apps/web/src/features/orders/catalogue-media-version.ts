// A replaced image keeps its path, so mounted pictures need another signal to load it again.
const versions = new Map<string, number>();
const listeners = new Set<() => void>();

export const mediaVersion = (path?: string) => (path && versions.get(path)) || 0;

export function markMediaReplaced(path: string) {
  versions.set(path, mediaVersion(path) + 1);
  listeners.forEach((listener) => listener());
}

export function subscribeMediaVersions(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
