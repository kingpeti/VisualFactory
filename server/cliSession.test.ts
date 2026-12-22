import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionCallbacks, SessionOptions } from './agentRunner.ts';
import { claudeRuleSettings } from './cliRules.ts';
import { handleHook, reconnectClis, setOfficeUrl, startCliSession } from './cliRunner.ts';
import { bundledClaude } from './clis.ts';
import { sessionRules } from './officeRules.ts';
import type { Pty } from './ptyClient.ts';
import { AgentTerminal } from './terminal.ts';

// The office rules in a running terminal session: settings, the hook's answers, the log, and a CLI kept over a restart.

const keeper = vi.hoisted(() => ({
  started: [] as { args: string[]; meta: { token: string; rules?: unknown } }[],
  kept: [] as unknown[],
  typed: [] as string[],
  adoptedMeta: {} as { rules?: unknown },
}));

vi.mock('./ptyClient.ts', () => {
  const pty = (setMeta: (meta: unknown) => void) => ({
    pid: 1, write: (data: string) => void keeper.typed.push(data), resize: () => undefined, kill: () => undefined, onData: () => undefined, onExit: () => undefined, setMeta,
  }) as unknown as Pty;
  return {
    terminalsAvailable: true,
    keeperHookUrl: () => null,
    keeperPid: () => null,
    hooksReady: () => undefined,
    leaveKeeper: () => undefined,
    discardPty: () => undefined,
    startKeeper: async () => keeper.kept,
    adoptPty: () => pty((meta) => { keeper.adoptedMeta = meta as { rules?: unknown }; }),
    spawnPty: (_file: string, args: string[], _options: unknown, meta: { token: string; rules?: unknown }) => {
      const cli = { args, meta };
      keeper.started.push(cli);
      return pty((next) => { cli.meta = next as { token: string; rules?: unknown }; });
    },
  };
});

const hookBody = (event: 'PreToolUse' | 'PreSkillShellCommand', command: string) => ({ hook_event_name: event, tool_name: 'Bash', tool_use_id: 'call-1', tool_input: { command } });
const decisionOn = (token: string, command: string, event: 'PreToolUse' | 'PreSkillShellCommand' = 'PreToolUse') =>
  (handleHook(token, hookBody(event, command)).hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision;
const rulesFor = (task: 'issue' | 'qa') => sessionRules({ role: 'agent', task, defaultBranch: 'main', workDir: process.cwd(), temp: null, readOnlyDirs: [] });
const callbacks = () => ({ log: vi.fn(), tool: vi.fn(), sessionId: vi.fn(), browserUrl: vi.fn(), screenshot: vi.fn(), finished: vi.fn() });
const start = (terminal: AgentTerminal, cb: ReturnType<typeof callbacks>, patch: Partial<SessionOptions> = {}) =>
  startCliSession({
    cwd: process.cwd(), prompt: 'go', systemAppend: '', model: '', effort: 'high', browserTesting: false, additionalDirectories: [],
    role: 'agent', task: 'issue', cli: 'claude', agentId: 'agent-1', terminal, rules: rulesFor('issue'), ...patch,
  } as unknown as SessionOptions, cb as unknown as SessionCallbacks);

beforeEach(() => {
  keeper.started.length = 0;
  keeper.kept = [];
  keeper.typed.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  setOfficeUrl('http://localhost:1');
});

afterEach(() => vi.useRealTimers());

describe('a Claude Code session in a terminal', () => {
  it('answers its calls by its rules, from its settings to the log', () => {
    const cb = callbacks();
    const handle = start(new AgentTerminal(), cb);
    const { args, meta } = keeper.started[0];
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
    expect(settings).toMatchObject(claudeRuleSettings(rulesFor('issue'), process.platform));
    expect(settings.hooks.PreToolUse[0].hooks[0]).toMatchObject({ onFailure: 'block' });
    expect('PreSkillShellCommand' in settings.hooks).toBe(bundledClaude() !== null);
    expect(meta.rules).toEqual(rulesFor('issue'));

    expect(decisionOn(meta.token, 'git push origin topic')).toBe('allow');
    expect(cb.tool).toHaveBeenLastCalledWith('Bash');
    expect(decisionOn(meta.token, 'git push origin main')).toBe('deny');
    expect(cb.tool).toHaveBeenLastCalledWith(null);
    expect(decisionOn(meta.token, 'gh pr merge 5', 'PreSkillShellCommand')).toBe('deny');
    const refusals = cb.log.mock.calls.flat(2).filter((entry) => entry.kind === 'error');
    expect(refusals.map((entry) => entry.text)).toEqual([expect.stringContaining('Office rule: '), expect.stringContaining('Office rule: ')]);

    cb.log.mockImplementation(() => { throw new Error('boom'); });
    expect(decisionOn(meta.token, 'git push origin topic')).toBe('deny'); // an office that fails refuses
    cb.log.mockImplementation(() => undefined);
    handle.stop();
  });

  it("is started with the machine's temp folder, and its question about it is answered", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] }); // xterm parses on setTimeout
    const temp = '/office/machines/a1/tmp';
    const terminal = new AgentTerminal();
    const handle = start(terminal, callbacks(), { rules: { ...rulesFor('issue'), writable: [temp] } });
    const { args } = keeper.started[0];
    expect(args[args.indexOf('--add-dir') + 1]).toBe(temp);
    terminal.write(['Adding a new directory:', temp, "This session hasn't worked here before. Is this a directory you created or one you trust?", '❯ No, exit', '  Yes, add it', 'enter to confirm · esc to exit'].join('\r\n'));
    await terminal.flush();
    keeper.typed.length = 0;
    vi.advanceTimersByTime(4000);
    expect(keeper.typed[0]).toBe('\x1b[B');
    handle.stop();
  });

  it("is taken back with its saved rules, and gets the next task's", async () => {
    const terminal = new AgentTerminal();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kept-cli-')); // the office deletes a CLI's folder with it: never a real one
    keeper.kept = [{ id: 1, pid: 1, exit: null, meta: { agentId: 'agent-1', cli: 'claude', token: 'kept', dir, resumeId: 'session-1', busy: false, rules: rulesFor('issue') } }];
    await reconnectClis(() => terminal);
    expect(decisionOn('kept', 'git push origin topic')).toBe('allow');
    expect(decisionOn('kept', 'git push origin main')).toBe('deny');
    expect(decisionOn('kept', 'git push origin main', 'PreSkillShellCommand')).toBe('deny');

    const handle = start(terminal, callbacks(), { rules: rulesFor('qa'), task: 'qa', resumeSessionId: 'session-1' });
    expect(keeper.started).toEqual([]); // the kept CLI, not a new one
    expect(decisionOn('kept', 'git push origin topic')).toBe('deny');
    expect(keeper.adoptedMeta.rules).toEqual(rulesFor('qa'));
    handle.stop();
  });
});
