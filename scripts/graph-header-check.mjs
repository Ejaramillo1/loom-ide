// Isolated Knowledge Graph header interaction regression, using synthetic test data.
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { startBrowser } from './browser-harness.mjs';
import { ipcMockSource } from './tauri-ipc-mock.mjs';

const out = process.argv[2];
if (!out) throw new Error('Provide a new session output directory.');
await mkdir(out, { recursive: false });
const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const project = 'Test project', agent = 'Test agent', session = 'test-session';
const root = { id: 'root', parent_id: '', name: 'agent.chat', start_time_us: 1000, end_time_us: 2000, duration_us: 1000, status: 'ok', attributes: {}, events: [] };
const child = { id: 'child', parent_id: 'root', name: 'agent.tool_execution', start_time_us: 1100, end_time_us: 1200, duration_us: 100, status: 'ok', attributes: { 'tool.name': 'test_tool' }, events: [] };
const entry = { trace_id: id, root_name: root.name, start_us: 1000, duration_us: 1000, span_count: 2, project, agent, session, has_error: false, referenced: false };
const fixtures = {
  source_path: 'synthetic test fixture', built_ms: 0, total_traces: 1, total_spans: 2,
  groups: [{ project, agent, session, count: 1, spans: 2, referenced: 0, latest_start_us: 1000 }],
  entries: [entry],
  traces: { [id]: { id, session_id: session, root_span: root, spans: [root, child], total_duration_ms: 1 } },
  sessions: [
    { id: session, name: "First session", state: "active", agent_id: agent, agent_name: agent, updated_at: 1700000000, conversation_count: 1 },
    { id: "other-session", name: "Second session", state: "unknown", agent_id: agent, agent_name: agent, updated_at: 1700000001, conversation_count: 1 },
  ],
  histories: {
    [session]: [{ role: "user", content: "First recorded message" }],
    "other-session": [{ role: "user", content: "Second recorded message" }],
  },
  hawkSessions: ["hawk-recorded"],
  hawkDetails: {
    "hawk-recorded": { id: "hawk-recorded", updated_at: 1700000000, messages: [{ role: "user", content: "Recorded Hawk message", timestamp: 1700000000 }], tool_results: [{ tool_name: "test_tool", args_json: "{}", result: "recorded result", error: null, success: true, timestamp: 1700000000 }] },
  },
};
const harness = await startBrowser({ skipBuild: true, preserveProfile: true });
const { base, command, evaluate, errors } = harness;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const wait = async (expr, label) => {
  for (let i = 0; i < 150; i++) { if (await evaluate(expr).catch(() => false)) return; await sleep(100); }
  throw new Error(`Timed out: ${label}`);
};
const check = async (expr, label) => {
  if (!await evaluate(expr)) {
    const state = await evaluate(`(() => { const d = document.querySelector('.kg-sources'); return { open: d?.open, active: document.activeElement?.outerHTML?.slice(0, 300), statusVisible: document.querySelector('.kg-status')?.checkVisibility(), noteVisible: document.querySelector('.kg-gateway-note')?.checkVisibility() }; })()`);
    throw new Error(`${label}: ${JSON.stringify(state)}`);
  }
};
const key = async name => {
  for (const type of ['keyDown', 'keyUp']) await command('Input.dispatchKeyEvent', {
    type, key: name, code: name, windowsVirtualKeyCode: name === 'Enter' ? 13 : 0,
    ...(type === 'keyDown' && name === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}),
  });
};
const shot = async name => {
  const { data } = await command('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(resolve(out), name), Buffer.from(data, 'base64'));
};
try {
  await command('Runtime.enable');
  await command('Page.enable');
  await command('Network.enable');
  await command('Network.setBlockedURLs', { urls: ['*/api/loom/*'] });
  await command('Page.addScriptToEvaluateOnNewDocument', { source: ipcMockSource(fixtures, base) });
  for (const [label, width, height] of [['desktop', 1600, 1000], ['narrow', 700, 900]]) {
    await command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await command('Page.navigate', { url: base });
    await wait(`!!document.querySelector('.orbital-nav [data-workspace-mode="knowledge"]:not([data-workspace-section])')`, 'Knowledge navigation');
    await wait(`document.querySelector('.scene')?.dataset.mode === 'knowledge' || (document.querySelector('.orbital-nav [data-workspace-mode="knowledge"]:not([data-workspace-section])').click(), false)`, 'Knowledge view');
    await wait(`!!document.querySelector('.kg-graph .kg-node[data-kind="project"]')`, 'graph project');
    await wait(`!!document.querySelector('.kg-sources summary') && !document.querySelector('.kg-sources summary').textContent.includes('loading')`, 'source status');
    await check(`!document.querySelector('.kg-sources').open && !document.querySelector('.kg-status').checkVisibility()`, `${label}: source details should start closed`);
    await check(`document.querySelector('.kg-toolbar').contains(document.querySelector('.kg-search')) && document.querySelector('.kg-toolbar').contains(document.querySelector('.kg-legend'))`, `${label}: search and filters separated`);
    await check(`document.querySelector('#knowledge-refresh').textContent === 'Refresh vault' && [...document.querySelectorAll('.kg-toolbar button')].some(b => b.textContent === 'Reload graph')`, `${label}: refresh labels`);
    await check(`(() => { const n = document.querySelector('#knowledge-tabs'); return n.scrollWidth > n.clientWidth ? getComputedStyle(n).overflowX === 'auto' : true; })()`, `${label}: tabs are clipped`);
    await shot(`${label}-closed.png`);

    await evaluate(`document.querySelector('.kg-sources summary').focus()`);
    await key('Enter');
    await check(`document.querySelector('.kg-sources').open && document.querySelector('.kg-status').checkVisibility() && document.querySelector('.kg-gateway-note').checkVisibility()`, `${label}: keyboard source disclosure`);
    await check(`(() => { const r = document.querySelector('.kg-meta').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })()`, `${label}: source panel is outside the viewport`);
    await shot(`${label}-sources.png`);
    await evaluate(`(() => { const i = document.querySelector('.kg-source input'); i.focus(); i.value = 'bad.example:1234'; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.kg-source').requestSubmit(); })()`);
    await check(`/loopback/i.test(document.querySelector('.kg-source-error').textContent) && document.querySelector('.kg-sources').open`, `${label}: invalid source feedback`);
    await evaluate(`document.querySelector('.kg-chip[data-kind="note"]').click()`);
    await check(`document.querySelector('.kg-sources').open && document.querySelector('.kg-source input').value === 'bad.example:1234' && /loopback/i.test(document.querySelector('.kg-source-error').textContent)`, `${label}: source draft or error lost on redraw`);
    await check(`document.activeElement === document.querySelector('.kg-source input')`, `${label}: source input lost keyboard focus on redraw`);
    await evaluate(`(() => { const i = document.querySelector('.kg-source input'); i.value = 'localhost:15306'; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.kg-source').requestSubmit(); })()`);
    await check(`document.querySelector('.kg-sources').open && document.querySelector('.kg-source input').value === '127.0.0.1:15306' && !document.querySelector('.kg-source-error').textContent && localStorage.getItem('loom.traceSource') === '127.0.0.1:15306'`, `${label}: source save`);
    await evaluate(`document.querySelector('.kg-sources summary').click()`);
    await evaluate(`document.querySelector('.kg-chip[data-kind="note"]').focus()`);
    await key('Enter');
    await check(`document.activeElement === document.querySelector('.kg-chip[data-kind="note"]') && document.activeElement.getAttribute('aria-pressed') === 'true'`, `${label}: filter keyboard focus or state`);
    await evaluate(`(() => { const i = document.querySelector('.kg-search'); i.focus(); i.value = 'no matching project'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await wait(`/Nothing matches/.test(document.querySelector('.kg-stage')?.textContent ?? '')`, 'filtered graph');
    await check(`document.activeElement === document.querySelector('.kg-search') && document.activeElement.value === 'no matching project'`, `${label}: search focus or value lost`);
    await evaluate(`(() => { const i = document.querySelector('.kg-search'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await wait(`!!document.querySelector('.kg-graph .kg-node[data-kind="project"]')`, 'cleared search');

    await evaluate(`window.__headerBefore = Object.fromEntries(['knowledge_list','list_sessions','imported_trace_overview'].map(k => [k, window.__ipcLog.filter(x => x === k).length])); document.querySelector('#knowledge-refresh').click()`);
    await wait(`window.__ipcLog.filter(x => x === 'knowledge_list').length > window.__headerBefore.knowledge_list`, 'vault refresh');
    await sleep(300);
    await check(`window.__ipcLog.filter(x => x === 'imported_trace_overview').length === window.__headerBefore.imported_trace_overview`, `${label}: vault refresh unexpectedly reloaded graph index`);
    await evaluate(`[...document.querySelectorAll('.kg-toolbar button')].find(b => b.textContent === 'Reload graph').click()`);
    await wait(`window.__ipcLog.filter(x => x === 'imported_trace_overview').length > window.__headerBefore.imported_trace_overview && window.__ipcLog.filter(x => x === 'list_sessions').length > window.__headerBefore.list_sessions`, 'graph reload');
    await wait(`!!document.querySelector('.kg-graph .kg-node[data-kind="project"]')`, 'reloaded graph');

    await evaluate(`(() => { const s = document.querySelector('.kg-session-picker'); s.value = 'other-session'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await wait(`document.querySelector('.kg-card')?.textContent.includes('Second recorded message')`, 'selected Loom session history');
    await check(`document.querySelector('.kg-card').textContent.includes('Last recorded update') && document.querySelector('.kg-session-picker').value === 'other-session'`, `${label}: session selection or recorded update`);
    await shot(`${label}-session.png`);
    await evaluate(`window.__sessionsBefore = window.__ipcLog.filter(x => x === 'list_sessions').length; window.__historyBefore = window.__ipcLog.filter(x => x === 'get_session_history').length; [...document.querySelectorAll('.kg-toolbar button')].find(b => b.textContent === 'Refresh sessions').click()`);
    await wait(`window.__ipcLog.filter(x => x === 'list_sessions').length > window.__sessionsBefore && window.__ipcLog.filter(x => x === 'get_session_history').length > window.__historyBefore`, 'session and history refresh');
    await check(`document.querySelector('.kg-session-picker').value === 'other-session'`, `${label}: refresh lost selected session`);
    await evaluate(`window.__sessionsError = 'Loom unavailable'; [...document.querySelectorAll('.kg-toolbar button')].find(b => b.textContent === 'Refresh sessions').click()`);
    await wait(`document.querySelector('.kg-status')?.textContent.includes('refresh failed: Loom unavailable')`, 'session refresh error');
    await check(`document.querySelector('.kg-session-picker').value === 'other-session' && document.querySelector('.kg-sources summary').textContent.includes('attention')`, `${label}: failed refresh lost the last snapshot or error`);
    await evaluate(`window.__sessionsError = ''; [...document.querySelectorAll('.kg-toolbar button')].find(b => b.textContent === 'Refresh sessions').click()`);
    await wait(`!document.querySelector('.kg-status')?.textContent.includes('refresh failed')`, 'session refresh recovery');
    await evaluate(`document.querySelector('.kg-hawk > summary').click()`);
    await wait(`document.querySelector('.kg-hawk select')?.options.length === 2`, 'Hawk recorded session list');
    await check(`document.querySelector('.kg-hawk').textContent.includes('incomplete list') && document.querySelector('.kg-hawk').textContent.includes('does not show running activity or full traces')`, `${label}: Hawk limitations missing`);
    await evaluate(`(() => { const s = document.querySelector('.kg-hawk select'); s.value = 'hawk-recorded'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await wait(`document.querySelector('.kg-hawk')?.textContent.includes('Recorded Hawk message') && document.querySelector('.kg-hawk')?.textContent.includes('recorded result')`, 'Hawk recorded messages and tools');
    await shot(`${label}-hawk.png`);
    await check(`document.querySelector('.kg-session-picker').value === 'other-session' && !document.querySelector('[data-node-id="session:hawk-recorded"]')`, `${label}: Hawk data incorrectly joined to the graph`);
    await evaluate(`window.__hawkError = 'Hawk unavailable'; [...document.querySelectorAll('.kg-hawk button')].find(b => b.textContent === 'Refresh Hawk').click()`);
    await wait(`document.querySelector('.kg-hawk')?.textContent.includes('Could not read Hawk sessions: Hawk unavailable')`, 'Hawk refresh error');
    await check(`document.querySelector('.kg-hawk select').value === 'hawk-recorded' && document.querySelector('.kg-hawk').textContent.includes('recorded result')`, `${label}: Hawk refresh lost the last record`);
    await evaluate(`window.__hawkError = ''; [...document.querySelectorAll('.kg-hawk button')].find(b => b.textContent === 'Refresh Hawk').click()`);
    await wait(`!document.querySelector('.kg-hawk')?.textContent.includes('Could not read Hawk sessions') && document.querySelector('.kg-hawk')?.textContent.includes('recorded result')`, 'Hawk refresh recovery');
    await evaluate(`document.querySelector('.kg-hawk > summary').click()`);
    await evaluate(`(() => { const s = document.querySelector('.kg-session-picker'); s.value = ''; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await wait(`!!document.querySelector('.kg-graph .kg-node[data-kind="project"]')`, 'return to all sessions');

    for (const kind of ['project', 'agent', 'session']) {
      await wait(`!!document.querySelector('.kg-graph .kg-node[data-kind="${kind}"]')`, `${kind} node`);
      await evaluate(`document.querySelector('.kg-graph .kg-node[data-kind="${kind}"]').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
      if (kind === 'project') {
        await wait(`!!document.querySelector('.kg-graph .kg-node[data-kind="agent"]')`, 'scoped project');
        await evaluate(`window.__scopeBefore = window.__ipcLog.filter(x => x === 'imported_trace_project').length; [...document.querySelectorAll('.kg-toolbar button')].find(b => b.textContent === 'Reload graph').click()`);
        await wait(`window.__ipcLog.filter(x => x === 'imported_trace_project').length > window.__scopeBefore`, 'scoped graph reload');
      }
    }
    await wait(`!!document.querySelector('.kg-trace-node')`, 'trace node');
    await evaluate(`document.querySelector('.kg-trace-node').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
    await wait(`!!document.querySelector('.kg-flow-node:not(.kg-backdrop)')`, 'opened trace flow');
    await check(`!!document.querySelector('.kg-sources summary') && !!document.querySelector('.kg-zoom')`, `${label}: trace controls`);
    console.log(`${label}: header, keyboard, sources, refresh actions and trace navigation passed`);
  }
  if (errors.some(e => e.exception || e.text)) throw new Error(`Browser exceptions: ${JSON.stringify(errors)}`);
} finally {
  await harness.close();
}
