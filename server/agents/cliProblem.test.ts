import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentCli, CliView } from '#shared/types.ts';
import type { SessionCallbacks, SessionResult } from './agentRunner.ts';
import type { BoxApi } from '#cloud/box.ts';
import { detachBoxClis, startBoxSignIn } from './cliRunner.ts';
import { startCliSession } from './cliSession.ts';
import { checkOpenCodeVersion, cliProblem, commandFor, detectClis, openCodeVersionProblem } from './clis.ts';
import { HOME_DIR, STATE_FILE } from '#core/config.ts';
import { createDemoBackend } from '#backend/demo.ts';
import { Swarm } from '#office/swarm.ts';
import { AgentTerminal } from '#terminal/terminal.ts';

// The office runs OpenCode 2 only (D-001): an older one is refused where a coding agent is picked and before it starts.

const NEW_PACKAGE = 'npm install -g @opencode/cli';

describe('openCodeVersionProblem', () => {
  it.each(['opencode v2.4.4', '2.4.4', 'opencode v2.6.7', 'opencode v3.0.0', 'opencode v2.4.4-beta.1', 'demo', 'opencode v2.5.1 (demo)'])('runs %s', (line) => {
    expect(openCodeVersionProblem(line)).toBeNull();
  });

  it.each(['opencode v1.19.6', '1.19.6'])('says %s is another package than OpenCode 2', (line) => {
    expect(openCodeVersionProblem(line)).toBe(`OpenCode 1.19.6 is too old: cubefarm needs OpenCode 2, 2.4.4 or later. Run npm uninstall -g opencode-ai, then ${NEW_PACKAGE}.`);
  });

  it('asks for an update of an early OpenCode 2', () => {
    expect(openCodeVersionProblem('opencode v2.3.0')).toBe(`OpenCode 2.3.0 is too old: cubefarm needs OpenCode 2, 2.4.4 or later. Run ${NEW_PACKAGE}@latest.`);
  });

  it.each(['garbage', null])('starts none whose version is %s', (line) => {
    expect(openCodeVersionProblem(line)).toMatch(/^Could not read OpenCode's version.*`opencode --version`.*npm install -g @opencode\/cli/);
  });
});

describe('checkOpenCodeVersion', () => {
  const command = { file: 'node', args: ['opencode.js'] };

  it('reads the first line of --version', async () => {
    const exec = vi.fn(async () => 'opencode v2.6.7\r\nnode v1.0.0\r\n');
    expect(await checkOpenCodeVersion(command, exec)).toBeNull();
    expect(exec).toHaveBeenCalledWith('node', ['opencode.js', '--version'], { cwd: undefined, timeoutMs: 20_000 });
    expect(await checkOpenCodeVersion(command, async () => '1.19.6\n')).toContain('OpenCode 1.19.6 is too old');
  });

  it("runs a batch file through cmd.exe, from the file's own folder", async () => {
    const exec = vi.fn(async () => 'opencode v2.6.7');
    expect(await checkOpenCodeVersion({ file: 'C:\\Users\\Ann (work)\\pnpm\\opencode.CMD', args: [] }, exec)).toBeNull();
    expect(exec).toHaveBeenCalledWith('cmd.exe', ['/d', '/c', '.\\opencode.CMD', '--version'], { cwd: 'C:\\Users\\Ann (work)\\pnpm', timeoutMs: 20_000 });
  });

  it('runs one in a network folder by its whole path', async () => {
    const exec = vi.fn(async () => 'opencode v2.6.7');
    const file = '\\\\server\\tools\\opencode.cmd';
    expect(await checkOpenCodeVersion({ file, args: [] }, exec)).toBeNull();
    expect(exec).toHaveBeenCalledWith('cmd.exe', ['/d', '/c', file, '--version'], { cwd: undefined, timeoutMs: 20_000 });
  });

  it('gives up on one that never answers', async () => {
    vi.useFakeTimers();
    try {
      const problem = checkOpenCodeVersion(command, () => new Promise(() => undefined));
      await vi.advanceTimersByTimeAsync(21_000);
      expect(await problem).toContain('Could not read');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses one that does not run', async () => {
    expect(await checkOpenCodeVersion(command, async () => Promise.reject(new Error('not a valid Win32 application')))).toContain('Could not read');
  });
});

const view = (id: AgentCli, more: Partial<CliView> = {}): CliView => ({ id, label: id, installed: true, version: '1.0.0', integrated: false, ...more });

describe('cliProblem', () => {
  it('names what keeps a coding agent from running here', () => {
    const clis = [view('claude'), view('codex', { installed: false }), view('opencode', { problem: 'too old' })];
    expect(cliProblem(clis, 'claude')).toBeNull();
    expect(cliProblem(clis, 'codex')).toBe("Codex isn't installed on this computer.");
    expect(cliProblem(clis, 'opencode')).toBe('too old');
  });

  it('leaves it to the session while the office has not looked yet', () => {
    expect(cliProblem([], 'opencode')).toBeNull();
  });

  it('has none in the demo', async () => {
    const clis = await createDemoBackend().detectClis();
    expect(clis.map(({ id }) => cliProblem(clis, id))).toEqual([null, null, null]);
  });
});

describe('an opencode on this computer', { timeout: 30_000 }, () => {
  let folder: string;

  /** A command that only prints a version, in a form npm's shims don't have. */
  const install = (version: string, name = 'opencode') =>
    process.platform === 'win32'
      ? fs.writeFileSync(path.join(folder, `${name}.cmd`), `@echo ${name} v${version}
`)
      : fs.writeFileSync(path.join(folder, name), `#!/bin/sh
echo ${name} v${version}
`, { mode: 0o755 });

  it('is looked at with the codex, which can be too old too', async () => {
    install('0.128.0', 'codex');
    expect((await detectClis()).find(({ id }) => id === 'codex')).toMatchObject({ version: 'codex v0.128.0', problem: expect.stringContaining('Codex 0.128.0 is too old') });
    install('0.166.0', 'codex');
    expect((await detectClis()).find(({ id }) => id === 'codex')?.problem).toBeUndefined();
  });

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cubefarm opencode (1)-'));
    vi.stubEnv('PATH', `${folder}${path.delimiter}${process.env.PATH}`);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  });

  it('has its version read, whatever starts it', async () => {
    install('2.6.7');
    const command = commandFor('opencode');
    expect(command?.file).toContain(folder);
    expect(command && (await checkOpenCodeVersion(command))).toBeNull();
  });

  const sessions = path.join(HOME_DIR, 'sessions');
  const start = (finished: (result: SessionResult) => void) => {
    const nothing = () => undefined;
    const callbacks: SessionCallbacks = { log: nothing, tool: nothing, sessionId: nothing, browserUrl: nothing, screenshot: nothing, turn: nothing, limited: nothing, usageWarning: nothing, finished };
    return startCliSession(
      { cwd: folder, prompt: 'Build it', systemAppend: '', model: '', effort: 'medium', browserTesting: false, additionalDirectories: [], role: 'agent', terminal: new AgentTerminal(), cli: 'opencode', agentId: 'ada', label: 'Ada' },
      callbacks,
    );
  };

  it('starts no session when it is too old, takes no message meanwhile and leaves no files', async () => {
    install('1.19.6');
    let ended: SessionResult | undefined;
    const session = start((result) => void (ended = result));
    expect(fs.readdirSync(sessions)).toHaveLength(1);
    expect(() => session.send('Hello')).toThrow(expect.objectContaining({ status: 409, message: 'OpenCode is still starting; send it again in a moment.' }));
    await vi.waitFor(() => expect(ended).toBeDefined(), 20_000);
    expect(ended).toMatchObject({ ok: false, errors: [openCodeVersionProblem('1.19.6')], cliRefused: true });
    await vi.waitFor(() => expect(fs.readdirSync(sessions)).toEqual([]));
  });

  // The last one here: an office that is stopping starts nothing any more.
  it('starts no session once the office is stopping', async () => {
    install('2.6.7');
    const finished = vi.fn();
    start(finished);
    detachBoxClis(); // its first step, before it writes its state
    await vi.waitFor(() => expect(fs.readdirSync(sessions)).toEqual([]), 20_000);
    expect(finished).not.toHaveBeenCalled(); // this one ends as soon as it has started

    // Nor a cloud agent's sign-in, whose Box would keep it: its file is written, and that is all.
    const asked: string[] = [];
    const api = new Proxy({} as BoxApi, { get: (_box, name) => async () => void asked.push(String(name)) });
    startBoxSignIn({ api, boxId: 'box-1', cli: 'claude', term: new AgentTerminal(), agentId: 'ada' }, finished);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(asked).toEqual(['write']);
    expect(finished).not.toHaveBeenCalled();
  });
});

