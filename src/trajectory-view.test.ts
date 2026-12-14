import { describe, expect, it, vi } from "vitest";
import { classifyTrajectoryReadError, installTrajectoryView } from "./trajectory-view";
import { trajectoryRead } from "./api";

// The Executions view is DOM-bound and the repo has no jsdom/happy-dom:
// the fake DOM below follows the hand-rolled pattern in attention.test.ts
// and hitl-card.test.ts. The Tauri invoke behind trajectoryRead is mocked
// so no Loom or desktop app is needed.
vi.mock("./api", () => ({ trajectoryRead: vi.fn() }));
const mockRead = vi.mocked(trajectoryRead);

const ID = "trj_" + "a".repeat(64);
const ROOT = "trj_" + "b".repeat(64);
const meta = (o: Record<string, unknown> = {}) => ({
  project: "demo",
  traceId: ID,
  rootTraceId: ROOT,
  sourceSessionId: "sess-1",
  nextSeq: "0",
  headerJson: "{}",
  inheritedEventCount: "0",
  ...o,
});
const rootsPage = { trajectories: [meta()], nextCursor: "", hasMore: false };

const makeEl = (tag = "div"): any => {
  const classes = new Set<string>();
  const kids: any[] = [];
  const e: any = {
    tag,
    className: "",
    textContent: "",
    value: "",
    hidden: false,
    disabled: false,
    type: "",
    title: "",
    dataset: {},
    attrs: {},
    handlers: {} as Record<string, any[]>,
    children: kids,
    clientWidth: 0,
    clientHeight: 0,
    tabIndex: 0,
    append(...items: any[]) {
      for (const item of items) {
        item.parent = e;
        kids.push(item);
      }
    },
    replaceChildren(...items: any[]) {
      kids.length = 0;
      for (const item of items) {
        item.parent = e;
        kids.push(item);
      }
    },
    remove() {
      if (e.parent) {
        const i = e.parent.children.indexOf(e);
        if (i >= 0) e.parent.children.splice(i, 1);
        e.parent = null;
      }
    },
    classList: {
      contains: (c: string) => classes.has(c),
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      toggle: (c: string, on?: boolean) => (on === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : on ? classes.add(c) : classes.delete(c)),
    },
    setAttribute(k: string, v: string) {
      e.attrs[k] = v;
    },
    getAttribute(k: string) {
      return e.attrs[k] ?? null;
    },
    toggleAttribute(k: string, force?: boolean) {
      if (force === undefined) {
        if (k in e.attrs) delete e.attrs[k];
        else e.attrs[k] = "";
      } else if (force) e.attrs[k] = "";
      else delete e.attrs[k];
    },
    addEventListener(type: string, fn: any) {
      (e.handlers[type] ??= []).push(fn);
    },
    querySelector() {
      return null;
    },
    focus() {},
  };
  return e;
};

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

function mount() {
  const nodes = new Map<string, any>();
  const node = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, makeEl());
    return nodes.get(id)!;
  };
  const inspector = makeEl();
  (globalThis as any).document = {
    getElementById: (id: string) => node(id),
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag),
    querySelector: (sel: string) => (sel === ".trajectory-inspector" ? inspector : null),
    activeElement: null,
    hidden: false,
  };
  (globalThis as any).window = { setInterval: () => 0 };
  const view = installTrajectoryView();
  const click = (id: string) => node(`trajectory-${id}`).handlers.click?.[0]?.();
  return { view, node, click, inspector };
}

