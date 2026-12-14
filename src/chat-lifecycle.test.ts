import { expect, it, vi } from "vitest";
import { transformWithOxc } from "vite";
import source from "./main.ts?raw";

// Exercise the real chat lifecycle code (sendChat / handleStreamEvent /
// finishStream / sendChatUnary) against a minimal fake DOM, so the
// issue-016 settle semantics are pinned by the actual implementation,
// not a re-implementation.

const el = (tag = "div") => {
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
    placeholder: "",
    title: "",
    innerHTML: "",
    scrollTop: 0,
    scrollHeight: 0,
    dataset: {},
    attrs: {},
    handlers: {},
    children: kids,
    append(...items: any[]) {
      for (const item of items) {
        item.parent?.children.splice(item.parent.children.indexOf(item), 1);
        item.parent = e;
        item.parentElement = e;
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
      toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)),
    },
    setAttribute(k: string, v: string) {
      e.attrs[k] = v;
    },
    contains(child: any): boolean { return child === e || kids.some(k => k.contains?.(child)); },
    removeAttribute(k: string) { delete e.attrs[k]; },
    addEventListener(type: string, fn: any) {
      e.handlers[type] = fn;
    },
    querySelector: () => el("span"),
  };
  return e;
};

type ChatStubs = {
  setLoomReachable: ReturnType<typeof vi.fn>;
  setSphereState: ReturnType<typeof vi.fn>;
  renderStatusPill: ReturnType<typeof vi.fn>;
  isLoomConnectionError: ReturnType<typeof vi.fn>;
  addChatError: ReturnType<typeof vi.fn>;
  addChatMessage: ReturnType<typeof vi.fn>;
  cacheChatMessage: ReturnType<typeof vi.fn>;
  refreshSessions: ReturnType<typeof vi.fn>;
  refreshAgents: ReturnType<typeof vi.fn>;
  setWorkSession: ReturnType<typeof vi.fn>;
  renderWorkList: ReturnType<typeof vi.fn>;
  renderSessionBar: ReturnType<typeof vi.fn>;
  loadWorkArtifacts: ReturnType<typeof vi.fn>;
  getLoomStatus: ReturnType<typeof vi.fn>;
  answerClarification: ReturnType<typeof vi.fn>;
  buildChatContext: ReturnType<typeof vi.fn>;
  expandChatOnReply: ReturnType<typeof vi.fn>;
  askLoomStream: ReturnType<typeof vi.fn>;
  askLoom: ReturnType<typeof vi.fn>;
  recordRunStart: ReturnType<typeof vi.fn>;
  recordRunSettle: ReturnType<typeof vi.fn>;
  captureLiveTrace: ReturnType<typeof vi.fn>;
  trackPendingHit: ReturnType<typeof vi.fn>;
  resolvePendingHit: ReturnType<typeof vi.fn>;
};

function defaultStubs(): ChatStubs {
  return {
    setLoomReachable: vi.fn(),
    setSphereState: vi.fn(),
    renderStatusPill: vi.fn(),
    isLoomConnectionError: vi.fn((err: Error) =>
      /Loom is unavailable|Failed to fetch|NetworkError|ECONNREFUSED/i.test(String(err)),
    ),
    addChatError: vi.fn(),
    addChatMessage: vi.fn(),
    cacheChatMessage: vi.fn(),
    refreshSessions: vi.fn(async () => {}),
    refreshAgents: vi.fn(async () => {}),
    setWorkSession: vi.fn(async (id: string) => ({ id })),
    renderWorkList: vi.fn(),
    renderSessionBar: vi.fn(),
    loadWorkArtifacts: vi.fn(async () => {}),
    getLoomStatus: vi.fn(async () => ({ online: true })),
    answerClarification: vi.fn(async () => "accepted"),
    buildChatContext: vi.fn(() => ({ active_work: "w1" })),
    expandChatOnReply: vi.fn(() => false),
    askLoomStream: vi.fn(() => new Promise<void>(() => {})),
    askLoom: vi.fn(async () => ({ text: "unary reply" })),
    recordRunStart: vi.fn(() => "run-1"),
    recordRunSettle: vi.fn(),
    captureLiveTrace: vi.fn(async () => {}),
    trackPendingHit: vi.fn(),
    resolvePendingHit: vi.fn(),
  };
}

