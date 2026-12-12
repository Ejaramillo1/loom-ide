// Native check of the persistent trace database in the real Loom IDE app.
//
//   npx tauri build --no-bundle --config '{"identifier":"com.loom.ide.tracedbcheck"}'
//   node scripts/trace-db-native-check.mjs --app <path to loom-ide.exe> --sidecar <path to loom-trace-db.exe> [--out <dir>]
//
// Runs the built Tauri app (not a browser, not mocked IPC). On Windows Tauri
// resolves its data directories through the shell's known folders, not the
// APPDATA/LOCALAPPDATA variables, so isolation comes from building the app
// with a test-only identifier: its app data and WebView2 profile then live in
// folders no real installation uses. The check refuses to run otherwise. A synthetic archive is imported through the app's own
// persist_imported_trace_archive command; the trace is then read through
// get_trace (source "archive") and opened in Knowledge -> Graph. The app is
// restarted to show the data persists and that re-import is a no-op.
// WebView2 is driven over its remote-debugging port.

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';

const { values: opt } = parseArgs({ options: { app: { type: 'string' }, sidecar: { type: 'string' }, out: { type: 'string' }, port: { type: 'string', default: '9339' }, identifier: { type: 'string', default: 'com.loom.ide.tracedbcheck' }, archive: { type: 'string' } } });
if (!/\.tracedbcheck$/.test(opt.identifier)) throw new Error('--identifier must be a test-only identifier ending in .tracedbcheck');
if (!opt.app || !opt.sidecar) throw new Error('--app and --sidecar are required');
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Start from a clean test installation. Only the test identifier's own
// folders are removed; the guard above makes that a .tracedbcheck name.
for (const base of [process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean)) {
  await rm(join(base, opt.identifier), { recursive: true, force: true });
}
const work = await mkdtemp(join(tmpdir(), 'loom-trace-db-native-'));
const out = opt.out || join(work, 'out');
await mkdir(out, { recursive: true });
const report = { work, checks: [], timings: {} };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  [${typeof detail === 'string' ? detail : JSON.stringify(detail)}]` : ''}`); };

// ---- synthetic archive -------------------------------------------------
const importDir = join(work, 'import');
await mkdir(importDir, { recursive: true });
const tid = n => createHash('md5').update(`native-${n}`).digest('hex');
const lines = [];
const traces = [];
for (let i = 0; i < 12; i++) {
  const t = tid(i), base = 1_700_000_000_000_000 + i * 10_000_000;
  const common = { 'phoenix.project': 'native-check', 'gen_ai.agent.id': 'agent-native', 'session.id': `sess-native-${i % 3}` };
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
const env = {
  ...process.env,
  LOOM_TRACE_IMPORT_DIR: importDir,
  LOOM_TRACE_DB_BIN: opt.sidecar,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${opt.port}`,
};

async function launch() {
  const proc = spawn(opt.app, [], { env, stdio: 'ignore' });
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
  const invoke = async (cmd, args = {}) => {
    const t = Date.now();
    const v = await evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)}).then(v => ({ ok: true, v }), e => ({ ok: false, e: String(e) }))`);
    report.timings[`${cmd}#${Object.keys(report.timings).length}`] = Date.now() - t;
    return v;
  };
  return { proc, command, evaluate, waitFor, invoke, close: async () => { ws.close(); proc.kill(); await sleep(1500); } };
}

