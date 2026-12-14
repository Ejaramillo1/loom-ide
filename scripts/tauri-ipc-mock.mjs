// In-page stand-in for Tauri IPC, injected before the app's scripts run.
// Answers the Knowledge → Graph commands from fixtures with the same
// grouping, ordering and paging as src-tauri/src/trace_index.rs; every
// other command fails the way an offline Loom does, so no data is invented.

function install(fx) {
  const MAX_OVERVIEW_GROUPS = 1500, MAX_PAGE = 200, DEFAULT_PAGE = 50;
  const linked = g => !!(g.agent || g.session);
  const order = (a, b) => (linked(b) - linked(a)) || (b.count - a.count) || a.project.localeCompare(b.project) || a.agent.localeCompare(b.agent) || a.session.localeCompare(b.session);
  const inScope = (g, s) => !(s.project != null && g.project !== s.project) && !(s.agent != null && g.agent !== s.agent) && !(s.session != null && g.session !== s.session);
  const grouped = (scope, offset, limit) => {
    const groups = fx.groups.filter(g => inScope(g, scope)).sort(order);
    return {
      source_path: fx.source_path,
      total_traces: groups.reduce((n, g) => n + g.count, 0),
      total_spans: groups.reduce((n, g) => n + g.spans, 0),
      referenced_count: 0, indexed_ms: fx.built_ms, group_total: groups.length,
      groups: groups.slice(offset, offset + limit).map(({ spans, ...g }) => g),
    };
  };
  const facets = key => {
    const m = new Map();
    for (const g of fx.groups) if (g[key]) m.set(g[key], (m.get(g[key]) ?? 0) + g.count);
    return [...m].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  };
  const norm = v => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const list = (q = {}) => {
    const canonicalId = id => /^[0-9a-f]{32}$/i.test(id) ? id.toLowerCase() : id;
    const [project, agent, session, search, traceId] = [norm(q.project), norm(q.agent), norm(q.session), norm(q.search)?.toLowerCase(), norm(q.traceId)];
    const offset = q.offset ?? 0, limit = Math.min(Math.max(q.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
    const hits = fx.entries.filter(e => !(q.referencedOnly && !e.referenced) && !(traceId && canonicalId(e.trace_id) !== canonicalId(traceId))
      && !(project && e.project !== project) && !(agent && e.agent !== agent) && !(session && e.session !== session)
      && !(search && ![e.trace_id, e.root_name, e.agent, e.project, e.session].some(v => v.toLowerCase().includes(search))));
    return {
      source_path: fx.source_path, references_dir: null, referenced_count: 0, total_traces: fx.total_traces, total_spans: fx.total_spans,
      skipped_lines: 0, matched: hits.length, offset, limit, items: hits.slice(offset, offset + limit),
      projects: facets('project'), agents: facets('agent').slice(0, 25), sessions: facets('session').slice(0, 500), indexed_ms: fx.built_ms,
    };
  };
  const offline = cmd => Promise.reject(`Loom is offline (visual check fixture has no "${cmd}").`);
  const handlers = {
    imported_trace_overview: () => grouped({}, 0, MAX_OVERVIEW_GROUPS),
    imported_trace_project: a => grouped({ project: a.project, agent: a.agent, session: a.session }, a.offset ?? 0, Math.min(Math.max(a.limit ?? 100, 1), MAX_PAGE)),
    list_imported_traces: a => list(a.query ?? {}),
    get_trace: a => fx.traces[a.traceId] ?? Promise.reject(`Loom returned HTTP 404 for /v1/traces/${a.traceId}`),
    // Loom serves history only for sessions a running agent holds; others answer 404, as the live server does.
    get_session_history: a => fx.histories?.[a.sessionId] ?? Promise.reject(`Loom returned HTTP 404 for /v1/sessions/${a.sessionId}/history: session not found`),
    // Mirrors the Rust command's result (not Loom's wire format). Without a lineage fixture the command fails like an offline Loom.
    session_lineage_lookup: a => {
      const ids = [...new Set(a.sessionIds)];
      if (!fx.lineage) return offline('session_lineage_lookup');
      if (fx.lineage.unsupported) return { supported: false, records: [], rejected: [], failed: ids, error: 'Loom returned HTTP 404: Not Found' };
      return { supported: true, rejected: [], failed: [], error: null,
        records: ids.map(id => ({ session_id: id, ...(fx.lineage.records[id] ?? { status: 'no_parent_recorded' }) })) };
    },
    list_sessions: () => window.__sessionsError ? Promise.reject(window.__sessionsError) : fx.sessions ?? [],
    hawk_recorded_sessions: () => window.__hawkError ? Promise.reject(window.__hawkError) : fx.hawkSessions ?? [],
    hawk_recorded_session: a => fx.hawkDetails?.[a.sessionId] ?? Promise.reject('Hawk session unavailable'),
    // Local IDE stores with nothing in them, so the rest of boot (Executions included) installs.
    // The workspace is already imported and holds no durable UI state.
    workspace_connect: () => ({ already_imported: true, counts: null, notes: null, notes_error: null, local_storage: {} }),
    workspace_local_storage_set: () => null,
    get_work_items: () => [],
    get_attention: () => [],
    get_experiments: () => [],
    knowledge_list: () => ({ notes: [], archived: [], edges: [], activity: [], pending: 0, revision: 'fixture', root: '', kinds: [], folders: [], relations: [] }),
    knowledge_signature: () => ({ notes: 0, pending: 0, changed_at_ms: 0 }),
  };
  const callbacks = new Map();
  let next = 1;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
    transformCallback(cb, once) { const id = next++; callbacks.set(id, a => { if (once) callbacks.delete(id); return cb?.(a); }); return id; },
    unregisterCallback(id) { callbacks.delete(id); },
    convertFileSrc: path => path,
    invoke(cmd, args = {}) {
      window.__ipcLog?.push(cmd);
      if (cmd.startsWith('plugin:event|')) return Promise.resolve(cmd === 'plugin:event|listen' ? args.handler : null);
      const h = handlers[cmd];
      return h ? Promise.resolve().then(() => h(args)) : offline(cmd);
    },
  };
  window.__ipcLog = [];
}

export function ipcMockSource(fixtures, origin) {
  return `if (window === window.top && location.origin === ${JSON.stringify(origin)}) (${install})(${JSON.stringify(fixtures)});`;
}
