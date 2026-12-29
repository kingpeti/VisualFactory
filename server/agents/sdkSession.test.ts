import fs from 'node:fs';
import type { HookCallback, Options } from '@anthropic-ai/claude-agent-sdk';
import { expect, it, vi } from 'vitest';
import { startSession, type SessionCallbacks, type SessionOptions } from './agentRunner.ts';
import { CLAUDE_CEO_DENIED_TOOLS, claudeRuleSettings } from '#rules/cliRules.ts';
import { GIT_GUARD_SOURCE } from '#rules/gitGuard.ts';
import { sessionRules } from '#rules/officeRules.ts';

// The office rules in an Agent SDK session: the options it starts with, and one line in the log for each refusal.

const sdk = vi.hoisted(() => ({ options: undefined as Options | undefined }));

/** Claude Code's stream for refused calls: the call, the hook's question, then an errored result with the reason. */
vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => ({
  ...(await original<object>()),
  query: ({ options }: { options: Options }) => {
    sdk.options = options;
    const call = (id: string, parent: string | null) => ({
      type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'git push origin main' } }] },
    });
    const failed = (id: string, parent: string | null, text: string) => ({
      type: 'user', parent_tool_use_id: parent, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: text }] },
    });
    const ask = async (id: string, subagent: boolean) => {
      const body = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push origin main' }, ...(subagent ? { agent_id: 'sub-1' } : {}) };
      const hook = options.hooks?.PreToolUse?.[0].hooks[0];
      const answer = await hook?.(body as Parameters<HookCallback>[0], id, { signal: new AbortController().signal });
      return JSON.stringify(answer);
    };
    return (async function* () {
      yield call('own', null);
      yield failed('own', null, await ask('own', false));
      yield failed('other', null, 'exit code 1: boom');
      yield call('nested', 'task-1');
      yield failed('nested', 'task-1', await ask('nested', true));
      yield { type: 'result', subtype: 'success', is_error: false, result: 'done', total_cost_usd: 0, num_turns: 1 };
    })();
  },
}));

it('starts with the rules, and says each refusal once', async () => {
  const rules = sessionRules({ role: 'agent', task: 'issue', defaultBranch: 'main', workDir: process.cwd(), temp: '/tmp/machine', readOnlyDirs: ['/srv/linked'] });
  const lines: string[] = [];
  await new Promise<unknown>((resolve) => {
    startSession({
      cwd: process.cwd(), prompt: 'go', systemAppend: '', model: '', effort: 'high', browserTesting: false, additionalDirectories: ['/srv/linked'], role: 'agent', task: 'issue', rules,
    } as unknown as SessionOptions, {
      log: (entries: { text: string }[]) => lines.push(...entries.map((entry) => entry.text)),
      tool: vi.fn(), sessionId: vi.fn(), browserUrl: vi.fn(), screenshot: vi.fn(), finished: resolve,
    } as unknown as SessionCallbacks);
  });

  expect(lines.filter((line) => line.includes("agents don't push to main"))).toHaveLength(2); // the agent's and its subagent's
  expect(lines.join('\n')).toContain('boom');
  expect(sdk.options?.settings).toEqual(claudeRuleSettings(rules, process.platform));
  expect(Object.values(sdk.options?.env ?? {})).toContainEqual(expect.stringMatching(/git-guard\.cjs' 'pre-push' 'builder' 'main'$/));
  expect(sdk.options?.additionalDirectories).toEqual(['/srv/linked', '/tmp/machine']);
  expect(sdk.options?.disallowedTools).toEqual(expect.arrayContaining(['EnterWorktree', 'ExitWorktree']));
  const context = { signal: new AbortController().signal } as Parameters<NonNullable<Options['canUseTool']>>[2];
  expect(await sdk.options?.canUseTool?.('Bash', { command: 'gh pr merge 5' }, context)).toMatchObject({ behavior: 'deny' });
});

it("gives the CEO the office's MCP server only, and nothing that runs or writes", async () => {
  const rules = sessionRules({ role: 'ceo', defaultBranch: '', workDir: process.cwd(), temp: null, readOnlyDirs: [] });
  const quiet = { log: vi.fn(), tool: vi.fn(), sessionId: vi.fn(), browserUrl: vi.fn(), screenshot: vi.fn() };
  const office = { server: { type: 'sdk', name: 'office' } };
  await new Promise<unknown>((resolve) => {
    startSession({ cwd: process.cwd(), prompt: 'go', systemAppend: '', model: '', effort: 'high', browserTesting: false, additionalDirectories: [], role: 'ceo', rules, office } as unknown as SessionOptions, { ...quiet, finished: resolve } as unknown as SessionCallbacks);
  });
  expect(sdk.options).toMatchObject({ strictMcpConfig: true, allowedTools: ['Glob', 'Grep'], disallowedTools: expect.arrayContaining(CLAUDE_CEO_DENIED_TOOLS) });
  expect(sdk.options?.mcpServers).toEqual({ office: office.server });
});

it('gives a QA session no GitHub login, and every session a guard that is there', async () => {
  vi.stubEnv('GH_TOKEN', 'the-managers');
  const rules = sessionRules({ role: 'agent', task: 'qa', defaultBranch: 'main', workDir: process.cwd(), temp: null, readOnlyDirs: [] });
  const quiet = { log: vi.fn(), tool: vi.fn(), sessionId: vi.fn(), browserUrl: vi.fn(), screenshot: vi.fn() };
  await new Promise<unknown>((resolve) => {
    startSession({ cwd: process.cwd(), prompt: 'go', systemAppend: '', model: '', effort: 'high', browserTesting: false, additionalDirectories: [], role: 'agent', task: 'qa', rules } as unknown as SessionOptions, { ...quiet, finished: resolve } as unknown as SessionCallbacks);
  });
  vi.unstubAllEnvs();
  const env = sdk.options?.env ?? {};
  expect(env.GH_TOKEN).toBe('no-github-in-this-session');
  expect(env.GH_HOST).toMatch(/\.invalid$/);
  const command = Object.values(env).findLast((value) => value?.includes("'pre-push' 'tester' 'main'")); // an agent running this has one of its own
  const script = /'([^']*git-guard\.cjs)'/.exec(command ?? '')?.[1];
  expect(fs.readFileSync(script ?? '', 'utf8')).toBe(GIT_GUARD_SOURCE);
});
