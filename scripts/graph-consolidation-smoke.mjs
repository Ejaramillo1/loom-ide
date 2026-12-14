// Browser smoke for the canonical Knowledge → Graph execution evidence surface.
// No Loom connection, JWT, installed app, or user database is required.
// A synthetic fixture exercises the real Vite frontend and Tauri adapters.
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { startBrowser } from './browser-harness.mjs';
import { ipcMockSource } from './tauri-ipc-mock.mjs';

const dir = resolve(process.argv[2] ?? 'graph-consolidation-smoke');
await mkdir(dir, { recursive: true });
const tid = 'a'.repeat(32), sid = 'sess-graph-smoke', project = 'demo-project', agent = 'demo-agent';
const span = (id, parent_id, name, i) => ({
  id, parent_id, name, start_time_us: 1730000000000000 + i * 3000,
  end_time_us: 1730000000002100 + i * 3000, duration_us: 2100, status: 'ok',
  attributes: { 'session.id': sid, 'gen_ai.agent.id': agent, 'phoenix.project': project }, events: [],
});
const trace = { id: tid, session_id: sid, spans: [
  span('root', '', 'server.StreamWeave', 0),
  span('agent', 'root', 'agent.chat_with_progress', 1),
  span('llm', 'agent', 'llm.completion', 2),
], total_duration_ms: 6.5, read_from: 'synthetic visual fixture' };
const entry = {
  trace_id: tid, root_name: 'server.StreamWeave', start_us: trace.spans[0].start_time_us,
  duration_us: 8100, span_count: 3, project, agent, session: sid, has_error: false,
  referenced: false, source: 'live',
};
const fx = {
  source_path: 'loom.db (synthetic)', built_ms: 0, total_traces: 1, total_spans: 3,
  entries: [entry], groups: [{ project, agent, session: sid, count: 1, spans: 3, referenced: 0, latest_start_us: entry.start_us }],
  traces: { [tid]: trace }, sessions: [{ id: sid, name: 'Graph Smoke Session', agent_id: agent, agent_name: agent, status: 'active' }],
};

const h = await startBrowser({ skipBuild: true });
const { base, command, evaluate } = h;
const wait = async (expr, label, timeout = 25000) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try { if (await evaluate(expr)) return; } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Timed out: ' + label + ' — ' + (await evaluate(`document.body?.innerText?.slice(0, 800)`)));
};
const click = async expr => {
  const ok = await evaluate(`(() => { const n = ${expr}; if (!n) return false; n.click(); return true; })()`);
  if (!ok) throw Error('Click target missing: ' + expr);
};
const screenshot = async file => {
  const { data } = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(join(dir, file), Buffer.from(data, 'base64'));
};
try {
  await command('Page.enable');
  await command('Runtime.enable');
  await command('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await command('Page.addScriptToEvaluateOnNewDocument', { source: ipcMockSource(fx, base) });
  await command('Page.navigate', { url: base });
  await wait(`!!document.querySelector('.orbital-nav [data-workspace-mode="knowledge"]')`, 'app boot');
  if (await evaluate(`!!document.getElementById('view-executions')`)) throw Error('Legacy Executions page still exists');
  await click(`document.querySelector('.orbital-nav [data-workspace-mode="knowledge"]:not([data-workspace-section])')`);
  await wait(`!!document.querySelector('#knowledge-tabs [data-tab="graph"]')`, 'Knowledge Graph tab');
  await click(`document.querySelector('#knowledge-tabs [data-tab="graph"]')`);
  await wait(`!!document.querySelector('.kg-explore-menu > summary')`, 'Graph Explore toolbar');
  await click(`document.querySelector('.kg-explore-menu > summary')`);
  await click(`[...document.querySelectorAll('.kg-explore-options button')].find(b => b.textContent === 'Find traces')`);
  await wait(`!!document.getElementById('graph-browser')?.checkVisibility() && !!document.querySelector('#trace-browser-rows tr')`, 'Graph discovery and indexed row');
  const facets = await evaluate(`({
    projects: document.getElementById('trace-browser-projects')?.textContent,
    agents: document.getElementById('trace-browser-agents')?.textContent,
    sessions: document.getElementById('trace-browser-sessions')?.textContent
  })`);
  if (![facets.projects,facets.agents,facets.sessions].every(Boolean)) throw Error('Trace facet missing: ' + JSON.stringify(facets));
  await screenshot('graph-trace-search.png');
  await click(`document.querySelector('#trace-browser-rows .trace-row-open')`);
  await wait(`!!document.querySelector('.kg-graph .kg-flow-node') && document.getElementById('graph-browser')?.hidden`, 'recorded trace opened on Graph');
  await screenshot('graph-trace-opened.png');
  await click(`document.querySelector('.kg-explore-menu > summary')`);
  await click(`[...document.querySelectorAll('.kg-explore-options button')].find(b => b.textContent === 'Find traces')`);
  await wait(`!!document.getElementById('graph-browser')?.checkVisibility()`, 'reopened discovery');
  const typed = await evaluate(`(() => { const input = document.getElementById('graph-trace-id'); input.value = '${tid}'; document.getElementById('graph-trace-form').requestSubmit(); return true; })()`);
  if (!typed) throw Error('Exact-ID form missing');
  await wait(`!!document.querySelector('.kg-graph .kg-flow-node') && document.getElementById('graph-browser')?.hidden`, 'exact ID opened on Graph');
  await click(`document.querySelector('.kg-explore-menu > summary')`);
  await click(`[...document.querySelectorAll('.kg-explore-options button')].find(b => b.textContent === 'Durable history')`);
  await wait(`!!document.getElementById('graph-history')?.checkVisibility() && document.getElementById('knowledge-content')?.hidden`, 'authenticated history inside Graph');
  await screenshot('graph-durable-history-unavailable.png');
  await click(`document.getElementById('graph-history-close')`);
  await wait(`document.getElementById('graph-history')?.hidden && !document.getElementById('knowledge-content')?.hidden`, 'return to Graph');
  console.log('Graph consolidation browser smoke passed; screenshots: ' + dir);
} finally {
  await h.close();
}
