// Headless visual check of Knowledge → Graph with mocked Tauri IPC.
// Builds the app, serves it on its own free port with its own disposable
// browser profile (never the user's IDE, Vite or Loom), feeds the graph
// fixtures derived read-only from the local trace import, walks the
// drill-down at desktop and narrow widths, saves screenshots and asserts
// that no details card covers a visible node, label or edge, that the
// graph's sources and controls sit in the unified Knowledge header above
// the canvas (no breadcrumbs, no floating header), and that every scope
// level can be left again without breadcrumbs.
//
//   npm run shots -- [--out <dir>] [--session <id>] [--trace <id>] [--source <traces.jsonl>] [--fixtures <file.json>] [--history <messages.json>]
//
// --history takes a session history saved read-only from Loom (GET /v1/sessions/{id}/history, its
// "messages" array or the whole response) and serves it for the showcase session; without it the
// session answers 404 as Loom does for sessions no running agent holds.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { startBrowser } from './browser-harness.mjs';
import { buildFixtures, defaultSource } from './graph-fixtures.mjs';
import { ipcMockSource } from './tauri-ipc-mock.mjs';

const { values: opt } = parseArgs({ options: {
  out: { type: 'string', default: process.env.SHOTS_OUT || join(tmpdir(), 'loom-ide-shots') },
  session: { type: 'string', default: '' },
  source: { type: 'string', default: defaultSource() },
  fixtures: { type: 'string', default: '' },
  history: { type: 'string', default: '' },
  trace: { type: 'string', default: '' },
} });
const out = resolve(opt.out);
await mkdir(out, { recursive: true });
const fixtures = opt.fixtures
  ? JSON.parse(await readFile(opt.fixtures, 'utf8'))
  : await buildFixtures({ source: opt.source, session: opt.session });
if (opt.history) {
  const h = JSON.parse(await readFile(opt.history, 'utf8'));
  // Same shape the Rust command returns: snake_case, timestamp as Unix seconds.
  const messages = (Array.isArray(h) ? h : h.messages ?? []).map(m => ({ role: m.role ?? '', content: m.content ?? '', timestamp: Number(m.timestamp) || 0, tool_calls: m.tool_calls ?? [], cost: m.cost ?? null }));
  fixtures.histories = { [fixtures.showcase.session]: messages };
}
await writeFile(join(out, 'fixtures.json'), JSON.stringify(fixtures));
const { project, agent, session } = fixtures.showcase;
const richest = fixtures.traces[opt.trace] ?? Object.values(fixtures.traces).sort((a, b) => b.spans.length - a.spans.length)[0];
if (opt.trace && richest.id !== opt.trace) throw new Error(`trace ${opt.trace} is not in the showcase session`);
console.log(`fixtures: ${fixtures.total_traces} traces, showcase ${project} › ${agent} › ${session} (${Object.keys(fixtures.traces).length} traces, opening ${richest.id} with ${richest.spans.length} spans)`);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const harness = await startBrowser();
const { base, command, evaluate, errors } = harness;
const waitFor = async (expr, what, ms = 15000) => {
  for (const until = Date.now() + ms; Date.now() < until; await sleep(100)) if (await evaluate(expr).catch(() => false)) return;
  throw new Error(`Timed out waiting for ${what}`);
};
const failures = [], shots = [], checks = [], conversations = [];

