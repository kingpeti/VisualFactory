import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { WebSocket } from 'ws';
import type { SessionCallbacks, SessionOptions } from './agentRunner.ts';
import { claudeRuleSettings, opencodeCeoPermissions } from '#rules/cliRules.ts';
import type { BoxApi, BoxSessionOptions } from '#cloud/box.ts';
import { boxHooksReady, type BoxCliRecord } from '#cloud/boxCli.ts';
import { gitGuardMark } from '#rules/gitGuard.ts';
import { handleHook, hooksReady, reconnectBoxClis, reconnectClis, setOfficeUrl, startBoxSignIn } from './cliRunner.ts';
import { startCliSession } from './cliSession.ts';
import { bundledClaude, codexHookSource, openCodePluginFiles } from './clis.ts';
import { HOME_DIR } from '#core/config.ts';
import { sessionRules } from '#rules/officeRules.ts';
import type { Pty } from '#terminal/ptyClient.ts';
import { AgentTerminal } from '#terminal/terminal.ts';

// The office rules in a running terminal session: settings, the hook's answers, the log, and a CLI kept over a restart.

const keeper = vi.hoisted(() => ({
  started: [] as { args: string[]; env: Record<string, string>; meta: { token: string; rules?: unknown; guard?: string } }[],
  kept: [] as unknown[],
  typed: [] as string[],
  killed: 0,
  /** The CLI that was started last quits by itself. */
  quit: () => undefined as void,
  adoptedMeta: {} as { rules?: unknown },
}));

vi.mock('#terminal/ptyClient.ts', () => {
  const pty = (setMeta: (meta: unknown) => void, exits: ((code: number) => void)[] = []) => ({
    pid: 1, write: (data: string) => void keeper.typed.push(data), resize: () => undefined, kill: () => {
      keeper.killed += 1;
      for (const exited of exits.splice(0)) exited(0);
    }, onData: () => undefined, setMeta,
    onExit: (exited: (code: number) => void) => void exits.push(exited),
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
    spawnPty: (_file: string, args: string[], options: { env: Record<string, string> }, meta: { token: string; rules?: unknown; guard?: string }) => {
      const cli = { args, env: options.env, meta };
      const exits: ((code: number) => void)[] = [];
      keeper.started.push(cli);
      keeper.quit = () => exits.splice(0).forEach((exited) => exited(0));
      return pty((next) => { cli.meta = next as { token: string; rules?: unknown; guard?: string }; }, exits);
    },
  };
});

/** Stopping a Codex session would archive its thread in the Codex of whoever runs this. */
vi.mock('./clis.ts', async (original) => ({ ...(await original<typeof import('./clis.ts')>()), codexThread: async () => undefined }));

const hookBody = (event: 'PreToolUse' | 'PreSkillShellCommand', command: string) => ({ hook_event_name: event, tool_name: 'Bash', tool_use_id: 'call-1', tool_input: { command } });
const decisionOn = (token: string, command: string, event: 'PreToolUse' | 'PreSkillShellCommand' = 'PreToolUse') =>
  (handleHook(token, hookBody(event, command)).hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision;
const rulesFor = (task: 'issue' | 'qa') => sessionRules({ role: 'agent', task, defaultBranch: 'main', workDir: process.cwd(), temp: null, readOnlyDirs: [] });
/** A CLI the keeper held over a restart. Its folder is a throwaway: the office deletes a CLI's folder with it. */
const keptCli = (meta: object) => ({
  id: 1, pid: 1, exit: null,
  meta: { agentId: 'agent-1', cli: 'claude', token: 'kept', dir: fs.mkdtempSync(path.join(os.tmpdir(), 'kept-cli-')), resumeId: 'session-1', busy: false, ...meta },
});
/** What a kept CLI of this office has saved: its last rules, and what its environment was made for. */
const kept = (task: 'issue' | 'qa') => ({ rules: rulesFor(task), guard: gitGuardMark(rulesFor(task)) });
const callbacks = () => ({ log: vi.fn(), tool: vi.fn(), sessionId: vi.fn(), browserUrl: vi.fn(), screenshot: vi.fn(), finished: vi.fn() });
/** Types in the terminal, as a tab that shows it does. */
const typist = (terminal: AgentTerminal) => {
  const tab = Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, send: () => undefined, close: () => undefined });
  terminal.attach(tab as unknown as WebSocket);
  return (data: string) => void tab.emit('message', JSON.stringify({ t: 'input', data }));
};
const start = (terminal: AgentTerminal, cb: ReturnType<typeof callbacks>, patch: Partial<SessionOptions> = {}) =>
  startCliSession({
    cwd: process.cwd(), prompt: 'go', systemAppend: '', model: '', effort: 'high', browserTesting: false, additionalDirectories: [],
    role: 'agent', task: 'issue', cli: 'claude', agentId: 'agent-1', terminal, rules: rulesFor('issue'), ...patch,
  } as unknown as SessionOptions, cb as unknown as SessionCallbacks);