async function shell(stubs: ChatStubs = defaultStubs()) {
  const nodes = new Map<string, any>();
  const node = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, el("div"));
    return nodes.get(id);
  };
  const document = {
    getElementById: node,
    createElement: el,
    body: el("body"),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  node("chat-panel").append(node("chat-log"), node("chat-text"));
  const window = { setTimeout: vi.fn() };
  const localStorage = { getItem: vi.fn(() => null), setItem: vi.fn() };

  const start = source.indexOf("/** The in-flight state of one streamed weave");
  const end = source.indexOf("// ---------------------------------------------------------------------------\n// Sessions + agents");
  const chatCode = source.slice(start, end);
  const ownershipCode = source.slice(source.indexOf("interface ExecutionOwner {"), source.indexOf("function buildChatContext("));
  const cancelLoomStream = vi.fn().mockResolvedValue(undefined);

  const { code } = await transformWithOxc(
    `function install() {
      let runningWorkflow = null, workflowStreamOrigin = null, workflowStreamIntent = null;
      let workflowStreamActive = null, workflowCancellationRequested = false, workflowError = null;
      let abtestState = null;
      const renderWorkDetail = () => {}, renderAbtest = () => {};
      let intents = [];
      let mode="spatial", rightTab="conversation", rightOpen=true, rightWasDrawer=false, lastFocus=null;
      let spatialPane={tab:"conversation",open:true}, otherPane={tab:"context",open:true};
      const ALL_VIEWS=["spatial","code","work","experiment","agents","knowledge","artifacts"];
      const knowledge={refresh:async()=>{}};
      // The extracted source includes Graph trace-refresh callbacks.
      const knowledgeGraph={tracesChanged:()=>{}};
      const closeGraphCompanion=()=>{};
      const isRightDrawer=()=>false, resetRightColWidth=()=>{}, closeLeftDrawer=()=>{}, closeMenus=()=>{}, updateScrim=()=>{};
      ${source.slice(source.indexOf("function applyRightPane()"),source.indexOf("/** Open the right pane"))}
      ${source.slice(source.indexOf("function openRight("),source.indexOf("function selectRightTab("))}
      ${source.slice(source.indexOf("function setMode(next: Mode)"),source.indexOf("// File canvas. Legacy"))}
      applyRightPane();
      ${source.slice(source.indexOf("const AUTONOMY_LEVELS:"), source.indexOf("};", source.indexOf("const AUTONOMY_LEVELS:")) + 2)}
      ${ownershipCode}
      ${chatCode}
      return {
        setMode, openRight, closeRight, sendChat, handleStreamEvent, finishStream, cancelInFlightForAutonomyLower,
        trackUnaryExecution, captureExecutionOwner,
        setWorkItems: (items) => { workItems = items; },
        setIntents: (items, active = null) => { intents = items; activeIntentId = active; },
        getChatInFlight: () => chatInFlight,
        getActiveStreams: () => activeStreams,
        getActiveStreamId: () => activeStreamId,
        getLoomVerified: () => loomVerified,
        getSelectedSessionId: () => selectedSessionId,
        setSelectedWorkId: (id) => { selectedWorkId = id; },
        setSelectedSessionId: (id) => { selectedSessionId = id; },
        setSelectedAgentId: (id) => { selectedAgentId = id; },
      };
    }`,
    "chat-lifecycle-check.ts",
  );

  const api = new Function(
    "document", "window", "$", "localStorage",
    "loomVerified", "loomReconnecting", "sphereState",
    "chatInFlight", "activeStreamId", "activeStreamSessionId",
    "sessions", "workItems", "selectedWorkId", "selectedSessionId", "selectedAgentId", "activeIntentId",
    "UNASSIGNED_KEY", "CHAT_DRAFT_KEY",
    "setLoomReachable", "setSphereState", "renderStatusPill", "isLoomConnectionError",
    "addChatError", "addChatMessage", "cacheChatMessage", "setReplyText",
    "refreshSessions", "refreshAgents", "setWorkSession",
    "renderWorkList", "renderSessionBar", "loadWorkArtifacts",
    "getLoomStatus", "answerClarification", "buildChatContext", "expandChatOnReply", "cancelLoomStream",
    "askLoomStream", "askLoom", "recordRunStart", "recordRunSettle", "captureLiveTrace", "trackPendingHit", "resolvePendingHit",
    code + "\nreturn install();",
  )(
    document, window, (sel: string) => node(sel.slice(1)), localStorage,
    false, false, "idle",
    0, null, null,
    [], [], null, "sess-1", null, null,
    "__unassigned", "draft-key",
    stubs.setLoomReachable, stubs.setSphereState, stubs.renderStatusPill, stubs.isLoomConnectionError,
    stubs.addChatError, stubs.addChatMessage, stubs.cacheChatMessage, (bubble: any, text: string) => { bubble.textContent = text; },
    stubs.refreshSessions, stubs.refreshAgents, stubs.setWorkSession,
    stubs.renderWorkList, stubs.renderSessionBar, stubs.loadWorkArtifacts,
    stubs.getLoomStatus, stubs.answerClarification, stubs.buildChatContext, stubs.expandChatOnReply, cancelLoomStream,
    stubs.askLoomStream, stubs.askLoom, stubs.recordRunStart, stubs.recordRunSettle, stubs.captureLiveTrace, stubs.trackPendingHit, stubs.resolvePendingHit,
  );
  return { api, stubs, node, window, localStorage, cancelLoomStream };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

it("keeps original ownership when selection changes before unary fallback", async () => {
  const stubs = defaultStubs();
  let reject!: (e: Error) => void;
  stubs.askLoomStream.mockImplementation(() => new Promise((_r, r) => { reject = r; }));
  const { api } = await shell(stubs);
  api.setWorkItems([{ id: "w1", intent_id: "i1", autonomy: "collaborative" }]);
  api.setIntents([{ id: "i1", autonomy: "collaborative" }], "other-intent");
  api.setSelectedWorkId("w1");
  const pending = api.sendChat("hello");
  api.setSelectedWorkId("w2");
  reject(new Error("stream unavailable"));
  await pending;
  expect(stubs.askLoom.mock.calls[0].slice(6)).toEqual(["w1", "i1"]);
});

it("cancels intent-owned chat without work and reports only local closure", async () => {
  const { api, cancelLoomStream, stubs } = await shell();
  api.setIntents([{ id: "i1", autonomy: "assisted" }], "i1");
  void api.sendChat("hello");
  const [requestId, state] = [...api.getActiveStreams()][0] as [string, any];
  api.cancelInFlightForAutonomyLower([], "i1");
  expect(cancelLoomStream).toHaveBeenCalledWith(requestId);
  expect(state.finished).toBe(false);
  expect(state.msg.children.at(-1).textContent).toContain("Cancellation requested");
  api.handleStreamEvent({ requestId, kind: "cancelled" });
  expect(stubs.recordRunSettle).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: "unknown" }));
  expect(state.msg.children.at(-1).textContent).toContain("Server cancellation is not confirmed");
});

