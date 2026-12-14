import { expect, it, vi } from "vitest";
import { transformWithOxc } from "vite";
import source from "./main.ts?raw";
import indexHtml from "../index.html?raw";

it("shows the photo by default while retaining a saved atmosphere", async () => {
  const backgroundCode = source.slice(source.indexOf('const BACKGROUND_KEY ='), source.indexOf('function handlePatternEvent('));
  const { code } = await transformWithOxc(`function install() { ${backgroundCode} return backgroundId; }`, "background-startup.ts");
  for (const [saved, expected] of [[null, "sombrero"], ["invalid", "sombrero"], ["moss", "moss"]]) {
    const document = { documentElement: { dataset: {} as Record<string, string> } };
    const selected = new Function("localStorage", "document", "notifySpatialBackground", code + "return install();")(
      { getItem: () => saved }, document, vi.fn(),
    );
    expect(selected).toBe(expected);
    expect(document.documentElement.dataset.background).toBe(expected);
  }
});

// Vitest returns CSS imports as empty strings, so read the stylesheet from disk.
it("gives every tinted Overview background its own visible rule", async () => {
  const { readFileSync } = await import(/* @vite-ignore */ "node:fs" as string);
  const styleCss: string = readFileSync(new URL("./style.css", import.meta.url), "utf8");
  const ids = [...source.slice(source.indexOf("const BACKGROUNDS:"), source.indexOf("let backgroundId"))
    .matchAll(/id: "(\w+)"/g)].map((m) => m[1]);
  expect(ids).toEqual(["charcoal", "dusk", "moss", "night", "sombrero"]);
  for (const id of ids.filter((id) => id !== "sombrero")) {
    expect(styleCss).toMatch(new RegExp(`:root\\[data-background="${id}"\\] \\.scene\\[data-mode="spatial"\\] \\{[^}]*--(atmosphere-wash|veil-rgb):`));
  }
});

