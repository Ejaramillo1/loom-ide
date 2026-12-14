// Builds the AgentConfig for POST /v1/agents from the create dialog's
// pickers. Local Loom's CreateAgentRequest has no preset field, so a
// preset's defaults are expanded here, the same way Loom's own
// buildAgentYAMLFromPreset does. Only fields AgentConfig accepts over HTTP
// are emitted (loom/v1/agent_config.proto).

export interface PresetDefaults {
  temperature?: number;
  maxTokens?: number;
  maxContextTokens?: number;
  reservedOutputTokens?: number;
  tools: string[];
  maxIterations?: number;
  maxTurns?: number;
  maxToolExecutions?: number;
  timeoutSeconds?: number;
  rom?: string;
  outputTokenCbThreshold?: number;
  allowCodeExecution?: boolean;
  graphMemoryEnabled?: boolean;
  graphMemoryBudgetPercent?: number;
  graphMemoryMaxCandidates?: number;
}

export interface AgentPresetView {
  id: string;
  label: string;
  description: string;
  defaults: PresetDefaults;
}

export interface AgentCreateForm {
  name: string;
  description: string;
  systemPrompt: string;
  activeProvider: string;
  llmProvider: string;
  llmModel: string;
  tools: string[];
  mcpServers: string[];
  skills: string[];
  patternGuidance: boolean;
  /** Patterns the user picked. AgentConfig has no per-agent pattern list,
      so these are recorded in metadata.patterns and imply pattern injection. */
  patterns: string[];
}

export interface PatternView {
  name: string;
  description: string;
  domain: string;
}

type Raw = Record<string, unknown>;

