// Native check of the persistent trace database in the real Loom IDE app.
//
//   npx tauri build --no-bundle --config '{"identifier":"com.loom.ide.tracedbcheck"}'
//   node scripts/trace-db-native-check.mjs --app <loom-ide.exe> --sidecar <loom-trace-db.exe>
//        [--looms <looms.exe>]        live phase: a real looms with a stub model
//        [--archive-dir <dir>]        performance phase on that traces.jsonl
//        [--out <dir>]
//
// Runs the built Tauri app (not a browser, not mocked IPC), driven over
// WebView2 remote debugging. On Windows Tauri resolves its data folders
// through the shell, not APPDATA/LOCALAPPDATA, so isolation comes from an app
// built with a test-only identifier; the check refuses any other and removes
// only that identifier's folders before it starts.
//
// Phase A (synthetic): import through Knowledge -> Sources, graph and
//   inspector served by the database with its source named, listing /
//   overview / project scope identical to the JSONL index (the app restarted
//   with the database disabled), restart, idempotent re-import.
// Phase L (--looms): a turn on a real looms (model replaced by a local stub of
//   the Ollama API), captured by the app; Loom stopped; the trace served from
//   the database; app restarted; another caller identity gets nothing.
// Phase P (--archive-dir): database versus JSONL timings for listing,
//   overview and trace reads on a real archive.

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';

const { values: opt } = parseArgs({ options: {
  app: { type: 'string' }, sidecar: { type: 'string' }, out: { type: 'string' }, port: { type: 'string', default: '9339' },
  identifier: { type: 'string', default: 'com.loom.ide.tracedbcheck' }, looms: { type: 'string' }, 'archive-dir': { type: 'string' },
} });
if (!opt.app || !opt.sidecar) throw new Error('--app and --sidecar are required');
if (!/\.tracedbcheck$/.test(opt.identifier)) throw new Error('--identifier must be a test-only identifier ending in .tracedbcheck');
const sleep = ms => new Promise(r => setTimeout(r, ms));
for (const base of [process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean)) {
  await rm(join(base, opt.identifier), { recursive: true, force: true });
}
const work = await mkdtemp(join(tmpdir(), 'loom-trace-db-native-'));
const out = opt.out || join(work, 'out');
await mkdir(out, { recursive: true });
const report = { work, checks: [], timings: {} };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? `  [${typeof detail === 'string' ? detail : JSON.stringify(detail)}]` : ''}`.slice(0, 900)); };
const freePort = () => new Promise(res => { const s = netServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

// ---- synthetic archive -------------------------------------------------
const importDir = join(work, 'import');
await mkdir(importDir, { recursive: true });
const tid = n => createHash('md5').update(`native-${n}`).digest('hex');
const lines = [];
const traces = [];
for (let i = 0; i < 12; i++) {
  const t = tid(i), base = 1_700_000_000_000_000 + i * 10_000_000;
  const common = { 'phoenix.project': i < 9 ? 'native-check' : 'native-rare', 'gen_ai.agent.id': i % 2 ? 'agent-native' : 'agent-other', 'session.id': `sess-native-${i % 3}` };
  const spans = [
    { id: `r${i}`, name: 'agent.chat', startTimeUs: `${base}`, endTimeUs: `${base + 4_000_000}`, durationUs: '4000000', status: 'ok', attributes: { ...common, 'input.value': `question ${i}` } },
    { id: `l${i}`, parentId: `r${i}`, name: 'llm.completion', startTimeUs: `${base + 100_000}`, endTimeUs: `${base + 3_000_000}`, durationUs: '2900000', status: 'ok',
      attributes: { ...common, 'gen_ai.usage.input_tokens': '120', 'gen_ai.usage.output_tokens': '30', 'gen_ai.usage.cost': '0.004', 'output.value': `answer ${i}` },
      events: [{ name: 'first_token', timestampUs: `${base + 900_000}`, attributes: { k: 'v' } }] },
    { id: `t${i}`, parentId: `r${i}`, name: 'agent.tool_execution', startTimeUs: `${base + 3_100_000}`, endTimeUs: `${base + 3_500_000}`, durationUs: '400000', status: i % 4 ? 'ok' : 'error',
      attributes: { ...common, 'tool.name': 'lookup', ...(i % 4 ? {} : { 'error.message': 'lookup failed' }) } },
  ];
  traces.push({ id: t, spans: spans.length, session: common['session.id'] });
  for (const s of spans) lines.push(JSON.stringify({ trace_id: t, session_id: common['session.id'], span: s }));
}
await writeFile(join(importDir, 'traces.jsonl'), lines.join('\n') + '\n');
await writeFile(join(importDir, 'manifest.json'), JSON.stringify({ source: 'synthetic native check', traces: traces.length, spans: lines.length }));

// ---- app + CDP ---------------------------------------------------------
const baseEnv = { ...process.env, LOOM_TRACE_IMPORT_DIR: importDir, LOOM_TRACE_DB_BIN: opt.sidecar, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${opt.port}` };
delete baseEnv.LOOM_SERVER_TOKEN;
delete baseEnv.LOOM_ADDR;