it("shows cancellation failure and never starts fallback after a cancellation request", async () => {
  const stubs = defaultStubs();
  let reject!: (e: Error) => void;
  stubs.askLoomStream.mockImplementation(() => new Promise((_r, r) => { reject = r; }));
  const { api, cancelLoomStream } = await shell(stubs);
  api.setSelectedWorkId("w1");
  const pending = api.sendChat("hello");
  const state = [...api.getActiveStreams().values()][0] as any;
  cancelLoomStream.mockRejectedValue(new Error("cancel unavailable"));
  api.cancelInFlightForAutonomyLower(["w1"], null);
  await tick();
  expect(state.msg.children.at(-1).textContent).toContain("Cancellation request failed");
  expect(state.finished).toBe(false);
  reject(new Error("stream startup failed"));
  await pending;
  expect(stubs.askLoom).not.toHaveBeenCalled();
  expect(api.getChatInFlight()).toBe(0);
});

it("warns for affected unary requests and still preserves their completed result", async () => {
  const stubs = defaultStubs();
  stubs.askLoomStream.mockRejectedValue(new Error("stream unavailable"));
  let resolve!: (value: unknown) => void;
  stubs.askLoom.mockImplementation(() => new Promise(r => { resolve = r; }));
  const { api, cancelLoomStream } = await shell(stubs);
  api.setSelectedWorkId("w1");
  const pending = api.sendChat("hello");
  await tick();
  api.cancelInFlightForAutonomyLower(["w1"], null);
  expect(cancelLoomStream).not.toHaveBeenCalled();
  expect(stubs.addChatError).toHaveBeenCalledWith(expect.stringContaining("cannot be cancelled from the IDE"));
  resolve({ text: "completed output" });
  await pending;
  expect(stubs.cacheChatMessage).toHaveBeenCalledWith("w1", "loom", "completed output");
  expect(stubs.recordRunSettle).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: "succeeded" }));
});

