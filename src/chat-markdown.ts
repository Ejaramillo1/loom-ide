// Assistant replies arrive as Markdown. This renders the subset chat replies
// use (headings, lists, emphasis, rules, quotes, inline code, fenced code and
// links) into an HTML string. It is escape-first: every character of model
// text is HTML-escaped before any tag is produced, and the only tags emitted
// are the fixed ones below, so model output can never inject markup, scripts
// or event handlers. Raw HTML in a reply is shown as literal text.
//
// Streaming: the renderer is re-run on the full text so far. Every call
// returns balanced markup, an unclosed code fence renders as code to the end,
// and unclosed emphasis or links stay literal until their closer arrives.

const SAFE_HREF = /^(?:https?:\/\/|mailto:)/i;
const MAX_QUOTE_DEPTH = 3;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** True for link targets the chat may open: http(s) and mailto only. */
export function isSafeChatHref(href: string): boolean {
  return SAFE_HREF.test(href.trim());
}

function emphasis(html: string): string {
  return html
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, "$1<strong>$2</strong>")
    .replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![*\w])/g, "$1<em>$2</em>")
    .replace(/(^|[^_\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?![_\w])/g, "$1<em>$2</em>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
}

/** Inline Markdown for one block's text. Code spans and links are set aside
    as placeholders so emphasis never rewrites their contents or URLs. */
export function renderInline(raw: string): string {
  const slots: string[] = [];
  const hold = (html: string) => `\u0000${slots.push(html) - 1}\u0000`;
  let s = raw.replace(/\u0000/g, "");
  s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_m, _ticks, code: string) =>
    hold(`<code>${escapeHtml(code)}</code>`),
  );
  s = escapeHtml(s);
  s = s.replace(/\[([^\]\n]+)\]\(([^()\s]+)\)/g, (m, label: string, href: string) => {
    if (!isSafeChatHref(href)) return m;
    return hold(
      `<a href="${href}" target="_blank" rel="noopener noreferrer">${emphasis(label)}</a>`,
    );
  });
  s = emphasis(s);
  for (let i = 0; i <= slots.length && s.includes("\u0000"); i++) {
    s = s.replace(/\u0000(\d+)\u0000/g, (_m, n: string) => slots[Number(n)] ?? "");
  }
  return s;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;

interface ListItem {
  indent: number;
  ordered: boolean;
  start: number;
  text: string;
}

function listItem(line: string): ListItem | null {
  const b = BULLET.exec(line);
  if (b && !RULE.test(line)) return { indent: b[1].length, ordered: false, start: 1, text: b[2] };
  const o = ORDERED.exec(line);
  if (o) return { indent: o[1].length, ordered: true, start: Number(o[2]), text: o[3] };
  return null;
}

function startsBlock(line: string): boolean {
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || listItem(line) !== null;
}

function renderList(items: ListItem[]): string {
  const stack: { indent: number; tag: "ul" | "ol" }[] = [];
  let html = "";
  const open = (tag: "ul" | "ol", it: ListItem) =>
    tag === "ol" && it.start !== 1 ? `<ol start="${it.start}">` : `<${tag}>`;
  for (const it of items) {
    const tag = it.ordered ? "ol" : "ul";
    while (stack.length && it.indent < stack[stack.length - 1].indent) {
      html += `</li></${stack.pop()!.tag}>`;
    }
    const top = stack[stack.length - 1];
    if (!top || it.indent > top.indent) {
      html += open(tag, it);
      stack.push({ indent: it.indent, tag });
    } else if (top.tag !== tag) {
      html += `</li></${top.tag}>${open(tag, it)}`;
      stack[stack.length - 1] = { indent: it.indent, tag };
    } else {
      html += "</li>";
    }
    html += `<li>${renderInline(it.text)}`;
  }
  while (stack.length) html += `</li></${stack.pop()!.tag}>`;
  return html;
}

function renderBlocks(lines: string[], depth: number): string {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1];
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(marker)) body.push(lines[i++]);
      i++; // closing fence, or past the end while the reply is still streaming
      const lang = fence[2] ? ` data-lang="${escapeHtml(fence[2])}"` : "";
      out.push(`<pre><code${lang}>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1].length;
      const tag = level <= 1 ? "h3" : level === 2 ? "h4" : "h5";
      out.push(`<${tag}>${renderInline(heading[2])}</${tag}>`);
      i++;
      continue;
    }

    if (RULE.test(line)) {
      out.push("<hr>");
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i])) inner.push(QUOTE.exec(lines[i++])![1]);
      out.push(
        depth < MAX_QUOTE_DEPTH
          ? `<blockquote>${renderBlocks(inner, depth + 1)}</blockquote>`
          : `<blockquote><p>${inner.map(renderInline).join("<br>")}</p></blockquote>`,
      );
      continue;
    }

    if (listItem(line)) {
      const items: ListItem[] = [];
      while (i < lines.length) {
        const current = lines[i];
        const item = listItem(current);
        if (item) {
          items.push(item);
          i++;
        } else if (!current.trim()) {
          let next = i + 1;
          while (next < lines.length && !lines[next].trim()) next++;
          if (next < lines.length && listItem(lines[next])) i = next;
          else break;
        } else if (/^\s{2,}\S/.test(current) && !startsBlock(current)) {
          items[items.length - 1].text += ` ${current.trim()}`;
          i++;
        } else {
          break;
        }
      }
      out.push(renderList(items));
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && (para.length === 0 || !startsBlock(lines[i]))) {
      para.push(lines[i++].trim());
    }
    out.push(`<p>${para.map(renderInline).join("<br>")}</p>`);
  }
  return out.join("");
}

/** Render an assistant reply (complete or still streaming) to safe HTML. */
export function renderChatMarkdown(text: string): string {
  return renderBlocks(text.replace(/\r\n?/g, "\n").split("\n"), 0);
}