it("keeps trace payloads in the keyboard-focusable inspector scroll area", async () => {
  const { readFileSync } = await import(/* @vite-ignore */ "node:fs" as string);
  const styleCss: string = readFileSync(new URL("./style.css", import.meta.url), "utf8");
  expect(/<section id="inspector-trace"[^>]*tabindex="0"/.test(indexHtml)).toBe(true);
  expect(/#inspector-trace \.kg-sem-text,\s*#inspector-trace \.exec-pre\s*\{[^}]*max-height:\s*none;[^}]*overflow:\s*visible;/.test(styleCss)).toBe(true);
  expect(/#inspector-trace \.kg-sem-text\.md pre\s*\{[^}]*white-space:\s*pre-wrap;[^}]*overflow-wrap:\s*anywhere;/.test(styleCss)).toBe(true);
  expect(/#inspector-trace:focus-visible\s*\{[^}]*outline:/.test(styleCss)).toBe(true);
});

it("reports a blank trace level even when other graph nodes are visible", async () => {
  const { readFileSync } = await import(/* @vite-ignore */ "node:fs" as string);
  const script: string = readFileSync(new URL("../scripts/graph-shots.mjs", import.meta.url), "utf8");
  const captureCode = script.slice(script.indexOf("async function capture("), script.indexOf("\nconst centre ="));
  const failures: string[] = [];
  const measured = {
    card: null, tracePanel: { outsideStage: true, overflowTabs: [] }, selVisible: null,
    crumbs: 0, ownership: { redundant: [] }, huds: 0,
    header: { aboveStage: true, graphHeadInHeader: true, rect: { t: 0, b: 1 }, sourceDetails: true,
      parts: Object.fromEntries(["title", "tabs", "actions", "sources", "zoom"].map((key) => [key, true])) },
    stage: { t: 0, b: 100 }, scope: {}, visible: 1, visibleFlow: 0,
  };
  const capture = new Function("sleep", "evaluate", "command", "writeFile", "join", "out", "shots", "failures", "checks", "MEASURE",
    `${captureCode}\nreturn capture;`)(
    async () => {}, async () => measured, async () => ({ data: "" }), async () => {}, (...paths: string[]) => paths.join("/"),
    "", [], failures, [], "",
  );
  await capture("desktop", "7g-level-all", { flow: true, visibleFlow: true });
  expect(failures).toContain("desktop/7g-level-all: no active trace stops visible");
  failures.length = 0;
  measured.visibleFlow = 1;
  await capture("desktop", "7g-level-all", { flow: true, visibleFlow: true });
  expect(failures).toEqual([]);
});

it("counts only visible active trace stops in screenshot measurements", async () => {
  const { readFileSync } = await import(/* @vite-ignore */ "node:fs" as string);
  const script: string = readFileSync(new URL("../scripts/graph-shots.mjs", import.meta.url), "utf8");
  const measure = script.slice(script.indexOf("const MEASURE = `") + "const MEASURE = `".length, script.indexOf("`;\n\nasync function capture"));
  const rect = (left: number) => ({ left, top: 0, right: left + 10, bottom: 10, width: 10, height: 10 });
  const node = (left: number, kind: "lineage" | "backdrop" | "active") => ({
    dataset: {}, getAttribute: () => "", matches: (selector: string) => {
      expect(selector).toBe(".kg-flow-node:not(.kg-backdrop)");
      return kind === "active";
    },
    querySelectorAll: () => [{ tagName: "circle", getBoundingClientRect: () => rect(left) }],
  });
  const nodes = [node(5, "lineage"), node(5, "backdrop"), node(200, "active")];
  const stageRect = { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
  const stage = {
    classList: { contains: () => false }, getBoundingClientRect: () => stageRect,
    querySelector: (selector: string) => selector === ".kg-graph" ? { getBoundingClientRect: () => stageRect } : null,
    querySelectorAll: (selector: string) => selector === ".kg-graph .kg-node, .kg-graph .kg-flow-node" ? nodes : [],
  };
  const document = { querySelector: (selector: string) => selector === ".kg-stage" ? stage : null, querySelectorAll: () => [] };
  const run = new Function("document", `return ${measure}`) as (document: object) => { visible: number; visibleFlow: number };
  expect(run(document)).toMatchObject({ visible: 2, visibleFlow: 0 });
  nodes.push(node(5, "active"));
  expect(run(document)).toMatchObject({ visible: 3, visibleFlow: 1 });
});

// Exercise the existing imperative pane/router code without booting integrations or a browser.
async function shell(width: number) {
  const paneCode = source.slice(source.indexOf("let rightTab: RightTab"), source.indexOf("// Agents view —"));
  const routeCode = source.slice(source.indexOf("function setMode(next: Mode)"), source.indexOf("// File canvas. Legacy"));
  const views = ["spatial", "work", "experiment", "code", "agents", "artifacts", "knowledge"];
  const nodes = new Map<string, any>();
  let active: any = null;
  const node = (id: string) => {
    if (!nodes.has(id)) {
      const classes = new Set<string>();
      nodes.set(id, { id, dataset: {}, hidden: false, value: "", attrs: {} as Record<string, string>, handlers: {} as Record<string, (e: any) => void>,
        classList: { contains: (c: string) => classes.has(c), remove: (c: string) => classes.delete(c), add: (c: string) => classes.add(c), toggle: (c: string, on: boolean) => on ? classes.add(c) : classes.delete(c) },
        setAttribute(key: string, value: string) { this.attrs[key] = value; }, removeAttribute(key: string) { delete this.attrs[key]; },
        contains: () => false,
        append(child: any) { child.parentElement = this; },
        focus() { active = this; }, closest: () => null,
        addEventListener(type: string, fn: (e: any) => void) { this.handlers[type] = fn; },
        style: { setProperty: () => {}, removeProperty: () => {} },
        getBoundingClientRect: () => ({ width: 320 }),
        setPointerCapture: () => {},
      });
    }
    return nodes.get(id);
  };
  const doc = { body: node("body"), get activeElement() { return active; }, getElementById: node,
    querySelector: (s: string) => (s === ".search-wrap" ? null : node(s)),
    querySelectorAll: () => [],
  };
  const loadChat = vi.fn();
  const { code } = await transformWithOxc(`
    function install() {
    let mode = "spatial", lastFocus = null;
    const ALL_VIEWS = ${JSON.stringify(views)};
    const knowledge = { refresh: () => Promise.resolve() };
    const closeMenus = () => {};
    ${paneCode}\n${routeCode}
    applyRightPane();
    return { setMode, openRight, closeRight, selectRightTab, focusChat, closeDrawers, isRightDrawer, applyRightPane,
      openContextFromChat,
      expandChatOnReply, resetRightColWidth, clampRightCol, rightColWidth: () => rightColWidth };
    }
  `, "pane-check.ts");
  const api = new Function("document", "window", "$", "loadChatForWork", "selectedWorkId", "selectedSessionId", code + "return install();")(doc,
    { innerWidth: width, matchMedia: (query: string) => ({ matches: width >= Number(query.match(/\d+/)![0]) }) }, (s: string) => node(s.slice(1)), loadChat, null, null);
  return { node, api, loadChat, active: () => active };
}

it("starts Spatial with conversation on desktop and restores the other modes' inspector state", async () => {
  const { node, api } = await shell(1280);
  expect(api.isRightDrawer()).toBe(false);
  expect(node("chat-panel").hidden).toBe(false);
  expect(node("body").classList.contains("right-hidden")).toBe(false);
  node("chat-text").value = "Unsent draft";
  api.setMode("code");
  expect(api.isRightDrawer()).toBe(true);
  expect(node("body").classList.contains("right-open")).toBe(false);
  api.openRight("context");
  api.setMode("work");
  expect(node("inspector-context").hidden).toBe(false);
  api.setMode("spatial");
  expect(node("chat-panel").hidden).toBe(false);
  expect(node("chat-text").value).toBe("Unsent draft");
  expect(node("scrim").hidden).toBe(true);
});

it("keeps other modes narrow conversation drawer exclusive and returns focus on closing", async () => {
  const { node, api, active } = await shell(900);
  api.setMode("code");
  expect(node("body").classList.contains("right-open")).toBe(false);
  api.openRight("conversation", node("chat-toggle"));
  expect(active()).toBe(node("chat-text"));
  expect(node("body").classList.contains("right-open")).toBe(true);
  expect(node("scrim").hidden).toBe(false);
  api.closeDrawers();
  expect(node("body").classList.contains("right-open")).toBe(false);
  expect(active()).toBe(node("chat-toggle"));
  expect(node("scrim").hidden).toBe(true);
});

it("keeps the inspector tab visible on other modes and the conversation on Spatial", async () => {
  const { node, api } = await shell(1600);
  api.setMode("agents");
  expect(node("inspector-context").hidden).toBe(false);
  api.openRight("conversation");
  api.setMode("spatial");
  api.setMode("knowledge");
  expect(node("chat-panel").hidden).toBe(false);
  expect(node("body").classList.contains("right-open")).toBe(false);
});

it("uses the sphere for Overview, preserves orbital shortcuts and removes the floating menu", () => {
  expect(indexHtml).toContain('id="overview-sphere"');
  expect(indexHtml).toContain('aria-label="Return to Overview"');
  expect(indexHtml).not.toMatch(/workspace-nav|workspace-navigation-slot/);
  const orbit = indexHtml.slice(indexHtml.indexOf('<nav class="orbital-nav"'), indexHtml.indexOf('</nav>', indexHtml.indexOf('<nav class="orbital-nav"')));
  expect([...orbit.matchAll(/>([^<>]+)<\/button>/g)].map(match => match[1])).toEqual(["Work", "Experiments", "Evidence", "Agents", "Feed", "Knowledge", "Code"]);
  expect(source).toContain('$("#overview-sphere").addEventListener("click"');
});

it("shows File, Edit, View and Help as a persistent menubar in the top bar", () => {
  const topbar = indexHtml.slice(indexHtml.indexOf('<header class="topbar">'), indexHtml.indexOf('</header>'));
  expect(topbar).toMatch(/<\/div>\s*<nav id="app-menu" class="app-menu"/);
  expect(indexHtml).not.toContain("application-controls");
  expect(indexHtml).not.toMatch(/<summary[^>]*>Menu<\/summary>/);
  const groups = source.slice(source.indexOf("function initAppMenu()"), source.indexOf("function closeMenus()"));
  expect([...groups.matchAll(/^ {6}label: "([^"]+)",$/gm)].map(match => match[1])).toEqual(["File", "Edit", "View", "Help"]);
  expect(groups).toContain('shortcut: "Ctrl+K", run: openGlobalSearch');
});

it("keeps intent and autonomy inside Work, with the goal rather than in the catalogue", () => {
  const panel = indexHtml.slice(indexHtml.indexOf('<section class="work-panel"'), indexHtml.indexOf('</section>', indexHtml.indexOf('<section class="work-panel"')));
  expect(panel).not.toContain('id="intent-header"');
  const work = indexHtml.slice(indexHtml.indexOf('<div id="view-work"'), indexHtml.indexOf('<div id="view-code"'));
  expect(work).toContain('id="intent-header"');
  expect(indexHtml.match(/id="intent-header"/g)).toHaveLength(1);
  expect(source).toContain("goal.querySelector(\".ws-intent\")");
  expect(indexHtml).not.toContain("spatial-work-open");
});

it("toggles the same Overview conversation without reloading it, including narrow widths", async () => {
  for (const width of [390, 900, 1280, 1600]) {
    const { node, api, loadChat, active } = await shell(width);
    const chat = node("chat-panel");
    expect(chat.parentElement).toBe(node("spatial-chat-slot"));
    api.focusChat(node("chat-toggle"));
    expect(chat.hidden).toBe(false);
    expect(node("chat-toggle").attrs["aria-expanded"]).toBe("true");
    expect(active()).toBe(node("chat-text"));
    node("chat-text").value = "draft while toggling";
    api.closeRight();
    expect(chat.hidden).toBe(true);
    expect(node("chat-toggle").attrs["aria-expanded"]).toBe("false");
    expect(active()).toBe(node("chat-toggle"));
    expect(node("chat-text").value).toBe("draft while toggling");
    expect(node("inspector-context").hidden).toBe(false);
    api.openRight("context");
    expect(chat.hidden).toBe(true);
    api.openRight("conversation");
    api.selectRightTab("conversation");
    expect(loadChat).not.toHaveBeenCalled();
    expect(api.expandChatOnReply()).toBe(false);
    api.setMode("code");
    expect(chat.parentElement).toBe(node("right-col"));
    api.setMode("spatial");
    expect(node("chat-panel")).toBe(chat);
    expect(chat.parentElement).toBe(node("spatial-chat-slot"));
  }
});

it("opens the full Context inspector on Overview at every width and closes back to the ambient layout", async () => {
  for (const width of [390, 900, 1280, 1600]) {
    const { node, api, active } = await shell(width);
    node("chat-text").value = "kept draft";
    api.openRight("context", node("menu-opener"));
    expect(node("body").classList.contains("spatial-context")).toBe(true);
    expect(node("inspector-context").hidden).toBe(false);
    expect(node("inspector-context").attrs.role).toBe("tabpanel");
    expect(node("inspector-context").attrs["aria-labelledby"]).toBe("tab-context");
    expect(node("chat-panel").hidden).toBe(true);
    expect(active()).toBe(node("tab-context"));
    api.closeRight();
    expect(node("body").classList.contains("spatial-context")).toBe(false);
    expect(node("inspector-context").hidden).toBe(false);
    expect(node("inspector-context").attrs.role).toBe("region");
    expect(active()).toBe(node("menu-opener"));
    api.openRight("context");
    api.setMode("code");
    expect(node("body").classList.contains("spatial-context")).toBe(false);
    api.setMode("spatial");
    expect(node("body").classList.contains("spatial-context")).toBe(true);
    api.selectRightTab("conversation");
    expect(node("body").classList.contains("spatial-context")).toBe(false);
    expect(node("chat-panel").hidden).toBe(false);
    expect(node("chat-text").value).toBe("kept draft");
  }
});

it("reaches Context from the Overview conversation and returns to the same thread", async () => {
  for (const width of [390, 900, 1600]) {
    const { node, api, loadChat, active } = await shell(width);
    const chat = node("chat-panel");
    api.focusChat(node("chat-toggle"));
    node("chat-text").value = "draft kept across Context";
    for (const back of [() => api.closeRight(), () => api.selectRightTab("conversation")]) {
      api.openContextFromChat(node("chat-context"));
      expect(node("body").classList.contains("spatial-context")).toBe(true);
      expect(chat.hidden).toBe(true);
      expect(active()).toBe(node("tab-context"));
      back();
      expect(node("body").classList.contains("spatial-context")).toBe(false);
      expect(chat.hidden).toBe(false);
      expect(chat.parentElement).toBe(node("spatial-chat-slot"));
      expect(active()).toBe(node("chat-context"));
      expect(node("chat-text").value).toBe("draft kept across Context");
    }
    expect(loadChat).not.toHaveBeenCalled();
    // The conversation keeps its own opener: closing it still returns to the header toggle.
    api.closeRight();
    expect(chat.hidden).toBe(true);
    expect(active()).toBe(node("chat-toggle"));
    // View → Context is unchanged: closing it closes the pane.
    api.openRight("context");
    api.closeRight();
    expect(node("body").classList.contains("spatial-context")).toBe(false);
    expect(chat.hidden).toBe(true);
  }
});

it("gives the Context inspector an empty-state line inside the pane", () => {
  const inspector = indexHtml.slice(indexHtml.indexOf('id="inspector-context"'), indexHtml.indexOf('id="spatial-chat-slot"'));
  expect(inspector).toContain('id="inspector-empty"');
  expect(source).toContain('document.body.classList.toggle("spatial-context", spatialContext)');
});

it("places the Overview conversation in the right column", () => {
  const overview = indexHtml.slice(indexHtml.indexOf('id="view-spatial"'), indexHtml.indexOf('id="view-experiment"'));
  expect(overview).toContain('class="spatial-stage"');
  expect(overview).not.toContain('id="spatial-chat-slot"');
  expect(indexHtml.indexOf('id="spatial-chat-slot"')).toBeGreaterThan(indexHtml.indexOf('id="right-col"'));
  expect(indexHtml.match(/id="spatial-chat-slot"/g)).toHaveLength(1);
});

it("offers Spatial first in the View menu", () => {
  const start = source.indexOf("const VIEW_MENU_MODES");
  expect(start).toBeGreaterThanOrEqual(0);
  const decl = source.slice(start, source.indexOf("] as const", start));
  expect(decl.replace(/\s+/g, "")).toContain('["spatial","code","experiment","work","agents","knowledge"');
});

it("widens other modes conversation once when a reply begins and resets on close", async () => {
  const { api } = await shell(1600);
  api.setMode("code");
  api.openRight("conversation");
  expect(api.rightColWidth()).toBeNull();
  expect(api.expandChatOnReply()).toBe(true);
  const expanded = api.rightColWidth();
  expect(expanded).toBeGreaterThan(304);
  expect(expanded).toBeLessThanOrEqual(768);
  // A second reply while still expanded does not re-trigger.
  expect(api.expandChatOnReply()).toBe(false);
  // Closing the panel returns it to the default width.
  api.closeRight();
  expect(api.rightColWidth()).toBeNull();
});

it("does not widen unless the conversation is open in the desktop column", async () => {
  const desktop = await shell(1280);
  desktop.api.openRight("context");
  expect(desktop.api.expandChatOnReply()).toBe(false);
  expect(desktop.api.rightColWidth()).toBeNull();

  const narrow = await shell(900);
  expect(narrow.api.isRightDrawer()).toBe(false);
  expect(narrow.api.expandChatOnReply()).toBe(false);
  expect(narrow.api.rightColWidth()).toBeNull();
});

it("clamps the column width to its supported range", async () => {
  const { api } = await shell(1280);
  expect(api.clampRightCol(100)).toBe(260);
  expect(api.clampRightCol(400)).toBe(400);
  expect(api.clampRightCol(5000)).toBe(768);
});

it("draft restoration never overwrites text entered while startup was pending", async () => {
  const start = source.indexOf("function restoreChatDraft()");
  const {code} = await transformWithOxc(source.slice(start,source.indexOf("function showChatHint()",start)),"draft-restore-check.ts");
  const input={value:""};
  const restore=new Function("$","localStorage","CHAT_DRAFT_KEY", code+";return restoreChatDraft;")(()=>input,{getItem:()=>"saved draft"},"draft");
  restore();
  expect(input.value).toBe("saved draft");
  input.value="new text";
  restore();
  expect(input.value).toBe("new text");
});

it("keeps tool selection in Create agent and permission requests session-scoped", () => {
  expect(indexHtml).not.toContain('id="inspector-tools"');
  expect(source).not.toContain("renderInspectorTools");
  expect(indexHtml).toContain('<select id="permission-tool">');
  expect(indexHtml).not.toContain("permission-tool-name");
  const sessionDetail = source.slice(source.indexOf("function renderInspectorSessionDetail("), source.indexOf("function renderInspectorAgentDetail("));
  expect(sessionDetail).toContain("openToolPermissionDialog");
});