it("settles an early terminal event delivered before the invoke resolves (issue 016)", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  let resolveInvoke: () => void = () => {};
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>((r) => { resolveInvoke = r; });
  });
  const { api } = await shell(stubs);

  const pending = api.sendChat("hello");
  expect(api.getChatInFlight()).toBe(1);
  // The backend thread emitted its terminal while the invoke was still
  // awaiting — exactly the race issue 016 describes.
  api.handleStreamEvent({ requestId: sends[0], kind: "error", error: "Loom is unavailable at 127.0.0.1:5006. Start looms serve --http-port 5006." });
  expect(api.getChatInFlight()).toBe(0);
  resolveInvoke();
  await pending;

  expect(stubs.askLoom).not.toHaveBeenCalled();
  expect(stubs.addChatError).toHaveBeenCalled();
});

it("two overlapping sends settle independently and the counter never strands", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api } = await shell(stubs);

  void api.sendChat("first");
  void api.sendChat("second");
  expect(api.getChatInFlight()).toBe(2);

  api.handleStreamEvent({ requestId: sends[0], kind: "done" });
  await tick();
  expect(api.getChatInFlight()).toBe(1);

  api.handleStreamEvent({ requestId: sends[1], kind: "cancelled" });
  await tick();
  expect(api.getChatInFlight()).toBe(0);
});

it("a repeated terminal event settles once and never double-decrements", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api } = await shell(stubs);

  void api.sendChat("hello");
  api.handleStreamEvent({ requestId: sends[0], kind: "done" });
  api.handleStreamEvent({ requestId: sends[0], kind: "done" });
  await tick();
  expect(api.getChatInFlight()).toBe(0);
  const loomCaches = stubs.cacheChatMessage.mock.calls.filter((c: any[]) => c[1] === "loom");
  expect(loomCaches.length).toBe(1);
  expect(stubs.refreshAgents).toHaveBeenCalledTimes(1);
});

it("captures work, session and agent at send time and never adopts the newest session at completion", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api } = await shell(stubs);

  api.setSelectedWorkId("w1");
  api.setSelectedSessionId("sess-1");
  api.setSelectedAgentId("agent-2");
  void api.sendChat("hello");
  expect(stubs.askLoomStream).toHaveBeenCalledWith(
    expect.any(String), "hello", "sess-1", "agent-2", expect.anything(),
    undefined, undefined, "w1", null,
  );

  // The human switches work and session while the reply is in flight.
  api.setSelectedWorkId("w2");
  api.setSelectedSessionId("sess-other");
  api.handleStreamEvent({ requestId: sends[0], kind: "done" });
  await tick();
  // The reply belongs to the work it was sent from, not the selection.
  expect(stubs.cacheChatMessage).toHaveBeenCalledWith("w1", "loom", expect.any(String));
  // The work↔session link uses the captured pair, not the new selection.
  expect(stubs.setWorkSession).toHaveBeenCalledWith("w1", "sess-1");
});

it("without a captured session, completion reports the missing identity instead of guessing", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api } = await shell(stubs);
  api.setSelectedSessionId(null);
  void api.sendChat("hello");
  api.handleStreamEvent({ requestId: sends[0], kind: "done" });
  await tick();
  expect(stubs.setWorkSession).not.toHaveBeenCalled();
  expect(api.getActiveStreams().size).toBe(0);
});

