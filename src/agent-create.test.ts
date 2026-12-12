import { describe, expect, it } from "vitest";
import { buildAgentConfig, normalizePatterns, normalizePresets, parseSkillNames, toolChecklistRows, type AgentCreateForm } from "./agent-create";

// Shape returned by local Loom's GET /v1/presets/agents (grpc-gateway camelCase).
const livePresets = [
  {
    preset: "AGENT_PRESET_RESEARCH_ANALYST",
    displayName: "Research Analyst",
    description: "Deep web research.",
    icon: "search",
    defaults: {
      temperature: 0.3,
      maxContextTokens: 200000,
      tools: ["web_search", "file_read"],
      maxTurns: 1000,
      timeoutSeconds: 1800,
      workloadProfile: "DATA_INTENSIVE",
      thinkingLevel: "high",
      cacheControlEnabled: true,
      graphMemoryEnabled: true,
      graphMemoryBudgetPercent: 10,
      graphMemoryMaxCandidates: 50,
    },
  },
  { preset: "AGENT_PRESET_QUICK_CHAT", description: "Fast replies.", defaults: { graph_memory_enabled: false } },
  { description: "no id" },
];

const form = (over: Partial<AgentCreateForm> = {}): AgentCreateForm => ({
  name: "researcher",
  description: "",
  systemPrompt: "",
  activeProvider: "",
  llmProvider: "",
  llmModel: "",
  tools: [],
  mcpServers: [],
  skills: [],
  patternGuidance: true,
  patterns: [],
  ...over,
});

describe("normalizePresets", () => {
  it("reads Loom's preset entries, labelling by display name or enum and dropping id-less rows", () => {
    const presets = normalizePresets(livePresets);
    expect(presets.map((p) => [p.id, p.label])).toEqual([
      ["AGENT_PRESET_RESEARCH_ANALYST", "Research Analyst"],
      ["AGENT_PRESET_QUICK_CHAT", "Quick Chat"],
    ]);
    expect(presets[0].defaults.tools).toEqual(["web_search", "file_read"]);
    expect(presets[1].defaults.graphMemoryEnabled).toBe(false);
  });
});

describe("buildAgentConfig", () => {
  it("expands preset defaults into AgentConfig fields local Loom accepts", () => {
    const [preset] = normalizePresets(livePresets);
    const config = buildAgentConfig(form({ tools: preset.defaults.tools }), preset);
    expect(config).toEqual({
      name: "researcher",
      description: "Deep web research.",
      llm: { temperature: 0.3, max_context_tokens: 200000 },
      tools: { builtin: ["web_search", "file_read"] },
      behavior: { max_turns: 1000, timeout_seconds: 1800, patterns: { enabled: true } },
      memory: { graph_memory: { enabled: true, context_budget_percent: 10, max_recall_candidates: 50 } },
      metadata: { preset: "AGENT_PRESET_RESEARCH_ANALYST" },
    });
    // Preset knobs with no AgentConfig field over HTTP are not sent.
    expect(JSON.stringify(config)).not.toMatch(/workload|thinking|cache_control/);
  });

  it("lets the user's picks win and maps provider, model, MCP servers, skills and pattern guidance", () => {
    const [preset] = normalizePresets(livePresets);
    const config = buildAgentConfig(form({
      description: "Mine",
      systemPrompt: " Be brief. ",
      activeProvider: "claude-pool",
      llmProvider: "anthropic",
      llmModel: "claude-sonnet",
      tools: ["file_read", "file_read"],
      mcpServers: ["github"],
      skills: ["sql", "sql"],
      patternGuidance: false,
    }), preset);
    expect(config.description).toBe("Mine");
    expect(config.system_prompt).toBe("Be brief.");
    expect(config.active_provider).toBe("claude-pool");
    expect(config.llm).toMatchObject({ provider: "anthropic", model: "claude-sonnet", temperature: 0.3 });
    expect(config.tools).toEqual({ builtin: ["file_read"], mcp: [{ server: "github" }] });
    expect(config.skills).toEqual({ enabled: true, enabled_skills: ["sql"] });
    expect(config.behavior).toMatchObject({ patterns: { enabled: false } });
  });

  it("omits empty sections when starting from scratch", () => {
    expect(buildAgentConfig(form())).toEqual({ name: "researcher", behavior: { patterns: { enabled: true } } });
  });

  it("records picked patterns in metadata next to the preset and turns injection on", () => {
    const [preset] = normalizePresets(livePresets);
    const config = buildAgentConfig(form({ patternGuidance: false, patterns: ["sql-joins", "rag", "sql-joins"] }), preset);
    expect(config.behavior).toMatchObject({ patterns: { enabled: true } });
    expect(config.metadata).toEqual({ preset: "AGENT_PRESET_RESEARCH_ANALYST", patterns: "sql-joins,rag" });
  });
});

it("normalizePatterns keeps named entries, dedupes and sorts by name", () => {
  expect(normalizePatterns([
    { name: "sql-joins", description: "Join help", domain: "sql" },
    { id: "rag" },
    { name: "sql-joins" },
    { description: "nameless" },
    null,
  ])).toEqual([
    { name: "rag", description: "", domain: "" },
    { name: "sql-joins", description: "Join help", domain: "sql" },
  ]);
});

it("parseSkillNames splits on commas and newlines without blanks or duplicates", () => {
  expect(parseSkillNames(" sql, docs\n\nsql ,")).toEqual(["sql", "docs"]);
});

it("toolChecklistRows lists Loom tools with descriptions and marks preset-only tools", () => {
  expect(toolChecklistRows([
    { name: "shell_execute", description: "Run a shell command" },
    { name: "web_search" },
    { name: "shell_execute", description: "dup" },
    { name: "  " },
  ], ["web_search", "legacy_tool"])).toEqual([
    { value: "shell_execute", label: "shell_execute", title: "Run a shell command", detail: "Run a shell command" },
    { value: "web_search", label: "web_search" },
    { value: "legacy_tool", label: "legacy_tool (from preset)", detail: "Loom did not list this tool; the preset asks for it." },
  ]);
});
