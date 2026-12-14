// Builds Knowledge → Graph fixtures from the local trace import, read-only.
// Mirrors src-tauri/src/trace_index.rs: one entry per trace (root span, span
// count, recorded project/agent/session), grouped per (project, agent,
// session). Full spans are kept only for the traces the screenshots open.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const text = v => (v === undefined || v === null || v === '' ? null : String(v));
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };

export function defaultSource() {
  return join(process.env.LOCALAPPDATA ?? join(process.env.HOME ?? '', '.local', 'share'), 'loom-trace-import', 'traces.jsonl');
}

async function* spans(file) {
  const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (r?.trace_id && r.span) yield r; } catch { /* skipped like the Rust index */ }
  }
}

/** Pick the showcased session: linked, a handful of traces, the richest trace among them. */
function pickSession(entries, wanted) {
  const bySession = new Map();
  for (const e of entries) {
    if (!e.session || !e.project || !e.agent) continue;
    const s = bySession.get(e.session) ?? { session: e.session, project: e.project, agent: e.agent, items: [] };
    s.items.push(e); bySession.set(e.session, s);
  }
  if (wanted) return bySession.get(wanted) ?? null;
  let best = null, bestScore = -1;
  for (const s of bySession.values()) {
    if (s.items.length < 6 || s.items.length > 20) continue;
    const richest = Math.max(...s.items.map(e => e.span_count));
    const score = Math.min(richest, 40) * 100 + s.items.length;
    if (richest <= 80 && score > bestScore) { best = s; bestScore = score; }
  }
  return best;
}

export async function buildFixtures({ source = defaultSource(), session: wanted = '', maxAgentTraces = 3000 } = {}) {
  const started = Date.now();
  const byId = new Map();
  let totalSpans = 0;
  for await (const { trace_id, span } of spans(source)) {
    totalSpans++;
    let e = byId.get(trace_id);
    if (!e) { e = { trace_id, root_name: '', root_start: null, start_us: Infinity, end_us: -Infinity, span_count: 0, project: '', agent: '', session: '', has_error: false }; byId.set(trace_id, e); }
    e.span_count++;
    const start = num(span.startTimeUs ?? span.start_time_us), end = num(span.endTimeUs ?? span.end_time_us);
    if (start !== null) e.start_us = Math.min(e.start_us, start);
    if (end !== null) e.end_us = Math.max(e.end_us, end);
    if (text(span.parentId ?? span.parent_id) === null) {
      const at = start ?? Infinity;
      if (e.root_start === null || at < e.root_start) { e.root_name = span.name ?? ''; e.root_start = at; }
    } else if (e.root_start === null && !e.root_name) e.root_name = span.name ?? '';
    const a = span.attributes ?? {};
    if (!e.project) e.project = text(a['phoenix.project']) ?? '';
    if (!e.agent) e.agent = text(a['gen_ai.agent.id']) ?? '';
    if (!e.session) e.session = text(a['session.id']) ?? '';
    e.has_error ||= String(span.status ?? '').toLowerCase() === 'error';
  }
  const entries = [...byId.values()].map(e => ({
    trace_id: e.trace_id, root_name: e.root_name,
    start_us: Number.isFinite(e.start_us) ? e.start_us : 0,
    duration_us: Number.isFinite(e.end_us) && Number.isFinite(e.start_us) ? Math.max(0, e.end_us - e.start_us) : 0,
    span_count: e.span_count, project: e.project, agent: e.agent, session: e.session, has_error: e.has_error, referenced: false,
  }));
  // Same order as the Rust index (references are not scanned here, so none are referenced).
  const projectCount = new Map();
  for (const e of entries) if (e.project) projectCount.set(e.project, (projectCount.get(e.project) ?? 0) + 1);
  const rank = e => projectCount.get(e.project) ?? Number.MAX_SAFE_INTEGER;
  entries.sort((x, y) => rank(x) - rank(y) || y.span_count - x.span_count || y.start_us - x.start_us || (x.trace_id < y.trace_id ? -1 : 1));

  const groups = new Map();
  for (const e of entries) {
    const k = `${e.project}\u0000${e.agent}\u0000${e.session}`;
    const g = groups.get(k) ?? { project: e.project, agent: e.agent, session: e.session, count: 0, spans: 0, referenced: 0, latest_start_us: 0 };
    g.count++; g.spans += e.span_count; g.latest_start_us = Math.max(g.latest_start_us, e.start_us);
    groups.set(k, g);
  }

  const showcase = pickSession(entries, wanted);
  if (!showcase) throw new Error(wanted ? `Session ${wanted} has no linked traces in ${source}` : `No linked session with 6–20 traces in ${source}`);
  // Trace lists are answered for the showcased agent's sessions; full spans only for the showcased session.
  const sample = entries.filter(e => e.project === showcase.project && e.agent === showcase.agent).slice(0, maxAgentTraces);
  const wantedTraces = new Set(showcase.items.map(e => e.trace_id));
  const traces = {};
  for await (const { trace_id, span } of spans(source)) {
    if (!wantedTraces.has(trace_id)) continue;
    const attributes = {};
    for (const [k, v] of Object.entries(span.attributes ?? {})) attributes[k] = typeof v === 'string' ? v : JSON.stringify(v);
    const s = {
      id: span.id ?? '', parent_id: text(span.parentId ?? span.parent_id) ?? '', name: span.name ?? '',
      // Missing end/duration stay null (not recorded), matching the IDE's Rust TraceSpan; events pass through.
      start_time_us: num(span.startTimeUs ?? span.start_time_us) ?? 0, end_time_us: num(span.endTimeUs ?? span.end_time_us) ?? null,
      duration_us: num(span.durationUs ?? span.duration_us) ?? null, status: span.status ?? '', attributes,
      events: (span.events ?? []).map(e => ({ name: e?.name ?? '', timestamp_us: num(e?.timestampUs ?? e?.timestamp_us) ?? null, attributes: e?.attributes ?? {} })),
    };
    (traces[trace_id] ??= { id: trace_id, session_id: showcase.session, root_span: null, spans: [], total_duration_ms: 0 }).spans.push(s);
  }
  for (const t of Object.values(traces)) {
    t.root_span = t.spans.filter(s => !s.parent_id).sort((a, b) => a.start_time_us - b.start_time_us)[0] ?? null;
    const ends = t.spans.map(s => s.end_time_us).filter(e => typeof e === 'number');
    const lo = Math.min(...t.spans.map(s => s.start_time_us));
    t.total_duration_ms = ends.length ? Math.round(Math.max(0, Math.max(...ends) - lo) / 1000) : null;
  }
  return {
    source_path: source, built_ms: Date.now() - started, total_traces: entries.length, total_spans: totalSpans,
    showcase: { project: showcase.project, agent: showcase.agent, session: showcase.session },
    groups: [...groups.values()], entries: sample, traces,
  };
}
