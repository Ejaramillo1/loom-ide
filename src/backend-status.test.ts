import { describe, expect, it } from "vitest";
import { backendOfflinePill, backendOwnerNote, backendWantsRetry, type LoomBackendStatus } from "./backend-status";

const base: LoomBackendStatus = {
  phase: "starting",
  owner: "none",
  addr: "127.0.0.1:5006",
  pid: null,
  binary: null,
  restarts: 0,
  last_error: null,
  detail: "Looking for a Loom backend at 127.0.0.1:5006.",
};

describe("backend status pill", () => {
  it("keeps the pill's own copy when nothing is known or the backend is ready", () => {
    expect(backendOfflinePill(null)).toBeNull();
    expect(backendOfflinePill({ ...base, phase: "ready", owner: "external" })).toBeNull();
  });

  it("says Starting while Desktop starts its own backend", () => {
    const pill = backendOfflinePill({ ...base, owner: "desktop", pid: 42, detail: "Starting the local Loom backend (pid 42)." });
    expect(pill?.text).toBe("Starting Loom…");
    expect(pill?.title).toContain("127.0.0.1:5006");
  });

  it("names the last error when degraded or stopped", () => {
    const degraded = backendOfflinePill({ ...base, phase: "degraded", owner: "desktop", last_error: "looms exited (exit code: 1)" });
    expect(degraded?.text).toBe("Loom restarting…");
    expect(degraded?.title).toContain("exit code: 1");
    const stopped = backendOfflinePill({ ...base, phase: "stopped", last_error: "Cannot find looms.exe" });
    expect(stopped?.text).toBe("Loom stopped");
    expect(stopped?.title).toContain("Cannot find looms.exe");
    expect(stopped?.title).toContain("Click to retry");
  });

  it("says who owns the backend", () => {
    expect(backendOwnerNote({ ...base, phase: "ready", owner: "desktop", pid: 7 })).toContain("stops it on exit");
    expect(backendOwnerNote({ ...base, phase: "ready", owner: "external" })).toContain("leaves it running");
    expect(backendOwnerNote({ ...base, owner: "none" })).toBe("");
  });

  it("offers a retry only once stopped", () => {
    expect(backendWantsRetry({ ...base, phase: "stopped" })).toBe(true);
    expect(backendWantsRetry({ ...base, phase: "degraded" })).toBe(false);
    expect(backendWantsRetry(null)).toBe(false);
  });
});
