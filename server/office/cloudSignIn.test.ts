import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { createDemoBackend } from '#backend/demo.ts';
import { Swarm } from './swarm.ts';

// A cloud agent's coding agent signs in with its own login in their Box (docs/cloud.md). In a demo office the fake
// Upstash account's new Boxes are signed out, the fake sign-in in the agent's terminal signs them in, and
// expireSignIns() signs every Box out again, as a login Anthropic or OpenAI turned away would.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  for (const m of ['log', 'warn', 'info'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function office() {
  const swarm = new Swarm(createDemoBackend());
  const connecting = swarm.connectRepo('demo-co/pixel-todo');
  await vi.advanceTimersByTimeAsync(2_000);
  const repo = await connecting;
  await swarm.setCloudKey('demo-key');
  const agent = (id: string) => swarm.snapshot().agents.find((a) => a.id === id)!;
  return { swarm, repo, agent };
}

/** Someone watching an agent's terminal (as /ws/term does): what they saw, and keys they type. */
function viewer() {
  const seen: string[] = [];
  const on: Record<string, (raw: unknown) => void> = {};
  const ws = { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (m: string) => seen.push(m), close: () => undefined, on: (ev: string, fn: (raw: unknown) => void) => void (on[ev] = fn) };
  return { ws: ws as unknown as WebSocket, seen, type: (data: string) => on.message?.(JSON.stringify({ t: 'input', data })) };
}

/** Ada in the cloud, signed in with Claude Code and at work on an issue; and what the office asked of its backend since. */
async function atWork(swarm: Swarm, repoId: string) {
  const { backend } = swarm as unknown as { backend: { cloud: { signIn: (options: { cli: string }) => unknown }; startSession: (options: { cli?: string; prompt: string; box?: { env: object } }, callbacks: { sessionId(id: string): void; finished(result: object): void }) => unknown } };
  const startSession = vi.spyOn(backend, 'startSession');
  const ada = swarm.hireAgent(repoId, { name: 'Ada', host: 'box', cli: 'claude', strict: true });
  await vi.advanceTimersByTimeAsync(10_000);
  const terminal = viewer();
  swarm.attachTerminal(ada.id, terminal.ws);
  await vi.advanceTimersByTimeAsync(100);
  terminal.type('code\r');
  await vi.advanceTimersByTimeAsync(5_000);
  swarm.assign(ada.id, swarm.snapshot().repos.find(({ id }) => id === repoId)!.issues[0].number);
  await vi.advanceTimersByTimeAsync(15_000);
  startSession.mock.calls[0][1].sessionId('claude-1'); // the demo's tells none
  const signIn = vi.spyOn(backend.cloud, 'signIn');
  return { ada, terminal, signIn, startSession };
}