describe('an office with OpenCode 1', () => {
  const problem = `${openCodeVersionProblem('opencode v1.19.6')}`;
  const warnings: unknown[] = [];
  let swarm: Swarm;

  let close = async () => {};

  /** Starts an office of its own: the one before stops, and leaves it no state. */
  const open = async (backend: ReturnType<typeof createDemoBackend>, defaultCli: AgentCli) => {
    await close();
    fs.rmSync(STATE_FILE, { force: true });
    swarm = new Swarm(backend);
    swarm.updateSettings({ defaultCli });
    const started = swarm.init();
    await vi.advanceTimersByTimeAsync(5_000);
    await started;
    const office = swarm;
    close = async () => {
      let closed = false;
      void office.shutdown().finally(() => (closed = true));
      for (const deadline = performance.now() + 15_000; !closed && performance.now() < deadline; ) await vi.advanceTimersByTimeAsync(100);
      if (!closed) throw new Error('the office before is still writing its state'); // which the next one would start from
      vi.clearAllTimers();
      // Its clock ran while it stopped, so another write can be under way: it would land after the next one's clean start.
      Object.assign(office, { save: () => undefined });
      await office.writeState();
    };
  };

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation((text) => void warnings.push(text));
    const backend = createDemoBackend({ floors: 1, agents: 2 });
    backend.detectClis = async () => [view('claude'), view('codex'), view('opencode', { version: 'opencode v1.19.6', problem })];
    await open(backend, 'claude');
  });

  afterAll(async () => {
    await close();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** The demo's first floor and one of its agents. */
  const floor = () => {
    const { repos, agents } = swarm.snapshot();
    const agent = agents.find(({ role }) => role !== 'ceo');
    if (!agent) throw new Error('the demo floor has no agent');
    return { repo: repos[0], agent, size: agents.length };
  };

  it('says so when it starts', () => {
    expect(warnings.filter((text) => text === problem)).toHaveLength(1);
  });

  it('hires no one on it', () => {
    const { repo, size } = floor();
    expect(() => swarm.hireAgent(repo.id, { cli: 'opencode', host: 'local', strict: true })).toThrow(expect.objectContaining({ status: 400, message: problem }));
    expect(floor().size).toBe(size);
  });

  it('gives it to no agent', () => {
    const { agent } = floor();
    expect(() => swarm.updateAgent(agent.id, { cli: 'opencode' })).toThrow(expect.objectContaining({ status: 400, message: problem }));
    expect(floor().agent.cli).toBe(agent.cli);
    swarm.updateAgent(agent.id, { cli: 'codex' });
    expect(floor().agent.cli).toBe('codex');
  });

  it("begins a new session where the last one was OpenCode's", () => {
    const office = swarm as unknown as { sessionRuntime(agent: object, resume: string, mode: 'carry-on' | null): { how: { cli: AgentCli; resumeSessionId?: string } }; state: { agents: { id: string }[] }; clis: CliView[] };
    const { sessionRuntime, state, clis } = office;
    const agent = state.agents.find(({ id }) => id === floor().agent.id);
    const resumed = (sessionCli: AgentCli, mode: 'carry-on' | null = 'carry-on') => sessionRuntime.call(swarm, { ...agent, cli: 'claude', sessionCli }, 'ses_1', mode).how;
    expect(resumed('opencode')).toMatchObject({ cli: 'claude', resumeSessionId: undefined });
    expect(resumed('codex')).toMatchObject({ cli: 'codex', resumeSessionId: 'ses_1' }); // it can still go on
    expect(resumed('codex', null)).toMatchObject({ cli: 'claude', resumeSessionId: undefined }); // but a new task begins with their own
    office.clis = []; // right after a restart, when its version isn't read yet
    expect(resumed('opencode')).toMatchObject({ cli: 'claude', resumeSessionId: undefined });
    office.clis = clis;
  });

  it.each([
    { now: 'the session it knows', record: { sessionId: 'ses_1', sessionCli: 'opencode' }, kept: { cli: 'opencode', resumeId: 'ses_1' }, resumes: 'ses_1' },
    { now: 'one that has not told its id yet', record: { sessionId: null, sessionCli: null }, kept: { cli: 'opencode', resumeId: null }, resumes: undefined },
    { now: "one that began where the last was another CLI's", record: { sessionId: 'ses_1', sessionCli: 'opencode' }, kept: { cli: 'codex', resumeId: null }, resumes: undefined },
  ])('follows a CLI that kept running through a restart as what it is: $now', ({ record, kept, resumes }) => {
    const office = swarm as unknown as {
      state: { agents: { id: string }[] };
      agentRt: Map<string, { session: unknown }>;
      backend: { startSession: ReturnType<typeof createDemoBackend>['startSession'] };
      clis: CliView[];
      reattachSession(agent: object, kept: object): void;
    };
    const { clis } = office;
    const agent = office.state.agents.find(({ id }) => id === floor().agent.id) ?? { id: '' };
    const before = { ...agent };
    const start = vi.spyOn(office.backend, 'startSession').mockReturnValue({ send: () => undefined, stop: () => undefined });
    Object.assign(agent, { cli: 'claude', task: 'issue', branch: 'issue-5', ...record });
    office.clis = []; // it isn't read yet when the office goes on with its sessions
    office.reattachSession(agent, { agentId: agent.id, busy: true, ...kept });
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cli: kept.cli, resumeSessionId: resumes, reattach: true }), expect.anything());
    start.mock.calls[0][1].sessionId('ses_2');
    expect(agent).toMatchObject({ sessionId: 'ses_2', sessionCli: kept.cli });
    office.clis = clis;
    Object.assign(agent, { task: null, branch: null, sessionId: null, sessionCli: null }, before);
    const runtime = office.agentRt.get(agent.id);
    if (runtime) runtime.session = null;
    start.mockRestore();
  });

  it('has filed an issue even when who it was for got other work meanwhile', async () => {
    const office = swarm as unknown as { state: { agents: { id: string; status: string }[] }; backend: { createIssue(): Promise<number> }; toast(level: string, text: string): void };
    const { repo, agent: chosen } = floor();
    const agent = office.state.agents.find(({ id }) => id === chosen.id) ?? { id: '', status: '' };
    const { status } = agent;
    const toast = vi.spyOn(office, 'toast');
    const file = vi.spyOn(office.backend, 'createIssue').mockImplementation(async () => {
      agent.status = 'working';
      return 99;
    });
    expect(await swarm.createIssue(repo.id, 'Add a menu', '', chosen.id)).toBe(99);
    expect(toast).toHaveBeenLastCalledWith('error', expect.stringContaining('Issue #99 stays on the board'));
    agent.status = status;
    file.mockRestore();
    toast.mockRestore();
  });

  it('lets an idle agent who can take no work go before one at work', () => {
    const office = swarm as unknown as { state: { repos: { id: string }[]; agents: { id: string; cli: string; status: string }[] }; teamNow(repo: object): { agents: { id: string; free: boolean }[] } };
    const agent = office.state.agents.find(({ id }) => id === floor().agent.id);
    const free = () => office.teamNow(office.state.repos[0]).agents.find(({ id }) => id === agent?.id)?.free;
    const before = { ...agent };
    Object.assign(agent ?? {}, { cli: 'opencode', status: 'idle' });
    expect(free()).toBe(true);
    Object.assign(agent ?? {}, { status: 'working' });
    expect(free()).toBe(false);
    Object.assign(agent ?? {}, before);
  });

  it('moves no agent whose new coding agent it refuses', () => {
    const office = swarm as unknown as { state: { agents: { id: string; host?: string; cli: string }[] }; moveAgent(): void };
    const move = vi.spyOn(office, 'moveAgent').mockImplementation(() => undefined);
    const agent = office.state.agents.find(({ id }) => id === floor().agent.id);
    if (agent) agent.host = 'box';
    expect(() => swarm.updateAgent(floor().agent.id, { host: 'local', cli: 'opencode' })).toThrow(problem);
    if (agent) agent.cli = 'opencode'; // nor one who has it already
    expect(() => swarm.updateAgent(floor().agent.id, { host: 'local' })).toThrow(problem);
    expect(move).not.toHaveBeenCalled();
    swarm.updateAgent(floor().agent.id, { host: 'local', cli: 'claude' });
    expect(move).toHaveBeenCalledExactlyOnceWith(agent, 'local', 'claude'); // weighed with the new one, not the old
    if (agent) agent.host = 'local';
    move.mockRestore();
  });

  it('goes by its latest look at the CLIs', async () => {
    const office = swarm as unknown as { backend: { detectClis(): Promise<CliView[]> }; clis: CliView[]; refusedClis: Map<AgentCli, string>; lookForClis(): Promise<void> };
    const { clis } = office;
    office.refusedClis.set('codex', problem);
    const answers: ((clis: CliView[]) => void)[] = [];
    const detect = vi.spyOn(office.backend, 'detectClis').mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const looks = [office.lookForClis(), office.lookForClis()];
    answers[1]([view('codex')]);
    answers[0]([view('claude')]); // begun before it, and only now done
    await Promise.all(looks);
    expect(office.clis).toEqual([view('codex')]);
    expect(office.refusedClis.size).toBe(0); // it runs again
    detect.mockRestore();
    office.clis = clis;
  });

  it('puts work back without a strike when OpenCode 1 replaced the one it found', { timeout: 40_000 }, async () => {
    const backend = createDemoBackend({ floors: 1, agents: 2 });
    let replaced = false;
    // The second look takes a while: until it's in, the refusal counts.
    backend.detectClis = async () => {
      if (replaced) await new Promise((resolve) => setTimeout(resolve, 60_000));
      return [view('claude'), view('codex'), view('opencode', replaced ? { problem } : {})];
    };
    const { startSession } = backend;
    const refused = vi.fn();
    backend.startSession = (opts, callbacks) => {
      if (opts.role === 'ceo') return startSession(opts, callbacks);
      replaced = true;
      refused(opts.agentId);
      setTimeout(() => callbacks.finished({ ok: false, text: '', costUsd: 0, turns: 0, errors: [problem], cliRefused: true }), 100);
      return { send: () => undefined, stop: () => undefined };
    };
    await open(backend, 'opencode');
    const deadline = performance.now() + 25_000;
    const listed = () => swarm.snapshot().clis.find(({ id }) => id === 'opencode')?.problem;
    while (!listed() && performance.now() < deadline) await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(listed()).toBe(problem);
    expect(refused.mock.calls.length).toBeLessThanOrEqual(2); // once each at most
    const { issueFailures } = swarm as unknown as { issueFailures: Map<string, number> };
    expect(issueFailures.size).toBe(0);
    const { agents, messages } = swarm.snapshot();
    for (const { status, task } of agents.filter(({ role }) => role !== 'ceo')) expect({ status, task }).toEqual({ status: 'idle', task: null });
    expect(messages.filter(({ text }) => text.includes("can't take work"))).toHaveLength(1);

    // A message the manager sends is no assignment: whoever can't start on it keeps what they have.
    const { state } = swarm as unknown as { state: { agents: object[] } };
    const theirs = { task: 'issue', issueNumber: 5, branch: 'issue-5', sessionId: 'ses_1' };
    const builder = agents.find(({ role }) => role !== 'ceo');
    Object.assign(state.agents.find((agent) => 'id' in agent && agent.id === builder?.id) ?? {}, theirs, { status: 'done', sessionCli: 'opencode' });
    const before = refused.mock.calls.length;
    await swarm.message(builder?.id ?? '', 'Rename it too');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refused).toHaveBeenCalledTimes(before + 1);
    expect(state.agents).toContainEqual(expect.objectContaining({ ...theirs, status: 'error', lastError: problem }));

    // The office's own message goes on with assigned work, which somebody else can do.
    await swarm.message(builder?.id ?? '', 'Please go on', 'office');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refused).toHaveBeenCalledTimes(before + 2);
    expect(state.agents).toContainEqual(expect.objectContaining({ id: builder?.id, status: 'idle', task: null, issueNumber: null }));
    expect(issueFailures.size).toBe(0);
  });

  it('gives no work to those on it, and says so once', { timeout: 40_000 }, async () => {
    const backend = createDemoBackend({ floors: 1, agents: 3 });
    // Looking takes a while: until then they wait too.
    backend.detectClis = () => new Promise((resolve) => setTimeout(() => resolve([view('claude'), view('codex'), view('opencode', { problem })]), 20_000));
    const start = vi.spyOn(backend, 'startSession');
    const startedOn = () => new Set(start.mock.calls.flatMap(([{ role, cli }]) => (role === 'ceo' ? [] : [cli])));
    await open(backend, 'opencode');
    const team = swarm.snapshot().agents.filter(({ role }) => role !== 'ceo').sort((one, other) => one.desk - other.desk);
    const last = team[team.length - 1]; // work goes to the first free desk
    swarm.updateAgent(last.id, { cli: 'claude' });

    // The office's own file work takes real time, however fast its clock runs.
    const deadline = performance.now() + 25_000;
    while (!startedOn().has('claude') && performance.now() < deadline) await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(30_000); // and once it has looked
    expect(startedOn()).toEqual(new Set(['claude']));
    const told = swarm.snapshot().messages.filter(({ text }) => text.includes("can't take work"));
    expect(told).toHaveLength(1);
    expect(told[0].text).toContain(problem);
    for (const { id, name } of team) expect(told[0].text.includes(name)).toBe(id !== last.id);

    // Nor by hand, where the default isn't named.
    const [held] = team;
    const { repos } = swarm.snapshot();
    const refusal = (status: number, message: string) => expect.objectContaining({ status, message });
    await expect(swarm.assign(held.id, 5)).rejects.toEqual(refusal(409, `${held.name} can't take work: ${problem}`));
    const file = vi.spyOn(backend, 'createIssue');
    await expect(swarm.createIssue(repos[0].id, 'Add a menu', '', held.id)).rejects.toEqual(refusal(409, `${held.name} can't take work: ${problem}`));
    const ceo = swarm.snapshot().agents.find(({ role }) => role === 'ceo');
    await expect(swarm.createIssue(repos[0].id, 'Add a menu', '', ceo?.id)).rejects.toEqual(refusal(400, `${ceo?.name} doesn't work on ${repos[0].fullName}`));
    expect(file).not.toHaveBeenCalled(); // or trying again would file it twice
    expect(() => swarm.hireAgent(repos[0].id, { strict: true })).toThrow(refusal(400, problem));
    expect(() => swarm.updateAgent(last.id, { cli: '' })).toThrow(refusal(400, problem));
    const { scaleTeam } = swarm as unknown as { scaleTeam(change: { floor: number; size: number; reason: string; cli?: AgentCli }): string };
    expect(() => scaleTeam.call(swarm, { floor: 1, size: 5, reason: 'more work' })).toThrow(`${problem} You can use: claude, codex.`);
    expect(swarm.hireAgent(repos[0].id, {})).toMatchObject({ cli: '' }); // a floor that is being connected gets its team

    // One a session was just refused on counts the same, though the last look found nothing wrong.
    const { refusedClis } = swarm as unknown as { refusedClis: Map<AgentCli, string> };
    refusedClis.set('codex', problem);
    expect(() => swarm.hireAgent(repos[0].id, { cli: 'codex', strict: true })).toThrow(refusal(400, problem));
    expect(() => swarm.updateAgent(last.id, { cli: 'codex' })).toThrow(refusal(400, problem));
    expect(() => scaleTeam.call(swarm, { floor: 1, size: 5, reason: 'more work', cli: 'codex' })).toThrow(`${problem} You can use: claude.`);
    refusedClis.clear();

    swarm.updateSettings({ defaultCli: 'claude' });
    expect(swarm.hireAgent(repos[0].id, { strict: true })).toMatchObject({ cli: '' });
    swarm.updateSettings({ defaultCli: 'opencode' });
    const times = () => swarm.snapshot().messages.filter(({ text }) => text.includes("can't take work")).length;
    expect(times()).toBe(2); // told again
    swarm.updateSettings({ runtime: 'sdk' }); // which starts everyone
    expect(times()).toBe(2);
    swarm.updateSettings({ runtime: 'terminal' });
    expect(times()).toBe(3);
  });

  it('tells the CEO which ones to use instead', () => {
    const { scaleTeam } = swarm as unknown as { scaleTeam(change: { floor: number; size: number; reason: string; cli: string }): string };
    const { repo, size } = floor();
    expect(() => scaleTeam.call(swarm, { floor: repo.floor, size: 3, reason: 'more work', cli: 'opencode' })).toThrow(`${problem} You can use: claude, codex.`);
    expect(floor().size).toBe(size);
  });
});
