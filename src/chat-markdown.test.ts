import { describe, expect, it } from "vitest";
import { isSafeChatHref, renderChatMarkdown } from "./chat-markdown";

// The Guide reply the user reported as unreadable in the conversation.
const GUIDE_SAMPLE = `## 🤖 Agents

1. **Guide** — your onboarding companion. Ask it where things are.
2. **Weaver** — builds and runs workflows from your intent.

---

## 🔄 Workflows

Workflows chain agents into repeatable steps.

---

### What You Can Do Here

- Ask questions about your project
- Start a workflow from the \`Work\` view

### Quick Tips

- **ctrl+e** — focus the editor
- **ctrl+w** — open Work
- **ctrl+s** — save the current file`;

describe("renderChatMarkdown", () => {
  it("renders the Guide sample as structure, not raw Markdown", () => {
    const html = renderChatMarkdown(GUIDE_SAMPLE);
    expect(html).toContain("<h4>🤖 Agents</h4>");
    expect(html).toContain("<h4>🔄 Workflows</h4>");
    expect(html).toContain("<h5>What You Can Do Here</h5>");
    expect(html).toContain("<ol><li><strong>Guide</strong> — your onboarding companion.");
    expect(html).toContain("<li><strong>Weaver</strong>");
    expect(html.match(/<hr>/g)).toHaveLength(2);
    expect(html).toContain("<ul><li><strong>ctrl+e</strong> — focus the editor</li>");
    expect(html).toContain("<code>Work</code>");
    expect(html).not.toMatch(/##|\*\*|^---/m);
  });

  it("keeps single newlines as line breaks inside a paragraph", () => {
    expect(renderChatMarkdown("first line\nsecond line\n\nnext para")).toBe(
      "<p>first line<br>second line</p><p>next para</p>",
    );
  });

  it("nests indented lists and keeps an ordered start number", () => {
    expect(renderChatMarkdown("3. three\n   - child\n4. four")).toBe(
      '<ol start="3"><li>three<ul><li>child</li></ul></li><li>four</li></ol>',
    );
  });

  it("escapes raw HTML, scripts and handlers from model output", () => {
    const html = renderChatMarkdown(
      '<script>alert(1)</script>\n<img src=x onerror="alert(1)">\n**<b>bold</b>**',
    );
    expect(html).not.toMatch(/<script|<img|<b>/);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("<strong>&lt;b&gt;bold&lt;/b&gt;</strong>");
  });

  it("links only http(s) and mailto targets, detached", () => {
    const html = renderChatMarkdown(
      '[docs](https://example.com/a_b_c?x=1&y=2) [bad](javascript:alert(1)) [q](https://e.com/"onmouseover=x)',
    );
    expect(html).toContain(
      '<a href="https://example.com/a_b_c?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">docs</a>',
    );
    expect(html).not.toContain("javascript:alert(1)\"");
    expect(html).not.toMatch(/href="javascript/i);
    expect(html).not.toContain('"onmouseover');
    expect(isSafeChatHref("javascript:alert(1)")).toBe(false);
    expect(isSafeChatHref(" https://example.com")).toBe(true);
  });

  it("renders code verbatim and escaped, with no emphasis inside", () => {
    const html = renderChatMarkdown("```ts\nconst a = **b** < c;\n```\nuse `x_y_z` here");
    expect(html).toBe(
      '<pre><code data-lang="ts">const a = **b** &lt; c;</code></pre><p>use <code>x_y_z</code> here</p>',
    );
  });

  it("stays balanced on every streaming prefix", () => {
    const text = `${GUIDE_SAMPLE}\n\n\`\`\`js\nlet x = 1;\n\`\`\`\n> quoted *tip*`;
    for (let n = 0; n <= text.length; n++) {
      const html = renderChatMarkdown(text.slice(0, n));
      for (const tag of ["p", "ol", "ul", "li", "pre", "code", "strong", "em", "blockquote", "h4", "h5", "a"]) {
        const opens = html.match(new RegExp(`<${tag}[ >]`, "g"))?.length ?? 0;
        const closes = html.match(new RegExp(`</${tag}>`, "g"))?.length ?? 0;
        expect(closes, `${tag} at prefix ${n}`).toBe(opens);
      }
    }
    expect(renderChatMarkdown("```py\nprint(1)")).toBe(
      '<pre><code data-lang="py">print(1)</code></pre>',
    );
  });
});
