import type { AgentCli } from './types.ts';

// Which model an agent's session asks for. The office's default model belongs to its default coding agent, and each
// worker can name their own; a model only goes to an agent that understands it (no Claude model for Codex, and for
// Codex only a bare name or a local server's `<server>/<model>`, never OpenCode's other `provider/model` names).

/** Claude Code's model names and aliases. */
export const isClaudeModel = (model: string) => /^(claude|opus|sonnet|haiku|fable|default|best|opusplan)\b/i.test(model.trim());

/** A model as OpenCode names it: provider/model, and #variant when it has one. */
export function openCodeModel(name: string): { providerID: string; id: string; variant?: string } | null {
  const [, providerID, id, variant] = /^([^/#]+)\/([^#]+)(?:#([^#]+))?$/.exec(name) ?? [];
  return providerID ? { providerID, id, ...(variant && { variant }) } : null;
}

/**
 * The model for a worker on `cli`: their own if it suits that agent, else the office default when `cli` is the
 * default agent, else `claudeDefault` for Claude Code, or '' to let any other agent use its own default. A model
 * suits Claude Code only if it is a Claude name, any other agent only if it is not, Codex only if it is a bare name or
 * a local server's (`localModel`), and OpenCode only if it is `provider/model`.
 */
export function effectiveModel(own: string, cli: AgentCli, office: { defaultCli: AgentCli; defaultModel: string }, claudeDefault: string): string {
  const suits = (model: string) => {
    const name = model.trim();
    if (!name || (cli === 'claude') !== isClaudeModel(name)) return false;
    // Codex runs a bare name or a local server's model (codexLocal); any other provider/model name is OpenCode's.
    if (cli === 'codex') return !name.includes('/') || localModel(name) !== null;
    return cli !== 'opencode' || openCodeModel(name) !== null;
  };
  if (suits(own)) return own.trim();
  if (cli === office.defaultCli && suits(office.defaultModel)) return office.defaultModel.trim();
  return cli === 'claude' ? claudeDefault : '';
}

/** The coding agent the CEO runs: their own pick, never the office's default, and Claude Code where they have none. */
export const ceoCliOf = (cli: AgentCli | ''): AgentCli => cli || 'claude';

/** The model for the CEO on `cli`. On Claude Code they fall back to `ceoDefault`, never to the agents' default model. */
export function ceoModel(own: string, cli: AgentCli, office: { defaultCli: AgentCli; defaultModel: string }, ceoDefault: string): string {
  return effectiveModel(own, cli, cli === 'claude' ? { defaultCli: 'claude', defaultModel: ceoDefault } : office, ceoDefault);
}

/** Claude Code models offered as suggestions in the office's model fields. */
export const CLAUDE_MODELS = ['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-1', 'claude-sonnet-5', 'claude-haiku-4-5'];

/** Model suggestions for a coding agent; any other name can still be typed. OpenCode names are `provider/model`. */
export function modelSuggestions(cli: AgentCli): string[] {
  if (cli === 'claude') return CLAUDE_MODELS;
  if (cli === 'codex') return ['gpt-5.5-codex', 'gpt-5.5', 'ollama/gpt-oss:20b', 'lmstudio/openai/gpt-oss-20b'];
  return [...CLAUDE_MODELS.map((m) => `anthropic/${m}`), 'ollama/qwen3-coder', 'lmstudio/qwen/qwen3-coder-30b', 'llamacpp/default'];
}

// ---------- local models ----------

/**
 * Model servers on this computer an agent can use instead of a subscription: a model named `<id>/<model>` (e.g.
 * `ollama/qwen3-coder`) runs on that server. OpenCode reaches any of them through their OpenAI-compatible API; Codex
 * has Ollama and LM Studio built in (`--oss`) and talks to the others through their Responses API.
 */
export const LOCAL_PROVIDERS = [
  { id: 'ollama', label: 'Ollama', url: 'http://127.0.0.1:11434/v1', codexOss: true },
  { id: 'lmstudio', label: 'LM Studio', url: 'http://127.0.0.1:1234/v1', codexOss: true },
  { id: 'llamacpp', label: 'llama.cpp', url: 'http://127.0.0.1:8080/v1', codexOss: false },
  { id: 'omlx', label: 'oMLX', url: 'http://127.0.0.1:8000/v1', codexOss: false },
] as const;

export type LocalProvider = (typeof LOCAL_PROVIDERS)[number];

/** A model on a local server: its provider and the server's own name for it (which may hold more slashes), or null. */
export function localModel(model: string): { provider: LocalProvider; model: string } | null {
  const m = model.trim().match(/^([a-z.]+)\/(.+)$/i);
  const id = m?.[1].toLowerCase().replace('llama.cpp', 'llamacpp');
  const provider = LOCAL_PROVIDERS.find((p) => p.id === id);
  return provider && m ? { provider, model: m[2] } : null;
}
