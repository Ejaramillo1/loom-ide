// DOM for the semantic span inspector (span-semantics.ts): sections of merged
// attribute rows, JSON as an expandable tree, prompts as plain text, LLM
// outputs as escape-first Markdown, and conflicting recorded values side by
// side. Every merged row names the attribute keys it came from.
import type { TraceSpan } from "./api";
import { renderChatMarkdown } from "./chat-markdown";
import { inspectSemantics, spanEvents, type SemItem } from "./span-semantics";

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") => {
  const n = document.createElement(tag); n.textContent = text; if (className) n.className = className; return n;
};
const MAX_CHILDREN = 200;

/** A JSON value as nested <details>; objects and arrays fold, scalars show inline. */
export function jsonTree(value: unknown, label = "", depth = 0): HTMLElement {
  if (value === null || typeof value !== "object") {
    const row = el("div", "", "kg-json-leaf");
    if (label) row.append(el("span", `${label}: `, "kg-json-key"));
    row.append(el("span", typeof value === "string" ? JSON.stringify(value) : String(value), `kg-json-${value === null ? "null" : typeof value}`));
    return row;
  }
  const keys = Array.isArray(value) ? null : Object.keys(value);
  const count = keys ? keys.length : (value as unknown[]).length;
  const d = el("details", "", "kg-json");
  d.open = depth < 2 && count <= 12;
  const sum = el("summary");
  if (label) sum.append(el("span", `${label}: `, "kg-json-key"));
  sum.append(el("span", Array.isArray(value) ? `[${count}]` : `{${count}}`, "kg-json-meta"));
  d.append(sum);
  const more = el("button", "", "btn ghost small");
  more.type = "button";
  more.hidden = true;
  d.append(more);
  let shown = 0, loaded = false;
  const appendPage = () => {
    const end = Math.min(shown + MAX_CHILDREN, count);
    for (; shown < end; shown++) {
      const key = keys ? keys[shown] : String(shown);
      const child = keys ? (value as Record<string, unknown>)[key] : (value as unknown[])[shown];
      d.insertBefore(jsonTree(child, key, depth + 1), more);
    }
    const remaining = count - shown;
    more.hidden = remaining === 0;
    if (remaining) {
      more.textContent = `Show ${Math.min(remaining, MAX_CHILDREN)} more (${remaining} remaining)`;
      more.setAttribute("aria-label", `${more.textContent} in ${label ? JSON.stringify(label) : Array.isArray(value) ? "array" : "object"}`);
    }
  };
  more.addEventListener("click", () => { appendPage(); if (more.hidden) sum.focus({ preventScroll: true }); });
  const load = () => { if (!loaded && d.open) { loaded = true; appendPage(); } };
  d.addEventListener("toggle", load);
  load();
  return d;
}

const parse = (v: string) => { try { return JSON.parse(v); } catch { return undefined; } };

function valueEl(item: SemItem, markdown: boolean): HTMLElement {
  if (item.value === "" && item.format !== "messages") return el("div", "Recorded empty value.", "kg-hint");
  if (item.format === "json") { const j = parse(item.value); if (j !== undefined) return jsonTree(j); }
  if (item.format === "messages" && item.messages) {
    const ol = el("ol", "", "kg-sem-msgs");
    for (const m of item.messages) {
      const li = el("li");
      li.append(el("span", m.role, "kg-sem-role"), m.content === null ? el("div", "Content not recorded.", "kg-hint") : m.content === "" ? el("div", "Recorded empty content.", "kg-hint") : el("div", m.content, "kg-sem-text"));
      ol.append(li);
    }
    return ol;
  }
  if (item.format === "list") {
    const j = parse(item.value);
    if (Array.isArray(j)) { const ul = el("ul", "", "kg-sem-chips"); for (const x of j) ul.append(el("li", String(x))); return ul; }
  }
  if (item.format === "prose" && markdown) { const d = el("div", "", "kg-sem-text md"); d.innerHTML = renderChatMarkdown(item.value); return d; }
  return el("div", item.value, item.format === "prose" ? "kg-sem-text" : "kg-sem-value");
}

function itemEl(item: SemItem, markdown: boolean): HTMLElement {
  const row = el("div", "", "kg-sem-item");
  row.dataset.format = item.format;
  const head = el("div", "", "kg-sem-head");
  head.append(el("span", item.label, "kg-sem-label"));
  if (item.conflicts) head.append(el("span", "Recorded values differ", "kg-sem-conflict"));
  row.append(head);
  if (item.conflicts) {
    for (const c of item.conflicts) {
      const v = el("div", "", "kg-sem-alt");
      v.append(el("code", c.key, "kg-sem-key"), valueEl({ ...item, value: c.value, keys: [c.key], conflicts: undefined }, markdown));
      row.append(v);
    }
  } else {
    row.append(valueEl(item, markdown));
    if (item.keys.length) row.append(el("div", item.keys.join(" · "), "kg-sem-keys"));
  }
  if (item.note) row.append(el("p", item.note, "kg-hint"));
  return row;
}

/** The semantic inspector for one span: purpose line, typed sections, then raw attributes. */
export function semanticInspector(span: TraceSpan): HTMLElement {
  const sem = inspectSemantics(span);
  const root = el("div", "", "kg-sem");
  root.dataset.kind = sem.kind;
  root.append(el("p", sem.purpose, "kg-sem-purpose"));
  for (const s of sem.sections) {
    const meta = s.title === "Technical metadata";
    const sec = meta ? el("details", "", "kg-sem-section") : el("section", "", "kg-sem-section");
    const title = el(meta ? "summary" : "h4", meta ? `${s.title} (${s.items.length})` : s.title);
    sec.append(title);
    for (const it of s.items) sec.append(itemEl(it, sem.kind === "llm" && s.title === "Output"));
    root.append(sec);
  }
  const events = spanEvents(span);
  if (events.length) {
    const sec = el("details", "", "kg-sem-section kg-sem-events");
    sec.open = events.length <= 8;
    sec.append(el("summary", `Events (${events.length})`));
    for (const e of events) {
      const row = el("div", "", "kg-sem-item");
      row.dataset.format = "event";
      const head = el("div", "", "kg-sem-head");
      head.append(el("span", e.name, "kg-sem-label"), el("span", e.offsetUs === null ? "time not recorded" : `+${ms(e.offsetUs)}`, "kg-sem-keys"));
      row.append(head);
      for (const [k, v] of e.attributes) {
        const j = typeof v === "string" && /^\s*[[{]/.test(v) ? parse(v) : undefined;
        row.append(jsonTree(j !== undefined ? j : v, k, 1));
      }
      if (!e.attributes.length) row.append(el("div", "No attributes recorded.", "kg-hint"));
      sec.append(row);
    }
    root.append(sec);
  }
  const raw = el("details", "", "kg-sem-section");
  const keys = Object.keys(span.attributes ?? {}).sort();
  raw.append(el("summary", `Raw attributes (${keys.length})`));
  raw.append(el("pre", keys.map((k) => `${k} = ${span.attributes[k]}`).join("\n") || "No attributes recorded.", "exec-pre kg-sem-raw"));
  if (span.events?.length) raw.append(el("p", `Raw events (${span.events.length})`, "kg-sem-label"), el("pre", JSON.stringify(span.events, null, 2), "exec-pre kg-sem-raw"));
  root.append(raw);
  return root;
}

const ms = (us: number) => `${(us / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 })} ms`;
