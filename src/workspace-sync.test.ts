import { describe, expect, it, vi } from "vitest";
import { collectLocalStorage, hydrate, installMirror, isDurableKey } from "./workspace-sync";

class MemoryStorage implements Storage {
  private m = new Map<string, string>();
  get length() { return this.m.size; }
  clear() { this.m.clear(); }
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  removeItem(k: string) { this.m.delete(k); }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
}

describe("workspace localStorage sync", () => {
  it("treats the user's keys as durable but not the browser-preview stores", () => {
    expect(isDurableKey("loom-ide-tauri:exp-work")).toBe(true);
    expect(isDurableKey("loom.traceSource")).toBe(true);
    expect(isDurableKey("loom:appearance")).toBe(true);
    expect(isDurableKey("loom-ide-tauri:work-items")).toBe(false);
    expect(isDurableKey("vite-dev-thing")).toBe(false);
  });

  it("collects every key for the import", () => {
    const s = new MemoryStorage();
    s.setItem("loom-ide-tauri:runs", "[]");
    s.setItem("other", "x");
    expect(collectLocalStorage(s)).toEqual({ "loom-ide-tauri:runs": "[]", other: "x" });
  });

  it("hydrates durable keys from the backend, backend wins", () => {
    const s = new MemoryStorage();
    s.setItem("loom.traceSource", "old");
    const n = hydrate(s, { "loom.traceSource": "archive", "loom-ide-tauri:layers": "{}", other: "ignored" });
    expect(n).toBe(2);
    expect(s.getItem("loom.traceSource")).toBe("archive");
    expect(s.getItem("other")).toBeNull();
  });

  it("mirrors durable writes and removals after the local write", async () => {
    const s = new MemoryStorage();
    const send = vi.fn(async () => {});
    installMirror(s, send);
    s.setItem("loom-ide-tauri:session", "abc");
    s.removeItem("loom-ide-tauri:session");
    s.setItem("scratch", "x");
    expect(s.getItem("scratch")).toBe("x");
    expect(send.mock.calls).toEqual([["loom-ide-tauri:session", "abc"], ["loom-ide-tauri:session", null]]);
  });

  it("keeps the local value when sending fails", async () => {
    const s = new MemoryStorage();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    installMirror(s, async () => { throw new Error("offline"); });
    s.setItem("loom.traceSource", "127.0.0.1:15306");
    await new Promise((r) => setTimeout(r, 0));
    expect(s.getItem("loom.traceSource")).toBe("127.0.0.1:15306");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