function pick(obj: Raw, ...keys: string[]): unknown {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

function num(obj: Raw, ...keys: string[]): number | undefined {
  const value = Number(pick(obj, ...keys));
  return Number.isFinite(value) && value !== 0 ? value : undefined;
}

function bool(obj: Raw, ...keys: string[]): boolean | undefined {
  const value = pick(obj, ...keys);
  return typeof value === "boolean" ? value : undefined;
}

function str(obj: Raw, ...keys: string[]): string {
  const value = pick(obj, ...keys);
  return typeof value === "string" ? value : "";
}

/// "AGENT_PRESET_RESEARCH_ANALYST" → "Research Analyst".
function labelFromEnum(id: string): string {
  return id
    .replace(/^AGENT_PRESET_/, "")
    .toLowerCase()
    .split("_")
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
}

/// Normalizes GET /v1/presets/agents entries (camelCase from the gateway,
/// snake_case tolerated) into picker rows; entries without an id are dropped.
export function normalizePresets(raw: unknown[]): AgentPresetView[] {
  const out: AgentPresetView[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const p = entry as Raw;
    const id = str(p, "preset", "name");
    if (!id || id === "AGENT_PRESET_UNSPECIFIED") continue;
    const d = (pick(p, "defaults") ?? {}) as Raw;
    const tools = pick(d, "tools");
    out.push({
      id,
      label: str(p, "displayName", "display_name") || labelFromEnum(id),
      description: str(p, "description"),
      defaults: {
        temperature: num(d, "temperature"),
        maxTokens: num(d, "maxTokens", "max_tokens"),
        maxContextTokens: num(d, "maxContextTokens", "max_context_tokens"),
        reservedOutputTokens: num(d, "reservedOutputTokens", "reserved_output_tokens"),
        tools: Array.isArray(tools) ? tools.filter((t): t is string => typeof t === "string") : [],
        maxIterations: num(d, "maxIterations", "max_iterations"),
        maxTurns: num(d, "maxTurns", "max_turns"),
        maxToolExecutions: num(d, "maxToolExecutions", "max_tool_executions"),
        timeoutSeconds: num(d, "timeoutSeconds", "timeout_seconds"),
        rom: str(d, "rom") || undefined,
        outputTokenCbThreshold: num(d, "outputTokenCbThreshold", "output_token_cb_threshold"),
        allowCodeExecution: bool(d, "allowCodeExecution", "allow_code_execution"),
        graphMemoryEnabled: bool(d, "graphMemoryEnabled", "graph_memory_enabled"),
        graphMemoryBudgetPercent: num(d, "graphMemoryBudgetPercent", "graph_memory_budget_percent"),
        graphMemoryMaxCandidates: num(d, "graphMemoryMaxCandidates", "graph_memory_max_candidates"),
      },
    });
  }
  return out;
}

/// Normalizes GET /v1/patterns entries into picker rows sorted by name;
/// entries without a name or id are dropped, duplicates collapsed.
export function normalizePatterns(raw: unknown[]): PatternView[] {
  const byName = new Map<string, PatternView>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const p = entry as Raw;
    const name = str(p, "name", "id").trim();
    if (!name || byName.has(name)) continue;
    byName.set(name, { name, description: str(p, "description"), domain: str(p, "domain") });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/// Splits a comma/newline separated list of skill names, dropping blanks
/// and duplicates.
export function parseSkillNames(text: string): string[] {
  return [...new Set(text.split(/[,\n]/).map((s) => s.trim()).filter(Boolean))];
}

export interface ChecklistRow {
  value: string;
  label: string;
  title?: string;
  detail?: string;
}

/// Rows for Create agent → Tools, the one place registered tools are browsed.
/// Each tool shows its description; preset tools Loom did not list are kept
/// (marked) so the preset is honored.
export function toolChecklistRows(catalog: { name: string; description?: string }[], checked: Iterable<string>): ChecklistRow[] {
  const rows: ChecklistRow[] = [];
  for (const tool of catalog) {
    const name = tool.name?.trim();
    if (!name || rows.some((r) => r.value === name)) continue;
    const detail = tool.description?.trim() ?? "";
    rows.push(detail ? { value: name, label: name, title: detail, detail } : { value: name, label: name });
  }
  for (const name of checked) {
    if (!rows.some((r) => r.value === name)) {
      rows.push({ value: name, label: `${name} (from preset)`, detail: "Loom did not list this tool; the preset asks for it." });
    }
  }
  return rows;
}

function compact(obj: Raw): Raw {
  for (const key of Object.keys(obj)) {
    if (obj[key] === undefined) delete obj[key];
  }
  return obj;
}

/// The AgentConfig for the form. The user's choices win over the preset's
/// defaults; empty sections are omitted so Loom applies its own defaults.
export function buildAgentConfig(form: AgentCreateForm, preset?: AgentPresetView): Raw {
  const d = preset?.defaults;
  const config: Raw = { name: form.name.trim() };
  const description = form.description.trim() || preset?.description || "";
  if (description) config.description = description;
  if (form.systemPrompt.trim()) config.system_prompt = form.systemPrompt.trim();

  const llm = compact({
    provider: form.llmProvider || undefined,
    model: form.llmModel || undefined,
    temperature: d?.temperature,
    max_tokens: d?.maxTokens,
    max_context_tokens: d?.maxContextTokens,
    reserved_output_tokens: d?.reservedOutputTokens,
  });
  if (Object.keys(llm).length) config.llm = llm;
  if (form.activeProvider) config.active_provider = form.activeProvider;
  if (d?.rom) config.rom = d.rom;

  const builtin = [...new Set(form.tools)];
  const mcp = [...new Set(form.mcpServers)].map((server) => ({ server }));
  if (builtin.length || mcp.length) {
    config.tools = compact({
      builtin: builtin.length ? builtin : undefined,
      mcp: mcp.length ? mcp : undefined,
    });
  }

  const patterns = [...new Set(form.patterns)];
  const behavior = compact({
    max_iterations: d?.maxIterations,
    max_turns: d?.maxTurns,
    max_tool_executions: d?.maxToolExecutions,
    timeout_seconds: d?.timeoutSeconds,
    allow_code_execution: d?.allowCodeExecution,
    output_token_cb_threshold: d?.outputTokenCbThreshold,
    patterns: { enabled: form.patternGuidance || patterns.length > 0 },
  });
  config.behavior = behavior;

  if (d?.graphMemoryEnabled !== undefined) {
    config.memory = {
      graph_memory: compact({
        enabled: d.graphMemoryEnabled,
        context_budget_percent: d.graphMemoryBudgetPercent,
        max_recall_candidates: d.graphMemoryMaxCandidates,
      }),
    };
  }

  const skills = [...new Set(form.skills)];
  if (skills.length) config.skills = { enabled: true, enabled_skills: skills };

  // AgentConfig.metadata is map<string, string>, so the picks are joined.
  const metadata = compact({
    preset: preset?.id,
    patterns: patterns.length ? patterns.join(",") : undefined,
  });
  if (Object.keys(metadata).length) config.metadata = metadata;
  return config;
}