beforeEach(() => {
  keeper.started.length = 0;
  keeper.kept = [];
  keeper.typed.length = 0;
  keeper.killed = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  setOfficeUrl('http://localhost:1');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/**
 * A `codex` in `folder` that says which hooks it runs (`hooks`), and answers anything else with `answer`. Asked for its
 * hooks, it notes where and how it was started in asked.txt.
 */
const installCodex = (folder: string, answer: string, hooks = HOOKS) => {
  if (process.platform !== 'win32') return fs.writeFileSync(path.join(folder, 'codex'), `#!/bin/sh\ncase "$*" in *app-server) printf '%s\\n' "$PWD" "$@" > '${path.join(folder, 'asked.txt')}'; echo '${hooks}';; *) echo '${answer}';; esac\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(folder, 'codex.js'), `const asked = process.argv.at(-1) === 'app-server';
if (asked) require('fs').writeFileSync(${JSON.stringify(path.join(folder, 'asked.txt'))}, [process.cwd(), ...process.argv.slice(2)].join('\\n'));
console.log(asked ? ${JSON.stringify(hooks)} : ${JSON.stringify(answer)});`);
  fs.writeFileSync(path.join(folder, 'codex.cmd'), '@"%_prog%"  "%dp0%\\codex.js" %*\r\n'); // as npm's
};
const HOOKS = '{"id":1,"result":{"userAgent":"cubefarm/0.180.0"}}\n{"id":2,"result":{"data":[{"hooks":[{"key":"k","eventName":"preToolUse","source":"sessionFlags","currentHash":"sha256:1"}]}]}}';
const TRUST = 'hooks.state={"k"={enabled=true,trusted_hash="sha256:1"}}';

describe('a Codex CEO in a terminal', () => {
  let folder: string;
  let ceo: string;
  let handle: ReturnType<typeof start>;
  const install = (answer: string) => installCodex(folder, answer);
  const long = `Read this.\n${'word '.repeat(2000)}`;
  const begin = (cb: ReturnType<typeof callbacks>) => {
    const terminal = new AgentTerminal();
    handle = start(terminal, cb, { role: 'ceo', task: undefined, cli: 'codex', agentId: 'ceo', cwd: ceo, prompt: long, office: {} as SessionOptions['office'], rules: sessionRules({ role: 'ceo', defaultBranch: '', workDir: ceo, temp: null, readOnlyDirs: [] }) });
    return terminal;
  };

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-'));
    ceo = path.join(folder, 'ceo');
    fs.mkdirSync(ceo);
    vi.stubEnv('PATH', `${folder}${path.delimiter}${process.env.PATH}`);
  });
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));

  it("gets the office's tools, none of the manager's MCP servers, and a long prompt in their own folder while it runs", async () => {
    install('[{"name":"mine"}]');
    const stale = 'task-11111111-1111-4111-8111-111111111111.md';
    for (const name of [stale, 'NOTES.md']) fs.writeFileSync(path.join(ceo, name), 'x');
    begin(callbacks());
    await vi.waitFor(() => expect(keeper.started).toHaveLength(1), 20_000);
    const { args } = keeper.started[0];
    expect(args[args.length - 1]).toMatch(/^Your task is in .*task-[0-9a-f-]{36}\.md/);
    expect(args[args.indexOf('-c') + 1]).toBe('mcp_servers={"mine"={enabled=false}}');
    expect(args).toContain(TRUST);
    expect(args.find((arg) => arg.startsWith('mcp_servers.office='))).toMatch(/url="http:\/\/localhost:1\/api\/mcp\/[0-9a-f-]{36}"/);
    const files = fs.readdirSync(ceo).sort();
    expect(files).toEqual(['NOTES.md', expect.stringMatching(/^task-/)]);
    expect(files).not.toContain(stale);
    expect(fs.readFileSync(path.join(ceo, files[1]), 'utf8')).toBe(long);
    handle.stop();
    await vi.waitFor(() => expect(fs.readdirSync(ceo)).toEqual(['NOTES.md']));
  });

  it.each([
    { said: "■ The 'gpt-9' model is not supported.", ends: { ok: false, errors: ["The 'gpt-9' model is not supported."] } },
    { said: '■ Conversation interrupted - tell the model what to do differently.', ends: { ok: false, interrupted: true } },
    { said: '■ Said above a phone\'s few rows.', rows: 5, ends: { ok: false, errors: ['Said above a phone\'s few rows.'] } },
  ])('is over when a turn fails, which Codex says only on its screen: $said', async ({ said, rows, ends }) => {
    install('[]');
    const cb = callbacks();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] }); // the terminal draws with setTimeout
    const terminal = begin(cb);
    if (rows) terminal.resize(80, rows);
    await vi.waitUntil(() => keeper.started.length === 1, { timeout: 20_000, interval: 50 });
    const show = async (last: string) => {
      terminal.write(['\x1b[2J\x1b[H› Review the company.', '', last, '', '› Ask Codex', '', '  GPT-6-Sol', '', ''].join('\r\n'));
      await vi.waitUntil(() => terminal.screen(40).includes(last), { timeout: 5_000, interval: 20 });
    };
    await show('• Working (1s • esc to interrupt)');
    vi.advanceTimersByTime(60_000);
    expect(cb.finished).not.toHaveBeenCalled(); // a long answer shows nothing either
    await show(said);
    vi.advanceTimersByTime(10_000);
    expect(cb.finished).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000);
    expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(ends));
  });

  it.each([
    { now: 'the same', answers: ['[{"name":"mine"}]'], ends: false },
    { now: 'the same, told at the second try', answers: ['no idea', '[{"name":"mine"}]'], ends: false },
    { now: 'one more', answers: ['[{"name":"mine"},{"name":"added"}]'], ends: true },
    { now: 'none told, twice', answers: ['no idea', 'no idea'], ends: true },
  ])('is stopped when the servers of the manager changed as it started: $now', async ({ answers, ends }) => {
    install('[{"name":"mine"}]');
    const cb = callbacks();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    begin(cb);
    await vi.waitUntil(() => keeper.started.length === 1, { timeout: 20_000, interval: 50 });
    const { parse } = JSON;
    let looks = 0;
    vi.spyOn(JSON, 'parse').mockImplementation((text: string, ...rest) => {
      if (text.includes(answers[looks]) && ++looks < answers.length) install(answers[looks]);
      return parse(text, ...rest);
    });
    install(answers[0]);
    vi.advanceTimersByTime(11_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(looks).toBe(answers.length), 20_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(cb.finished.mock.calls.map(([{ errors }]) => errors[0])).toEqual(ends ? [expect.stringContaining('changed while the CEO started')] : []);
    handle.stop();
  });

  it.runIf(process.platform === 'win32')("does not start from a batch file that isn't npm's, which would run a task's words", async () => {
    fs.writeFileSync(path.join(folder, 'codex.cmd'), '@node "%~dp0\\codex.js" %*\r\n');
    const cb = callbacks();
    begin(cb);
    await vi.waitFor(() => expect(cb.finished).toHaveBeenCalled());
    expect(cb.finished.mock.calls[0][0]).toMatchObject({ ok: false, errors: [expect.stringContaining('is a batch file')] });
    expect(keeper.started).toHaveLength(0);
    expect(fs.readdirSync(ceo)).toEqual([]);
  });

  it("does not start when Codex won't say which MCP servers there are", async () => {
    install('nothing to see');
    const cb = callbacks();
    begin(cb);
    await vi.waitFor(() => expect(cb.finished).toHaveBeenCalled(), 20_000);
    expect(cb.finished.mock.calls[0][0]).toMatchObject({ ok: false, errors: [expect.stringContaining('MCP servers')] });
    expect(keeper.started).toHaveLength(0);
    await vi.waitFor(() => expect(fs.readdirSync(ceo)).toEqual([]));
  });
});

describe('a Codex agent in a terminal', () => {
  const patch = (file: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch` }, cwd: process.cwd() });
  const decision = (token: string, body: object) => (handleHook(token, body).hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision;
  const checked = (task: 'issue' | 'qa') => ({ ...kept(task), cli: 'codex', guard: `${gitGuardMark(rulesFor(task))} checked` });
  let folder: string;

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-'));
    vi.stubEnv('PATH', `${folder}${path.delimiter}${process.env.PATH}`);
  });
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));

  it("runs with the office's hooks trusted, and its calls and patches are answered by its rules", async () => {
    installCodex(folder, '');
    const cb = callbacks();
    const handle = start(new AgentTerminal(), cb, { cli: 'codex' });
    await vi.waitFor(() => expect(keeper.started).toHaveLength(1), 20_000);
    const { args, env, meta } = keeper.started[0];
    expect(args[args.indexOf('-c') + 1]).toBe(TRUST);
    expect(meta.guard).toBe(checked('issue').guard);
    expect(() => handle.send('more')).not.toThrow();
    const [askedIn, ...askedWith] = fs.readFileSync(path.join(folder, 'asked.txt'), 'utf8').trim().split('\n');
    expect(fs.realpathSync(askedIn)).toBe(fs.realpathSync(path.join(HOME_DIR, 'bin'))); // no repository's config has a say there
    expect(askedWith.filter((flag) => flag.startsWith('hooks.'))).toHaveLength(5);
    expect(args.join('\n')).toContain(askedWith.slice(0, -1).join('\n')); // the hooks it trusts are the ones it runs
    expect(env.CUBEFARM_RULES).toBe('builder');
    expect(cb.log).toHaveBeenCalledWith([{ kind: 'system', text: expect.stringContaining('Office rules (Codex 0.180.0)') }]);

    expect(decisionOn(meta.token, 'git push origin topic')).toBe('allow');
    expect(decisionOn(meta.token, 'git push origin main')).toBe('deny');
    expect(decision(meta.token, patch('made.txt'))).toBe('allow');
    expect(decision(meta.token, { ...patch('../made.txt'), agent_id: 'helper' })).toBe('deny');
    const refusals = cb.log.mock.calls.flat(2).filter((entry) => entry.text.includes('⛔'));
    expect(refusals.map((entry) => entry.text)).toEqual([expect.stringContaining("don't push to main"), expect.stringContaining('outside your checkout')]);
    handle.stop();
  });

  it("says whose hooks stay off, and that it hasn't started when it waits at a question", async () => {
    installCodex(folder, '');
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] });
    const terminal = new AgentTerminal();
    const cb = callbacks();
    const handle = start(terminal, cb, { cli: 'codex' });
    while (!keeper.started.length) await new Promise((resolve) => setImmediate(resolve));
    terminal.write("  Hooks need review\r\n  5 hooks are new or changed.\r\n  1. Review hooks\r\n  2. Trust all and continue\r\n› 3. Continue without trusting (hooks won't run)\r\n");
    await vi.advanceTimersByTimeAsync(61_000);
    const said = cb.log.mock.calls.flat(2).map((entry) => entry.text).join('\n');
    expect(said).toContain("Codex has hooks, yours or the repository's, that you haven't reviewed: they stay off.");
    expect(said).toContain("Codex hasn't started on the task yet.");
    handle.stop();
  });

  it('is known by its thread from its first prompt on, not only once a turn is over', async () => {
    installCodex(folder, '');
    const cb = callbacks();
    const handle = start(new AgentTerminal(), cb, { cli: 'codex' });
    await vi.waitFor(() => expect(keeper.started).toHaveLength(1), 20_000);
    const { token } = keeper.started[0].meta;
    const transcript = path.join(folder, 'rollout.jsonl');
    fs.writeFileSync(transcript, '');
    handleHook(token, { hook_event_name: 'UserPromptSubmit', prompt: 'review it', session_id: 'child', agent_id: 'helper', transcript_path: transcript });
    handleHook(token, { hook_event_name: 'SessionStart', session_id: 'thread-1', transcript_path: transcript });
    expect(cb.sessionId).not.toHaveBeenCalled(); // a conversation without the prompt is nothing to go on with
    handleHook(token, { hook_event_name: 'UserPromptSubmit', prompt: 'go', session_id: 'thread-1', transcript_path: transcript });
    expect(cb.sessionId.mock.calls).toEqual([['thread-1']]);
    handleHook(token, { hook_event_name: 'Interrupt', session_id: 'thread-1' }); // what is typed next goes on with it
    expect(cb.finished).toHaveBeenCalledWith(expect.objectContaining({ interrupted: true }));
    handle.stop();
  });

  it('ends with the turn of the thread its prompt went to, not with an earlier one told late', async () => {
    installCodex(folder, '');
    const cb = callbacks();
    const handle = start(new AgentTerminal(), cb, { cli: 'codex' });
    await vi.waitFor(() => expect(keeper.started).toHaveLength(1), 20_000);
    vi.useFakeTimers();
    const { token } = keeper.started[0].meta;
    const transcript = path.join(folder, 'rollout.jsonl');
    fs.writeFileSync(transcript, '');
    for (const [thread, prompt] of [['thread-1', 'go'], ['thread-2', 'now the docs']]) handleHook(token, { hook_event_name: 'UserPromptSubmit', prompt, session_id: thread, transcript_path: transcript });
    handleHook(token, { hook_event_name: 'TurnComplete', session_id: 'thread-1', input: 'go', last_assistant_message: 'late' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cb.finished).not.toHaveBeenCalled();
    expect(cb.sessionId.mock.calls).toEqual([['thread-1'], ['thread-2']]);
    handle.stop();
  });

  it('is followed into a new thread that got the prompt typed at it, and not into a side thread', async () => {
    const terminal = new AgentTerminal();
    keeper.kept = [keptCli(checked('issue'))];
    await reconnectClis(() => terminal);
    vi.useFakeTimers();
    const cb = callbacks();
    start(terminal, cb, { cli: 'codex', typed: true, prompt: 'now the docs', resumeSessionId: 'session-1' }); // after a /new
    const end = (thread: string, input: string) => handleHook('kept', { hook_event_name: 'TurnComplete', session_id: thread, input, last_assistant_message: `the end of ${thread}` });
    end('titles', 'Write a title for: now the docs');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cb.finished).not.toHaveBeenCalled();
    end('thread-2', 'now the docs');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cb.sessionId.mock.calls).toEqual([['thread-2']]);
    expect(cb.finished).toHaveBeenCalledWith(expect.objectContaining({ ok: true, text: 'the end of thread-2' }));
  });

  it("does not start when Codex won't say how it runs the office's hooks", async () => {
    installCodex(folder, '', 'no idea');
    const cb = callbacks();
    start(new AgentTerminal(), cb, { cli: 'codex' });
    await vi.waitFor(() => expect(cb.finished).toHaveBeenCalled(), 20_000);
    expect(cb.finished.mock.calls[0][0]).toMatchObject({ ok: false, errors: [expect.stringContaining("Could not start your Codex: it didn't say how it runs the office's hooks")], cliRefused: false });
    expect(keeper.started).toHaveLength(0);
  });

  it('is refused, without a strike for its task, when a Codex too old for the hooks was installed meanwhile', async () => {
    installCodex(folder, 'codex-cli 0.129.0', 'no idea');
    const cb = callbacks();
    start(new AgentTerminal(), cb, { cli: 'codex' });
    await vi.waitFor(() => expect(cb.finished).toHaveBeenCalled(), 20_000);
    expect(cb.finished.mock.calls[0][0]).toMatchObject({ ok: false, errors: [expect.stringContaining('Codex 0.129.0 is too old')], cliRefused: true });
    expect(keeper.started).toHaveLength(0);
  });

  it('is taken back after a restart when the office checked its calls, and goes on being checked', async () => {
    const terminal = new AgentTerminal();
    const refusals: string[] = [];
    terminal.onIdleRefusal = (reason) => refusals.push(reason);
    keeper.kept = [keptCli(checked('issue'))];
    expect(await reconnectClis(() => terminal)).toMatchObject([{ agentId: 'agent-1', cli: 'codex', busy: false }]);
    expect(decision('kept', patch('../made.txt'))).toBe('deny');
    expect(refusals).toEqual([expect.stringContaining('outside your checkout')]);
    const handle = start(terminal, callbacks(), { cli: 'codex', resumeSessionId: 'session-1' });
    expect(keeper.killed).toBe(0);
    expect(keeper.typed.join('')).toContain('go'); // the kept one, which gets the prompt
    expect(decisionOn('kept', 'git push origin main')).toBe('deny');
    handle.stop();
  });

  it("runs this office's hook program after a restart, not one an older office wrote", async () => {
    const program = path.join(HOME_DIR, 'bin', 'codex-hook.cjs');
    fs.mkdirSync(path.dirname(program), { recursive: true });
    fs.writeFileSync(program, 'the older one, which passes no refusal on');
    keeper.kept = [];
    vi.resetModules(); // as an office that just started
    await (await import('./cliRunner.ts')).reconnectClis(() => null);
    expect(fs.readFileSync(program, 'utf8')).toBe(codexHookSource([]));
  });

  it("gets a hook program that knows the office's port from the start, and another one only when the port is a new one", async () => {
    const program = path.join(HOME_DIR, 'bin', 'codex-hook.cjs');
    keeper.kept = [];
    vi.resetModules();
    const { reconnectClis: reconnect, setOfficeUrl, writeHelpers } = await import('./cliRunner.ts');
    const { NO_OFFICE, setOfficeAddress } = await import('#rules/officeAddress.ts');
    setOfficeAddress(() => ({ ...NO_OFFICE, ports: [4391] })); // index.ts, before the office takes its kept CLIs back
    await reconnect(() => null);
    expect(fs.readFileSync(program, 'utf8')).toBe(codexHookSource([4391]));
    const written = vi.spyOn(fs, 'writeFileSync');
    writeHelpers();
    expect(written).not.toHaveBeenCalled();
    setOfficeAddress(() => ({ ...NO_OFFICE, ports: [50123] })); // SWARM_PORT=0, once it listens
    setOfficeUrl('http://localhost:50123');
    expect(fs.readFileSync(program, 'utf8')).toBe(codexHookSource([50123]));
    const warned = vi.spyOn(console, 'warn').mockReturnValue();
    written.mockImplementationOnce(() => {
      throw new Error('EBUSY');
    });
    setOfficeAddress(() => ({ ...NO_OFFICE, ports: [50124] }));
    setOfficeUrl('http://localhost:50124'); // a failure doesn't stop the office
    expect(warned).toHaveBeenCalledOnce();
  });

  it("is taken back when that program can't be written, which the office's log says", async () => {
    const warned = vi.spyOn(console, 'warn').mockReturnValue();
    vi.resetModules();
    const { reconnectClis: reconnect } = await import('./cliRunner.ts');
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw new Error('EBUSY');
    });
    const terminal = new AgentTerminal();
    onTestFinished(() => terminal.releaseIdle?.()); // it waits at its prompt for half an hour
    keeper.kept = [keptCli(checked('issue'))];
    expect(await reconnect(() => terminal)).toMatchObject([{ cli: 'codex' }]);
    expect(warned).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('could not write the programs'), expect.objectContaining({ message: 'EBUSY' }));
  });

  it('from before that is closed when it waits at its prompt, and finishes its turn when at work', async () => {
    keeper.kept = [keptCli({ ...checked('issue'), ...kept('issue') })];
    expect(await reconnectClis(() => new AgentTerminal())).toEqual([]);
    expect(keeper.killed).toBe(1);

    keeper.killed = 0;
    const terminal = new AgentTerminal();
    keeper.kept = [keptCli({ ...checked('issue'), ...kept('issue'), busy: true })];
    expect(await reconnectClis(() => terminal)).toMatchObject([{ cli: 'codex', busy: true }]);
    vi.useFakeTimers();
    const cb = callbacks();
    const handle = start(terminal, cb, { cli: 'codex', reattach: true, keepAlive: true, resumeSessionId: 'session-1' });
    expect(cb.log).toHaveBeenCalledWith([{ kind: 'system', text: expect.stringContaining('take no message or typing') }]);
    expect(() => handle.send('more')).toThrow('takes no new message');
    typist(terminal)('x');
    expect(keeper.typed).toEqual([]);
    expect(decisionOn('kept', 'git push origin main')).toBe('allow'); // its hook tells nobody: no refusal is shown for a call that ran
    handleHook('kept', { hook_event_name: 'TurnComplete', session_id: 'session-1', last_assistant_message: 'done' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cb.finished).toHaveBeenCalledWith(expect.objectContaining({ ok: true, text: 'done' }));
    expect(keeper.killed).toBe(1);
  });
});