it("a start rejection falls back to unary exactly once and never strands the counter", async () => {
  const stubs = defaultStubs();
  stubs.askLoomStream = vi.fn(async () => { throw new Error("Enter a message first."); });
  stubs.askLoom = vi.fn(async () => ({ text: "unary reply", session_id: "sess-1" }));
  const { api } = await shell(stubs);

  await api.sendChat("hello");
  expect(api.getChatInFlight()).toBe(0);
  expect(stubs.askLoom).toHaveBeenCalledTimes(1);
  expect(stubs.addChatMessage).toHaveBeenCalledWith("loom", "unary reply", expect.anything());
  expect(stubs.recordRunStart).toHaveBeenCalledTimes(1);
  expect(stubs.recordRunSettle).toHaveBeenCalledWith(
    "run-1",
    expect.objectContaining({ status: "succeeded", sessionId: "sess-1" }),
  );
});

it("skips the unary fallback when a terminal already settled before the rejection", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  let rejectInvoke: (e: Error) => void = () => {};
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>((_, rej) => { rejectInvoke = rej; });
  });
  const { api } = await shell(stubs);

  const pending = api.sendChat("hello");
  api.handleStreamEvent({ requestId: sends[0], kind: "done" });
  rejectInvoke(new Error("ipc failure"));
  await pending;
  expect(stubs.askLoom).not.toHaveBeenCalled();
  expect(api.getChatInFlight()).toBe(0);
});

it("keeps partial replies on error, marks them partial, and never overwrites a newer human draft", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api, node, localStorage } = await shell(stubs);

  void api.sendChat("hello");
  api.handleStreamEvent({ requestId: sends[0], kind: "progress", event: { partial_content: "Hel" } });
  // The human typed something new while the request was in flight.
  node("chat-text").value = "newer human draft";
  api.handleStreamEvent({ requestId: sends[0], kind: "error", error: "boom" });
  await tick();

  expect(stubs.cacheChatMessage).toHaveBeenCalledWith("__unassigned", "loom", "Hel", true);
  expect(node("chat-text").value).toBe("newer human draft");
  expect(localStorage.setItem).not.toHaveBeenCalled();
  expect(api.getChatInFlight()).toBe(0);
});

it("restores the failed draft only when the composer is still empty", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api, node, localStorage } = await shell(stubs);

  void api.sendChat("hello");
  api.handleStreamEvent({ requestId: sends[0], kind: "error", error: "boom" });
  expect(node("chat-text").value).toBe("hello");
  expect(localStorage.setItem).toHaveBeenCalledWith("draft-key", "hello");
});

it("a validation rejection is not treated as a disconnection (no re-probe, no offline flip)", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api, window } = await shell(stubs);

  void api.sendChat("hello");
  api.handleStreamEvent({
    requestId: sends[0],
    kind: "error",
    error: "rpc error: code = FailedPrecondition desc = session belongs to a different agent",
  });
  expect(stubs.setLoomReachable).not.toHaveBeenCalledWith(false);
  expect(window.setTimeout).not.toHaveBeenCalled();
  expect(api.getChatInFlight()).toBe(0);
});

it("a cancelled turn settles, keeps the partial note path, and goes idle", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api } = await shell(stubs);

  void api.sendChat("hello");
  api.handleStreamEvent({ requestId: sends[0], kind: "progress", event: { partial_content: "par" } });
  api.handleStreamEvent({ requestId: sends[0], kind: "cancelled" });
  expect(api.getChatInFlight()).toBe(0);
  expect(stubs.setSphereState).toHaveBeenCalledWith("idle");
});