async function launch(extraEnv = {}) {
  const proc = spawn(opt.app, [], { env: { ...baseEnv, ...extraEnv }, stdio: 'ignore' });
  let target;
  for (let i = 0; i < 300 && !target; i++) {
    await sleep(200);
    try { target = (await (await fetch(`http://127.0.0.1:${opt.port}/json/list`)).json()).find(t => t.type === 'page'); } catch { /* starting */ }
  }
  if (!target) { proc.kill(); throw new Error('WebView2 remote debugging did not come up'); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map();
  ws.onmessage = m => { const d = JSON.parse(m.data); if (pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
  const command = (method, params = {}) => new Promise(res => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params })); });
  const evaluate = async expr => {
    const r = await command('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text);
    return r.result?.result?.value;
  };
  const waitFor = async (expr, what, ms = 30000) => {
    for (const until = Date.now() + ms; Date.now() < until; await sleep(150)) if (await evaluate(expr).catch(() => false)) return;
    throw new Error(`Timed out waiting for ${what}`);
  };
  await waitFor(`!!window.__TAURI_INTERNALS__?.invoke && document.readyState === 'complete'`, 'app ready');
  const invoke = async (cmd, args = {}, label) => {
    const t = Date.now();
    const v = await evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)}).then(v => ({ ok: true, v }), e => ({ ok: false, e: String(e) }))`);
    v.ms = Date.now() - t;
    if (label) report.timings[label] = v.ms;
    return v;
  };
  const status = async () => (await invoke('trace_db_status')).v;
  const app = { proc, command, evaluate, waitFor, invoke, status, close: async () => { ws.close(); proc.kill(); await sleep(1500); } };
  const st = await status();
  // Never touch a real installation.
  if (!st?.root?.includes(`\\${opt.identifier}\\`)) {
    await app.close();
    throw new Error(`Refusing to continue: app data root ${st?.root} is not under the test identifier ${opt.identifier}. Rebuild with --config '{"identifier":"${opt.identifier}"}'.`);
  }
  return app;
}

async function openKnowledge(app) {
  await app.waitFor(`!!document.querySelector('.orbital-nav [data-workspace-mode="knowledge"]:not([data-workspace-section])')`, 'overview');
  await app.waitFor(`document.querySelector('.scene')?.dataset.mode === 'knowledge' || (document.querySelector('.orbital-nav [data-workspace-mode="knowledge"]:not([data-workspace-section])').click(), false)`, 'Knowledge view');
}

async function saveArchiveViaUi(app, timeoutMs = 120000) {
  await openKnowledge(app);
  await app.waitFor(`!!document.querySelector('.kg-sources > summary')`, 'Sources disclosure');
  await app.evaluate(`(() => { const d = document.querySelector('.kg-sources'); if (!d.open) d.querySelector('summary').click(); })()`);
  await app.waitFor(`!!document.querySelector('.kg-archive-save')?.checkVisibility()`, 'Save imported archive button');
  const t = Date.now();
  await app.evaluate(`document.querySelector('.kg-archive-save').click()`);
  await app.waitFor(`/Trace database:|Could not save archive/.test(document.querySelector('.kg-gateway-note')?.textContent || '')`, 'database import result', timeoutMs);
  return { note: await app.evaluate(`document.querySelector('.kg-gateway-note').textContent`), ms: Date.now() - t };
}

// Same rule as scripts/graph-shots.mjs: a real pointer click when the node is
// the topmost element at its centre, else the keyboard equivalent.
async function activate(app, sel) {
  const centre = () => app.evaluate(`(() => { const e = ${sel}; if (!e) return null; const r = (e.querySelector(':scope > .kg-box, :scope > .kg-halo') || e).getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y); return { x, y, reachable: !!hit && e.contains(hit) }; })()`);
  let p = await centre();
  for (let i = 0; p && i < 20; i++) { await sleep(120); const q = await centre(); if (q && Math.abs(q.x - p.x) < 0.5 && Math.abs(q.y - p.y) < 0.5) { p = q; break; } p = q; }
  if (!p) throw new Error(`nothing to activate: ${sel}`);
  if (p.reachable) {
    await app.command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    for (const type of ['mousePressed', 'mouseReleased']) await app.command('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 });
  } else {
    await app.evaluate(`(${sel}).focus({ preventScroll: true })`);
    for (const type of ['keyDown', 'keyUp']) await app.command('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  }
}

const node = (kind, label) => `[...document.querySelectorAll('.kg-graph .kg-node[data-kind="${kind}"]')].find(n => (n.getAttribute('aria-label') || '').includes(${JSON.stringify(label)}))`;

// Listing, overview and drill-down queries the Knowledge graph and trace
// browser issue; compared field by field between the database and JSONL.
const LISTING_QUERIES = [
  ['list default', 'list_imported_traces', { query: {} }],
  ['list page 2', 'list_imported_traces', { query: { offset: 5, limit: 5 } }],
  ['list search', 'list_imported_traces', { query: { search: 'LLM' } }],
  ['list search id', 'list_imported_traces', { query: { search: traces[3].id.slice(4, 14).toUpperCase() } }],
  ['list exact id', 'list_imported_traces', { query: { traceId: traces[5].id.toUpperCase() } }],
  ['list project', 'list_imported_traces', { query: { project: 'native-rare' } }],
  ['list agent+session', 'list_imported_traces', { query: { agent: 'agent-native', session: 'sess-native-1' } }],
  ['overview', 'imported_trace_overview', {}],
  ['project scope', 'imported_trace_project', { project: 'native-check' }],
  ['agent scope', 'imported_trace_project', { project: 'native-check', agent: 'agent-native' }],
  ['session scope', 'imported_trace_project', { project: 'native-check', agent: 'agent-native', session: 'sess-native-1' }],
];
const strip = v => JSON.parse(JSON.stringify(v, (k, x) => (k === 'indexed_ms' || k === 'source_id') ? undefined : x));

// ---- Phase A -----------------------------------------------------------
const want = traces[0];
let app = await launch();
const dbResults = {};
try {
  let st = await app.status();
  check('A sidecar installed and database initialised', st.installed && st.database?.schema_version === 2, { root: st.root, install_id: st.install_id });
  report.install_id = st.install_id;
  const imp = await saveArchiveViaUi(app);
  check('A Save imported archive saves the archive and loads the database', /Trace database: imported \(36 spans, 12 traces\)/.test(imp.note), imp.note);
  check('A graph trace source is the saved archive', (await app.evaluate(`localStorage.getItem('loom.traceSource')`)) === 'archive');

  const tr = await app.invoke('get_trace', { traceId: want.id, source: 'archive' });
  check('A get_trace returns the trace from the database, attributed', tr.ok && tr.v.spans.length === 3 && tr.v.read_from === 'trace database (saved archive)', tr.ok ? { spans: tr.v.spans.length, read_from: tr.v.read_from } : tr.e);
  for (const [label, cmd, args] of LISTING_QUERIES) dbResults[label] = await app.invoke(cmd, args);
  st = await app.status();
  check('A listing and overview answered by the database', st.db_listings >= LISTING_QUERIES.length && st.index_listings === 0, { db_listings: st.db_listings, index_listings: st.index_listings });

  // Graph and inspector.
  await activate(app, node('project', 'native-check'));
  await app.waitFor(`!!${node('agent', 'agent-other')}`, 'agent');
  await activate(app, node('agent', 'agent-other'));
  await app.waitFor(`!!${node('session', want.session)}`, 'session');
  await activate(app, node('session', want.session));
  await app.waitFor(`!!document.querySelector('.kg-graph [data-node-id="trace:${want.id}"]')`, 'trace node');
  await activate(app, `document.querySelector('.kg-graph [data-node-id="trace:${want.id}"]')`);
  await app.waitFor(`document.querySelectorAll('.kg-graph .kg-flow-node').length > 0`, 'trace flow');
  const panel = await app.evaluate(`document.getElementById('inspector-trace')?.textContent.replace(/\\s+/g, ' ') || ''`);
  check('A inspector names the database as the source', /Read fromtrace database \(saved archive\)/.test(panel), panel.slice(0, 300));
  const shot = await app.command('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(out, 'native-trace-flow.png'), Buffer.from(shot.result.data, 'base64'));
} finally { await app.close(); }

// The same queries answered by the JSONL index: the database disabled.
app = await launch({ LOOM_TRACE_DB_BIN: join(work, 'no-such-sidecar.exe') });
try {
  const diffs = [];
  for (const [label, cmd, args] of LISTING_QUERIES) {
    const j = await app.invoke(cmd, args);
    const d = dbResults[label];
    if (!j.ok || !d.ok || JSON.stringify(strip(j.v)) !== JSON.stringify(strip(d.v))) diffs.push({ label, db: d.ok ? strip(d.v) : d.e, jsonl: j.ok ? strip(j.v) : j.e });
  }
  const st = await app.status();
  check('A listing, overview and drill-down identical to the JSONL index', diffs.length === 0 && st.index_listings >= LISTING_QUERIES.length, diffs.length ? JSON.stringify(diffs[0]).slice(0, 700) : `${LISTING_QUERIES.length} queries`);
  if (diffs.length) await writeFile(join(out, 'listing-diffs.json'), JSON.stringify(diffs, null, 2));
  const tr = await app.invoke('get_trace', { traceId: want.id, source: 'archive' });
  check('A without the database the archive answers, attributed', tr.ok && tr.v.read_from === 'saved archive (JSONL)', tr.ok ? tr.v.read_from : tr.e);
} finally { await app.close(); }

app = await launch();
try {
  const tr = await app.invoke('get_trace', { traceId: want.id, source: 'archive' });
  const st = await app.status();
  check('A after restart the trace is served from the database', tr.ok && tr.v.read_from === 'trace database (saved archive)' && st.install_id === report.install_id, { read_from: tr.v?.read_from });
  const imp2 = await app.invoke('trace_db_import');
  check('A re-import reports already imported', imp2.ok && imp2.v.status === 'already_imported', imp2.ok ? imp2.v.status : imp2.e);
  const db = (await app.status()).database;
  check('A row counts unchanged', db?.rows?.spans === 36 && db?.rows?.traces === 12 && db?.rows?.trace_index === 12 && db?.rows?.imports === 1, db?.rows);
} finally { await app.close(); }

// ---- Phase L (live) ------------------------------------------------------
if (opt.looms) {
  // A local stub of the Ollama API: Loom (the system under test) is real.
  const stub = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/show') return res.end(JSON.stringify({ template: '', capabilities: ['completion'] }));
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'stub', model: 'stub' }] }));
      if (req.url === '/api/chat') {
        const now = new Date().toISOString();
        res.write(JSON.stringify({ model: 'stub', created_at: now, message: { role: 'assistant', content: 'Hello from the stub model.' }, done: false }) + '\n');
        return res.end(JSON.stringify({ model: 'stub', created_at: now, message: { role: 'assistant', content: '' }, done: true, total_duration: 1000, prompt_eval_count: 21, eval_count: 6, eval_duration: 500 }) + '\n');
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  const stubPort = stub.address().port;
  const run = join(work, 'looms-run');
  await mkdir(join(run, 'agents'), { recursive: true });
  const [httpPort, grpcPort] = [await freePort(), await freePort()];
  await writeFile(join(run, 'agents', 'smoke.yaml'), 'apiVersion: loom/v1\nkind: Agent\nmetadata:\n  name: smoke\n  description: No-tool agent for the trace database live check\nspec:\n  system_prompt: |\n    Answer in one short sentence.\n');
  await writeFile(join(run, 'looms.yaml'), [
    'server:', '  host: 127.0.0.1', `  port: ${grpcPort}`, `  http_port: ${httpPort}`,
    'llm:', '  provider: ollama', `  ollama_endpoint: http://127.0.0.1:${stubPort}`, '  ollama_model: stub', '  temperature: 0', '  max_tokens: 256', '  timeout_seconds: 30',
    'observability:', '  enabled: true', '  mode: embedded',
    'storage:', '  backend: sqlite', '  sqlite:', '    path: ./loom-live-check.db',
    'tools:', '  permissions:', '    yolo: false', '    require_approval: true', '    allowed_tools: []', '    default_action: deny', '',
  ].join('\n'));
  const loomsEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LOOM|OTEL)_/.test(k)));
  const startLooms = () => spawn(opt.looms, ['serve', '--config', join(run, 'looms.yaml')], { cwd: run, env: { ...loomsEnv, LOOM_DATA_DIR: run }, stdio: 'ignore' });
  const loomsAddr = `127.0.0.1:${httpPort}`;
  const waitLooms = async () => { for (let i = 0; i < 240; i++) { await sleep(500); try { if ((await fetch(`http://${loomsAddr}/v1/agents`)).ok) return true; } catch { /* starting */ } } return false; };
  let looms = startLooms();
  check('L looms (backend-stabilization) serves', await waitLooms(), loomsAddr);
  const weave = await (await fetch(`http://${loomsAddr}/v1/weave`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'Say hello.', sessionId: `live-check-${Date.now()}`, agentId: 'smoke' }) })).json();
  const liveId = weave.traceId || weave.trace_id;
  check('L Weave returns the turn trace ID', !!liveId, { traceId: liveId, text: (weave.text || '').slice(0, 60) });

  app = await launch({ LOOM_ADDR: loomsAddr });
  let liveSpans = 0;
  try {
    const cap = await app.invoke('capture_live_trace', { traceId: liveId });
    check('L capture_live_trace stores the turn', cap.ok && cap.v.status === 'captured' && cap.v.spans > 0, cap.ok ? cap.v : cap.e);
    const tr = await app.invoke('get_trace', { traceId: liveId });
    liveSpans = tr.ok ? tr.v.spans.length : 0;
    check('L get_trace from Loom, attributed to Loom', tr.ok && tr.v.read_from === `connected Loom (${loomsAddr})`, tr.ok ? { spans: liveSpans, read_from: tr.v.read_from } : tr.e);
    await sleep(5000); // the background capture after get_trace
    let st = await app.status();
    check('L background capture after the read', st.live_captures >= 2 && st.live_capture_failures === 0, { captures: st.live_captures, failures: st.live_capture_failures, last: st.last_capture });
    looms.kill(); await sleep(1500);
    const off = await app.invoke('get_trace', { traceId: liveId });
    st = await app.status();
    check('L Loom stopped: served from the database, attributed', off.ok && off.v.spans.length === liveSpans && /^trace database \(live capture from /.test(off.v.read_from) && st.live_fallback_reads === 1,
      off.ok ? { spans: off.v.spans.length, read_from: off.v.read_from } : off.e);
    const ver = await app.invoke('trace_db_verify');
    check('L verify clean, no duplicate span rows after two captures', ver.ok && ver.v.ok && ver.v.duplicate_spans.length === 0, ver.ok ? { sources: ver.v.sources, dups: ver.v.duplicate_spans.length } : ver.e);
  } finally { await app.close(); }

  app = await launch({ LOOM_ADDR: loomsAddr });
  try {
    const tr = await app.invoke('get_trace', { traceId: liveId });
    check('L after app restart (Loom still down) the capture answers', tr.ok && tr.v.spans.length === liveSpans && /^trace database/.test(tr.v.read_from), tr.ok ? tr.v.read_from : tr.e);
    const lst = await app.invoke('list_imported_traces', { query: {} });
    check('L imported listing still lists the archive only', lst.ok && lst.v.total_traces === 12, lst.ok ? lst.v.total_traces : lst.e);
  } finally { await app.close(); }

  app = await launch({ LOOM_ADDR: loomsAddr, LOOM_SERVER_TOKEN: 'a-different-caller' });
  try {
    const tr = await app.invoke('get_trace', { traceId: liveId });
    check('L another caller identity is not served the capture', !tr.ok, tr.ok ? tr.v.read_from : tr.e.slice(0, 160));
  } finally { await app.close(); }

  looms = startLooms();
  await waitLooms();
  app = await launch({ LOOM_ADDR: loomsAddr });
  try {
    const tr = await app.invoke('get_trace', { traceId: liveId });
    check('L Loom restarted without the trace (in-memory store): the capture answers', tr.ok && /^trace database/.test(tr.v.read_from), tr.ok ? tr.v.read_from : tr.e);
  } finally { await app.close(); looms.kill(); stub.close(); }
}