// Visible geometry measured independently of the app's placement code: node boxes, stop halos, labels and sampled edge points.
const MEASURE = `(() => {
  const wrap = document.querySelector('.kg-stage'); if (!wrap) return null;
  const W = wrap.getBoundingClientRect();
  // The graph is clipped to its SVG box (narrower than the stage while a card is docked), so only that region is visible.
  const G = wrap.querySelector('.kg-graph')?.getBoundingClientRect() ?? W;
  const V = { left: Math.max(W.left, G.left), top: Math.max(W.top, G.top), right: Math.min(W.right, G.right), bottom: Math.min(W.bottom, G.bottom) };
  const vis = r => r.width > 0 && r.height > 0 && r.right > V.left && r.left < V.right && r.bottom > V.top && r.top < V.bottom;
  const box = r => ({ l: r.left, t: r.top, r: r.right, b: r.bottom });
  const items = [];
  for (const g of wrap.querySelectorAll('.kg-graph .kg-node, .kg-graph .kg-flow-node')) {
    const name = g.getAttribute('aria-label') || g.dataset.nodeId || g.dataset.flowId;
    for (const part of g.querySelectorAll(':scope > .kg-box, :scope > .kg-halo, :scope > text')) {
      const r = part.getBoundingClientRect(); if (vis(r)) items.push({ name, part: part.tagName === 'text' ? 'label' : 'node', ...box(r) });
    }
  }
  for (const p of wrap.querySelectorAll('.kg-graph .kg-edge, .kg-graph .kg-flow-edge')) {
    const m = p.getScreenCTM(); if (!m) continue;
    const len = p.getTotalLength(), n = Math.max(2, Math.ceil(len / 6));
    for (let i = 0; i <= n; i++) {
      const q = p.getPointAtLength(len * i / n), x = m.a * q.x + m.c * q.y + m.e, y = m.b * q.x + m.d * q.y + m.f;
      if (x > V.left && x < V.right && y > V.top && y < V.bottom) items.push({ name: 'edge ' + (p.dataset.kind || ''), part: 'edge', l: x, t: y, r: x, b: y });
    }
  }
  const over = el => {
    if (!el || !el.checkVisibility()) return null;
    const r = el.getBoundingClientRect();
    const hits = items.filter(o => o.l < r.right && o.r > r.left && o.t < r.bottom && o.b > r.top);
    return { rect: box(r), inside: r.left >= W.left - 1 && r.top >= W.top - 1 && r.right <= W.right + 1 && r.bottom <= W.bottom + 1,
      hits: hits.length, sample: [...new Set(hits.map(h => h.part + ': ' + h.name))].slice(0, 4) };
  };
  const card = wrap.querySelector(':scope > .kg-card'), head = document.querySelector('.view-knowledge > .knowledge-head');
  const H = head?.getBoundingClientRect(), gh = document.querySelector('#knowledge-graph-head');
  const has = sel => !!head?.querySelector(sel)?.checkVisibility();
  return { stage: box(W), visible: items.filter(i => i.part === 'node').length, card: over(card), cardTitle: card?.checkVisibility() ? (card.querySelector('h2,h3,strong')?.textContent || '').trim() : '',
    sheet: !!card?.classList.contains('kg-card-sheet'), docked: wrap.classList.contains('kg-stage-docked'),
    selVisible: (() => { const s = wrap.querySelector('.kg-graph .kg-flow-node') ? wrap.querySelector('.kg-graph .kg-flow-node.kg-selected') : wrap.querySelector('.kg-graph .kg-node.kg-selected'); if (!s) return null; const r = (s.querySelector(':scope > .kg-box, :scope > .kg-halo') || s).getBoundingClientRect(); return r.left >= V.left && r.right <= V.right && r.top >= V.top && r.bottom <= V.bottom; })(),
    header: head && { rect: box(H), aboveStage: H.bottom <= W.top + 1, graphHeadInHeader: !!gh && head.contains(gh) && !gh.hidden,
      parts: Object.fromEntries(Object.entries({ title: 'h2', tabs: '#knowledge-tabs', actions: '#knowledge-new', status: '.kg-status', note: '.kg-gateway-note', source: '.kg-source', search: '.kg-search', filters: '.kg-legend', pager: '.kg-pager', zoom: '.kg-zoom' }).map(([k, s]) => [k, has(s)])) },
    crumbs: document.querySelectorAll('.kg-crumbs, .kg-crumb').length, huds: document.querySelectorAll('.kg-hud').length,
    ownership: (() => { const es = [...wrap.querySelectorAll('.kg-graph .kg-edge')].map(e => ({ from: e.dataset.from || '', to: e.dataset.to || '' }));
      const owned = new Set(es.filter(e => e.from.startsWith('agent:') && e.to.startsWith('session:')).map(e => e.to));
      return { projectAgent: es.filter(e => e.from.startsWith('project:') && e.to.startsWith('agent:')).length, agentSession: owned.size,
        redundant: es.filter(e => e.from.startsWith('project:') && owned.has(e.to)).map(e => e.from + '>' + e.to) }; })(),
    scope: { projects: wrap.querySelectorAll('.kg-node[data-kind="project"]').length, agents: wrap.querySelectorAll('.kg-node[data-kind="agent"]').length, sessions: wrap.querySelectorAll('.kg-node[data-kind="session"]').length, traces: wrap.querySelectorAll('.kg-trace-node').length, stops: wrap.querySelectorAll('.kg-flow-node').length } };
})()`;