it("writes exactly one run record per terminal and passes the stream cost (no double-charge)", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api } = await shell(stubs);

  void api.sendChat("hello");
  api.handleStreamEvent({
    requestId: sends[0],
    kind: "progress",
    event: { partial_content: "done text", cost: { total_cost_usd: 0.0042 } },
  });
  api.handleStreamEvent({ requestId: sends[0], kind: "done" });
  api.handleStreamEvent({ requestId: sends[0], kind: "done" });
  await tick();
  expect(stubs.recordRunStart).toHaveBeenCalledTimes(1);
  expect(stubs.recordRunSettle).toHaveBeenCalledTimes(1);
  expect(stubs.recordRunSettle).toHaveBeenCalledWith(
    "run-1",
    expect.objectContaining({ status: "succeeded", partial: false, costUsd: 0.0042 }),
  );
});

it("records cancelled and failed outcomes with partial flags", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api } = await shell(stubs);

  void api.sendChat("first");
  api.handleStreamEvent({ requestId: sends[0], kind: "progress", event: { partial_content: "par" } });
  api.handleStreamEvent({ requestId: sends[0], kind: "cancelled" });
  expect(stubs.recordRunSettle).toHaveBeenCalledWith(
    "run-1",
    expect.objectContaining({ status: "unknown", partial: true }),
  );

  void api.sendChat("second");
  api.handleStreamEvent({ requestId: sends[1], kind: "error", error: "boom" });
  expect(stubs.recordRunSettle).toHaveBeenCalledWith(
    "run-1",
    expect.objectContaining({ status: "failed", partial: false, error: "boom" }),
  );
});

it("captures the SSE completion event's trace_id into the run record and offers a trace button", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api } = await shell(stubs);

  void api.sendChat("hello");
  const state = [...api.getActiveStreams().values()][0] as any;
  // Intermediate events carry an empty trace_id: not a trace.
  api.handleStreamEvent({ requestId: sends[0], kind: "progress", event: { partial_content: "par", trace_id: "" } });
  expect(state.traceId).toBeNull();
  // The terminal COMPLETED event sets it (loom.proto WeaveProgress.trace_id, field 25);
  // a later event must not overwrite the first observation.
  api.handleStreamEvent({ requestId: sends[0], kind: "progress", event: { partial_content: "partwo", trace_id: "tr-first" } });
  api.handleStreamEvent({ requestId: sends[0], kind: "progress", event: { trace_id: "tr-second" } });
  expect(state.traceId).toBe("tr-first");
  api.handleStreamEvent({ requestId: sends[0], kind: "done" });
  await tick();
  expect(stubs.recordRunSettle).toHaveBeenCalledWith(
    "run-1",
    expect.objectContaining({ status: "succeeded", traceId: "tr-first", sessionId: "sess-1" }),
  );
  const traceBtn = state.msg.children.find((c: any) => c.className === "chat-trace");
  expect(traceBtn?.textContent).toBe("View trace ›");
  // The backend persists live spans itself: Desktop keeps no copy.
  expect(stubs.captureLiveTrace).not.toHaveBeenCalled();
});

it("keeps the completion event's trace_id on a failed streamed turn", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api } = await shell(stubs);

  void api.sendChat("hello");
  api.handleStreamEvent({ requestId: sends[0], kind: "progress", event: { partial_content: "par", trace_id: "tr-fail" } });
  api.handleStreamEvent({ requestId: sends[0], kind: "error", error: "boom" });
  expect(stubs.recordRunSettle).toHaveBeenCalledWith(
    "run-1",
    expect.objectContaining({ status: "failed", partial: true, traceId: "tr-fail" }),
  );
  // The backend persists the failed turn's spans; Desktop keeps no copy.
  expect(stubs.captureLiveTrace).not.toHaveBeenCalled();
});

it("leaves the run record's trace id null when the server records no trace", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api } = await shell(stubs);

  void api.sendChat("hello");
  const state = [...api.getActiveStreams().values()][0] as any;
  api.handleStreamEvent({ requestId: sends[0], kind: "progress", event: { partial_content: "done text" } });
  api.handleStreamEvent({ requestId: sends[0], kind: "done" });
  await tick();
  expect(stubs.recordRunSettle).toHaveBeenCalledWith(
    "run-1",
    expect.objectContaining({ status: "succeeded", traceId: null }),
  );
  expect(state.msg.children.some((c: any) => c.className === "chat-trace")).toBe(false);
  // Nothing is captured by Desktop in any case.
  expect(stubs.captureLiveTrace).not.toHaveBeenCalled();
});


