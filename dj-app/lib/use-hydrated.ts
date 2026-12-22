import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

// False on the server and during hydration, true on every client render after.
// Lets a component hold back anything that reads browser storage until the
// first paint has matched the server's, without setting state in an effect.
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}