async function capture(vp, step, expect) {
  await sleep(450); // card placement settles after a 180 ms timer
  const m = await evaluate(MEASURE);
  const file = `shots-${vp}-${step}.png`;
  const { data } = await command('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(out, file), Buffer.from(data, 'base64'));
  shots.push(file);
  const fail = msg => failures.push(`${vp}/${step}: ${msg}`);
  if (!m) { fail('graph stage missing'); return m; }
  if (expect.card === false && m.card) fail('details card open without a node activation');
  if (expect.card && !m.card) fail(`details card did not open (${await evaluate(`(() => { const c = document.querySelector('.kg-stage > .kg-card'), s = document.querySelector('.kg-graph .kg-selected');
    return 'card ' + (c ? 'present, ' + (c.hidden ? 'hidden' : 'shown') + ', visibility ' + getComputedStyle(c).visibility + ', ' + Math.round(c.getBoundingClientRect().width) + 'px' : 'absent') + '; selected ' + (s?.getAttribute('aria-label') || 'none'); })()`)})`);
  if (m.card?.hits) fail(`card covers ${m.card.hits} visible graph parts (${m.card.sample.join('; ')})`);
  if (m.card && !m.card.inside) fail('card extends outside the graph stage');
  if (m.card && m.selVisible === false) fail('selected node is not visible beside the card');
  if (m.crumbs) fail(`${m.crumbs} breadcrumb elements present`);
  if (m.ownership.redundant.length) fail(`direct project → session edge beside its agent: ${m.ownership.redundant.slice(0, 3).join(', ')}`);
  if (expect.ownership && !(m.ownership.projectAgent && m.ownership.agentSession)) fail(`ownership path incomplete ${JSON.stringify(m.ownership)}`);
  if (m.huds) fail('a floating graph header is still drawn over the canvas');
  if (!m.header) fail('unified Knowledge header missing');
  else {
    if (!m.header.aboveStage) fail('Knowledge header overlaps the graph stage');
    if (!m.header.graphHeadInHeader) fail('graph sources and controls are not in the Knowledge header');
    const want = ['title', 'tabs', 'actions', 'status', 'note', 'source', 'zoom', ...(expect.flow ? [] : ['search', 'filters'])];
    const missing = want.filter(k => !m.header.parts[k]);
    if (missing.length) fail(`header is missing ${missing.join(', ')}`);
  }
  checks.push({ vp, step, file, card: m.card && { hits: m.card.hits, sheet: m.sheet, docked: m.docked, title: m.cardTitle }, header: m.header && { height: Math.round(m.header.rect.b - m.header.rect.t), aboveStage: m.header.aboveStage, parts: m.header.parts }, stageHeight: Math.round(m.stage.b - m.stage.t), crumbs: m.crumbs, ownership: m.ownership, scope: m.scope, visibleNodes: m.visible });
  return m;
}

const centre = sel => evaluate(`(() => { const e = ${sel}; if (!e) return null; const r = (e.querySelector(':scope > .kg-box, :scope > .kg-halo') || e).getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
  return { x, y, reachable: !!hit && e.contains(hit) }; })()`);
const mouse = (type, x, y, extra = {}) => command('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra });
const key = async k => { for (const type of ['keyDown', 'keyUp']) await command('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: k === 'Escape' ? 27 : k === 'Enter' ? 13 : 0 }); };
const activations = [];
/** A real mouse click when the target is on screen; otherwise the equivalent keyboard activation (Tab focus + Enter). */
async function click(sel, what, vp) {
  // The graph can still be easing (e.g. undoing the room an open card made); click only once the target is still.
  let p = await centre(sel);
  for (let i = 0; p && i < 20; i++) {
    await sleep(120);
    const q = await centre(sel);
    if (q && Math.abs(q.x - p.x) < 0.5 && Math.abs(q.y - p.y) < 0.5) { p = q; break; }
    p = q;
  }
  if (!p) throw new Error(`No ${what} to click`);
  if (p.reachable) {
    await mouse('mouseMoved', p.x, p.y, { button: 'none' });
    await mouse('mousePressed', p.x, p.y); await mouse('mouseReleased', p.x, p.y);
  } else {
    await evaluate(`(${sel}).focus({ preventScroll: true })`);
    await key('Enter');
  }
  activations.push(`${vp}: ${what} by ${p.reachable ? 'mouse' : 'keyboard (off-stage or covered)'}`);
}
const node = (kind, label) => `[...document.querySelectorAll('.kg-graph .kg-node[data-kind="${kind}"]')].find(n => (n.getAttribute('aria-label') || '').includes(${JSON.stringify(label)}))`;

async function walk(vp, width, height) {
  await command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: base });
  await waitFor(`!!document.querySelector('.orbital-nav [data-workspace-mode="knowledge"]:not([data-workspace-section])')`, 'Overview');
  // Navigation handlers bind after startup work; repeat the shortcut until the scene switches.
  await waitFor(`document.querySelector('.scene')?.dataset.mode === 'knowledge' || (document.querySelector('.orbital-nav [data-workspace-mode="knowledge"]:not([data-workspace-section])').click(), false)`, 'Knowledge view');
  await waitFor(`!!${node('project', project)}?.checkVisibility()`, 'trace projects in the graph');
  await capture(vp, '1-overview', { card: false });

  await click(node('project', project), `project ${project}`, vp);
  await waitFor(`!!${node('agent', agent)}?.checkVisibility() && document.querySelectorAll('.kg-graph .kg-node[data-kind="project"]').length === 1`, 'project scope');
  await capture(vp, '2-project-card', { card: true, ownership: true });

  await click(node('agent', agent), `agent ${agent}`, vp);
  await waitFor(`!!${node('session', session)}?.checkVisibility() && document.querySelectorAll('.kg-graph .kg-node[data-kind="agent"]').length === 1`, 'agent scope');
  await capture(vp, '3-agent-card', { card: true, ownership: true });

  await click(node('session', session), `session ${session}`, vp);
  await waitFor(`document.querySelectorAll('.kg-graph .kg-trace-node').length > 0`, 'trace nodes fanned from the session');
  await capture(vp, '4-session-traces', { card: true, ownership: true });
  {
    const hasHistory = !!fixtures.histories;
    await waitFor(`(() => { const c = document.querySelector('.kg-stage > .kg-card .kg-convo'); return !!c && !/Reading Loom history/.test(c.textContent); })()`, 'session conversation section');
    const convo = await evaluate(`(() => { const c = document.querySelector('.kg-stage > .kg-card .kg-convo'); return { turns: c.querySelectorAll('.kg-turn').length, times: c.querySelectorAll('.kg-turn time').length, text: c.textContent.slice(0, 160) }; })()`);
    if (hasHistory ? !convo.turns : !/no history for this session/.test(convo.text)) failures.push(`${vp}/4-session-traces: conversation ${JSON.stringify(convo)}`);
    if (hasHistory) {
      await evaluate(`document.querySelector('.kg-stage > .kg-card .kg-turn summary').click()`);
      await capture(vp, '4b-session-conversation', { card: true });
    }
    conversations.push({ vp, ...convo });
  }

  await click(`document.querySelector('.kg-graph [data-node-id="trace:${richest.id}"]')`, 'richest trace', vp);
  await waitFor(`!!document.querySelector('.kg-graph .kg-flow-node[data-type="input"]')`, 'trace flow');
  await capture(vp, '5-trace-flow', { flow: true });

  await click(`document.querySelector('.kg-graph .kg-flow-node[data-type="input"]')`, 'Input stop', vp);
  await waitFor(`document.querySelector('.kg-stage > .kg-card')?.checkVisibility()`, 'Input card');
  await capture(vp, '6-input-card', { card: true, flow: true });

  await key('Escape');
  await waitFor(`!document.querySelector('.kg-stage > .kg-card')?.checkVisibility()`, 'Esc to close the card');
  if (await evaluate(`!!document.querySelector('.kg-graph .kg-flow-node[data-kind="group"]')`)) {
    await click(`[...document.querySelectorAll('.kg-graph .kg-flow-node[data-kind="group"]')].sort((a, b) => { const on = e => { const r = e.querySelector('.kg-halo').getBoundingClientRect(), h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return h && e.contains(h) ? 0 : 1; }; return on(a) - on(b); })[0]`, 'folded group', vp);
        await waitFor(`document.querySelector('.kg-stage > .kg-card')?.checkVisibility()`, 'folded group card').catch(() => {});
    await capture(vp, '7-group-card', { card: true, flow: true });
  }

  // A recorded tool call: its card shows the span's own arguments and result.
  const toolSpan = richest.spans.find(s => s.attributes?.['tool.name'] && s.attributes?.['input.value']);
  if (toolSpan) {
    if (await evaluate(`!!document.querySelector('.kg-stage > .kg-card')?.checkVisibility()`)) await key('Escape');
    await click(`document.querySelector('.kg-graph [data-flow-id="span:${toolSpan.id}"]')`, `tool stop ${toolSpan.attributes['tool.name']}`, vp);
    await waitFor(`!!document.querySelector('.kg-stage > .kg-card .kg-tool')?.checkVisibility()`, 'tool call card');
    const tool = await evaluate(`(() => { const s = document.querySelector('.kg-stage > .kg-card .kg-tool'); return { pres: s.querySelectorAll('pre').length, name: s.querySelector('dd')?.textContent }; })()`);
    if (tool.pres !== 2 || tool.name !== toolSpan.attributes['tool.name']) failures.push(`${vp}/7b-tool-card: ${JSON.stringify(tool)}`);
    await capture(vp, '7b-tool-card', { card: true, flow: true });
  }

  // Semantic inspection, relationship highlighting, disclosure levels and failure navigation.
  {
    const card = `document.querySelector('.kg-stage > .kg-card')`;
    const tabTo = async name => { await evaluate(`[...${card}.querySelectorAll('.exec-tabs [role="tab"], .exec-tabs button')].find(b => b.textContent.trim() === '${name}')?.click()`); await waitFor(`!!${card}.querySelector('.kg-sem')`, 'semantic inspector'); };
    if (toolSpan) {
      await tabTo('Attributes');
      const rel = await evaluate(`[...${card}.querySelectorAll('.kg-rels dt')].map(d => d.textContent + ': ' + d.nextElementSibling.textContent.slice(0, 80))`);
      console.log(`${vp} tool relations: ${rel.join(' | ')}`);
      await capture(vp, '7c-tool-inspector', { card: true, flow: true });
      await key('Escape');
      await waitFor(`!${card}?.checkVisibility()`, 'card closed, selection kept');
      const dim = await evaluate(`({ dim: document.querySelectorAll('.kg-graph .kg-flow-node.kg-dim').length, rel: document.querySelectorAll('.kg-graph .kg-flow-edge.kg-rel').length })`);
      if (!dim.dim) failures.push(`${vp}/7d-selection: nothing dimmed ${JSON.stringify(dim)}`);
      await capture(vp, '7d-selection-highlight', { flow: true, card: false });
    }
    const llm = richest.spans.find(s => s.name === 'llm.completion' && s.attributes?.['loom.llm.role'] === 'agent' && s.attributes?.['output.value']) ?? richest.spans.find(s => s.name === 'llm.completion');
    if (llm && await evaluate(`!!document.querySelector('.kg-graph [data-flow-id="span:${llm.id}"]')`)) {
      await click(`document.querySelector('.kg-graph [data-flow-id="span:${llm.id}"]')`, 'LLM stop', vp);
      await waitFor(`${card}?.checkVisibility()`, 'LLM card');
      await tabTo('Attributes');
      await capture(vp, '7e-llm-inspector', { card: true, flow: true });
      await key('Escape');
    }
    if (await evaluate(`!!document.querySelector('.kg-restore')`)) await evaluate(`document.querySelector('.kg-restore').click()`);
    for (const [step, label] of [['7f-level-overview', 'Overview'], ['7g-level-all', 'All spans'], ['7h-level-operations', 'Operations']]) {
      await evaluate(`[...document.querySelectorAll('.kg-seg-btn')].find(b => b.textContent === '${label}').click()`);
      await waitFor(`[...document.querySelectorAll('.kg-seg-btn[aria-checked="true"]')].some(b => b.textContent === '${label}')`, `${label} level`);
      console.log(`${vp} ${label}: ${await evaluate(`document.querySelectorAll('.kg-graph .kg-flow-node').length`)} stops`);
      if (vp === 'desktop' || label !== 'Operations') await capture(vp, step, { flow: true, card: false });
    }
    if (await evaluate(`!!document.querySelector('.kg-fail-nav')`)) {
      await evaluate(`[...document.querySelectorAll('.kg-fail-nav button')].pop().click()`);
      await waitFor(`${card}?.checkVisibility() && /Failure 1 of/.test(document.querySelector('.kg-fail-count').textContent)`, 'first failure');
      await capture(vp, '7i-failure-nav', { card: true, flow: true });
      await key('Escape');
      await evaluate(`document.querySelector('.kg-restore')?.click()`);
    }
  }

  // Drag the flow: the header stays put above the canvas and an open card moves (never the graph) once the pan settles.
  const from = await evaluate(`(() => { const w = document.querySelector('.kg-stage').getBoundingClientRect();
    for (let y = w.bottom - 30; y > w.top + w.height / 2; y -= 16) for (let x = w.left + 40; x < w.right - 40; x += 24) {
      const e = document.elementFromPoint(x, y); if (e && !e.closest('.kg-node,.kg-flow-node,.kg-card,.kg-flow-chip,.kg-flow-legend')) return { x, y }; }
    return null; })()`);
  if (!from) failures.push(`${vp}/pan: no empty spot to start a drag`);
  else {
    const dy = -Math.round(height * 0.3);
    await mouse('mouseMoved', from.x, from.y, { button: 'none' });
    await mouse('mousePressed', from.x, from.y);
    for (let i = 1; i <= 8; i++) await mouse('mouseMoved', from.x, from.y + (dy * i) / 8, { buttons: 1 });
    await mouse('mouseReleased', from.x, from.y + dy);
    await capture(vp, '8-pan-settled', { flow: true });
  }

  // Ways back up without breadcrumbs: the trace's session node closes the trace, ancestor nodes go up, the scope card returns to All projects.
  await click(node('session', session), `session ${session} (close trace)`, vp);
  await waitFor(`!document.querySelector('.kg-graph .kg-flow-node') && document.querySelectorAll('.kg-graph .kg-trace-node').length > 1`, 'trace closed back to the session');
  await capture(vp, '9-trace-closed', {});

  await click(node('agent', agent), `agent ${agent} (up)`, vp);
  await waitFor(`!document.querySelector('.kg-graph .kg-trace-node') && document.querySelectorAll('.kg-graph .kg-node[data-kind="agent"]').length === 1 && document.querySelectorAll('.kg-graph .kg-node[data-kind="session"]').length > 0`, 'agent scope again');
  await click(node('project', project), `project ${project} (up)`, vp);
  await waitFor(`document.querySelectorAll('.kg-graph .kg-node[data-kind="project"]').length === 1 && [...document.querySelectorAll('.kg-stage > .kg-card button')].some(b => b.textContent === 'All projects')`, 'project scope with its card');
  await capture(vp, '10-project-up', { card: true });

  await click(`[...document.querySelectorAll('.kg-stage > .kg-card button')].find(b => b.textContent === 'All projects')`, 'All projects on the card', vp);
  await waitFor(`document.querySelectorAll('.kg-graph .kg-node[data-kind="project"]').length > 1`, 'All projects overview');
  await capture(vp, '11-all-projects', {});

  // Other tabs share the same header without the graph row.
  await evaluate(`[...document.querySelectorAll('#knowledge-tabs button')].find(b => b.textContent.trim() === 'Notes').click()`);
  await waitFor(`!document.querySelector('.kg-stage')?.checkVisibility() && document.querySelector('#knowledge-graph-head')?.hidden`, 'Notes tab without graph controls');
  await sleep(300);
  const { data: notes } = await command('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(out, `shots-${vp}-12-notes-tab.png`), Buffer.from(notes, 'base64'));
  shots.push(`shots-${vp}-12-notes-tab.png`);
  const nh = await evaluate(`(() => { const h = document.querySelector('.view-knowledge > .knowledge-head'); return { title: !!h?.querySelector('h2')?.checkVisibility(), tabs: !!h?.querySelector('#knowledge-tabs')?.checkVisibility(), actions: !!h?.querySelector('#knowledge-new')?.checkVisibility(), graphHead: !!h?.querySelector('#knowledge-graph-head')?.checkVisibility(), crumbs: document.querySelectorAll('.kg-crumbs, .kg-crumb').length }; })()`);
  if (!nh.title || !nh.tabs || !nh.actions || nh.graphHead || nh.crumbs) failures.push(`${vp}/12-notes-tab: header ${JSON.stringify(nh)}`);
  checks.push({ vp, step: '12-notes-tab', file: `shots-${vp}-12-notes-tab.png`, header: { height: 0, parts: nh }, stageHeight: 0, crumbs: nh.crumbs, scope: {} });
}
try {
  await command('Runtime.enable');
  await command('Network.enable');
  await command('Network.setBlockedURLs', { urls: ['*/api/loom/*'] });
  await command('Page.enable');
  await command('Page.addScriptToEvaluateOnNewDocument', { source: `if (window === window.top && location.origin === '${base}') localStorage.setItem('loom:appearance', 'dark');` });
  await command('Page.addScriptToEvaluateOnNewDocument', { source: ipcMockSource(fixtures, base) });
  for (const [vp, w, h] of [['desktop', 1880, 1040], ['narrow', 820, 1000]]) {
    try { await walk(vp, w, h); } catch (e) {
      failures.push(`${vp}: ${e.message}`);
      const { data } = await command('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(out, `shots-${vp}-error.png`), Buffer.from(data, 'base64'));
    }
  }
} finally {
  await harness.close();
}
const exceptions = [...new Set(errors.filter(e => e.exception || e.text).map(e => e.exception?.description?.split('\n')[0] || e.text))];
await writeFile(join(out, 'shots-report.json'), JSON.stringify({ base: 'own vite preview + headless browser', fixtures: fixtures.showcase, shots, checks, conversations, activations, failures, exceptions }, null, 2));
for (const a of activations) console.log(a);
for (const c of checks) console.log(`${c.vp.padEnd(7)} ${c.step.padEnd(17)} card ${c.card ? `${c.card.hits} hits${c.card.sheet ? ' (sheet)' : ''}` : '—'}  header ${c.header ? `${c.header.height}px above ${c.stageHeight}px stage` : '—'}  crumbs ${c.crumbs}  scope ${Object.entries(c.scope ?? {}).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ')}`);
for (const c of conversations) console.log(`${c.vp.padEnd(7)} conversation  ${c.turns} turns, ${c.times} timed  ${c.turns ? '' : c.text}`);
if (exceptions.length) console.log(`page exceptions:\n  ${exceptions.join('\n  ')}`);
console.log(`${shots.length} screenshots in ${out}`);
if (failures.length) { console.error(`FAILED:\n  ${failures.join('\n  ')}`); process.exit(1); }
console.log('All header, placement and navigation checks passed.');