it("keeps the Stop control when the finished request was not the only stream (review #11)", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api } = await shell(stubs);

  void api.sendChat("first");
  void api.sendChat("second");
  // Finish the SECOND request first: the first is still running, and the
  // Stop handle must move to it instead of disappearing.
  api.handleStreamEvent({ requestId: sends[1], kind: "done" });
  await tick();
  expect(api.getChatInFlight()).toBe(1);
  expect(api.getActiveStreamId()).toBe(sends[0]);
});

it("passes the active intent's budget to the stream path (W-1)", async () => {
  const stubs = defaultStubs();
  const streamArgs: unknown[][] = [];
  stubs.askLoomStream = vi.fn((...args: unknown[]) => {
    streamArgs.push(args);
    return new Promise<void>(() => {});
  });
  const { api } = await shell(stubs);
  api.setSelectedWorkId("w1");
  api.setWorkItems([{ id: "w1", intent_id: "i1", autonomy: "collaborative" }]);
  api.setIntents([{ id: "i1", autonomy: "collaborative", max_rounds: 4, timeout_seconds: 120 }], "i1");
  void api.sendChat("hello");
  // sendChat(...) => askLoomStream(requestId, message, sessionId, agentId, context, maxRounds, timeoutSeconds)
  expect(streamArgs[0][5]).toBe(4);
  expect(streamArgs[0][6]).toBe(120);
});

it("passes the active intent's budget to the unary fallback path (W-1)", async () => {
  const stubs = defaultStubs();
  stubs.askLoomStream = vi.fn(() => Promise.reject(new Error("validation")));
  const { api } = await shell(stubs);
  api.setSelectedWorkId("w1");
  api.setWorkItems([{ id: "w1", intent_id: "i1", autonomy: "collaborative" }]);
  api.setIntents([{ id: "i1", autonomy: "collaborative", max_rounds: 3, timeout_seconds: 90 }], "i1");
  void api.sendChat("hello");
  await tick();
  expect(stubs.askLoom).toHaveBeenCalledWith(
    "hello", "sess-1", undefined, expect.anything(), 3, 90, "w1", "i1",
  );
});

it("cancelled turns keep their partial output marked partial (review #10)", async () => {
  const stubs = defaultStubs();
  const sends: string[] = [];
  stubs.askLoomStream = vi.fn((requestId: string) => {
    sends.push(requestId);
    return new Promise<void>(() => {});
  });
  const { api } = await shell(stubs);

  void api.sendChat("hello");
  api.handleStreamEvent({ requestId: sends[0], kind: "progress", event: { partial_content: "partial value" } });
  api.handleStreamEvent({ requestId: sends[0], kind: "cancelled" });
  expect(stubs.cacheChatMessage).toHaveBeenCalledWith("__unassigned", "loom", "partial value", true);
});

it("sends the governing work and intent identifiers on the stream path (QC-01/W-2)", async () => {
  const stubs = defaultStubs();
  const { api } = await shell(stubs);
  api.setSelectedWorkId("w1");
  void api.sendChat("hello");
  await tick();
  const args = stubs.askLoomStream.mock.calls.at(-1);
  expect(args?.[7]).toBe("w1");
  expect(args?.[8]).toBeNull();
});

it("a Manual convenience refusal never invokes the backend and keeps the draft", async () => {
  const stubs = defaultStubs();
  const { api, localStorage } = await shell(stubs);
  api.setIntents([{ id: "i1", autonomy: "manual" }], "i1");

  await api.sendChat("do a thing");
  expect(stubs.askLoomStream).not.toHaveBeenCalled();
  expect(stubs.askLoom).not.toHaveBeenCalled();
  expect(api.getChatInFlight()).toBe(0);
  expect(stubs.addChatError).toHaveBeenCalled();
  const msg = String(stubs.addChatError.mock.calls.at(-1)?.[0] ?? "");
  expect(msg).toContain("Manual autonomy forbids agent chat");
  expect(localStorage.setItem).toHaveBeenCalledWith("draft-key", "do a thing");
});

