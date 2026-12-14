// Isolated browser regression; all IPC responses are synthetic and local.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startBrowser } from './browser-harness.mjs';
import { ipcMockSource } from './tauri-ipc-mock.mjs';

const output = process.argv[2];
if (!output) throw new Error('Provide an existing output directory.');
const harness = await startBrowser({ skipBuild: true, preserveProfile: true });
const { base, command, evaluate, close } = harness;
const fixture = { groups: [], entries: [], traces: {}, total_traces: 0, total_spans: 0, built_ms: 0 };
const mock = `(() => {
  const original = window.__TAURI_INTERNALS__.invoke;
  let state = {version: 1, active_project_id: null, projects: []}, failLoad = true, conflictNext = false;
  window.__triggerProjectConflict = () => {
    state.projects.push({id: 'external', name: 'External project', description: '', trace_projects: []});
    conflictNext = true;
  };
  window.__projectRequests = [];
  window.__TAURI_INTERNALS__.invoke = (cmd, args = {}) => {
    if (!['list_local_projects','create_local_project','select_local_project','link_trace_project'].includes(cmd)) return original(cmd, args);
    window.__projectRequests.push({cmd, args});
    if (cmd === 'list_local_projects' && failLoad) { failLoad = false; return Promise.reject('fixture unavailable'); }
    if (cmd === 'create_local_project') {
      if (conflictNext) {
        conflictNext = false;
        return Promise.reject('Local projects changed on disk; reload projects before saving.');
      }
      const id = 'id-' + (state.projects.length + 1);
      state.projects.push({id, name: args.name, description: args.description, trace_projects: []});
      state.active_project_id = id;
    }
    if (cmd === 'select_local_project') state.active_project_id = args.id;
    if (cmd === 'link_trace_project') {
      const links = state.projects.find(p => p.id === args.id).trace_projects;
      if (links.some(p => p.source === args.source && p.project === args.project)) return Promise.reject('already linked');
      links.push({source: args.source, project: args.project});
    }
    return Promise.resolve(structuredClone(state));
  };
})();`;
const wait = async (expr, name) => {
  for (let i = 0; i < 100; i++) {
    if (await evaluate(expr)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out: ${name}`);
};
const check = async (expr, name) => {
  if (!await evaluate(expr)) throw new Error(name);
};
try {
  await command('Runtime.enable');
  await command('Page.enable');
  await command('Network.enable');
  await command('Network.setBlockedURLs', { urls: ['*/api/loom/*'] });
  await command('Page.addScriptToEvaluateOnNewDocument', { source: `${ipcMockSource(fixture, base)}\n${mock}` });
  for (const [label, width, height] of [['desktop', 1600, 1000], ['narrow', 700, 900]]) {
    await command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await command('Page.navigate', { url: base });
    await wait(`document.querySelector('.local-projects-panel [role="status"]')?.textContent.includes('fixture unavailable')`, `${label}: load error`);
    await evaluate(`document.querySelector('#tab-conversation').click(); document.querySelector('.local-projects summary').click(); document.querySelector('.local-projects-panel > button').click()`);
    await check(`document.querySelector('.legacy-session-note')?.textContent.includes('not linked to local projects') && document.querySelector('.legacy-session-note')?.textContent.includes('unavailable')`, `${label}: legacy scope and project availability`);
    await check(`document.querySelector('#session-new')?.getAttribute('aria-label') === 'New legacy session'`, `${label}: legacy creation label`);
    await wait(`document.querySelector('#local-project-select')?.selectedOptions[0]?.textContent === 'No local projects'`, `${label}: retry`);
    await evaluate(`(() => { const i = document.querySelector('[aria-label="New project name"]'); i.value = 'First'; i.form.requestSubmit(); })()`);
    await wait(`document.querySelector('.local-projects summary')?.textContent.includes('First')`, `${label}: create first`);
    await evaluate(`(() => { const i = document.querySelector('[aria-label="New project name"]'); i.value = 'Second'; i.form.requestSubmit(); })()`);
    await wait(`document.querySelector('.local-projects summary')?.textContent.includes('Second')`, `${label}: create second`);
    await evaluate(`(() => { const s = document.querySelector('#local-project-select'); s.value = 'id-1'; s.dispatchEvent(new Event('change')); })()`);
    await wait(`document.querySelector('.local-projects summary')?.textContent.includes('First')`, `${label}: select first`);
    await check(`window.__projectRequests.some(r => r.cmd === 'select_local_project' && r.args.id === 'id-1')`, `${label}: wrong selected project sent`);
    await evaluate(`(() => { document.querySelector('[aria-label="Trace source"]').value = 'fixture-source'; const i = document.querySelector('[aria-label="Recorded trace project"]'); i.value = 'fixture-project'; i.form.requestSubmit(); })()`);
    await wait(`document.querySelector('.local-projects-panel li')?.textContent.includes('fixture-project')`, `${label}: reference`);
    await evaluate(`(() => { document.querySelector('[aria-label="Trace source"]').value = 'fixture-source'; const i = document.querySelector('[aria-label="Recorded trace project"]'); i.value = 'fixture-project'; i.form.requestSubmit(); })()`);
    await wait(`document.querySelector('.local-projects-panel [role="status"]')?.textContent.includes('already linked')`, `${label}: duplicate error`);
    await check(`document.querySelector('[aria-label="Trace source"]').value === 'fixture-source'`, `${label}: failed input preserved`);
    await check(`document.querySelector('.local-projects-panel > button')?.textContent === 'Reload projects' && !document.querySelector('.local-projects-panel > button').hidden`, `${label}: reload offered after error`);
    await evaluate(`document.querySelector('.local-projects-panel > button').click()`);
    await wait(`document.querySelector('.local-projects-panel [role="status"]')?.textContent === '' && document.querySelector('.local-projects-panel > button').hidden`, `${label}: reload`);
    await check(`document.querySelector('[aria-label="Trace source"]').value === 'fixture-source' && document.querySelector('[aria-label="Recorded trace project"]').value === 'fixture-project'`, `${label}: reload preserves input`);
    await evaluate(`(() => { window.__triggerProjectConflict(); const i = document.querySelector('[aria-label="New project name"]'); i.value = 'Pending project'; i.form.requestSubmit(); })()`);
    await wait(`document.querySelector('.local-projects-panel [role="status"]')?.textContent.includes('changed on disk')`, `${label}: conflict`);
    await evaluate(`document.querySelector('.local-projects-panel > button').click()`);
    await wait(`Array.from(document.querySelector('#local-project-select').options).some(o => o.textContent === 'External project')`, `${label}: external project reloaded`);
    await check(`document.querySelector('[aria-label="New project name"]').value === 'Pending project'`, `${label}: pending project name retained`);
    await evaluate(`document.querySelector('[aria-label="New project name"]').form.requestSubmit()`);
    await wait(`document.querySelector('.local-projects summary')?.textContent.includes('Pending project')`, `${label}: retry after conflict`);
    const { data } = await command('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(output, `projects-${label}.png`), Buffer.from(data, 'base64'));
    console.log(`${label}: load retry, create, select, reference and error passed`);
  }
} finally {
  await close();
}
