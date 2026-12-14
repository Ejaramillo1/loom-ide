import { describe, expect, it } from "vitest";
import type { ImportedTraceGroup, KnowledgeNote, Session } from "./api";
import { buildGraphModel, filterModel, layoutModel, lineageStates, mirrorKey, neighbourhood, type LineageState } from "./knowledge-graph-model";

const note = (id: string, kind: string, title: string, body = ""): KnowledgeNote => ({
  meta: { id, kind, title, created: 0, modified: 0, author: "", source: "", status: "active", version: 1 }, body, path: `${id}.md`, original: body,
});
const session = (id: string, agent_id = "", agent_name = ""): Session => ({ id, name: "", state: "active", agent_id, agent_name, updated_at: 0, conversation_count: 1 });
const group = (project: string, agent: string, s: string, count: number): ImportedTraceGroup => ({ project, agent, session: s, count, referenced: 0, latest_start_us: 0 });

describe("knowledge graph model", () => {
  it("scopes a project to its recorded entities without folding sessions or leaking trace queries", () => {
    const groups = [
      ...Array.from({ length: 20 }, (_, i) => group("p", "shared-agent", `s${i}`, 1)),
      group("other", "shared-agent", "other-session", 50),
      group("other", "other-agent", "s0", 50),
    ];
    const m = buildGraphModel({
      notes: [note("unrelated", "memory", "Other"), note("related", "session", "s0", "Loom ID: s0")],
      edges: [], sessions: [session("s0", "other-agent"), session("unrelated")], groups, scope: { project: "p" },
    });
    expect(m.nodes.filter((n) => n.kind === "project").map((n) => n.label)).toEqual(["p"]);
    expect(m.nodes.filter((n) => n.kind === "session")).toHaveLength(20);
    expect(m.nodes.some((n) => n.kind === "more" || n.id === "agent:other-agent" || n.id === "session:other-session" || n.kind === "note")).toBe(false);
    expect(m.nodes.find((n) => n.id === "agent:shared-agent")!.traces).toBe(20);
    expect(m.nodes.find((n) => n.id === "session:s0")!.noteId).toBe("related");
    expect(m.nodes.every((n) => n.query?.project === "p")).toBe(true);
    expect(m.edges.every((e) => m.nodes.some((n) => n.id === e.from) && m.nodes.some((n) => n.id === e.to))).toBe(true);
  });

  it("scopes an agent or session to its lineage, hiding siblings and narrowing trace queries", () => {
    const groups = [group("p", "a1", "s1", 3), group("p", "a1", "s2", 2), group("p", "a2", "s3", 7), group("q", "a1", "s4", 1)];
    const agent = buildGraphModel({ notes: [], edges: [], sessions: [], groups, scope: { project: "p", agent: "a1" } });
    expect(agent.nodes.map((n) => n.id).sort()).toEqual(["agent:a1", "project:p", "session:s1", "session:s2"]);
    expect(agent.nodes.every((n) => n.query?.project === "p" && n.query?.agent === "a1")).toBe(true);
    const sess = buildGraphModel({ notes: [], edges: [], sessions: [], groups, scope: { project: "p", agent: "a1", session: "s1" } });
    expect(sess.nodes.map((n) => n.id).sort()).toEqual(["agent:a1", "project:p", "session:s1"]);
    const loom = buildGraphModel({ notes: [], edges: [], sessions: [session("sess_a", "weaver"), session("sess_b", "other")], groups: [], scope: { session: "sess_a" } });
    expect(loom.nodes.map((n) => n.id).sort()).toEqual(["agent:weaver", "session:sess_a"]);
  });

  it("merges synced mirror notes with the Loom entity they record", () => {
    expect(mirrorKey(note("n1", "session", "sess_a", "Loom ID: sess_a\nstate: active"))).toBe("session:sess_a");
    expect(mirrorKey(note("n2", "memory", "x", "Loom ID: sess_a"))).toBeNull();
    const m = buildGraphModel({ notes: [note("n1", "session", "sess_a", "Loom ID: sess_a"), note("n2", "agent", "weaver", "Loom ID: weaver")], edges: [], sessions: [session("sess_a", "weaver", "weaver")] });
    expect(m.nodes.map((n) => [n.id, n.noteId, n.sources.join("+")])).toEqual([
      ["session:sess_a", "n1", "vault+loom"], ["agent:weaver", "n2", "vault+loom"],
    ]);
    expect(m.edges).toEqual([{ from: "agent:weaver", to: "session:sess_a", kind: "ran" }]);
  });

  it("links only recorded attributes and counts traces; sessions without traces stay at zero", () => {
    const m = buildGraphModel({
      notes: [], edges: [], sessions: [session("sess_a", "weaver"), session("sess_b")],
      groups: [group("p", "bot", "sess_a", 3), group("p", "", "", 100), group("p", "bot", "", 2)],
    });
    const byId = new Map(m.nodes.map((n) => [n.id, n]));
    expect(byId.get("session:sess_a")!.traces).toBe(3);
    expect(byId.get("session:sess_b")!.traces).toBe(0);
    expect(byId.get("project:p")!.traces).toBe(105);
    expect(m.edges).toContainEqual({ from: "agent:bot", to: "session:sess_a", kind: "ran", count: 3 });
    expect(m.edges).toContainEqual({ from: "project:p", to: "agent:bot", kind: "traces", count: 5 });
    expect(m.edges.some((e) => e.to === "session:sess_b")).toBe(false);
  });

  it("draws ownership as Project → Agent → Session, linking a project to a session only when no agent is recorded", () => {
    const groups = [group("p", "a1", "s1", 3), group("p", "a1", "s2", 2), group("p", "", "s3", 4), group("p", "", "s1", 1)];
    for (const scope of [undefined, { project: "p" }, { project: "p", agent: "a1" }, { project: "p", agent: "a1", session: "s1" }]) {
      const m = buildGraphModel({ notes: [], edges: [], sessions: [], groups, scope });
      const pairs = m.edges.map((e) => `${e.from}>${e.to}`);
      expect(pairs).toContain("project:p>agent:a1");
      expect(pairs).toContain("agent:a1>session:s1");
      expect(pairs).not.toContain("project:p>session:s1");
      expect(pairs).not.toContain("project:p>session:s2");
      if (!scope?.agent) expect(pairs).toContain("project:p>session:s3");
    }
  });

  it("maps lineage answers to distinct states; unanswered IDs stay unknown with the reason", () => {
    const ok = lineageStates(["a", "b", "c", "d", "e"], {
      supported: true, rejected: [], failed: [], error: null,
      records: [
        { session_id: "a", status: "parent_recorded", parent_session_id: "p" },
        { session_id: "b", status: "no_parent_recorded" },
        { session_id: "c", status: "unavailable" },
        { session_id: "d", status: "unrecognized" },
      ],
    });
    expect(ok.get("a")).toEqual({ state: "parent", parent: "p" });
    expect(ok.get("b")).toEqual({ state: "none" });
    expect(ok.get("c")).toEqual({ state: "unavailable" });
    expect(ok.get("d")?.state).toBe("unknown");
    expect(ok.get("e")?.state).toBe("unknown");
    // An older Loom (404) is unknown lineage for every session, never "no parent".
    const old = lineageStates(["a"], { supported: false, records: [], rejected: [], failed: ["a"], error: "Loom returned HTTP 404: Not Found" });
    expect(old.get("a")).toMatchObject({ state: "unknown", reason: expect.stringContaining("no lineage lookup") });
    expect(lineageStates(["a"], null, "Connection refused").get("a")).toMatchObject({ state: "unknown", reason: expect.stringContaining("Connection refused") });
  });

  it("draws only recorded parent links, as their own edge kind, with outside parents as lineage-only nodes", () => {
    const groups = [group("p", "a1", "s1", 3), group("p", "a1", "s2", 2), group("p", "a1", "s3", 1)];
    const lineage = new Map<string, LineageState>([
      ["s2", { state: "parent", parent: "s1" }],
      ["s3", { state: "parent", parent: "ext" }],
      ["s1", { state: "none" }],
    ]);
    const m = buildGraphModel({ notes: [], edges: [], sessions: [], groups, lineage });
    const parents = m.edges.filter((e) => e.kind === "parent").map((e) => `${e.from}>${e.to}`);
    expect(parents.sort()).toEqual(["session:ext>session:s3", "session:s1>session:s2"]);
    const ext = m.nodes.find((n) => n.id === "session:ext")!;
    expect(ext).toMatchObject({ lineageOnly: true, traces: 0, sources: ["lineage"] });
    expect(ext.query).toBeUndefined();
    expect(m.nodes.find((n) => n.id === "session:s1")!.lineage).toEqual({ state: "none" });
    // Ownership is untouched by lineage.
    expect(m.edges.filter((e) => e.kind === "ran").length).toBe(3);
    // Without lineage answers nothing is linked, whatever names or order suggest.
    expect(buildGraphModel({ notes: [], edges: [], sessions: [], groups }).edges.some((e) => e.kind === "parent")).toBe(false);
    // A scoped session keeps its recorded parent; siblings stay hidden.
    const scoped = buildGraphModel({ notes: [], edges: [], sessions: [], groups, lineage, scope: { project: "p", agent: "a1", session: "s3" } });
    expect(scoped.nodes.map((n) => n.id)).toEqual(expect.arrayContaining(["session:s3", "session:ext"]));
    expect(scoped.nodes.map((n) => n.id)).not.toContain("session:s2");
    const inScopeParent = buildGraphModel({ notes: [], edges: [], sessions: [], groups, lineage, scope: { project: "p", agent: "a1", session: "s2" } });
    expect(inScopeParent.nodes.find((n) => n.id === "session:s1")).toMatchObject({ outOfScope: true, lineageOnly: false });
    expect(scoped.nodes.find((n) => n.id === "session:ext")).toMatchObject({ lineageOnly: true });
    // The view loads only the scope's groups; overview session IDs still mark a parent as imported.
    const narrowed = buildGraphModel({ notes: [], edges: [], sessions: [], groups: [groups[1]], knownSessions: ["s1"], lineage, scope: { project: "p", agent: "a1", session: "s2" } });
    expect(narrowed.nodes.find((n) => n.id === "session:s1")).toMatchObject({ outOfScope: true, lineageOnly: false });
    // Sessions in a parent link are never folded away.
    const folded = buildGraphModel({ notes: [], edges: [], sessions: [], groups: [group("p", "", "x0", 9), group("p", "", "x1", 1)], lineage: new Map([["x1", { state: "parent", parent: "x0" }]]), sessionCap: 0 });
    expect(folded.edges.some((e) => e.kind === "parent" && e.to === "session:x1")).toBe(true);
  });

  it("folds the imported-only session tail into one reachable node", () => {
    const groups = Array.from({ length: 5 }, (_, i) => group("p", "", `s${i}`, 10 - i));
    const m = buildGraphModel({ notes: [], edges: [], sessions: [session("s4")], groups, sessionCap: 2 });
    const ids = m.nodes.map((n) => n.id);
    expect(ids).toEqual(expect.arrayContaining(["session:s0", "session:s1", "session:s4", "more:project:p"]));
    expect(ids).not.toContain("session:s2");
    expect(m.nodes.find((n) => n.kind === "more")!.hidden).toEqual(["s2", "s3"]);
  });

  it("resolves a Loom session's agent name to the synced Loom agent UUID, keeping imported agents apart", () => {
    const m = buildGraphModel({
      notes: [note("n2", "agent", "weaver", "Loom ID: ba16")], edges: [], sessions: [session("sess_a", "weaver")],
      groups: [group("p", "weaver", "", 4)],
    });
    expect(m.edges).toContainEqual({ from: "agent:ba16", to: "session:sess_a", kind: "ran" });
    expect(m.nodes.find((n) => n.id === "agent:ba16")!.sources).toEqual(["vault", "loom"]);
    expect(m.nodes.find((n) => n.id === "agent:weaver")!.sources).toEqual(["imported"]);
  });

  it("focus keeps recorded neighbours; filters and layout stay in columns", () => {
    const m = buildGraphModel({ notes: [note("x", "memory", "Unrelated")], edges: [], sessions: [session("sess_a", "weaver")] });
    expect(neighbourhood(m, "agent:weaver").nodes.map((n) => n.id).sort()).toEqual(["agent:weaver", "session:sess_a"]);
    expect(filterModel(m, new Set(["note"]), "").nodes.map((n) => n.id)).toEqual(["note:x"]);
    const { placed } = layoutModel(m);
    const x = (id: string) => placed.find((p) => p.node.id === id)!.x;
    expect(x("agent:weaver")).toBeLessThan(x("session:sess_a"));
    expect(x("session:sess_a")).toBeLessThan(x("note:x"));
  });
});
