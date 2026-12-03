let epoch = 0;
let identity = '';
const listeners = new Set<() => void>();
export function subscribeAuthRequestScope(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function authRequestScope() {
  return `${epoch}:${identity}`;
}
export function resetAuthRequestScope() {
  epoch++;
  identity = '';
  listeners.forEach((listener) => listener());
}
export function synchronizeAuthRequestScope(value: string) {
  if (identity !== value) {
    epoch++;
    identity = value;
    listeners.forEach((listener) => listener());
  }
}