describe("trajectory view revoke-and-clear", () => {
  it("a 401 clears roots, sessions, and events and latches revoked", async () => {
    mockRead.mockReset();
    mockRead.mockResolvedValueOnce(rootsPage);
    mockRead.mockRejectedValue(new Error("Trajectory HTTP 401"));
    const { view, node, click } = mount();
    await view.start("demo");
    expect(node("trajectory-runs").children).toHaveLength(1);
    expect(mockRead).toHaveBeenCalledTimes(1);
    // Selecting the run loads its sessions; the 401 revokes the view.
    node("trajectory-runs").children[0].handlers.click[0]();
    await flush();
    await flush();
    await flush();
    expect(node("trajectory-status").textContent).toBe("Loom is not authorized (HTTP 401) — the trajectory token was rejected. Check LOOM_TRAJECTORY_TOKEN and restart the IDE.");
    expect(node("trajectory-status").dataset.state).toBe("revoked");
    expect(node("trajectory-runs").children).toHaveLength(0);
    expect(node("trajectory-sessions").children).toHaveLength(0);
    expect(node("trajectory-graph").hidden).toBe(true);
    expect(mockRead).toHaveBeenCalledTimes(2);
    // The revoked latch blocks further loads: "more runs" issues no request.
    click("more-runs");
    await flush();
    await flush();
    expect(mockRead).toHaveBeenCalledTimes(2);
  });

  it("the new TRAJECTORY_AUTH prefix reads the same as a legacy HTTP 401", async () => {
    mockRead.mockReset();
    mockRead.mockResolvedValueOnce(rootsPage);
    mockRead.mockRejectedValue(new Error("TRAJECTORY_AUTH: Loom is not authorized for this trajectory request (HTTP 401) — the trajectory token was rejected or expired."));
    const { view, node } = mount();
    await view.start("demo");
    node("trajectory-runs").children[0].handlers.click[0]();
    await flush();
    await flush();
    await flush();
    expect(node("trajectory-status").textContent).toContain("not authorized (HTTP 401)");
    expect(node("trajectory-status").dataset.state).toBe("revoked");
    expect(node("trajectory-runs").children).toHaveLength(0);
  });

  it("a 403 reads as denied, not as revoked or offline", async () => {
    mockRead.mockReset();
    mockRead.mockResolvedValueOnce(rootsPage);
    mockRead.mockRejectedValue(new Error("TRAJECTORY_DENIED: Loom denied access to these trajectories (HTTP 403) — this token has no read access."));
    const { view, node } = mount();
    await view.start("demo");
    node("trajectory-runs").children[0].handlers.click[0]();
    await flush();
    await flush();
    await flush();
    expect(node("trajectory-status").textContent).toBe("Access denied (HTTP 403) — this token has no read access to these trajectories.");
    expect(node("trajectory-status").dataset.state).toBe("revoked");
    expect(node("trajectory-runs").children).toHaveLength(0);
  });

  it("a non-revocation failure keeps the loaded roots and reports offline", async () => {
    mockRead.mockReset();
    mockRead.mockResolvedValueOnce(rootsPage);
    mockRead.mockRejectedValue(new Error("Trajectory gateway unreachable."));
    const { view, node } = mount();
    await view.start("demo");
    expect(node("trajectory-runs").children).toHaveLength(1);
    node("trajectory-runs").children[0].handlers.click[0]();
    await flush();
    await flush();
    await flush();
    expect(node("trajectory-runs").children).toHaveLength(1);
    expect(node("trajectory-status").dataset.state).toBe("offline");
  });

  it("a TRAJECTORY_OFFLINE failure reads as unavailable and keeps the roots", async () => {
    mockRead.mockReset();
    mockRead.mockResolvedValueOnce(rootsPage);
    mockRead.mockRejectedValue(new Error("TRAJECTORY_OFFLINE: Trajectory gateway is unavailable (not reachable). Is Loom running?"));
    const { view, node } = mount();
    await view.start("demo");
    node("trajectory-runs").children[0].handlers.click[0]();
    await flush();
    await flush();
    await flush();
    expect(node("trajectory-runs").children).toHaveLength(1);
    expect(node("trajectory-status").dataset.state).toBe("offline");
    expect(node("trajectory-status").textContent).toBe("Trajectory gateway unavailable — not reachable. Is Loom running?");
  });
});

describe("classifyTrajectoryReadError", () => {
  it("keeps 401 and refused-gateway wording distinct", () => {
    expect(classifyTrajectoryReadError("TRAJECTORY_AUTH: Loom is not authorized (HTTP 401)")).toMatchObject({ state: "revoked" });
    expect(classifyTrajectoryReadError("TRAJECTORY_AUTH: Loom is not authorized (HTTP 401)").text).toContain("not authorized");
    expect(classifyTrajectoryReadError("TRAJECTORY_AUTH: Loom is not authorized (HTTP 401)").text).not.toContain("unavailable");
    expect(classifyTrajectoryReadError("TRAJECTORY_OFFLINE: Trajectory gateway is unavailable (not reachable).")).toMatchObject({ state: "offline" });
    expect(classifyTrajectoryReadError("TRAJECTORY_OFFLINE: Trajectory gateway is unavailable (not reachable).").text).toContain("unavailable");
    expect(classifyTrajectoryReadError("TRAJECTORY_OFFLINE: Trajectory gateway is unavailable (not reachable).").text).not.toContain("not authorized");
  });

  it("maps the remaining TRAJECTORY_ kinds and falls back for the rest", () => {
    expect(classifyTrajectoryReadError("TRAJECTORY_DENIED: Loom denied access (HTTP 403)")).toMatchObject({ state: "revoked", text: "Access denied (HTTP 403) — this token has no read access to these trajectories." });
    expect(classifyTrajectoryReadError("TRAJECTORY_UNSUPPORTED: no durable trajectories (HTTP 404)")).toMatchObject({ state: "unsupported" });
    expect(classifyTrajectoryReadError("TRAJECTORY_ERROR: Loom returned HTTP 500.")).toMatchObject({ state: "error", text: "Trajectory unavailable: Loom returned HTTP 500." });
    // Legacy strings and unrelated failures still go through the shared classifier.
    expect(classifyTrajectoryReadError("Trajectory HTTP 403")).toMatchObject({ state: "revoked" });
    expect(classifyTrajectoryReadError("Trajectory HTTP 404")).toMatchObject({ state: "unsupported" });
    expect(classifyTrajectoryReadError("Trajectory gateway unreachable.")).toMatchObject({ state: "offline" });
    expect(classifyTrajectoryReadError("Set LOOM_TRAJECTORY_TOKEN and restart the IDE.")).toMatchObject({ state: "unconfigured" });
  });
});
