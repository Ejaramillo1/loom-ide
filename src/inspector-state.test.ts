import { expect, it, vi } from "vitest";
import { transformWithOxc } from "vite";
import source from "./main.ts?raw";
import { inspectorEmptyText, showModelCatalog } from "./inspector-state";

it("hides the read-only model catalogue whenever the session model picker is shown", () => {
  expect(showModelCatalog(true, 12)).toBe(false);
  expect(showModelCatalog(false, 12)).toBe(true);
  expect(showModelCatalog(false, 0)).toBe(false);
  expect(showModelCatalog(true, 0)).toBe(false);
});

it("names the missing thing in the empty Context inspector, distinguishing offline from checking", () => {
  expect(inspectorEmptyText(false, false)).toBe("Checking the Loom server…");
  expect(inspectorEmptyText(true, false)).toMatch(/^The Loom server is offline\./);
  expect(inspectorEmptyText(true, true)).toContain("Pick a session in the Conversation tab.");
});

it("loads Context details when restoring a saved session, but not an unavailable one", async () => {
  const start = source.indexOf("  // Restore the saved session/agent selection");
  const end = source.indexOf("  if (!selectedAgentId)", start);
  const { code } = await transformWithOxc(`function restore() {
    let selectedSessionId = null, selectedWorkId = null;
    ${source.slice(start, end)}
    return selectedSessionId;
  }`, "restore-session.ts");
  const refresh = vi.fn();
  const restore = new Function("localStorage", "SESSION_KEY", "sessions", "renderSessionBar", "loadChatForWork", "refreshSessionDetail",
    `${code}; return restore;`)(
    { getItem: () => "saved" }, "session", [{ id: "saved" }], vi.fn(), vi.fn(), refresh,
  );
  expect(restore()).toBe("saved");
  expect(refresh).toHaveBeenCalledWith("saved");
  refresh.mockClear();
  const unavailable = new Function("localStorage", "SESSION_KEY", "sessions", "renderSessionBar", "loadChatForWork", "refreshSessionDetail",
    `${code}; return restore;`)(
    { getItem: () => "missing" }, "session", [{ id: "saved" }], vi.fn(), vi.fn(), refresh,
  );
  expect(unavailable()).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
});

it("does not display stale session details after changing the selected session", async () => {
  const start = source.indexOf("async function refreshSessionDetail(");
  const end = source.indexOf("\nasync function refreshTools()", start);
  const { code } = await transformWithOxc(`function install() {
    let selectedSessionId = "first", sessionDetail = null, sessionDetailRequest = 0;
    ${source.slice(start, end)}
    return { refreshSessionDetail, select: id => { selectedSessionId = id; }, detail: () => sessionDetail };
  }`, "session-detail.ts");
  let resolveFirst!: (value: { id: string }) => void;
  const getSession = vi.fn((id: string) => id === "first"
    ? new Promise<{ id: string }>((resolve) => { resolveFirst = resolve; })
    : Promise.resolve({ id }));
  const app = new Function("getSession", "setLoomReachable", "isLoomConnectionError", "renderInspectorContext",
    `${code}; return install();`)(getSession, vi.fn(), vi.fn(), vi.fn());
  const first = app.refreshSessionDetail("first");
  app.select("second");
  await app.refreshSessionDetail("second");
  resolveFirst({ id: "first" });
  await first;
  expect(app.detail()).toEqual({ id: "second" });
});