describe('signing cloud agents in', () => {
  it('asks to sign a new cloud hire in, keeps work from them meanwhile, and signs them in in their terminal', async () => {
    const { swarm, repo, agent } = await office();
    const ada = swarm.hireAgent(repo.id, { name: 'Ada', host: 'box', strict: true });
    await vi.advanceTimersByTimeAsync(10_000); // their Box is created and set up, then asked
    expect(agent(ada.id).needsSignIn).toBe(true);
    expect(agent(ada.id).terminal).toBe(true);

    // The floor hands out work, but not to someone waiting to be signed in.
    swarm.updateRepo(repo.id, { autoAssign: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(agent(ada.id).status).toBe('idle');
    expect(swarm.snapshot().agents.some((a) => a.repoId === repo.id && a.id !== ada.id && a.status !== 'idle')).toBe(true);

    const v = viewer();
    swarm.attachTerminal(ada.id, v.ws);
    await vi.advanceTimersByTimeAsync(100);
    expect(v.seen.join('')).toContain('Paste code here if prompted');
    v.type('\x1b[200~demo-code\x1b[201~\r');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(agent(ada.id).needsSignIn).toBe(false);
    expect(v.seen.join('')).not.toContain('demo-code'); // never echoed, so never in the terminal's copy
  });

  it("holds a task until they're signed in, and again when their sign-in expires mid-task", async () => {
    const { swarm, repo, agent } = await office();
    const ada = swarm.hireAgent(repo.id, { name: 'Ada', host: 'box', strict: true });
    await vi.advanceTimersByTimeAsync(10_000);
    const issue = swarm.snapshot().repos.find((r) => r.id === repo.id)!.issues[0];
    swarm.assign(ada.id, issue.number);
    await vi.advanceTimersByTimeAsync(10_000); // the desk is set up in their Box, then the session would start
    expect(agent(ada.id)).toMatchObject({ status: 'preparing', needsSignIn: true, issueNumber: issue.number });

    const v = viewer();
    swarm.attachTerminal(ada.id, v.ws);
    await vi.advanceTimersByTimeAsync(100);
    v.type('code\r');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(agent(ada.id)).toMatchObject({ status: 'working', needsSignIn: false, issueNumber: issue.number });

    swarm.expireSignIns();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(agent(ada.id)).toMatchObject({ status: 'preparing', needsSignIn: true, issueNumber: issue.number });

    v.type('code again\r');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(agent(ada.id)).toMatchObject({ status: 'working', needsSignIn: false, issueNumber: issue.number });
  });

  it.each([
    { held: 'conversation is with', goesOn: true, signsIn: 'claude' },
    { held: 'new task is for, which is their pick', goesOn: false, signsIn: 'codex' },
  ])('signs in the coding agent the held $held', async ({ goesOn, signsIn }) => {
    const { swarm, repo, agent } = await office();
    const ada = swarm.hireAgent(repo.id, { name: 'Ada', host: 'box', cli: 'claude', strict: true });
    await vi.advanceTimersByTimeAsync(10_000);
    const { backend } = swarm as unknown as { backend: { cloud: { signIn: (options: { cli: string }) => unknown } } };
    const signIn = vi.spyOn(backend.cloud, 'signIn');
    const internals = swarm as unknown as { state: { agents: { id: string; cli: string }[] }; signedIn(them: unknown): void; holdForSignIn(them: unknown, cli: string, task: () => void, how: { goesOn: boolean }): void };
    const them = internals.state.agents.find(({ id }) => id === ada.id);
    if (!them) throw new Error('no such agent');
    internals.signedIn(them);
    internals.holdForSignIn(them, 'claude', () => undefined, { goesOn });
    swarm.updateAgent(ada.id, { cli: 'codex' }); // at once, or while their Box still wakes for the first
    await vi.advanceTimersByTimeAsync(1_000);
    expect(signIn.mock.calls.at(-1)?.[0].cli).toBe(signsIn);
    swarm.signIn(ada.id); // 🔑 starts it over
    await vi.advanceTimersByTimeAsync(1_000);
    expect(signIn.mock.calls.at(-1)?.[0].cli).toBe(signsIn);
    expect(agent(ada.id).needsSignIn).toBe(true);
  });

  it('goes back to an interrupted conversation with its own coding agent, whatever is picked meanwhile', async () => {
    const { swarm, repo, agent } = await office();
    const { ada, terminal, signIn, startSession } = await atWork(swarm, repo.id);
    expect(agent(ada.id)).toMatchObject({ status: 'working', needsSignIn: false });
    startSession.mockClear();
    swarm.expireSignIns();
    await vi.advanceTimersByTimeAsync(1_000);
    swarm.updateAgent(ada.id, { cli: 'codex' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(agent(ada.id)).toMatchObject({ status: 'preparing', needsSignIn: true, cli: 'codex', signInCli: 'claude' });
    terminal.type('code again\r');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(signIn.mock.calls.map(([{ cli }]) => cli)).toEqual(['claude']);
    expect(startSession.mock.calls.map(([{ cli, prompt }]) => ({ cli, prompt }))).toEqual([{ cli: 'claude', prompt: expect.stringContaining('signed in again') }]);
    expect(agent(ada.id)).toMatchObject({ status: 'working', needsSignIn: false });
  });

  it("leaves a coding agent at work alone when another is picked, and asks for that one's sign-in at the next task", async () => {
    const { swarm, repo, agent } = await office();
    const { ada, signIn, startSession } = await atWork(swarm, repo.id);
    swarm.updateAgent(ada.id, { cli: 'codex' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(agent(ada.id)).toMatchObject({ status: 'working', needsSignIn: false, cli: 'codex' });
    const them = (swarm as unknown as { state: { agents: { id: string; needsSignIn?: boolean }[] } }).state.agents.find(({ id }) => id === ada.id);
    Object.assign(them ?? {}, { needsSignIn: true });
    swarm.signIn(ada.id); // 🔑, from before they went to work
    await vi.advanceTimersByTimeAsync(5_000);
    Object.assign(them ?? {}, { needsSignIn: false });
    expect(signIn).not.toHaveBeenCalled();
    startSession.mock.calls[0][1].finished({ ok: false, interrupted: true, text: '', costUsd: 0, turns: 1, errors: [] }); // Esc: the office asks nothing more of them
    await vi.advanceTimersByTimeAsync(5_000);
    await swarm.message(ada.id, 'One more thing.');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(agent(ada.id)).toMatchObject({ status: 'preparing', needsSignIn: true });
    expect(signIn.mock.calls.map(([{ cli }]) => cli)).toEqual(['codex']);
  });

  it.each(['before', 'after'])('goes by the pick again once the task that waited is stopped, picked %s', async (order) => {
    const { swarm, repo, agent } = await office();
    const { ada } = await atWork(swarm, repo.id);
    await swarm.setCloudToken('openai', 'sk-demo-key');
    swarm.expireSignIns();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(agent(ada.id)).toMatchObject({ status: 'preparing', needsSignIn: true });
    if (order === 'before') swarm.updateAgent(ada.id, { cli: 'codex' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(agent(ada.id).needsSignIn).toBe(true);
    swarm.stopAgent(ada.id);
    if (order === 'after') swarm.updateAgent(ada.id, { cli: 'codex' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(agent(ada.id)).toMatchObject({ status: 'stopped', needsSignIn: false, signInCli: null });
    await swarm.setCloudToken('openai', '');
  });

  it.each(['their Box is asked for its login', 'their Box gets the linked repositories'])('starts the coding agent picked while %s, with its own key', async (moment) => {
    const { swarm, repo, agent } = await office();
    const { ada, startSession, signIn } = await atWork(swarm, repo.id);
    startSession.mock.calls[0][1].finished({ ok: false, interrupted: true, text: '', costUsd: 0, turns: 1, errors: [] }); // Esc: the office asks nothing more of them
    await vi.advanceTimersByTimeAsync(5_000);
    startSession.mockClear();
    await swarm.setCloudToken('openai', 'sk-demo-key');
    const { boxMachines } = swarm as unknown as { boxMachines: { signedIn(machine: string, cli: string): Promise<boolean>; linkRepos(): Promise<string[]> } };
    const slow = <Answer>(answer: Answer) => async () => {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      return answer;
    };
    if (moment.includes('login')) vi.spyOn(boxMachines, 'signedIn').mockImplementationOnce(slow(false));
    else vi.spyOn(boxMachines, 'linkRepos').mockImplementationOnce(slow([]));
    await swarm.message(ada.id, 'One more thing.');
    await vi.advanceTimersByTimeAsync(1_000);
    swarm.updateAgent(ada.id, { cli: 'codex' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(startSession.mock.calls.map(([{ cli, prompt }]) => ({ cli, prompt }))).toEqual([{ cli: 'codex', prompt: 'One more thing.' }]);
    expect(Object.keys(startSession.mock.calls[0][0].box?.env ?? {}).filter((name) => name.includes('ANTHROPIC'))).toEqual([]);
    expect(signIn).not.toHaveBeenCalled();
    expect(agent(ada.id)).toMatchObject({ status: 'working', needsSignIn: false });
    await swarm.setCloudToken('openai', '');
  });

  it("follows the office's default for who has no pick of their own", async () => {
    const { swarm, repo, agent } = await office();
    swarm.updateSettings({ defaultCli: 'claude' });
    const ada = swarm.hireAgent(repo.id, { name: 'Ada', host: 'box', strict: true });
    const lin = swarm.hireAgent(repo.id, { name: 'Lin', host: 'box', cli: 'claude', strict: true });
    await vi.advanceTimersByTimeAsync(10_000);
    await swarm.setCloudToken('openai', 'sk-demo-key');
    expect([agent(ada.id).needsSignIn, agent(lin.id).needsSignIn]).toEqual([true, true]);
    swarm.updateSettings({ defaultCli: 'codex' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect([agent(ada.id).needsSignIn, agent(lin.id).needsSignIn]).toEqual([false, true]);
    const { agentRt } = swarm as unknown as { agentRt: Map<string, { log: { text: string }[] }> };
    expect(agentRt.get(ada.id)?.log.map(({ text }) => text)).toContain('✔ Codex is signed in in their cloud machine.');
    await swarm.setCloudToken('openai', '');
  });

  it.each(['a look at the sign-in', 'the end of the sign-in'])("takes nothing from %s that began for the coding agent before", async (late) => {
    const { swarm, repo, agent } = await office();
    swarm.updateSettings({ defaultCli: 'claude' });
    const ada = swarm.hireAgent(repo.id, { name: 'Ada', host: 'box', strict: true });
    await vi.advanceTimersByTimeAsync(10_000);
    const internals = swarm as unknown as { boxMachines: { signedIn(machine: string, cli: string): Promise<boolean> }; signIns: Map<string, { run: unknown }>; signInEnded(them: unknown, sign: unknown, code: number): Promise<void>; state: { agents: { id: string }[] } };
    let answer: (ok: boolean) => void = () => undefined;
    // Codex's own answer is still on its way: it would hide what the late one does.
    const look = vi.spyOn(internals.boxMachines, 'signedIn').mockImplementation((_machine, cli) => new Promise<boolean>((resolve) => { if (cli === 'claude') answer = resolve; }));
    const sign = internals.signIns.get(ada.id);
    if (late === 'the end of the sign-in') void internals.signInEnded(internals.state.agents.find(({ id }) => id === ada.id), sign, 0);
    else await vi.advanceTimersByTimeAsync(60_000);
    swarm.updateSettings({ defaultCli: 'codex' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(look.mock.calls.map(([, cli]) => cli)).toEqual(['claude', 'codex']);
    answer(true); // Claude Code is signed in, a moment too late
    await vi.advanceTimersByTimeAsync(1_000);
    expect(agent(ada.id).needsSignIn).toBe(true);
  });

  it('starts the sign-in that is needed now when another was still waking their Box', async () => {
    const { swarm, repo } = await office();
    const ada = swarm.hireAgent(repo.id, { name: 'Ada', host: 'box', cli: 'claude', strict: true });
    await vi.advanceTimersByTimeAsync(10_000);
    const { backend, boxMachines } = swarm as unknown as { backend: { cloud: { signIn: (options: { cli: string }) => unknown } }; boxMachines: { ensure(machine: string, note: unknown): Promise<string> } };
    const signIn = vi.spyOn(backend.cloud, 'signIn');
    const ensure = boxMachines.ensure.bind(boxMachines);
    vi.spyOn(boxMachines, 'ensure').mockImplementationOnce(async (machine, note) => {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      return ensure(machine, note);
    });
    swarm.signIn(ada.id); // Claude Code's, over again
    swarm.updateAgent(ada.id, { cli: 'codex' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signIn.mock.calls.map(([{ cli }]) => cli)).toEqual(['codex']);
  });

  it('needs no sign-in once the office has a key for their coding agent', async () => {
    const { swarm, repo, agent } = await office();
    const ada = swarm.hireAgent(repo.id, { name: 'Ada', host: 'box', strict: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(agent(ada.id).needsSignIn).toBe(true);
    await swarm.setCloudToken('anthropic', 'sk-ant-api03-demo-key');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(agent(ada.id).needsSignIn).toBe(false);
    await swarm.setCloudToken('anthropic', '');
  });

  it('only starts a sign-in for a cloud agent who needs one', async () => {
    const { swarm, repo } = await office();
    const lin = swarm.hireAgent(repo.id, { name: 'Lin', host: 'local', strict: true });
    expect(() => swarm.signIn(lin.id)).toThrow(/this computer/);
    expect(() => swarm.expireSignIns()).not.toThrow();
  });
});
