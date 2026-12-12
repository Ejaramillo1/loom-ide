// Executions → imported trace browser.
//
// Loom has no list-traces RPC. The list comes from a read-only index of the
// local import export (src-tauri/src/trace_index.rs); each trace is opened
// from a Loom server through get_trace, either the connected Loom or the
// in-app trace source (loopback only, persisted locally).

import {
  listImportedTraces,
  listSessions,
  type ImportedTrace,
  type ImportedTracePage,
  type ImportedTraceQuery,
  type Session,
  type Trace,
  type TraceFacet,
  type TraceSpan,
} from "./api";

export const TRACE_SOURCE_KEY = "loom.traceSource";
const PAGE = 50;

/** Select the saved archive, the connected Loom, or a loopback trace source. */
export function normalizeTraceSource(raw: string): { addr: string } | { error: string } {
  let s = raw.trim().replace(/^http:\/\//i, "").replace(/\/+$/, "");
  if (!s) return { addr: "" };
  if (s.toLowerCase() === "archive") return { addr: "archive" };
  const m = /^(\[::1\]|127(?:\.\d{1,3}){3}|localhost):(\d{1,5})$/i.exec(s);
  const port = m ? Number(m[2]) : 0;
  if (!m || port < 1 || port > 65535 || (m[1].startsWith("127") && m[1].split(".").some((o) => Number(o) > 255))) {
    return { error: "Use archive or a loopback address such as 127.0.0.1:15306." };
  }
  s = m[1].toLowerCase() === "localhost" ? `127.0.0.1:${port}` : `${m[1]}:${port}`;
  return { addr: s };
}

export function formatTraceDuration(us: number): string {
  if (!Number.isFinite(us) || us <= 0) return "—";
  if (us < 1000) return `${us} µs`;
  if (us < 1_000_000) return `${Math.round(us / 1000)} ms`;
  return `${(us / 1_000_000).toFixed(1)} s`;
}

/** For presence-aware trace/span durations; the import index uses zero as an unknown sentinel. */
export function formatRecordedDuration(us: number | null | undefined): string {
  if (us === null || us === undefined) return "not recorded";
  return us === 0 ? "0 µs" : formatTraceDuration(us);
}

export function formatIndexedTraceDuration(startUs: number | undefined, durationUs: number): string {
  return startUs === undefined || startUs <= 0 ? "—" : formatTraceDuration(durationUs);
}

export function formatTraceSumDuration(us: number | null | undefined): string {
  if (us === null || us === undefined) return "not recorded";
  return us >= 0 && us < 1000 ? `${us / 1000} ms` : formatTraceDuration(us);
}

export function formatTraceNodeDuration(us: number, source: "index" | "trace", startUs?: number): string {
  return source === "index" ? `indexed span range ${formatIndexedTraceDuration(startUs, us)}` : `span sum ${formatTraceSumDuration(us)}`;
}

export function recordedTraceDurationUs(trace: Pick<Trace, "total_duration_ms">): number | undefined {
  return typeof trace.total_duration_ms === "number" ? trace.total_duration_ms * 1000 : undefined;
}

export function formatTraceStart(us: number): string {
  if (!Number.isFinite(us) || us <= 0) return "—";
  const d = new Date(us / 1000);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Loom sessions paired with how many imported traces carry their ID. */
export function linkSessions(sessions: Session[], recorded: TraceFacet[]): { session: Session; linked: number }[] {
  const counts = new Map(recorded.map((f) => [f.value, f.count]));
  return sessions
    .map((session) => ({ session, linked: counts.get(session.id) ?? 0 }))
    .sort((a, b) => b.linked - a.linked || b.session.updated_at - a.session.updated_at);
}

export function describeIndexError(message: string): { text: string; state: string } {
  if (/needs the Tauri app/.test(message)) return { text: "Imported traces are read by the desktop app.", state: "desktop" };
  if (/TRACE_INDEX_MISSING/.test(message)) {
    return { text: "No imported traces on this machine. The list reads %LOCALAPPDATA%\\loom-trace-import\\traces.jsonl (or LOOM_TRACE_IMPORT_DIR).", state: "missing" };
  }
  return { text: `Imported traces could not be read: ${message}`, state: "error" };
}

/**
 * The graph levels an imported trace was recorded under, from its index entry
 * only. Empty fields stay absent (no level, no edge); `from` is the deepest
 * recorded level's node ID, or null when the trace has no recorded association.
 */
/**
 * The session a live trace ran in, from GetTrace (Trace.session_id, proto
 * field 2, populated from the first span's session.id attribute). Blank
 * means the server recorded no session for this trace — never fall back
 * to another trace's session, and never to the session the IDE happened
 * to have selected: a trace belongs to exactly the session its own
 * record names, or to none. Callers use this to resolve an opened trace
 * to its session when the imported index has no association for it.
 */
export function liveTraceSessionId(trace: Pick<Trace, "session_id"> | null | undefined): string | null {
  const id = trace?.session_id?.trim();
  return id ? id : null;
}

/**
 * Whether a live trace arrived with only its root span recorded. The backend
 * stores spans only when they complete, and the Weave/StreamWeave root span
 * completes when the handler returns — after its children complete — so a
 * live execution whose record holds only the root is an incomplete record:
 * the children were never recorded (never started, dropped, or recorded
 * under another trace ID; ChatGPT Desktop is investigating the backend
 * side). A single root with no children is still a valid hierarchy (Step
 * 4.1) — this fact names what the record holds, it does not add spans, guess
 * children, or re-parent anything. A stored live capture keeps showing it
 * until a re-capture stores more spans, so a capture never masquerades as
 * complete. Imported traces are historical records, not backend returns,
 * and are never flagged. `source` is the trace source the trace was opened
 * with ("archive" for imported, an address or "" for the connected Loom);
 * `read_from`, when present, is authoritative and wins over it.
 */
export function liveTraceRootOnly(
  trace: Pick<Trace, "spans" | "root_span" | "read_from"> | null | undefined,
  source?: string | null,
): boolean {
  if (!trace) return false;
  const byId = new Map<string, TraceSpan>();
  for (const s of trace.spans ?? []) if (s && !byId.has(s.id)) byId.set(s.id, s);
  if (trace.root_span && !byId.has(trace.root_span.id)) byId.set(trace.root_span.id, trace.root_span);
  if (byId.size !== 1) return false;
  const [only] = [...byId.values()];
  if (!only || only.parent_id) return false;
  const from = trace.read_from ?? "";
  if (/saved archive|\(JSONL\)/.test(from)) return false;
  if (from) return true;
  return source !== "archive";
}

export function recordedTraceScope(t: Pick<ImportedTrace, "project" | "agent" | "session"> | null | undefined) {
  const levels: { kind: "project" | "agent" | "session"; value: string }[] = [];
  for (const kind of ["project", "agent", "session"] as const) {
    const value = t?.[kind]?.trim();
    if (value) levels.push({ kind, value });
  }
  const last = levels[levels.length - 1];
  return { levels, from: last ? `${last.kind}:${last.value}` : null };
}

/**
 * The experiment-reference fact the index recorded for a trace: only whether
 * its ID appears in a loom-experiments file (not which experiment). A trace
 * with no index entry has no recorded fact, so it is unknown, never "none".
 */
export function experimentReference(t: Pick<ImportedTrace, "referenced"> | { referenced?: boolean } | null | undefined): string {
  if (typeof t?.referenced !== "boolean") return "Unknown: not in the imported index";
  return t.referenced ? "Referenced in loom-experiments" : "No reference found in loom-experiments";
}

/** The index entry for exactly this trace ID (search matches substrings). */
export function exactIndexedTrace(items: ImportedTrace[], id: string): ImportedTrace | null {
  const want = id.trim();
  const canonical = (value: string) => /^[0-9a-f]{32}$/i.test(value) ? value.toLowerCase() : value;
  return items.find((t) => canonical(t.trace_id) === canonical(want)) ?? null;
}

/**
 * The index entry for a typed trace ID, found by the index's exact-ID filter
 * (applied before paging) rather than one page of substring search hits.
 * Anything that is not an exact match is still rejected here.
 */
export async function lookupIndexedTrace(list: (q: ImportedTraceQuery) => Promise<ImportedTracePage>, id: string): Promise<ImportedTrace | null> {
  const want = id.trim();
  if (!want) return null;
  const page = await list({ traceId: want, offset: 0, limit: 1 });
  return exactIndexedTrace(page.items, want);
}

type Filters = { search: string; project: string; agent: string; session: string; referencedOnly: boolean; offset: number };

export function installTraceBrowser(openTrace: (traceId: string, source: string, recorded?: ImportedTrace) => void) {
  const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const sourceInput = el<HTMLInputElement>("trace-source");
  const sourceHint = el("trace-source-hint");
  const status = el("trace-browser-status");
  const rows = el("trace-browser-rows");
  const empty = el("trace-browser-empty");
  const range = el("trace-browser-range");
  const prev = el<HTMLButtonElement>("trace-browser-prev");
  const next = el<HTMLButtonElement>("trace-browser-next");
  const search = el<HTMLInputElement>("trace-browser-search");
  const referenced = el<HTMLInputElement>("trace-browser-referenced");
  const referencedLabel = el("trace-browser-referenced-label");
  const active = el("trace-browser-active");

  const f: Filters = { search: "", project: "", agent: "", session: "", referencedOnly: false, offset: 0 };
  let source = "";
  try { source = localStorage.getItem(TRACE_SOURCE_KEY) ?? ""; } catch { /* storage unavailable */ }
  const initial = normalizeTraceSource(source);
  source = "addr" in initial ? initial.addr : "";
  sourceInput.value = source;
  let page: ImportedTracePage | null = null;
  let loomSessions: Session[] | null = null;
  let loomSessionsError = "";
  let generation = 0;
  let started = false;
  let debounce = 0;

  const say = (text: string, state = "") => { status.textContent = text; status.dataset.state = state; };
  const readsFrom = () => source === "archive" ? "opened from the saved archive" : source ? `opened from ${source} (trace source)` : "opened from the connected Loom";

  function facetButton(f2: TraceFacet, current: string, pick: (v: string) => void, label = f2.value) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "trace-facet";
    b.setAttribute("aria-pressed", String(current === f2.value));
    b.title = f2.value;
    b.append(Object.assign(document.createElement("span"), { className: "trace-facet-name", textContent: label }),
      Object.assign(document.createElement("span"), { className: "trace-facet-count", textContent: f2.count.toLocaleString() }));
    b.addEventListener("click", () => pick(current === f2.value ? "" : f2.value));
    return b;
  }

  function renderGroups() {
    if (!page) return;
    el("trace-browser-projects").replaceChildren(...page.projects.map((p) => facetButton(p, f.project, (v) => setFilter({ project: v }))));
    el("trace-browser-agents").replaceChildren(...page.agents.map((a) => facetButton(a, f.agent, (v) => setFilter({ agent: v }))));
    const recorded = el("trace-browser-sessions");
    recorded.replaceChildren(...page.sessions.map((s) => facetButton(s, f.session, (v) => setFilter({ session: v }))));
    el("trace-browser-sessions-empty").hidden = page.sessions.length > 0;
    renderLoomSessions();
  }

  function renderLoomSessions() {
    const host = el("trace-browser-loom-sessions");
    const note = el("trace-browser-loom-sessions-note");
    if (loomSessions === null) {
      host.replaceChildren();
      note.hidden = false;
      note.textContent = loomSessionsError || "Loading sessions from the connected Loom…";
      return;
    }
    note.hidden = loomSessions.length > 0;
    note.textContent = "The connected Loom has no sessions.";
    const linked = linkSessions(loomSessions, page?.sessions ?? []);
    host.replaceChildren(...linked.map(({ session, linked: n }) => {
      const name = session.name || session.id;
      if (n === 0) {
        const row = document.createElement("div");
        row.className = "trace-facet trace-facet-static";
        row.title = session.id;
        row.append(Object.assign(document.createElement("span"), { className: "trace-facet-name", textContent: name }),
          Object.assign(document.createElement("span"), { className: "trace-facet-none", textContent: "no linked traces" }));
        return row;
      }
      return facetButton({ value: session.id, count: n }, f.session, (v) => setFilter({ session: v }), name);
    }));
  }

  function renderRows() {
    if (!page) return;
    rows.replaceChildren(...page.items.map((t) => row(t)));
    empty.hidden = page.items.length > 0;
    empty.textContent = page.total_traces === 0 ? "The import file has no traces." : "No imported traces match these filters.";
    const end = page.offset + page.items.length;
    range.textContent = page.matched ? `${(page.offset + 1).toLocaleString()}–${end.toLocaleString()} of ${page.matched.toLocaleString()}` : "0 of 0";
    prev.disabled = page.offset === 0;
    next.disabled = end >= page.matched;
    referencedLabel.textContent = `Referenced in loom-experiments (${page.referenced_count.toLocaleString()})`;
    referenced.disabled = page.referenced_count === 0 && !f.referencedOnly;
    const chips: string[] = [];
    if (f.project) chips.push(`project ${f.project}`);
    if (f.agent) chips.push(`agent ${f.agent}`);
    if (f.session) chips.push(`session ${f.session}`);
    active.hidden = chips.length === 0;
    el("trace-browser-active-text").textContent = chips.join(" · ");
  }

  function row(t: ImportedTrace) {
    const tr = document.createElement("tr");
    const open = () => openTrace(t.trace_id, source, t);
    const name = document.createElement("button");
    name.type = "button";
    name.className = "trace-row-open";
    name.textContent = t.root_name || "(unnamed root)";
    name.title = `Open trace ${t.trace_id}`;
    name.addEventListener("click", open);
    const id = Object.assign(document.createElement("span"), { className: "trace-row-id", textContent: t.trace_id });
    const first = document.createElement("td");
    first.append(name, id);
    if (t.referenced) first.append(Object.assign(document.createElement("span"), { className: "trace-row-tag", textContent: "experiment" }));
    if (t.has_error) first.append(Object.assign(document.createElement("span"), { className: "trace-row-tag", textContent: "error" }));
    const cell = (text: string, cls = "") => Object.assign(document.createElement("td"), { textContent: text, className: cls, title: text });
    tr.append(first, cell(t.project || "—"), cell(t.agent || "—", "trace-row-agent"), cell(String(t.span_count), "num"),
      cell(formatTraceStart(t.start_us)), cell(formatIndexedTraceDuration(t.start_us, t.duration_us), "num"));
    tr.addEventListener("click", (ev) => { if (ev.target === tr || (ev.target as HTMLElement).tagName === "TD") open(); });
    return tr;
  }

  async function load() {
    const gen = ++generation;
    if (!page) say("Indexing imported traces (read-only, first load reads the whole export)…", "loading");
    try {
      const next = await listImportedTraces({
        search: f.search, project: f.project, agent: f.agent, session: f.session,
        referencedOnly: f.referencedOnly, offset: f.offset, limit: PAGE,
      });
      if (gen !== generation) return;
      page = next;
      say(`Imported traces · ${next.total_traces.toLocaleString()} traces, ${next.total_spans.toLocaleString()} spans from ${next.source_path} (read-only index) · ${readsFrom()}`
        + (next.skipped_lines ? ` · ${next.skipped_lines.toLocaleString()} unreadable lines skipped` : ""));
      renderGroups();
      renderRows();
    } catch (err) {
      if (gen !== generation) return;
      const problem = describeIndexError(err instanceof Error ? err.message : String(err));
      say(problem.text, problem.state);
      page = null;
      rows.replaceChildren();
      empty.hidden = false;
      empty.textContent = "No imported traces to list. You can still open a trace by ID.";
    }
  }

  async function loadLoomSessions() {
    loomSessions = null;
    loomSessionsError = "";
    renderLoomSessions();
    try {
      loomSessions = await listSessions();
    } catch (err) {
      loomSessionsError = `Connected Loom sessions unavailable: ${err instanceof Error ? err.message : String(err)}`;
    }
    renderLoomSessions();
  }

  function setFilter(patch: Partial<Filters>) {
    Object.assign(f, patch);
    if (!("offset" in patch)) f.offset = 0;
    void load();
  }

  el("trace-source-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const r = normalizeTraceSource(sourceInput.value);
    if ("error" in r) {
      sourceHint.textContent = r.error;
      sourceHint.dataset.state = "error";
      return;
    }
    source = r.addr;
    sourceInput.value = source;
    try { source ? localStorage.setItem(TRACE_SOURCE_KEY, source) : localStorage.removeItem(TRACE_SOURCE_KEY); } catch { /* storage unavailable */ }
    sourceHint.textContent = source === "archive" ? "Traces open from the saved archive. Chat stays on the connected Loom." : source ? `Traces open from ${source}. Chat stays on the connected Loom.` : "Traces open from the connected Loom.";
    sourceHint.dataset.state = "";
    if (page) say(status.textContent!.replace(/ · opened from [^·]+/, ` · ${readsFrom()}`));
  });
  search.addEventListener("input", () => {
    window.clearTimeout(debounce);
    debounce = window.setTimeout(() => setFilter({ search: search.value }), 250);
  });
  referenced.addEventListener("change", () => setFilter({ referencedOnly: referenced.checked }));
  prev.addEventListener("click", () => setFilter({ offset: Math.max(0, f.offset - PAGE) }));
  next.addEventListener("click", () => setFilter({ offset: f.offset + PAGE }));
  el("trace-browser-clear").addEventListener("click", () => setFilter({ project: "", agent: "", session: "" }));
  el("trace-browser-refresh").addEventListener("click", () => { void load(); void loadLoomSessions(); });

  return {
    start() {
      try {
        const saved = normalizeTraceSource(localStorage.getItem(TRACE_SOURCE_KEY) ?? "");
        if ("addr" in saved && source !== saved.addr) {
          source = saved.addr;
          sourceInput.value = source;
          if (started) void load();
        }
      } catch { /* storage unavailable */ }
      if (started) return;
      started = true;
      void load();
      void loadLoomSessions();
    },
    source: () => source,
  };
}
