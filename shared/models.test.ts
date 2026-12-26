import { describe, expect, it } from 'vitest';
import { ceoCliOf, ceoModel, effectiveModel, isClaudeModel, localModel, modelSuggestions } from './models.ts';

const claudeOffice = { defaultCli: 'claude' as const, defaultModel: 'claude-sonnet-5' };
const codexOffice = { defaultCli: 'codex' as const, defaultModel: 'gpt-5.5-codex' };

describe('effectiveModel', () => {
  it("uses the worker's own model when it suits their agent", () => {
    expect(effectiveModel('opus', 'claude', claudeOffice, 'claude-opus-5-5')).toBe('opus');
    expect(effectiveModel('gpt-5.5', 'codex', claudeOffice, 'claude-opus-5-5')).toBe('gpt-5.5');
  });

  it("falls back to the office default only for the office's default agent", () => {
    expect(effectiveModel('', 'claude', claudeOffice, 'claude-opus-5-5')).toBe('claude-sonnet-5');
    expect(effectiveModel('', 'codex', codexOffice, 'claude-opus-5-5')).toBe('gpt-5.5-codex');
    expect(effectiveModel('', 'claude', codexOffice, 'claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(effectiveModel('', 'opencode', claudeOffice, 'claude-opus-5-5')).toBe('');
  });

  it('never hands a model to an agent that would not understand it', () => {
    expect(effectiveModel('claude-opus-5-5', 'codex', claudeOffice, 'claude-opus-5-5')).toBe('');
    expect(effectiveModel('gpt-5.5', 'claude', claudeOffice, 'claude-opus-5-5')).toBe('claude-sonnet-5');
    expect(effectiveModel('', 'codex', { defaultCli: 'codex', defaultModel: 'claude-opus-5-5' }, 'claude-opus-5-5')).toBe('');
  });

  it("keeps OpenCode's provider/model names away from Codex", () => {
    for (const model of ['anthropic/claude-opus-5-5', 'openai/gpt-5.5']) {
      expect(effectiveModel(model, 'codex', claudeOffice, 'claude-opus-5-5')).toBe('');
      expect(effectiveModel(model, 'codex', codexOffice, 'claude-opus-5-5')).toBe('gpt-5.5-codex');
    }
    expect(effectiveModel('', 'codex', { defaultCli: 'codex', defaultModel: 'openai/gpt-5.5' }, 'claude-opus-5-5')).toBe('');
    expect(effectiveModel('ollama/', 'codex', claudeOffice, 'claude-opus-5-5')).toBe('');
  });

  it("keeps Codex's bare names and half a name away from OpenCode", () => {
    const openCodeOffice = { defaultCli: 'opencode' as const, defaultModel: 'openai/gpt-5.5' };
    for (const model of ['gpt-5.5', 'ollama/', '/gpt-5.5', '/']) expect([model, effectiveModel(model, 'opencode', openCodeOffice, 'claude-opus-5-5')]).toEqual([model, 'openai/gpt-5.5']);
    expect(effectiveModel('openai/gpt-5.5#high', 'opencode', claudeOffice, 'claude-opus-5-5')).toBe('openai/gpt-5.5#high');
    expect(effectiveModel('gpt-5.5', 'opencode', claudeOffice, 'claude-opus-5-5')).toBe('');
    expect(effectiveModel('', 'opencode', { defaultCli: 'opencode', defaultModel: 'gpt-5.5' }, 'claude-opus-5-5')).toBe('');
    for (const model of modelSuggestions('opencode')) expect(effectiveModel(model, 'opencode', claudeOffice, 'claude-opus-5-5')).toBe(model);
  });

  it("gives Codex a local server's model", () => {
    for (const model of ['ollama/gpt-oss:20b', 'lmstudio/openai/gpt-oss-20b', 'llamacpp/m', 'llama.cpp/m', 'omlx/m']) {
      expect(effectiveModel(model, 'codex', claudeOffice, 'claude-opus-5-5')).toBe(model);
    }
    expect(effectiveModel(' Ollama/qwen3-coder ', 'codex', claudeOffice, 'claude-opus-5-5')).toBe('Ollama/qwen3-coder');
    for (const model of modelSuggestions('codex')) expect(effectiveModel(model, 'codex', claudeOffice, 'claude-opus-5-5')).toBe(model);
  });

  it('leaves OpenCode and empty names as they were', () => {
    expect(effectiveModel('anthropic/x', 'opencode', claudeOffice, 'claude-opus-5-5')).toBe('anthropic/x');
    expect(effectiveModel('', 'opencode', claudeOffice, 'claude-opus-5-5')).toBe('');
    expect(effectiveModel('', 'codex', claudeOffice, 'claude-opus-5-5')).toBe('');
  });

  it("knows Claude Code's names and aliases", () => {
    expect(['claude-fable-5-1', 'Opus', 'sonnet', 'haiku', 'opusplan'].every(isClaudeModel)).toBe(true);
    expect(['gpt-5.5', 'opencode/big-pickle', 'o3', 'opencode/claude-sonnet-5'].some(isClaudeModel)).toBe(false);
  });
});

describe('the CEO', () => {
  it("runs their own pick, never the office's default", () => {
    for (const cli of ['claude', 'codex', 'opencode'] as const) expect(ceoCliOf(cli)).toBe(cli);
    expect(ceoCliOf('')).toBe('claude');
  });

  it("never falls back to the agents' default model on Claude Code", () => {
    expect(ceoModel('', 'claude', claudeOffice, 'claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(ceoModel('gpt-5.5', 'claude', claudeOffice, 'claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(ceoModel('claude-fable-5-1', 'claude', claudeOffice, 'claude-opus-5-5')).toBe('claude-fable-5-1');
  });

  it("gives Codex a name it knows, the office's default for it, or none", () => {
    expect(ceoModel('claude-opus-5-5', 'codex', claudeOffice, 'claude-opus-5-5')).toBe('');
    expect(ceoModel('claude-opus-5-5', 'codex', codexOffice, 'claude-opus-5-5')).toBe('gpt-5.5-codex');
    expect(ceoModel('ollama/gpt-oss:20b', 'codex', claudeOffice, 'claude-opus-5-5')).toBe('ollama/gpt-oss:20b');
  });

  it("gives OpenCode its own kind of name, not one left over from Codex", () => {
    const openCodeOffice = { defaultCli: 'opencode', defaultModel: 'openai/gpt-5.5' } as const;
    for (const left of ['gpt-5.5', 'claude-opus-5-5']) {
      expect(ceoModel(left, 'opencode', claudeOffice, 'claude-opus-5-5')).toBe('');
      expect(ceoModel(left, 'opencode', openCodeOffice, 'claude-opus-5-5')).toBe('openai/gpt-5.5');
    }
    expect(ceoModel('anthropic/claude-opus-5-5', 'opencode', claudeOffice, 'claude-opus-5-5')).toBe('anthropic/claude-opus-5-5');
  });
});

describe('modelSuggestions', () => {
  it('only suggests models the chosen coding agent understands', () => {
    expect(modelSuggestions('claude').every(isClaudeModel)).toBe(true);
    for (const cli of ['codex', 'opencode'] as const) {
      expect(modelSuggestions(cli).length).toBeGreaterThan(0);
      expect(modelSuggestions(cli).some(isClaudeModel)).toBe(false);
    }
  });
});

describe('localModel', () => {
  it('finds the local server in a model name, keeping the rest as the server names it', () => {
    expect(localModel('ollama/qwen3-coder:30b')).toMatchObject({ provider: { id: 'ollama' }, model: 'qwen3-coder:30b' });
    expect(localModel(' lmstudio/qwen/qwen3-coder-30b ')).toMatchObject({ provider: { id: 'lmstudio' }, model: 'qwen/qwen3-coder-30b' });
    expect(localModel('llama.cpp/default')?.provider.id).toBe('llamacpp');
    expect(localModel('omlx/Qwen3-8B')?.provider.id).toBe('omlx');
  });

  it('leaves hosted models alone', () => {
    for (const m of ['', 'gpt-5.5', 'anthropic/claude-opus-5-5', 'openai/gpt-5.5', 'ollama/']) expect(localModel(m)).toBeNull();
  });
});