it("a Manual-autonomy send is rejected at the boundary and settles", async () => {
  const stubs = defaultStubs();
  const admission = new Error(
    "Manual autonomy forbids agent chat. Raise the work item's autonomy to Assisted or higher to let the agent act — or do it by hand.",
  );
  stubs.askLoomStream = vi.fn(() => Promise.reject(admission));
  stubs.askLoom = vi.fn(() => Promise.reject(admission));
  const { api } = await shell(stubs);

  await api.sendChat("do a thing");
  expect(api.getChatInFlight()).toBe(0);
  expect(stubs.addChatError).toHaveBeenCalled();
  const msg = String(stubs.addChatError.mock.calls.at(-1)?.[0] ?? "");
  expect(msg).toContain("Manual autonomy forbids agent chat");
});

it("keeps streaming tokens, scroll, draft and one settlement while navigating", async () => {
 const {api,node,stubs}=await shell();
 api.setSelectedWorkId("w1");
 void api.sendChat("stream while navigating");
 const [requestId,state]=[...api.getActiveStreams()][0] as [string,any];
 const panel=node("chat-panel"), log=node("chat-log");
 node("chat-text").value="draft during stream";
 api.handleStreamEvent({requestId,kind:"progress",event:{partial_content:"first "}});
 api.handleStreamEvent({requestId,kind:"progress",event:{is_tool_started:true,tool_call_id:"tool-1",tool_name:"read"}});
 const tool=state.toolLines.get("tool-1");
 log.scrollTop=37;
 api.setMode("code");
 expect(panel.parentElement).toBe(node("right-col"));
 expect(log.scrollTop).toBe(37);
 api.handleStreamEvent({requestId,kind:"progress",event:{partial_content:"first second "}});
 api.setMode("spatial");
 expect(panel.parentElement).toBe(node("spatial-chat-slot"));
 expect(api.getActiveStreams().get(requestId)).toBe(state);
 expect(state.text).toBe("first second ");
 api.handleStreamEvent({requestId,kind:"progress",event:{is_tool_completed:true,tool_call_id:"tool-1",tool_name:"read",tool_success:true}});
 expect(state.toolLines.get("tool-1")).toBe(tool);
 expect(tool.textContent).toContain("done");
 expect(node("chat-text").value).toBe("draft during stream");
 api.handleStreamEvent({requestId,kind:"progress",event:{partial_content:"first second third"}});
 api.handleStreamEvent({requestId,kind:"done"});
 api.handleStreamEvent({requestId,kind:"done"});
 await tick();
 expect(stubs.cacheChatMessage).toHaveBeenCalledWith("w1","loom","first second third");
 expect(stubs.recordRunSettle).toHaveBeenCalledTimes(1);
 expect(api.getChatInFlight()).toBe(0);
});

it("keeps an active reply and draft when chat is closed and reopened", async () => {
  const { api, node, stubs } = await shell();
  api.setSelectedWorkId("w1");
  void api.sendChat("continue while closed");
  const [requestId, state] = [...api.getActiveStreams()][0] as [string, any];
  const panel = node("chat-panel"), log = node("chat-log");
  node("chat-text").value = "unsent draft";
  log.scrollTop = 37;
  api.closeRight(false);
  expect(panel.hidden).toBe(true);
  api.handleStreamEvent({ requestId, kind: "progress", event: { partial_content: "received while closed" } });
  expect(panel.hidden).toBe(true);
  api.openRight("conversation");
  expect(panel.hidden).toBe(false);
  expect(api.getActiveStreams().get(requestId)).toBe(state);
  expect(state.bubble.textContent).toBe("received while closed");
  expect(state.msg.parentElement).toBe(log);
  expect(node("chat-text").value).toBe("unsent draft");
  expect(stubs.askLoomStream).toHaveBeenCalledTimes(1);
  api.handleStreamEvent({ requestId, kind: "done" });
  await tick();
  expect(stubs.cacheChatMessage).toHaveBeenCalledWith("w1", "loom", "received while closed");
  expect(stubs.recordRunSettle).toHaveBeenCalledTimes(1);
});