describe('a Claude Code session in a terminal', () => {
  it('answers its calls by its rules, from its settings to the log', () => {
    const cb = callbacks();
    const handle = start(new AgentTerminal(), cb);
    const { args, meta } = keeper.started[0];
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
    expect(settings).toMatchObject(claudeRuleSettings(rulesFor('issue'), process.platform));
    expect(settings.hooks.PreToolUse[0].hooks[0]).toMatchObject({ onFailure: 'block' });
    expect('PreSkillShellCommand' in settings.hooks).toBe(bundledClaude() !== null);
    expect(meta).toMatchObject({ rules: rulesFor('issue') });

    expect(decisionOn(meta.token, 'git push origin topic')).toBe('allow');
    expect(cb.tool).toHaveBeenLastCalledWith('Bash');
    expect(decisionOn(meta.token, 'git push origin main')).toBe('deny');
    expect(cb.tool).toHaveBeenLastCalledWith(null);
    expect(decisionOn(meta.token, 'gh pr merge 5', 'PreSkillShellCommand')).toBe('deny');
    const refusals = cb.log.mock.calls.flat(2).filter((entry) => entry.kind === 'error' && !entry.text.startsWith('⚠')); // not an old git's warning
    expect(refusals.map((entry) => entry.text)).toEqual([expect.stringContaining('Office rule: '), expect.stringContaining('Office rule: ')]);

    cb.log.mockImplementation(() => { throw new Error('boom'); });
    expect(decisionOn(meta.token, 'git push origin topic')).toBe('deny'); // an office that fails refuses
    cb.log.mockImplementation(() => undefined);
    handle.stop();
  });

  it("has git's guard in its environment, and GitHub only in a builder's", () => {
    vi.stubEnv('GH_TOKEN', 'the-managers');
    // The last one: an agent running this test has a guard of its own in the environment.
    const guardOf = (env: Record<string, string>) => Object.values(env).findLast((value) => value.includes("'pre-push'"));
    const builder = start(new AgentTerminal(), callbacks());
    const tester = start(new AgentTerminal(), callbacks(), { task: 'qa', rules: rulesFor('qa') });
    const [builderEnv, testerEnv] = keeper.started.map((started) => started.env);
    expect(guardOf(builderEnv)).toMatch(/'pre-push' 'builder' 'main'$/);
    expect(builderEnv.GH_TOKEN).toBe('the-managers');
    expect(guardOf(testerEnv)).toMatch(/'pre-push' 'tester' 'main'$/);
    expect(testerEnv.GH_TOKEN).toBe('no-github-in-this-session');
    expect(testerEnv.GIT_TERMINAL_PROMPT).toBe('0');
    builder.stop();
    tester.stop();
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
    const refusals: string[] = [];
    terminal.onIdleRefusal = (reason) => refusals.push(reason);
    keeper.kept = [keptCli(kept('issue'))];
    expect(await reconnectClis(() => terminal)).toMatchObject([{ agentId: 'agent-1', busy: false }]);
    expect(decisionOn('kept', 'git push origin topic')).toBe('allow');
    expect(decisionOn('kept', 'git push origin main')).toBe('deny');
    expect(decisionOn('kept', 'git push origin main', 'PreSkillShellCommand')).toBe('deny');
    expect(refusals).toEqual([expect.stringContaining("agents don't push to main"), expect.stringContaining("agents don't push to main")]);

    const nextRules = { ...rulesFor('issue'), readOnlyDirs: [os.tmpdir()] };
    typist(terminal)('x');
    expect(keeper.typed).toEqual(['x']);
    const handle = start(terminal, callbacks(), { rules: nextRules, resumeSessionId: 'session-1' });
    expect(keeper.started).toEqual([]); // the kept CLI, not a new one
    expect(keeper.adoptedMeta).toMatchObject({ rules: nextRules, guard: gitGuardMark(nextRules) });
    handle.stop();
  });

  it('is saved with the conversation it went over to, after a /clear', async () => {
    const terminal = new AgentTerminal();
    keeper.kept = [keptCli({ ...kept('issue'), busy: true })];
    await reconnectClis(() => terminal);
    const cb = callbacks();
    const handle = start(terminal, cb, { reattach: true, resumeSessionId: 'session-1' });
    handleHook('kept', { hook_event_name: 'UserPromptSubmit', prompt: 'go on', session_id: 'session-2', transcript_path: fileURLToPath(import.meta.url) });
    expect(cb.sessionId).toHaveBeenLastCalledWith('session-2');
    expect(keeper.adoptedMeta).toMatchObject({ resumeId: 'session-2' });
    handle.stop();
  });

  it.each(['started', 'waiting at its prompt', 'at a question when the office came back'])('has the message in the conversation it resumes once it takes it, not before: %s', async (cli) => {
    const terminal = new AgentTerminal();
    if (cli !== 'started') {
      keeper.kept = [keptCli({ ...kept('issue'), busy: cli !== 'waiting at its prompt' })];
      await reconnectClis(() => terminal);
    }
    const cb = callbacks();
    const handle = start(terminal, cb, { resumeSessionId: 'session-1', reattach: cli === 'at a question when the office came back' });
    const token = cli === 'started' ? keeper.started[0].meta.token : 'kept';
    const conversation = { session_id: 'session-1', transcript_path: fileURLToPath(import.meta.url) };
    handleHook(token, { hook_event_name: 'Notification', message: 'Resume this idle conversation?', ...conversation });
    expect(cb.sessionId).not.toHaveBeenCalled(); // an office that stops now sends the message again
    handleHook(token, { hook_event_name: 'UserPromptSubmit', prompt: 'go', ...conversation });
    expect(cb.sessionId).toHaveBeenCalledExactlyOnceWith('session-1');
    handleHook(token, { hook_event_name: 'Stop', last_assistant_message: 'done', ...conversation });
    expect(cb.sessionId).toHaveBeenCalledOnce();
    handle.stop();
  });

  it('gives way to a fresh one for a task of another kind, whose environment it lacks', async () => {
    const terminal = new AgentTerminal();
    keeper.kept = [keptCli(kept('issue'))];
    await reconnectClis(() => terminal);
    const handle = start(terminal, callbacks(), { rules: rulesFor('qa'), task: 'qa', resumeSessionId: 'session-1' });
    expect(keeper.killed).toBe(1);
    expect(keeper.started).toHaveLength(1);
    expect(keeper.started[0].env.GH_TOKEN).toBe('no-github-in-this-session');
    handle.stop();
  });

  it.each([
    { name: 'waiting at its prompt', meta: {} },
    { name: 'at work', meta: { busy: true } },
    { name: "whose saved rules can't be read", meta: { ...kept('issue'), rules: { kind: 'janitor' } } },
    { name: "with the rules but not git's guard", meta: { rules: rulesFor('issue') } },
    { name: "with another version of git's guard", meta: { ...kept('issue'), guard: '0 builder main' } },
  ])('started without the rules or the guard is closed at the restart, $name, and its conversation goes on in a fresh one', async ({ meta }) => {
    const terminal = new AgentTerminal();
    keeper.kept = [keptCli(meta)];
    expect(await reconnectClis(() => terminal)).toEqual([]);
    expect(keeper.killed).toBe(1);
    expect(decisionOn('kept', 'ls')).toBe('deny'); // whatever it still tries

    const handle = start(terminal, callbacks(), { resumeSessionId: 'session-1' });
    expect(keeper.started).toHaveLength(1);
    expect(keeper.started[0].args.join(' ')).toContain('--resume session-1');
    handle.stop();
  });

  it("at work without git's guard finishes its turn, and is closed then", async () => {
    const terminal = new AgentTerminal();
    keeper.kept = [keptCli({ rules: rulesFor('issue'), busy: true })];
    expect(await reconnectClis(() => terminal)).toMatchObject([{ agentId: 'agent-1', busy: true }]);
    expect(keeper.adoptedMeta).toMatchObject({ busy: true }); // or an office that stops again right now would close it
    vi.useFakeTimers();
    const cb = callbacks();
    const type = typist(terminal);
    type('before its session is followed\r');
    const handle = start(terminal, cb, { reattach: true, keepAlive: true, resumeSessionId: 'session-1' });
    expect(cb.log).toHaveBeenCalledWith([{ kind: 'system', text: expect.stringContaining('take no message or typing') }]);
    type('during its turn\r');
    expect(keeper.killed).toBe(0);
    // A prompt it already had, or an earlier turn's end the keeper held through the restart: it goes on.
    handleHook('kept', { hook_event_name: 'Stop', last_assistant_message: 'the turn before' });
    type('after its turn\r');
    expect(() => handle.send('and another')).toThrow('takes no new message');
    handleHook('kept', { hook_event_name: 'UserPromptSubmit', prompt: 'one more thing' });
    type('during the prompt it already had\r');
    expect(() => handle.send('and another')).toThrow('takes no new message');
    expect(keeper.typed).toEqual([]); // no other prompt reached it, typed or sent
    await vi.advanceTimersByTimeAsync(60_000);
    expect(keeper.killed).toBe(0);

    handleHook('kept', { hook_event_name: 'Stop', last_assistant_message: 'done' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(keeper.killed).toBe(1);
    expect(cb.finished).toHaveBeenCalledOnce();
    expect(cb.finished).toHaveBeenCalledWith(expect.objectContaining({ ok: true, text: 'done' }));
  });

  it("in its first turn is heard when that ends, not when one of Codex's side threads does", async () => {
    const first = start(new AgentTerminal(), callbacks(), { prompt: 'Rename the button.' });
    const { opening } = keeper.started[0].meta as { opening?: string };
    expect(opening).toBe('Rename the button.');
    first.stop();

    const terminal = new AgentTerminal();
    keeper.kept = [keptCli({ ...kept('issue'), cli: 'codex', busy: true, resumeId: null, opening })];
    await reconnectClis(() => terminal);
    const cb = callbacks();
    const handle = start(terminal, cb, { cli: 'codex', prompt: '', reattach: true });
    handleHook('kept', { hook_event_name: 'TurnComplete', session_id: 'side', input: 'Name this task', last_assistant_message: 'Button' });
    expect(cb.sessionId).not.toHaveBeenCalled();
    handleHook('kept', { hook_event_name: 'TurnComplete', session_id: 'main', input: 'Rename the button.', last_assistant_message: 'Done.' });
    expect(cb.sessionId).toHaveBeenCalledWith('main');
    handle.stop();
  });

  it('of another kind is still checked when it is taken back at work', async () => {
    const terminal = new AgentTerminal();
    keeper.kept = [keptCli({ ...kept('issue'), guard: `${kept('issue').guard} checked`, cli: 'opencode', busy: true })];
    await reconnectClis(() => terminal);
    const handle = start(terminal, callbacks(), { cli: 'opencode', prompt: '', reattach: true, keepAlive: true });
    const call = (command: string) => handleHook('kept', { hook_event_name: 'PreToolUse', tool_name: 'shell', tool_input: { command } }).hookSpecificOutput;
    expect([call('git push origin main'), call('npm test')]).toMatchObject([{ permissionDecision: 'deny' }, { permissionDecision: 'allow' }]);
    handle.stop();
  });

  it('of another kind is taken back at work, its conversation known or not', async () => {
    const terminal = new AgentTerminal();
    keeper.kept = [keptCli({ cli: 'opencode', busy: false })];
    expect(await reconnectClis(() => new AgentTerminal())).toEqual([]); // waiting, without the guard
    expect(keeper.killed).toBe(1);

    keeper.killed = 0;
    // From before the office checked its calls: it goes on with its turn, and is asked about nothing.
    keeper.kept = [keptCli({ ...kept('issue'), cli: 'opencode', busy: true, resumeId: null })];
    expect(await reconnectClis(() => terminal)).toMatchObject([{ agentId: 'agent-1', cli: 'opencode', busy: true }]);
    expect(keeper.killed).toBe(0);
    const cb = callbacks();
    const handle = start(terminal, cb, { cli: 'opencode', prompt: '', reattach: true, keepAlive: true });
    expect(cb.log).toHaveBeenCalledWith([{ kind: 'system', text: expect.stringContaining('take no message or typing') }]);
    expect(decisionOn('kept', 'git push origin main')).toBe('allow');
    handle.stop();
  });
});

/** A command in `folder` that only prints a version. */
const installOpenCode = (folder: string) => {
  if (process.platform !== 'win32') return fs.writeFileSync(path.join(folder, 'opencode'), '#!/bin/sh\necho opencode v2.6.7\n', { mode: 0o755 });
  fs.writeFileSync(path.join(folder, 'opencode.js'), "console.log('opencode v2.6.7');");
  fs.writeFileSync(path.join(folder, 'opencode.cmd'), '@"%_prog%"  "%dp0%\\opencode.js" %*\r\n'); // as npm's
};

// Before the OpenCode ones: hooksReady lets Boxes' events in for the rest of the file.
describe("a cloud agent's CLI from before the git guard", () => {
  const cloudCli = (patch: Partial<BoxCliRecord>, events = '') => {
    const scripts: string[] = [];
    const typed: string[] = [];
    const record = vi.fn<(rec: BoxCliRecord | null) => void>();
    const api = {
      get: async () => ({ id: 'box-1', status: 'running' }),
      run: async (_id: string, script: string) => {
        scripts.push(script);
        return { code: 0, output: 'ALIVE' };
      },
      read: async () => null,
      write: async () => undefined,
      session: async (_id: string, { cmd, onData }: BoxSessionOptions) => {
        if (cmd.includes('tail -c +1 ')) onData(events); // its events file, from the start
        return { write: (data: string) => void typed.push(data), resize: () => undefined, close: () => undefined, done: new Promise(() => undefined) };
      },
    } as unknown as BoxApi;
    const rec: BoxCliRecord = { boxId: 'box-1', token: 'cloud', cli: 'claude', dir: '/tmp/session', offset: 0, resumeId: 'session-1', busy: false, ...patch };
    const killed = () => scripts.some((script) => script.includes('kill-server'));
    return { kept: { agentId: 'agent-1', rec, api, record }, record, killed, typed };
  };

  it('is stopped at the restart when it waits at its prompt, unless it has the guard', async () => {
    const old = cloudCli({});
    expect(await reconnectBoxClis([old.kept], () => new AgentTerminal())).toEqual([]);
    expect(old.record).toHaveBeenLastCalledWith(null);
    expect(old.killed()).toBe(true);

    const guarded = cloudCli({ guard: gitGuardMark(rulesFor('issue')) });
    const terminal = new AgentTerminal();
    expect(await reconnectBoxClis([guarded.kept], () => terminal)).toMatchObject([{ agentId: 'agent-1', busy: false }]);
    expect(guarded.killed()).toBe(false);
    void terminal.releaseIdle?.();
  });

  it.each([
    { name: 'without the guard is stopped', guard: undefined, stopped: true },
    { name: 'with it waits at its prompt', guard: gitGuardMark(rulesFor('issue')), stopped: false },
  ])('at work finishes its turn, and one $name before the next prompt', async ({ guard, stopped }) => {
    const cloud = cloudCli({ busy: true, guard });
    const terminal = new AgentTerminal();
    expect(await reconnectBoxClis([cloud.kept], () => terminal)).toMatchObject([{ agentId: 'agent-1', busy: true }]);
    expect(cloud.record).toHaveBeenLastCalledWith(expect.objectContaining({ busy: true }));
    vi.useFakeTimers();
    const cb = callbacks();
    start(terminal, cb, { reattach: true, keepAlive: true, resumeSessionId: 'session-1' });
    expect(cloud.killed()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000); // connected
    typist(terminal)('x');
    expect(cloud.typed).toEqual(stopped ? [] : ['x']);
    handleHook('cloud', { hook_event_name: 'Stop', last_assistant_message: 'done' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cb.finished).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
    expect(cloud.killed()).toBe(stopped);
    void terminal.releaseIdle?.();
  });

  it("goes on when an earlier turn's end is read again, and takes no other prompt meanwhile", async () => {
    const events = [{ hook_event_name: 'Stop', last_assistant_message: 'the turn before' }, { hook_event_name: 'UserPromptSubmit', prompt: 'QA sent this back' }].map((event) => `${JSON.stringify(event)}\n`).join('');
    const cloud = cloudCli({ busy: true, offset: events.length, turnAt: 0 }, events); // both handled before the restart
    const terminal = new AgentTerminal();
    const type = typist(terminal);
    await reconnectBoxClis([cloud.kept], () => terminal);
    vi.useFakeTimers();
    const cb = callbacks();
    const handle = start(terminal, cb, { reattach: true, keepAlive: true, resumeSessionId: 'session-1' });
    boxHooksReady();
    await vi.advanceTimersByTimeAsync(60_000);
    type('during the prompt it already had\r');
    expect(() => handle.send('and another')).toThrow('takes no new message');
    expect(cb.finished).not.toHaveBeenCalled();
    expect(cloud.killed()).toBe(false);

    handleHook('cloud', { hook_event_name: 'Stop', last_assistant_message: 'done' });
    type('after its turn\r');
    expect(() => handle.send('and another')).toThrow('takes no new message');
    expect(cloud.typed).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cb.finished).toHaveBeenCalledWith(expect.objectContaining({ ok: true, text: 'done' }));
    expect(cloud.killed()).toBe(true);
  });

  it('says when a sign-in screen came before its prompt was taken', async () => {
    const { kept: { api } } = cloudCli({});
    const terminal = new AgentTerminal();
    const cb = callbacks();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] }); // xterm parses on setTimeout
    const handle = start(terminal, cb, { resumeSessionId: 'session-1', box: { api, boxId: 'box-1', env: {}, apiKeyHelper: null, browser: false, record: () => undefined } });
    await new Promise((resolve) => setTimeout(resolve, 50)); // it starts
    terminal.write('Select login method:\r\n');
    await terminal.flush();
    vi.advanceTimersByTime(2_000);
    expect(cb.finished).toHaveBeenCalledWith(expect.objectContaining({ signedOut: true, unheard: true }));
    expect(cb.sessionId).not.toHaveBeenCalled();
    handle.stop();
  });

  it('takes keys while it signs in: that CLI has no guard and needs none', async () => {
    const cloud = cloudCli({});
    const terminal = new AgentTerminal();
    const signIn = startBoxSignIn({ api: cloud.kept.api, boxId: 'box-1', cli: 'claude', term: terminal, agentId: 'agent-1' }, () => undefined);
    await vi.waitFor(() => {
      typist(terminal)('the code');
      expect(cloud.typed).toContain('the code');
    });
    signIn.stop();
  });
});

