// The webview's durable localStorage keys live in the Loom backend's loom.db
// (WorkspaceService UI state, scope "desktop.localStorage"). localStorage
// stays as the synchronous cache the UI reads; the backend is the durable
// copy. See src-tauri/src/workspace_api.rs.

/** Keys that hold the user's state (not the browser-preview stores). */
const DURABLE_PREFIXES = ["loom-ide-tauri:", "loom.", "loom:"];
const BROWSER_PREVIEW_ONLY = new Set(["loom-ide-tauri:work-items", "loom-ide-tauri:intents"]);

export function isDurableKey(key: string): boolean {
  return !BROWSER_PREVIEW_ONLY.has(key) && DURABLE_PREFIXES.some((p) => key.startsWith(p));
}

/** Every key, for the one-time import (the backend keeps all of them). */
export function collectLocalStorage(storage: Storage): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key === null) continue;
    const value = storage.getItem(key);
    if (value !== null) out[key] = value;
  }
  return out;
}

/** Put the backend's durable values into the cache (the backend wins). */
export function hydrate(storage: Storage, values: Record<string, string>): number {
  let n = 0;
  for (const [key, value] of Object.entries(values)) {
    if (!isDurableKey(key) || storage.getItem(key) === value) continue;
    storage.setItem(key, value);
    n++;
  }
  return n;
}

/**
 * Send every later write of a durable key to the backend. Wraps this
 * storage object's setItem/removeItem; the local write always happens first
 * and a failed send never breaks the UI.
 */
export function installMirror(storage: Storage, send: (key: string, value: string | null) => Promise<unknown>): void {
  const setItem = storage.setItem.bind(storage);
  const removeItem = storage.removeItem.bind(storage);
  const forward = (key: string, value: string | null) => {
    if (!isDurableKey(key)) return;
    void send(key, value).catch((err) => console.warn(`Could not save ${key} to Loom:`, err));
  };
  Object.defineProperty(storage, "setItem", {
    configurable: true,
    value: (key: string, value: string) => { setItem(key, value); forward(key, String(value)); },
  });
  Object.defineProperty(storage, "removeItem", {
    configurable: true,
    value: (key: string) => { removeItem(key); forward(key, null); },
  });
}
