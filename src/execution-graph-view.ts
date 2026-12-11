// SVG renderer for an ExecGraph. Reuses the Knowledge graph's node pattern
// (svgNode, <g role=button tabindex=0> with Enter/Space and a <title>) and
// adds chronological lanes, collapse toggles and readable-scale pan/zoom.
import { svgNode } from "./knowledge";
import { layoutGraph, NODE_H, type ExecGraph, type ExecNode, type GraphLayout } from "./execution-graph";
import { DRAG_THRESHOLD, MIN_READABLE_SCALE, MAX_SCALE, centreOn, clampPan, fitView, panBy, viewBoxOf, zoomAt, type PanZoom } from "./viewbox";

export interface GraphHandlers {
  onSelect(id: string): void;
  onToggle(id: string): void;
  onToggleAll?(collapse: boolean): void;
}

const KIND_LABEL: Record<ExecNode["kind"], string> = {
  span: "span", model: "model call", tool: "tool call", event: "event", error: "error", group: "collapsed group",
};

function niceStep(extentUs: number, ticks = 6): number {
  const raw = extentUs / ticks;
  const pow = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  return [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? pow * 10;
}

const fmtUs = (us: number) => us >= 1_000_000 ? `${(us / 1_000_000).toFixed(us % 1_000_000 ? 1 : 0)} s` : `${(us / 1000).toFixed(us % 1000 ? 1 : 0)} ms`;

export function createExecutionGraph(host: HTMLElement, handlers: GraphHandlers) {
  const toolbar = document.createElement("div");
  toolbar.className = "exec-toolbar";
  const summary = document.createElement("span");
  summary.className = "exec-summary";
  const groupBar = document.createElement("div");
  groupBar.className = "exec-groups";
  groupBar.setAttribute("aria-label", "Collapsible groups");
  const mk = (label: string, aria: string, fn: () => void) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "btn ghost exec-tool"; b.textContent = label; b.setAttribute("aria-label", aria); b.title = aria;
    b.addEventListener("click", fn);
    return b;
  };
  const zoomOut = mk("−", "Zoom out", () => zoomBy(1 / 1.25));
  const zoomIn = mk("+", "Zoom in", () => zoomBy(1.25));
  const fit = mk("Fit", "Fit graph to view", () => { view = null; draw(); });
  const collapseAll = mk("Collapse all", "Collapse all groups", () => handlers.onToggleAll?.(true));
  const expandAll = mk("Expand all", "Expand all groups", () => handlers.onToggleAll?.(false));
  const zoomLabel = document.createElement("span");
  zoomLabel.className = "exec-zoom";
  const tools = document.createElement("div");
  tools.className = "exec-tools";
  tools.append(collapseAll, expandAll, zoomOut, zoomLabel, zoomIn, fit);
  toolbar.append(summary, tools);
  const stage = document.createElement("div");
  stage.className = "exec-stage";
  stage.tabIndex = 0;
  stage.setAttribute("role", "group");
  stage.setAttribute("aria-label", "Execution graph. Drag or use arrow keys to pan; plus, minus and 0 zoom; Tab moves between nodes.");
  const svg = svgNode("svg", { class: "exec-graph", role: "group", "aria-label": "Recorded execution" }) as SVGSVGElement;
  stage.append(svg);
  host.replaceChildren(toolbar, groupBar, stage);

  let graph: ExecGraph | null = null, layout: GraphLayout | null = null, selected: string | null = null;
  let view: PanZoom | null = null;
  const size = () => ({ w: stage.clientWidth || 900, h: stage.clientHeight || 420 });
  const content = () => ({ w: layout?.width ?? 1, h: layout?.height ?? 1 });

  function applyView() {
    if (!view) view = fitView(size(), content());
    view = clampPan(view, size(), content());
    svg.setAttribute("viewBox", viewBoxOf(view, size()));
    zoomLabel.textContent = `${Math.round(view.scale * 100)}%`;
    zoomOut.disabled = view.scale <= MIN_READABLE_SCALE + 1e-6;
    zoomIn.disabled = view.scale >= MAX_SCALE - 1e-6;
  }
  function zoomBy(factor: number, px = size().w / 2, py = size().h / 2) {
    if (!view) applyView();
    view = zoomAt(view!, factor, px, py);
    applyView();
  }

  function draw() {
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.nodeId;
    svg.replaceChildren();
    if (!graph || !layout) { applyView(); return; }
    const at = new Map(layout.placed.map((p) => [p.node.id, p]));
    if (graph.axis === "time") {
      const extent = Math.max(...graph.nodes.map((n) => n.end), 1), step = niceStep(extent);
      for (let t = 0; t <= extent; t += step) {
        const x = 24 + t * layout.pxPerUnit;
        svg.append(svgNode("line", { x1: `${x}`, y1: "16", x2: `${x}`, y2: `${layout.height}`, class: "exec-tick" }));
        const label = svgNode("text", { x: `${x + 3}`, y: "13", class: "exec-tick-label" });
        label.textContent = fmtUs(t);
        svg.append(label);
      }
    }
    for (const e of graph.edges) {
      const a = at.get(e.from), b = at.get(e.to);
      if (!a || !b) continue;
      const d = e.kind === "child"
        ? `M${a.x + 12} ${a.y + NODE_H} V${b.y + NODE_H / 2} H${b.x}`
        : `M${a.x + a.w} ${a.y + NODE_H / 2} C${a.x + a.w + 28} ${a.y + NODE_H / 2} ${b.x - 28} ${b.y + NODE_H / 2} ${b.x} ${b.y + NODE_H / 2}`;
      svg.append(svgNode("path", { d, class: `exec-edge exec-edge-${e.kind}` }));
    }
    for (const p of layout.placed) {
      const n = p.node;
      const g = svgNode("g", {
        class: `exec-node${n.id === selected ? " exec-selected" : ""}${n.inherited ? " exec-inherited" : ""}`,
        "data-kind": n.kind, "data-node-id": n.id, transform: `translate(${p.x},${p.y})`,
        tabindex: "0", role: "button", "aria-pressed": String(n.id === selected),
        "aria-label": `${n.label}, ${KIND_LABEL[n.kind]}${n.status ? `, ${n.status}` : ""}${n.inherited ? ", inherited" : ""}${n.collapsed ? `, ${n.descendants} hidden` : ""}`,
      });
      g.append(svgNode("rect", { width: `${p.w}`, height: `${NODE_H}`, rx: "8", class: "exec-box" }));
      g.append(svgNode("rect", { width: "4", height: `${NODE_H}`, rx: "2", class: "exec-accent" }));
      const toggleable = n.descendants > 0;
      const room = Math.max(4, Math.floor((p.w - 22 - (toggleable ? 30 : 0)) / 7));
      const text = svgNode("text", { x: "12", y: "21", class: "exec-label" });
      text.textContent = n.label.length > room ? `${n.label.slice(0, room - 1)}…` : n.label;
      const title = svgNode("title", {});
      title.textContent = `${n.label} (${KIND_LABEL[n.kind]})`;
      g.append(text, title);
      g.addEventListener("click", () => handlers.onSelect(n.id));
      g.addEventListener("keydown", (ev) => {
        const k = (ev as KeyboardEvent).key;
        if (k === "Enter" || k === " ") { ev.preventDefault(); handlers.onSelect(n.id); }
        else if (toggleable && ((k === "ArrowLeft" && !n.collapsed) || (k === "ArrowRight" && n.collapsed))) { ev.preventDefault(); ev.stopPropagation(); handlers.onToggle(n.id); }
        else if (k.startsWith("Arrow")) ev.stopPropagation();
      });
      g.addEventListener("focus", () => {
        // Keep keyboard focus visible: re-centre only when the node is out of view.
        if (!view) return;
        const s = size(), vx = view.x, vy = view.y, vw = s.w / view.scale, vh = s.h / view.scale;
        if (p.x < vx || p.y < vy || p.x + Math.min(p.w, vw) > vx + vw || p.y + NODE_H > vy + vh) {
          view = centreOn(view, s, { x: p.x, y: p.y, w: Math.min(p.w, vw), h: NODE_H });
          applyView();
        }
      });
      svg.append(g);
      if (toggleable) {
        const t = svgNode("g", {
          class: "exec-toggle", transform: `translate(${p.x + p.w - 22},${p.y + NODE_H / 2})`, tabindex: "0", role: "button",
          "aria-expanded": String(!n.collapsed), "aria-label": `${n.collapsed ? "Expand" : "Collapse"} ${n.label} (${n.descendants} ${n.descendants === 1 ? "record" : "records"})`,
        });
        t.append(svgNode("circle", { r: "10" }));
        const glyph = svgNode("text", { "text-anchor": "middle", y: "4" });
        glyph.textContent = n.collapsed ? `+${n.descendants > 99 ? "99" : n.descendants}` : "−";
        t.append(glyph);
        t.addEventListener("click", (ev) => { ev.stopPropagation(); handlers.onToggle(n.id); });
        t.addEventListener("keydown", (ev) => {
          const k = (ev as KeyboardEvent).key;
          if (k === "Enter" || k === " ") { ev.preventDefault(); ev.stopPropagation(); handlers.onToggle(n.id); }
        });
        svg.append(t);
      }
    }
    applyView();
    if (focused) svg.querySelector<SVGGElement>(`[data-node-id="${CSS.escape(focused)}"]`)?.focus();
  }

  stage.addEventListener("keydown", (ev) => {
    const k = ev.key, step = 60;
    if (!view) applyView();
    if (k === "+" || k === "=") zoomBy(1.25);
    else if (k === "-" || k === "_") zoomBy(1 / 1.25);
    else if (k === "0") { view = null; applyView(); }
    else if (k === "ArrowLeft") { view = panBy(view!, step, 0); applyView(); }
    else if (k === "ArrowRight") { view = panBy(view!, -step, 0); applyView(); }
    else if (k === "ArrowUp") { view = panBy(view!, 0, step); applyView(); }
    else if (k === "ArrowDown") { view = panBy(view!, 0, -step); applyView(); }
    else return;
    ev.preventDefault();
  });
  stage.addEventListener("wheel", (ev) => {
    if (!view) return;
    ev.preventDefault();
    const r = stage.getBoundingClientRect();
    if (ev.ctrlKey || ev.metaKey) zoomBy(ev.deltaY < 0 ? 1.1 : 1 / 1.1, ev.clientX - r.left, ev.clientY - r.top);
    else { view = panBy(view, -ev.deltaX, -ev.deltaY); applyView(); }
  }, { passive: false });
  let drag: { x: number; y: number; start: PanZoom; moved: boolean; id: number } | null = null;
  stage.addEventListener("pointerdown", (ev) => {
    if (!view || ev.button !== 0 || (ev.target as Element).closest?.(".exec-node,.exec-toggle")) return;
    drag = { x: ev.clientX, y: ev.clientY, start: view, moved: false, id: ev.pointerId };
  });
  stage.addEventListener("pointermove", (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    if (!drag.moved) { drag.moved = true; stage.setPointerCapture?.(ev.pointerId); stage.classList.add("dragging"); }
    view = panBy(drag.start, dx, dy);
    applyView();
  });
  const endDrag = () => { drag = null; stage.classList.remove("dragging"); };
  stage.addEventListener("pointerup", endDrag);
  stage.addEventListener("pointercancel", endDrag);

  return {
    /** Re-render. Keeps the current pan/zoom unless `refit` is set. */
    update(next: ExecGraph, sel: string | null, opts: { refit?: boolean; note?: string } = {}) {
      graph = next; selected = sel;
      layout = layoutGraph(next, size().w);
      if (opts.refit) view = null;
      const lanes = new Set(layout.placed.map((p) => p.row)).size;
      summary.textContent = `${next.nodes.length} ${next.nodes.length === 1 ? "node" : "nodes"} · ${lanes} ${lanes === 1 ? "lane" : "lanes"} · ${next.axis === "time" ? "time from trace start" : "recorded order, not wall-clock time"}${opts.note ? ` · ${opts.note}` : ""}`;
      const groups = next.axis === "sequence" ? next.groups : [];
      groupBar.hidden = !groups.length;
      groupBar.replaceChildren(...groups.map((g) => {
        const b = mk(`${g.label} · ${g.count}`, `${g.collapsed ? "Expand" : "Collapse"} ${g.label} (${g.count} records)`, () => handlers.onToggle(g.id));
        b.setAttribute("aria-expanded", String(!g.collapsed));
        b.classList.add("exec-group-chip");
        return b;
      }));
      collapseAll.hidden = expandAll.hidden = !next.groups.length || !handlers.onToggleAll;
      collapseAll.disabled = next.groups.every((g) => g.collapsed);
      expandAll.disabled = next.groups.every((g) => !g.collapsed);
      draw();
    },
    /** Centre a node without changing the zoom. */
    reveal(id: string) {
      const p = layout?.placed.find((q) => q.node.id === id);
      if (!p || !view) return;
      view = centreOn(view, size(), { x: p.x, y: p.y, w: Math.min(p.w, size().w / view.scale), h: NODE_H });
      applyView();
    },
    get view() { return view; },
    zoomBy,
  };
}

/** Inspector tab strip shared by span and trajectory inspection; content is always textContent. */
export function renderInspectorTabs<T extends string>(tabsEl: HTMLElement, tabs: readonly T[], current: T, onTab: (t: T) => void) {
  tabsEl.setAttribute("role", "tablist");
  tabsEl.replaceChildren(...tabs.map((t) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "btn ghost exec-tab"; b.textContent = t;
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", String(t === current));
    b.tabIndex = t === current ? 0 : -1;
    b.addEventListener("click", () => onTab(t));
    b.addEventListener("keydown", (ev) => {
      const i = tabs.indexOf(t), k = ev.key;
      const next = k === "ArrowRight" ? tabs[(i + 1) % tabs.length] : k === "ArrowLeft" ? tabs[(i + tabs.length - 1) % tabs.length] : null;
      if (!next) return;
      ev.preventDefault();
      onTab(next);
      (tabsEl.querySelector<HTMLButtonElement>(`[aria-selected="true"]`))?.focus();
    });
    return b;
  }));
}
