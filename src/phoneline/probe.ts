import { AsyncLocalStorage } from "node:async_hooks";
import type { SpindleAPI } from "lumiverse-spindle-types";

export function registerPhonelineProbe(spindle: SpindleAPI, onProbe: () => void): void {
  // Unrelated agent permissions must not become requirements for the bridge probe.
  spindle.rpcPool.handle("phoneline_probe", () => {
    onProbe();
    return { ok: true };
  }, { requires: ["characters"] });
}

export function accountProbes(spindle: SpindleAPI, refresh: (userId: string) => void) {
  const callbacks = new Map<string, () => void>();
  return {
    activate(userId: string) {
      if (!userId || callbacks.has(userId)) return;
      // The delegated probe expires before background discovery can finish.
      const run = AsyncLocalStorage.bind(() => refresh(userId));
      registerPhonelineProbe(spindle, run);
      callbacks.set(userId, run);
    },
    refreshAll() {
      for (const run of callbacks.values()) run();
    },
  };
}