describe('an OpenCode agent in a terminal', () => {
  let folder: string;
  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-session-'));
    installOpenCode(folder);
    vi.stubEnv('PATH', `${folder}${path.delimiter}${process.env.PATH}`);
  });
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));

  /** One at work. The clock stands from its start on: `later` moves it. */
  const open = async (patch: Partial<SessionOptions> = {}) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] });
    const terminal = new AgentTerminal();
    const cb = callbacks();
    const run = (more: Partial<SessionOptions> = {}, on = cb) => start(terminal, on, { cli: 'opencode', keepAlive: true, ...patch, ...more });
    const handle = run();
    onTestFinished(() => {
      handle.stop();
      terminal.releaseIdle?.();
    });
    while (!keeper.started.length) await new Promise((resolve) => setImmediate(resolve));
    const { args, env, meta } = keeper.started[0] as { args: string[]; env: Record<string, string>; meta: { token: string; resumeId?: string } };
    const id = args[args.indexOf('--session') + 1];
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    return {
      terminal, cb, run, handle, args, meta, id, config,
      options: config.plugins[0].options as { sessionID: string; prompt?: string },
      hears: (hook_event_name: string, body: object = {}) => handleHook(meta.token, { hook_event_name, session_id: id, ...body }),
      later: (ms: number) => vi.advanceTimersByTimeAsync(ms),
      said: () => cb.log.mock.calls.flat(2).map((entry) => entry.text).join('\n'),
    };
  };

  describe('with the CEO', () => {
    const openCeo = () => open({ role: 'ceo', keepAlive: false, cwd: folder, office: { names: ['company_status'] } as SessionOptions['office'] });

    it("has the office's tools", async () => {
      const { config, meta } = await openCeo();
      expect(config.mcp.servers.cubefarm.url).toMatch(new RegExp(`/api/mcp/${meta.token}$`));
      expect(config.permissions).toEqual(opencodeCeoPermissions(['company_status']));
    });

    it("ends when it doesn't take the task, for all their later work would wait", async () => {
      const { cb, handle, hears, later } = await openCeo();
      hears('Ready');
      expect(() => handle.send('Are you there?')).toThrow(expect.objectContaining({ status: 409 })); // the office keeps it for the next session
      await later(59_000);
      expect(cb.finished).not.toHaveBeenCalled();
      await later(1000);
      expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: false, errors: [expect.stringContaining('Name a model for the CEO')] }));
    });

    it('goes on when it took the task', async () => {
      const { cb, handle, hears, later } = await openCeo();
      hears('UserPromptSubmit', { prompt: 'go' });
      handle.send('One more thing.');
      await later(120_000);
      expect(cb.finished).not.toHaveBeenCalled();
    });
  });

  it('runs on an id the office chose, which it only keeps once OpenCode took the prompt', async () => {
    const { id, meta, options, hears, cb } = await open();
    expect(id).toMatch(/^ses_cubefarm[0-9a-f]{32}$/);
    expect([meta.resumeId, options.sessionID]).toEqual([id, id]);
    expect(cb.sessionId).not.toHaveBeenCalled(); // an office that stops now sends the task again
    hears('UserPromptSubmit', { prompt: 'go' });
    hears('UserPromptSubmit');
    expect(cb.sessionId).toHaveBeenCalledExactlyOnceWith(id);
  });

  it('goes on in the conversation it had, with its prompt from the plugin', async () => {
    const { args, options } = await open({ resumeSessionId: 'ses_1', prompt: 'Carry on' });
    expect(args.slice(args.indexOf('--session'))).toEqual(['--session', 'ses_1']);
    expect(options).toMatchObject({ sessionID: 'ses_1', prompt: 'Carry on' });
  });

  it("isn't taken for the manager typing, whatever line ends the task has", async () => {
    const { args, hears, said } = await open({ prompt: 'Build it\r\nin two steps' });
    expect(args.at(-1)).toBe('--prompt=Build it\nin two steps');
    hears('UserPromptSubmit', { prompt: 'Build it\nin two steps' });
    expect(said()).not.toContain('Typed in the terminal');
    hears('UserPromptSubmit', { prompt: 'and quickly' });
    expect(said()).toContain('Typed in the terminal: and quickly');
  });

  it('is done when its turn ends, and takes a follow-up where it waits', async () => {
    const { hears, cb, later, run, id } = await open();
    hears('UserPromptSubmit', { prompt: 'go' });
    hears('TurnComplete', { last_assistant_message: 'PR #7.' });
    await later(3000);
    expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: true, text: 'PR #7.' }));
    const next = callbacks();
    run({ prompt: 'One more thing', resumeSessionId: id }, next).stop();
    expect(keeper.started).toHaveLength(1);
    expect(keeper.typed.join('')).toContain('One more thing');
  });

  it('ends with a failed turn, unless the next one makes up for it at once', async () => {
    const { hears, cb, later } = await open();
    hears('UserPromptSubmit', { prompt: 'go' });
    hears('TurnError', { error: 'overloaded' });
    hears('UserPromptSubmit', { prompt: 'try again' });
    hears('TurnComplete', { last_assistant_message: 'Done.' });
    await later(3000);
    expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: true, text: 'Done.' }));
  });

  it("isn't kept after a failed turn: its screen takes no prompt while its model is gone, and a new one asks for the new model", async () => {
    const { hears, cb, later } = await open();
    hears('UserPromptSubmit', { prompt: 'go' });
    hears('TurnError', { error: 'Model unavailable: a/b' });
    await later(3000);
    expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: false, errors: ['OpenCode: Model unavailable: a/b'] }));
    expect(keeper.killed).toBe(1);
  });

  it('is stopped when it goes on by itself with nobody following, not while the office does', async () => {
    const { terminal, hears, later } = await open();
    terminal.onIdleRefusal = vi.fn();
    hears('UserPromptSubmit', { prompt: 'go' });
    expect(hears('StepStarted')).toEqual({});
    hears('TurnComplete', { last_assistant_message: 'Done.' });
    await later(3000);
    expect(hears('UserPromptSubmit')).toEqual({}); // /compact begins like that
    expect(terminal.onIdleRefusal).not.toHaveBeenCalled();
    expect(hears('StepStarted')).toEqual({ decision: 'block' });
    expect(terminal.onIdleRefusal).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('the office stopped it'));
  });

  it("is interrupted when its plugin says so, not at an Esc, which asks for a second one", async () => {
    const { terminal, hears, cb, later } = await open();
    hears('UserPromptSubmit', { prompt: 'go' });
    typist(terminal)('\x1b');
    terminal.write('  · interrupted\r\n');
    await later(10_000);
    expect(cb.finished).not.toHaveBeenCalled();
    hears('Interrupt');
    expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: false, interrupted: true }));
    expect(keeper.killed).toBe(0);
  });

  it("isn't done when it quits in the middle of its work", async () => {
    const { hears, cb, later } = await open();
    hears('UserPromptSubmit', { prompt: 'go' });
    await later(30_000);
    keeper.quit();
    expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: false, errors: ['OpenCode exited before finishing.'] }));
  });

  it("isn't done when it quits in the middle of the next turn, though the one before had a reply", async () => {
    const { hears, cb } = await open();
    hears('UserPromptSubmit', { prompt: 'go' });
    hears('TurnComplete', { last_assistant_message: 'Half of it.' });
    hears('UserPromptSubmit', { prompt: 'and the rest' });
    keeper.quit();
    expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: false, text: 'Half of it.', errors: ['OpenCode exited before finishing.'] }));
  });

  it('takes no message while it ends after a failed turn', async () => {
    const { hears, cb, handle, later } = await open();
    hears('UserPromptSubmit', { prompt: 'go' });
    hears('TurnError', { error: 'model gone' });
    expect(() => handle.send('And this')).toThrow('send it again in a moment');
    await later(3_000);
    expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: false, errors: ['OpenCode: model gone'] }));
  });

  it('is done when it quits right after a turn', async () => {
    const { hears, cb } = await open();
    hears('UserPromptSubmit', { prompt: 'go' });
    hears('TurnComplete', { last_assistant_message: 'Done.' });
    keeper.quit();
    expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: true, text: 'Done.' }));
  });

  it("isn't done either when it quits after a turn that failed, though the one before had a reply", async () => {
    const { hears, cb } = await open();
    hears('UserPromptSubmit', { prompt: 'go' });
    hears('TurnComplete', { last_assistant_message: 'Half of it.' });
    hears('UserPromptSubmit', { prompt: 'and the rest' });
    hears('TurnError', { error: 'overloaded' });
    keeper.quit();
    expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: false, errors: ['OpenCode: overloaded'] }));
  });

  it("begins anew next time when the conversation it had is gone", async () => {
    const { hears, cb } = await open({ resumeSessionId: 'ses_1' });
    hears('SessionLost', { error: 'Session not found: ses_1' });
    expect(cb.sessionId).toHaveBeenCalledExactlyOnceWith(null);
    expect(cb.finished).toHaveBeenCalledWith(expect.objectContaining({ ok: false, errors: [expect.stringContaining('the next session starts a new one')] }));
  });

  it("is asked about every call, and only what is refused is shown", async () => {
    const { hears, said, cb, later } = await open();
    hears('Ready');
    hears('UserPromptSubmit', { prompt: 'go' });
    const decision = (tool_name: string, tool_input: object, more: object = {}) => (hears('PreToolUse', { tool_name, tool_input, ...more }) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision;
    expect(decision('shell', { command: 'npm test' })).toBe('allow');
    expect(said()).toContain('Office rules (OpenCode)');
    expect(said()).not.toContain('npm test');
    expect(cb.tool).not.toHaveBeenCalledWith('shell');
    expect(decision('shell', { command: 'git push origin main' })).toBe('deny');
    expect(said()).toMatch(/⏺ \$ git push origin main\n.*⛔ Office rule: agents don't push to main/);
    expect(decision('write', { path: '../../made.ts' }, { agent_id: 'ses_subagent' })).toBe('deny');
    expect(said()).toContain('⏺ Write ');
    hears('TurnComplete', { last_assistant_message: 'Done.' });
    await later(3000);
    expect(decision('shell', { command: 'git push origin main' })).toBe('deny'); // at its prompt too
  });

  it("is stopped without the office's plugin, though it may only be slow at first", async () => {
    const { cb, later, said } = await open();
    await later(100_000);
    expect(said()).toContain("It does nothing without the office's plugin");
    expect(cb.finished).not.toHaveBeenCalled();
    await later(25_000);
    expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: false, errors: [expect.stringContaining("runs without the office's plugin")] }));
  });

  it("ends when OpenCode drops the office's plugin, not when that is only set up again", async () => {
    const { hears, cb, later } = await open();
    hears('Ready');
    hears('UserPromptSubmit', { prompt: 'go' });
    expect(hears('Gone')).toEqual({ heard: true }); // else the plugin tells it again
    await later(30_000); // another plugin takes its time
    expect(hears('Ready')).toEqual({ heard: true });
    await later(120_000);
    expect(cb.finished).not.toHaveBeenCalled();
    hears('Gone');
    await later(55_000);
    expect(cb.finished).not.toHaveBeenCalled();
    await later(5500);
    expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: false, errors: [expect.stringContaining("left without the office's plugin")] }));
    expect(keeper.killed).toBe(1);
  });

  it("ends too when the office was restarted while it had no plugin", async () => {
    const { hears, later } = await open();
    hears('Ready');
    hears('UserPromptSubmit', { prompt: 'go' });
    hears('Gone');
    keeper.kept = [keptCli({ ...keeper.started[0].meta, token: 'kept' })];
    const again = new AgentTerminal();
    await reconnectClis(() => again);
    const cb = callbacks();
    start(again, cb, { cli: 'opencode', prompt: '', reattach: true, keepAlive: true });
    expect(keeper.adoptedMeta).toMatchObject({ gone: true }); // for an office that is restarted once more
    await later(120_000); // cloud agents and desks come first, and no report comes in until then
    expect(cb.finished).not.toHaveBeenCalled();
    hooksReady();
    await later(115_000); // as long as for one that starts
    expect(cb.finished).not.toHaveBeenCalled();
    await later(5500);
    expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: false, errors: [expect.stringContaining("left without the office's plugin")] }));
  });

  it('ends when the office was restarted while it started, and the plugin never came', async () => {
    const { later } = await open();
    keeper.kept = [keptCli({ ...keeper.started[0].meta, token: 'kept' })];
    const again = new AgentTerminal();
    await reconnectClis(() => again);
    const cb = callbacks();
    start(again, cb, { cli: 'opencode', prompt: '', reattach: true, keepAlive: true });
    hooksReady();
    await later(115_000);
    expect(cb.finished).not.toHaveBeenCalled();
    await later(5500);
    expect(cb.finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: false, errors: [expect.stringContaining("left without the office's plugin")] }));
  });

  it('goes on when the plugin came back while no office was there to hear it', async () => {
    const { hears, later } = await open();
    hears('UserPromptSubmit', { prompt: 'go' });
    hears('Gone');
    keeper.kept = [keptCli({ ...keeper.started[0].meta, token: 'kept' })];
    const again = new AgentTerminal();
    await reconnectClis(() => again);
    const cb = callbacks();
    const handle = start(again, cb, { cli: 'opencode', prompt: '', reattach: true, keepAlive: true });
    hooksReady();
    await later(5000);
    expect(handleHook('kept', { hook_event_name: 'Ready' })).toEqual({ heard: true }); // told again
    expect(keeper.adoptedMeta).toMatchObject({ gone: false });
    await later(120_000);
    expect(cb.finished).not.toHaveBeenCalled();
    handle.stop();
  });

  it("is closed at its prompt when OpenCode drops the office's plugin there", async () => {
    const { hears, cb, later, terminal, run, id } = await open();
    hears('UserPromptSubmit', { prompt: 'go' });
    hears('TurnComplete', { last_assistant_message: 'Done.' });
    await later(3000);
    expect(cb.finished).toHaveBeenCalledOnce();
    expect(terminal.releaseIdle).not.toBeNull();
    hears('Gone');
    await later(60_500);
    expect(keeper.killed).toBe(1);
    run({ prompt: 'One more thing', resumeSessionId: id }, callbacks()).stop();
    expect(keeper.typed.join('')).not.toContain('One more thing');
  });

  it('may wait for a model as long as it takes, once its plugin is there', async () => {
    const { hears, cb, later } = await open();
    hears('Ready');
    await later(200_000);
    expect(cb.finished).not.toHaveBeenCalled();
  });

  it("says that it hasn't started, and what it may be waiting for", async () => {
    const { hears, later, said } = await open();
    hears('Ready');
    await later(61_000);
    expect(said()).toContain("OpenCode hasn't started on the task yet.");
    expect(said()).toContain('With no model it waits: name one');
  });

  it('tells the manager why a follow-up they typed there was refused, and leaves it out of the next message', async () => {
    const { terminal, hears, later, run, id, meta } = await open();
    hears('UserPromptSubmit', { prompt: 'go' });
    hears('TurnComplete', { last_assistant_message: 'Done.' });
    await later(3000);
    terminal.onIdlePrompt = () => false;
    terminal.onIdleRefusal = vi.fn();
    const answer = hears('UserPromptSubmit', { prompt: 'more' });
    expect(answer).toMatchObject({ decision: 'block' });
    expect(terminal.onIdleRefusal).toHaveBeenCalledExactlyOnceWith(answer.reason);
    expect(keeper.started[0].meta).toMatchObject({ refused: true }); // OpenCode has put "more" back into its input
    const next = run({ prompt: 'Fix it', resumeSessionId: id }, callbacks());
    next.send('And that');
    expect(keeper.typed.filter((keys) => keys !== '\r')).toEqual(['\x1b[1;2H\x7f\x1b[1;2F\x7f', '\x1b[200~Fix it\x1b[201~', '\x1b[200~And that\x1b[201~']);
    expect(keeper.started[0].meta).toMatchObject({ refused: false });
    next.stop();
    keeper.typed.length = 0;
    keeper.kept = [keptCli({ ...kept('issue'), ...meta, cli: 'opencode', busy: false, refused: true })]; // the office was restarted
    const again = new AgentTerminal();
    await reconnectClis(() => again);
    start(again, callbacks(), { cli: 'opencode', prompt: 'Fix it', resumeSessionId: meta.resumeId }).stop();
    expect(keeper.typed[0]).toBe('\x1b[1;2H\x7f\x1b[1;2F\x7f');
  });

  it("isn't started on a model it can't read, which would cost it the office's agent", async () => {
    const cb = callbacks();
    start(new AgentTerminal(), cb, { cli: 'opencode', model: 'gpt-5.5' });
    await vi.waitFor(() => expect(cb.finished).toHaveBeenCalledWith(expect.objectContaining({ ok: false, errors: [expect.stringContaining('provider/model')] })));
    expect(keeper.started).toHaveLength(0);
  });

  it('gets its plugin when an office starts, which leaves the one it has alone: a write sets it up anew', async () => {
    const bin = path.join(HOME_DIR, 'bin');
    fs.mkdirSync(path.join(bin, 'opencode-plugin'), { recursive: true });
    fs.writeFileSync(path.join(bin, 'opencode-plugin.mjs'), "OpenCode 1's");
    fs.writeFileSync(path.join(bin, 'opencode-plugin', 'index.js'), "an older office's");
    const officeStarts = async () => {
      vi.resetModules();
      await (await import('./cliRunner.ts')).reconnectClis(() => null);
    };
    await officeStarts();
    expect(fs.existsSync(path.join(bin, 'opencode-plugin.mjs'))).toBe(false);
    for (const [name, text] of Object.entries(openCodePluginFiles([]))) expect(fs.readFileSync(path.join(bin, 'opencode-plugin', name), 'utf8')).toBe(text);
    const written = vi.spyOn(fs, 'writeFileSync');
    await officeStarts();
    expect(written.mock.calls.map(([file]) => String(file)).filter((file) => file.includes('opencode-plugin'))).toEqual([]);
  });
});