const want = traces.find(t => t.spans === 3);
let app = await launch();
try {
  let st = await app.invoke('trace_db_status');
  // Never touch a real installation: the app must have been built with the
  // test identifier, which names its data directory.
  if (!st.ok || !st.v.root.includes(`\\${opt.identifier}\\`)) {
    await app.close();
    throw new Error(`Refusing to continue: app data root ${st.ok ? st.v.root : st.e} is not under the test identifier ${opt.identifier}. Rebuild with --config '{"identifier":"${opt.identifier}"}'.`);
  }
  check('sidecar installed and database initialised', st.ok && st.v.installed && st.v.database?.schema_version === 1, st.ok ? { root: st.v.root, install_id: st.v.install_id } : st.e);
  const installId = st.v?.install_id;

  // Import through the UI, as a user does: Knowledge -> Sources -> Save
  // imported archive. That also switches the graph's trace source to the
  // saved archive.
  await app.waitFor(`!!document.querySelector('.orbital-nav [data-workspace-mode="knowledge"]:not([data-workspace-section])')`, 'overview');
  await app.waitFor(`document.querySelector('.scene')?.dataset.mode === 'knowledge' || (document.querySelector('.orbital-nav [data-workspace-mode="knowledge"]:not([data-workspace-section])').click(), false)`, 'Knowledge view');
  await app.waitFor(`!!document.querySelector('.kg-sources > summary')`, 'Sources disclosure');
  await app.evaluate(`(() => { const d = document.querySelector('.kg-sources'); if (!d.open) d.querySelector('summary').click(); })()`);
  await app.waitFor(`!!document.querySelector('.kg-archive-save')?.checkVisibility()`, 'Save imported archive button');
  await app.evaluate(`document.querySelector('.kg-archive-save').click()`);
  await app.waitFor(`/Trace database:|Could not save archive/.test(document.querySelector('.kg-gateway-note')?.textContent || '')`, 'import result', 120000);
  const note = await app.evaluate(`document.querySelector('.kg-gateway-note').textContent`);
  check('Save imported archive saves the archive and loads the database', /Trace database: imported \(36 spans, 12 traces\)/.test(note), note);
  const src = await app.evaluate(`localStorage.getItem('loom.traceSource')`);
  check('graph trace source is the saved archive', src === 'archive', src);

  const tr = await app.invoke('get_trace', { traceId: want.id, source: 'archive' });
  check('get_trace (archive source) returns the trace', tr.ok && tr.v.spans.length === 3 && tr.v.root_span?.id && tr.v.session_id === want.session,
    tr.ok ? { spans: tr.v.spans.length, root: tr.v.root_span?.id, session: tr.v.session_id, events: tr.v.spans.reduce((n, s) => n + (s.events?.length || 0), 0) } : tr.e);
  const llm = tr.ok && tr.v.spans.find(s => s.name === 'llm.completion');
  check('attributes and events survive', llm && llm.attributes['gen_ai.usage.input_tokens'] === '120' && llm.events?.[0]?.name === 'first_token');
  st = await app.invoke('trace_db_status');
  check('the read was answered by the database', st.ok && st.v.db_reads >= 1 && st.v.archive_reads === 0, st.ok ? { db_reads: st.v.db_reads, archive_reads: st.v.archive_reads } : st.e);
  const ver = await app.invoke('trace_db_verify');
  check('integrity verified', ver.ok && ver.v.ok && ver.v.committed_sources === 1, ver.ok ? ver.v : ver.e);
  const stats = await app.invoke('trace_db_stats');
  check('aggregate query runs', stats.ok && stats.v.traces?.[0]?.traces === 12, stats.ok ? stats.v.traces : stats.e);

  // The real graph and inspector, fed by the same command.
  const node = (kind, label) => `[...document.querySelectorAll('.kg-graph .kg-node[data-kind="${kind}"]')].find(n => (n.getAttribute('aria-label') || '').includes(${JSON.stringify(label)}))`;
  // As scripts/graph-shots.mjs does: wait until the node stops moving, then a
  // real pointer click at its centre when it is the topmost element there,
  // otherwise the keyboard equivalent (focus + Enter).
  const centre = sel => app.evaluate(`(() => { const e = ${sel}; if (!e) return null; const r = (e.querySelector(':scope > .kg-box, :scope > .kg-halo') || e).getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
    return { x, y, reachable: !!hit && e.contains(hit) }; })()`);
  const activate = async sel => {
    let p = await centre(sel);
    for (let i = 0; p && i < 20; i++) {
      await sleep(120);
      const q = await centre(sel);
      if (q && Math.abs(q.x - p.x) < 0.5 && Math.abs(q.y - p.y) < 0.5) { p = q; break; }
      p = q;
    }
    if (!p) throw new Error(`nothing to activate: ${sel}`);
    if (p.reachable) {
      await app.command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
      for (const type of ['mousePressed', 'mouseReleased']) await app.command('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 });
    } else {
      await app.evaluate(`(${sel}).focus({ preventScroll: true })`);
      for (const type of ['keyDown', 'keyUp']) await app.command('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    }
  };
  await app.waitFor(`!!${node('project', 'native-check')}`, 'imported project in the graph');
  await activate(node('project', 'native-check'));
  await app.waitFor(`!!${node('agent', 'agent-native')}`, 'agent');
  await activate(node('agent', 'agent-native'));
  await app.waitFor(`!!${node('session', want.session)}`, 'session');
  await activate(node('session', want.session));
  await app.waitFor(`!!document.querySelector('.kg-graph [data-node-id="trace:${want.id}"]')`, 'trace node');
  await activate(`document.querySelector('.kg-graph [data-node-id="trace:${want.id}"]')`);
  try {
    await app.waitFor(`document.querySelectorAll('.kg-graph .kg-flow-node').length > 0`, 'trace flow');
  } catch (e) {
    const shot = await app.command('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(out, 'native-trace-flow-failure.png'), Buffer.from(shot.result.data, 'base64'));
    const dom = await app.evaluate(`({ selected: document.querySelector('.kg-graph .kg-selected')?.getAttribute('data-node-id'), traceNodes: document.querySelectorAll('.kg-graph .kg-trace-node').length, stage: document.querySelector('.kg-stage')?.className, status: document.querySelector('.kg-status')?.textContent, card: document.querySelector('.kg-stage > .kg-card')?.textContent.replace(/\\s+/g, ' ').slice(0, 500), errors: [...document.querySelectorAll('.error, .kg-error, [role=alert]')].map(e => e.textContent.trim()).filter(Boolean).slice(0, 5) })`);
    const st = await app.invoke('trace_db_status');
    console.log('DIAG', JSON.stringify({ dom, db_reads: st.v?.db_reads, archive_reads: st.v?.archive_reads, last_error: st.v?.last_error }));
    throw e;
  }
  const flow = await app.evaluate(`({ stops: document.querySelectorAll('.kg-graph .kg-flow-node').length, panel: document.getElementById('inspector-trace')?.textContent.replace(/\\s+/g, ' ').slice(0, 400) })`);
  check('Knowledge -> Graph opens the trace from the database', flow.stops > 0 && /agent\.chat/.test(flow.panel || ''), flow);
  const shot = await app.command('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(out, 'native-trace-flow.png'), Buffer.from(shot.result.data, 'base64'));
  st = await app.invoke('trace_db_status');
  check('graph reads also came from the database', st.ok && st.v.archive_reads === 0, { db_reads: st.v.db_reads, archive_reads: st.v.archive_reads });
  report.install_id = installId;
} finally {
  await app.close();
}

// ---- restart -----------------------------------------------------------
app = await launch();
try {
  const tr = await app.invoke('get_trace', { traceId: want.id, source: 'archive' });
  const st = await app.invoke('trace_db_status');
  check('after restart the trace is served from the database', tr.ok && tr.v.spans.length === 3 && st.v.db_reads >= 1 && st.v.archive_reads === 0 && st.v.install_id === report.install_id,
    { db_reads: st.v?.db_reads, archive_reads: st.v?.archive_reads, same_install: st.v?.install_id === report.install_id });
  const again = await app.invoke('persist_imported_trace_archive', { sourceDir: null });
  check('re-import after restart is a no-op', again.ok && /already saved/i.test(again.v), again.ok ? again.v : again.e);
  const imp2 = await app.invoke('trace_db_import');
  check('database re-import reports already imported', imp2.ok && imp2.v.status === 'already_imported', imp2.ok ? imp2.v.status : imp2.e);
  const db = (await app.invoke('trace_db_status')).v.database;
  check('row counts unchanged', db?.rows?.spans === 36 && db?.rows?.traces === 12 && db?.rows?.imports === 1, db?.rows);
} finally {
  await app.close();
}

await writeFile(join(out, 'native-check-report.json'), JSON.stringify(report, null, 2));
const failed = report.checks.filter(c => !c.ok);
console.log(`\n${report.checks.length - failed.length}/${report.checks.length} checks passed; report and screenshot in ${out}`);
process.exit(failed.length ? 1 : 0);