// ---- Phase P (performance) ----------------------------------------------
if (opt['archive-dir']) {
  for (const base of [process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean)) await rm(join(base, opt.identifier), { recursive: true, force: true });
  const perfEnv = { LOOM_TRACE_IMPORT_DIR: opt['archive-dir'] };
  const ids = [];
  app = await launch(perfEnv);
  try {
    const imp = await saveArchiveViaUi(app, 30 * 60 * 1000);
    report.timings['P import (UI: save archive + database load)'] = imp.ms;
    check('P real archive imported through the UI', /Trace database: imported/.test(imp.note), imp.note.slice(-120));
    const first = await app.invoke('list_imported_traces', { query: { limit: 200 } });
    for (const it of (first.v?.items || [])) if (ids.length < 20) ids.push(it.trace_id);
  } finally { await app.close(); }
  const measure = async (label, extra) => {
    const a = await launch({ ...perfEnv, ...extra });
    try {
      await a.invoke('list_imported_traces', { query: {} }, `P ${label} list (first call)`);
      await a.invoke('list_imported_traces', { query: { offset: 50 } }, `P ${label} list (next page)`);
      await a.invoke('list_imported_traces', { query: { search: 'llm' } }, `P ${label} search`);
      await a.invoke('imported_trace_overview', {}, `P ${label} overview`);
      const lat = [];
      for (const x of ids) lat.push((await a.invoke('get_trace', { traceId: x, source: 'archive' })).ms);
      lat.sort((p, q) => p - q);
      report.timings[`P ${label} get_trace median`] = lat[Math.floor(lat.length / 2)];
      report.timings[`P ${label} get_trace max`] = lat[lat.length - 1];
      return await a.status();
    } finally { await a.close(); }
  };
  const dbSt = await measure('database', {});
  const jsSt = await measure('JSONL', { LOOM_TRACE_DB_BIN: join(work, 'no-such-sidecar.exe') });
  check('P each path answered its own run', dbSt.db_reads >= ids.length && jsSt.archive_reads >= ids.length, { db_reads: dbSt.db_reads, archive_reads: jsSt.archive_reads });
}

await writeFile(join(out, 'native-check-report.json'), JSON.stringify(report, null, 2));
const failed = report.checks.filter(c => !c.ok);
console.log('\nTIMINGS ' + JSON.stringify(report.timings));
console.log(`\n${report.checks.length - failed.length}/${report.checks.length} checks passed; report in ${out}`);
process.exit(failed.length ? 1 : 0);
