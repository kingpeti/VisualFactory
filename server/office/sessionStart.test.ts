import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionCallbacks, SessionOptions } from '#agents/agentRunner.ts';
import { HOME_DIR } from '#core/config.ts';
import { createDemoBackend } from '#backend/demo.ts';
import { qaShotsDir, readQaShot, saveQaShots } from '#pipeline/qaShots.ts';
import { resumesAfterRestart, type RestartAgent } from '#lifecycle/restartRecovery.ts';
import { Swarm } from './swarm.ts';

// What becomes of a session's start, its result and a sign-in when the agent is stopped, or stopped and given another
// task, while the office waits: for a cloud agent's Box, for their login, for the session to end.

type Agent = RestartAgent & { id: string; name: string; host: string; needsSignIn?: boolean; lastError: string | null; startedAt: number | null; unsaved?: string | null };
type Internals = {
  state: { agents: Agent[]; repos: { id: string }[]; qa: { prNumber: number }[]; ops: object; progress: object };
  agentRt: Map<string, { log: { text: string }[]; session: object | null; currentTool: string | null; terminal: object | null; shots: object[]; desk?: Promise<unknown> }>;
  signIns: Map<string, { held: (() => void) | null }>;
  cloud: { credentials(cli: string): Promise<unknown> };
  boxMachines: { prepareDesk(...args: unknown[]): Promise<string>; installDeps(...args: unknown[]): Promise<string>; release(...args: unknown[]): Promise<void>; linkRepos(...args: unknown[]): Promise<string[]>; signOut(...args: unknown[]): Promise<void> };
  schedule(): void;
  syncRepo(id: string): Promise<void>;
  renderQaComment(...args: unknown[]): Promise<string>;
  startSignIn(agent: unknown): Promise<void>;
  signedIn(agent: unknown): void;
  newTerminal(agentId: string): { onIdlePrompt: ((text: string) => boolean) | null };
  watchdogTick(): void;
  toast(level: string, text: string): void;
  dropRecord(repo: unknown, prNumber: number): void;
  stopForClosure(agent: unknown, why: string): void;
  boxTarget(...args: unknown[]): Promise<object>;
  beginTask(agent: unknown, patch: object, banner: string, preparing: string): void;
  holdForSignIn(agent: unknown, cli: string, task: () => void): void;
  runTask(agent: unknown, repo: unknown, issue: object): Promise<void>;
  installDeps(...args: unknown[]): Promise<string>;
  startAgentSession(agent: unknown, repo: unknown, cwd: string, prompt: string, systemAppend: string, resume?: string, schema?: object, mode?: 'typed'): void;
};

beforeEach(() => {
  for (const method of ['log', 'warn', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A promise the test settles when it says so. */
function gate<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: Error) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

/** Quinn in the middle of a QA run of PR #7. Their Box is ready, or fails, when the test says so. */
async function qaRun(host: 'box' | 'local') {
  const backend = createDemoBackend();
  const sessions: { opts: SessionOptions; report: SessionCallbacks }[] = [];
  backend.startSession = (opts, report) => (sessions.push({ opts, report }), { send: () => undefined, stop: () => undefined });
  backend.deskExists = () => true;
  const swarm = new Swarm(backend);
  const office = swarm as unknown as Internals;
  vi.spyOn(office, 'schedule').mockImplementation(() => undefined);
  vi.spyOn(office, 'syncRepo').mockResolvedValue(undefined);
  vi.spyOn(office, 'startSignIn').mockResolvedValue(undefined);
  vi.spyOn(office.boxMachines, 'linkRepos').mockResolvedValue([]);
  const box = gate<object>();
  vi.spyOn(office, 'boxTarget').mockReturnValue(box.promise);
  const { id: repoId } = await swarm.connectRepo('demo-co/pixel-todo');
  swarm.hireAgent(repoId, { name: 'Quinn', host: 'local' });
  const agent = office.state.agents.find(({ name }) => name === 'Quinn');
  const repo = office.state.repos.find(({ id }) => id === repoId);
  if (!agent || !repo) throw new Error('the demo floor has no agent');
  agent.host = host;
  const rec = { repoId, prNumber: 7, status: 'testing', qaAgentId: agent.id, devAgentId: null, round: 1, retests: 0, checks: [], updatedAt: 1, issueNumber: null, testedSha: null, passedSha: null, sessionFailures: 0 };
  office.state.qa.push(rec);
  office.beginTask(agent, { task: 'qa', prNumber: 7, branch: 'qa/pr-7-quinn' }, 'QA', 'Checking out…');
  const start = (mode?: 'typed') => office.startAgentSession(agent, repo, '/demo/desk', 'go', '', undefined, undefined, mode);
  const letGo = (how: string) => {
    swarm.stopAgent(agent.id);
    if (how === 'given another task') office.beginTask(agent, { task: 'issue', issueNumber: 5, prNumber: null, branch: 'swarm/issue-5-quinn' }, 'Next', 'Checking out…');
  };
  const after = (how: string) => (how === 'stopped' ? { status: 'stopped', task: 'qa' } : { status: 'preparing', task: 'issue', issueNumber: 5, lastError: null });
  vi.mocked(office.syncRepo).mockClear(); // called once more when a session's end is dealt with
  return { swarm, backend, office, sessions, box, agent, repo, rec, start, letGo, after };
}
const BACK_IN_LINE = { status: 'queued', qaAgentId: null };
const FOR_THE_MANAGER = { status: 'needs-human', qaAgentId: null, summary: 'QA was stopped by the manager.', sessionFailures: 1 };
const WAYS = ['stopped', 'given another task'];

describe("a cloud agent's session", () => {
  it('starts once their Box is ready, and they count as busy until then', async () => {
    const { swarm, sessions, box, agent } = await qaRun('box');
    Object.assign(agent, { status: 'done', task: 'issue', sessionId: 'earlier' });
    await swarm.message(agent.id, 'One more thing');
    expect(agent.status).toBe('working');
    expect(resumesAfterRestart(agent, false, false)).toBe(true); // a restart now goes on with their session
    expect(agent.unsaved).toBe('One more thing'); // and with the message, which nobody has got yet
    await expect(swarm.message(agent.id, 'And another')).rejects.toMatchObject({ status: 409 });
    box.resolve({});
    await settled();
    expect(agent.status).toBe('working');
    expect(sessions).toHaveLength(1);
    expect(agent.unsaved).toBe('One more thing'); // their CLI may still be on its way
    sessions[0].report.sessionId('earlier');
    expect(agent.unsaved).toBeNull();
  });

  it('is left alone by the watchdog when it goes on after a long run', async () => {
    const { office, sessions, box, agent, rec, start } = await qaRun('box');
    Object.assign(agent, { status: 'working', startedAt: Date.now() - 25 * 60_000 }); // QA resumed for its missing report
    start();
    office.watchdogTick();
    box.resolve({});
    await settled();
    expect(sessions).toHaveLength(1);
    expect(rec).toMatchObject({ status: 'testing', qaAgentId: agent.id });
  });

  it.each([...WAYS.slice(1), 'left alone'])('follows a prompt typed while the office looks for their PR, for an agent %s', async (how) => {
    const { backend, office, sessions, box, agent, start, letGo } = await qaRun('box');
    const lookup = gate<{ number: number; url: string }>();
    backend.prForBranch = () => lookup.promise;
    Object.assign(agent, { task: 'issue', issueNumber: 3, prNumber: null, branch: 'swarm/issue-3-quinn', sessionId: 'theirs' });
    start();
    box.resolve({});
    await settled();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    sessions[0].report.sessionId('theirs'); // a CLI says its conversation's id before its turn ends
    sessions[0].report.finished({ ok: true, text: 'Done.', costUsd: 0, turns: 1, errors: [] });
    office.newTerminal(agent.id).onIdlePrompt?.('One more thing');
    await settled();
    expect(sessions).toHaveLength(1);
    if (how !== 'left alone') {
      letGo(how); // which closes that CLI
      start();
    }
    lookup.resolve({ number: 9, url: 'https://example.test/pull/9' });
    await settled();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sessions.map(({ opts }) => opts.typed)).toEqual([false, how === 'left alone']);
    const typed = office.agentRt.get(agent.id)?.log.filter(({ text }) => text.includes('One more thing'));
    expect(typed).toHaveLength(how === 'left alone' ? 1 : 0);
  });

  it.each(WAYS)("doesn't start for one %s while their Box got ready, and the PR goes back in line", async (how) => {
    const { sessions, box, agent, rec, start, letGo, after } = await qaRun('box');
    start();
    await settled();
    letGo(how);
    box.resolve({});
    await settled();
    expect(sessions).toHaveLength(0);
    expect(agent).toMatchObject(after(how));
    expect(rec).toMatchObject(BACK_IN_LINE);
  });

  it.each(WAYS)("doesn't start for one %s while their linked repos were fetched", async (how) => {
    const { office, sessions, box, agent, rec, start, letGo, after } = await qaRun('box');
    const fetched = gate<string[]>();
    vi.spyOn(office.boxMachines, 'linkRepos').mockReturnValue(fetched.promise);
    start();
    box.resolve({});
    await vi.waitFor(() => expect(office.boxMachines.linkRepos).toHaveBeenCalledOnce());
    letGo(how);
    fetched.resolve([]);
    await settled();
    expect(sessions).toHaveLength(0);
    expect(agent).toMatchObject(after(how));
    expect(rec).toMatchObject(BACK_IN_LINE);
  });

  it.each(WAYS)("leaves one %s alone when their Box doesn't get ready", async (how) => {
    const { box, agent, rec, start, letGo, after } = await qaRun('box');
    start();
    await settled();
    letGo(how);
    box.reject(new Error('That Box is gone.'));
    await settled();
    expect(agent).toMatchObject(after(how));
    expect(String(agent.lastError)).not.toContain('That Box is gone.');
    expect(rec).toMatchObject(BACK_IN_LINE);
  });

  it.each(['still waits at the prompt', 'is followed by a newer session'])('closes the CLI the manager typed at when they are stopped, if it %s', async (then) => {
    const { office, box, agent, start, letGo } = await qaRun('box');
    const releaseIdle = vi.fn();
    const terminal: { releaseIdle: (() => void) | null } = { releaseIdle };
    const rt = office.agentRt.get(agent.id);
    if (rt) rt.terminal = terminal;
    start('typed');
    await settled();
    letGo('stopped');
    if (then !== 'still waits at the prompt') terminal.releaseIdle = null;
    box.resolve({});
    await settled();
    expect(releaseIdle).toHaveBeenCalledTimes(then === 'still waits at the prompt' ? 1 : 0);
  });
});

describe('a session at work', () => {
  it('is saved soon after its CLI took the prompt, for an office that crashes', async () => {
    const { swarm, sessions, agent, start } = await qaRun('local');
    await swarm.writeState(); // what the start of the task left to save
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const write = vi.spyOn(swarm, 'writeState');
    start();
    await vi.advanceTimersByTimeAsync(5_000);
    write.mockClear();
    sessions[0].report.sessionId('theirs');
    await vi.advanceTimersByTimeAsync(5_000); // nothing else happens
    expect(write).toHaveBeenCalledOnce();
    expect(agent).toMatchObject({ status: 'working', sessionId: 'theirs' });
  });
});

describe('a session that ends late', () => {
  it("leaves the agent's next task alone, and the PR to the manager who stopped its QA", async () => {
    const { office, sessions, agent, rec, start, letGo, after } = await qaRun('local');
    start();
    expect(sessions).toHaveLength(1);
    letGo('given another task');
    expect(office.agentRt.get(agent.id)?.session).toBeNull(); // no message goes to the one winding down
    const spent = JSON.stringify(office.state.ops);
    const careers = JSON.stringify(office.state.progress);
    sessions[0].report.screenshot(Buffer.from('late'), 'image/png');
    sessions[0].report.sessionId('late');
    sessions[0].report.finished({ ok: false, text: '', costUsd: 3, turns: 1, errors: ['Stopped by manager'] });
    await settled();
    expect(agent).toMatchObject({ ...after('given another task'), sessionId: null });
    expect(office.agentRt.get(agent.id)?.shots).toEqual([]);
    expect(JSON.stringify(office.state.progress)).not.toBe(careers);
    expect(rec).toMatchObject(FOR_THE_MANAGER);
    expect(JSON.stringify(office.state.ops)).not.toBe(spent);
  });

  it('leaves an agent whose desk was cleared free', async () => {
    const { swarm, backend, office, sessions, agent, start, letGo } = await qaRun('local');
    const release = vi.spyOn(backend.machines, 'release').mockResolvedValue(undefined);
    start();
    sessions[0].report.tool('Bash');
    letGo('stopped');
    swarm.resetAgent(agent.id);
    expect(office.agentRt.get(agent.id)?.currentTool).toBeNull();
    sessions[0].report.finished({ ok: false, text: '', costUsd: 0, turns: 0, errors: ['Stopped by manager'] });
    await settled();
    expect(agent).toMatchObject({ status: 'idle', task: null, lastError: null });
    expect(release).toHaveBeenCalledOnce(); // the servers it left running
  });

  it("leaves the agent's next task alone when it came while the office looked for an issue's PR", async () => {
    const { backend, office, sessions, agent, start, letGo, after } = await qaRun('local');
    const lookup = gate<{ number: number; url: string }>();
    backend.prForBranch = () => lookup.promise;
    Object.assign(agent, { task: 'issue', issueNumber: 3, prNumber: null, branch: 'swarm/issue-3-quinn' });
    start();
    sessions[0].report.finished({ ok: true, text: 'Done.', costUsd: 0, turns: 1, errors: [] });
    letGo('given another task');
    lookup.resolve({ number: 9, url: 'https://example.test/pull/9' });
    await settled();
    expect(agent).toMatchObject({ ...after('given another task'), prNumber: null });
    expect(office.state.qa.some(({ prNumber }) => prNumber === 9)).toBe(false);
  });

  it("and while it looked whether a fix was pushed, and the PR waits for another developer", async () => {
    const { backend, sessions, agent, rec, start, letGo, after } = await qaRun('local');
    const lookup = gate<never>();
    backend.prDetails = () => lookup.promise;
    Object.assign(agent, { task: 'fix' });
    Object.assign(rec, { status: 'fixing', qaAgentId: null, devAgentId: agent.id, fixReason: 'qa' });
    start();
    sessions[0].report.finished({ ok: true, text: 'Done.', costUsd: 0, turns: 1, errors: [] });
    letGo('given another task');
    lookup.reject(new Error('HTTP 502'));
    await settled();
    expect(agent).toMatchObject(after('given another task'));
    expect(rec).toMatchObject({ status: 'failed' });
  });

  it.each(WAYS)("doesn't have the login cleared of an agent %s meanwhile", async (how) => {
    const { office, sessions, box, agent, start, letGo, after } = await qaRun('box');
    const credentials = gate<object>();
    vi.spyOn(office.cloud, 'credentials').mockReturnValue(credentials.promise);
    const signOut = vi.spyOn(office.boxMachines, 'signOut').mockResolvedValue(undefined);
    start();
    box.resolve({});
    await settled();
    sessions[0].report.finished({ ok: false, text: '', costUsd: 0, turns: 0, errors: ['expired'], signedOut: true });
    letGo(how);
    credentials.resolve({ ownLogin: true, missing: [] });
    await settled();
    expect(signOut).not.toHaveBeenCalled();
    expect(agent).toMatchObject(after(how));
  });

  it.each(['task', 'follow-up'])("keeps the agent's next %s waiting until the expired login is cleared", async (next) => {
    const { swarm, backend, office, sessions, box, agent, repo, start, letGo } = await qaRun('box');
    backend.issueState = async () => 'OPEN';
    const cleared = gate<void>();
    vi.spyOn(office.cloud, 'credentials').mockResolvedValue({ ownLogin: true, missing: [] });
    vi.spyOn(office.boxMachines, 'signOut').mockReturnValue(cleared.promise);
    const prepareDesk = vi.spyOn(office.boxMachines, 'prepareDesk').mockResolvedValue('/demo/desk');
    vi.spyOn(office, 'installDeps').mockResolvedValue('none');
    Object.assign(agent, { task: 'issue', issueNumber: 3, sessionId: 'theirs' });
    start();
    box.resolve({});
    await settled();
    sessions[0].report.finished({ ok: false, text: '', costUsd: 0, turns: 0, errors: ['expired'], signedOut: true });
    await settled();
    letGo('stopped');
    if (next === 'task') void office.runTask(agent, repo, { number: 5, title: 'Next', body: '', url: 'https://example.test/issues/5', labels: [] });
    else await swarm.message(agent.id, 'Carry on');
    await settled();
    expect(prepareDesk).not.toHaveBeenCalled();
    expect(office.boxTarget).toHaveBeenCalledOnce();
    cleared.resolve();
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
  });

  it('gets no Box ready for a follow-up that was stopped while it waited, its agent moved since', async () => {
    const { swarm, office, box, agent, start } = await qaRun('box');
    const cleared = gate<void>();
    const rt = office.agentRt.get(agent.id);
    if (rt) rt.desk = cleared.promise;
    start();
    swarm.stopAgent(agent.id);
    swarm.resetAgent(agent.id);
    swarm.updateAgent(agent.id, { host: 'local' });
    cleared.resolve();
    box.resolve({});
    await settled();
    expect(office.boxTarget).not.toHaveBeenCalled();
    expect(agent).toMatchObject({ status: 'idle', task: null });
  });

  it('takes no message while its expired login is cleared, instead of losing it', async () => {
    const { swarm, office, sessions, box, agent, start } = await qaRun('box');
    vi.spyOn(office.cloud, 'credentials').mockResolvedValue({ ownLogin: true, missing: [] });
    vi.spyOn(office.boxMachines, 'signOut').mockReturnValue(new Promise(() => undefined));
    Object.assign(agent, { task: 'issue', sessionId: 'theirs' });
    start();
    box.resolve({});
    await settled();
    sessions[0].report.finished({ ok: false, text: '', costUsd: 0, turns: 0, errors: ['expired'], signedOut: true });
    await expect(swarm.message(agent.id, 'Use the other API')).rejects.toMatchObject({ status: 409 });
  });

  it.each(WAYS)('is not held for a sign-in when its agent was %s meanwhile', async (how) => {
    const { office, sessions, box, agent, rec, start, letGo, after } = await qaRun('box');
    const signedOut = gate<void>();
    vi.spyOn(office.cloud, 'credentials').mockResolvedValue({ ownLogin: true, missing: [] });
    vi.spyOn(office.boxMachines, 'signOut').mockReturnValue(signedOut.promise);
    start();
    box.resolve({});
    await settled();
    sessions[0].report.finished({ ok: false, text: '', costUsd: 0, turns: 0, errors: ['expired'], signedOut: true });
    await settled();
    letGo(how);
    signedOut.resolve();
    await vi.waitFor(() => expect(rec).toMatchObject(FOR_THE_MANAGER));
    expect(agent).toMatchObject(after(how));
    expect(agent.needsSignIn).toBeFalsy();
  });
});

describe("QA's verdict", () => {
  const PASS = { verdict: 'pass', summary: 'Works.', checks: [], screenshots: [] };

  it.each([
    { meanwhile: 'nothing', outcome: { status: 'passed', passedSha: 'abc1234' } },
    { meanwhile: 'the watchdog', outcome: { status: 'passed', passedSha: 'abc1234' } }, // the tester is at it until it's in
    { meanwhile: 'a Stop', outcome: { status: 'needs-human', passedSha: null } }, // nothing merges on a run the manager stopped
    { meanwhile: 'a Stop and another task', outcome: { status: 'needs-human', passedSha: null } },
    { meanwhile: 'a Stop and a new QA of the same PR', outcome: { status: 'testing', passedSha: null } },
    { meanwhile: 'a Stop and a cleared desk', outcome: { status: 'queued', passedSha: null } },
  ])('counts only while the PR is still theirs: $meanwhile', async ({ meanwhile, outcome }) => {
    const { swarm, backend, office, sessions, agent, rec, start } = await qaRun('local');
    const posted = gate<string>();
    vi.spyOn(office, 'renderQaComment').mockResolvedValue('report');
    backend.commentPull = vi.fn(() => posted.promise);
    Object.assign(rec, { testedSha: 'abc1234' });
    start();
    sessions[0].report.finished({ ok: true, text: '', structured: PASS, costUsd: 0, turns: 1, errors: [] });
    await vi.waitFor(() => expect(backend.commentPull).toHaveBeenCalledOnce());
    expect(agent.status).toBe('working');
    const statistics = () => JSON.stringify([office.state.ops, office.state.progress]);
    const before = statistics();
    if (meanwhile === 'the watchdog') office.watchdogTick();
    if (meanwhile.startsWith('a Stop')) swarm.stopAgent(agent.id);
    if (meanwhile === 'a Stop and a cleared desk') swarm.resetAgent(agent.id);
    if (meanwhile === 'a Stop and another task') office.beginTask(agent, { task: 'issue', issueNumber: 5, prNumber: null }, 'Next', 'Checking out…');
    if (meanwhile === 'a Stop and a new QA of the same PR') {
      Object.assign(rec, { testedSha: 'def5678' });
      office.beginTask(agent, { task: 'qa', prNumber: 7 }, 'QA again', 'Checking out…');
    }
    posted.resolve('https://example.test/comment');
    await vi.waitFor(() => expect(office.syncRepo).toHaveBeenCalled());
    expect(rec).toMatchObject(outcome);
    expect(statistics() !== before).toBe(outcome.status === 'passed'); // pass rate and careers
    expect(agent.status).toBe(/another task|new QA/.test(meanwhile) ? 'preparing' : meanwhile === 'a Stop' ? 'stopped' : outcome.status === 'passed' ? 'done' : 'idle');
  });

  it('clears the desk of a tester whose PR merged while the report was being posted', async () => {
    const { backend, office, sessions, agent, start } = await qaRun('local');
    const posted = gate<string>();
    vi.spyOn(office, 'renderQaComment').mockResolvedValue('report');
    backend.commentPull = vi.fn(() => posted.promise);
    start();
    sessions[0].report.finished({ ok: true, text: '', structured: PASS, costUsd: 0, turns: 1, errors: [] });
    await vi.waitFor(() => expect(backend.commentPull).toHaveBeenCalledOnce());
    office.state.qa = [];
    office.stopForClosure(agent, 'PR #7 was merged');
    posted.resolve('');
    await settled();
    expect(agent).toMatchObject({ status: 'idle', task: null });
  });

  it.each([
    { meanwhile: 'nothing', kept: 'this round' },
    { meanwhile: 'the tester fired', kept: 'the round before' },
  ])("comes with its screenshots, and leaves the earlier round's when it doesn't count: $meanwhile", async ({ meanwhile, kept }) => {
    const { swarm, backend, office, repo, sessions, agent, rec, start } = await qaRun('local');
    const folder = qaShotsDir(path.join(HOME_DIR, 'qa-shots'), repo.id, 7);
    const earlier = await saveQaShots(folder, [{ data: Buffer.from('the round before'), mime: 'image/png', caption: 'the round before', page: null }]);
    Object.assign(rec, { shots: earlier });
    const posted = gate<string>();
    vi.spyOn(office, 'renderQaComment').mockResolvedValue('report');
    backend.commentPull = vi.fn(() => posted.promise);
    start();
    sessions[0].report.screenshot(Buffer.from('this round'), 'image/png');
    sessions[0].report.finished({ ok: true, text: '', structured: { ...PASS, screenshots: ['this round'] }, costUsd: 0, turns: 1, errors: [] });
    await vi.waitFor(() => expect(backend.commentPull).toHaveBeenCalledOnce());
    if (meanwhile !== 'nothing') swarm.fireAgent(agent.id);
    posted.resolve('');
    await settled();
    await vi.waitFor(() => expect(swarm.snapshot().qa[0].shots).toMatchObject([{ caption: kept }]));
    expect((await readQaShot(folder, 0, 'image/png'))?.toString()).toBe(kept);
  });

  it('leaves no screenshots behind when the PR leaves QA while they are saved', async () => {
    const { backend, office, repo, sessions, start } = await qaRun('local');
    const folder = qaShotsDir(path.join(HOME_DIR, 'qa-shots'), repo.id, 7);
    vi.spyOn(office, 'renderQaComment').mockResolvedValue('report');
    backend.commentPull = vi.fn(async () => '');
    vi.spyOn(office, 'toast').mockImplementation(() => office.dropRecord(repo, 7)); // the last thing before the save
    start();
    sessions[0].report.screenshot(Buffer.from('this round'), 'image/png');
    sessions[0].report.finished({ ok: true, text: '', structured: PASS, costUsd: 0, turns: 1, errors: [] });
    await vi.waitFor(() => expect(office.syncRepo).toHaveBeenCalled()); // all done
    expect(office.toast).toHaveBeenCalled();
    expect(existsSync(folder)).toBe(false);
  });

  it("leaves the desk of the agent's next task to that task's own end", async () => {
    const { backend, office, sessions, agent, start, letGo } = await qaRun('local');
    const posted = gate<string>();
    vi.spyOn(office, 'renderQaComment').mockResolvedValue('report');
    backend.commentPull = vi.fn(() => posted.promise);
    start();
    sessions[0].report.finished({ ok: true, text: '', structured: PASS, costUsd: 0, turns: 1, errors: [] });
    await vi.waitFor(() => expect(backend.commentPull).toHaveBeenCalledOnce());
    letGo('given another task');
    start();
    office.stopForClosure(agent, 'issue #5 was closed');
    posted.resolve('');
    await settled();
    expect(agent).toMatchObject({ status: 'stopped', task: 'issue', issueNumber: 5 }); // its session is still ending
    sessions[1].report.finished({ ok: false, text: '', costUsd: 0, turns: 0, errors: ['Stopped by manager'] });
    await settled();
    expect(agent).toMatchObject({ status: 'idle', task: null });
  });

  it.each(['looks the PR up', 'uploads the screenshots'])('is not posted once its agent is let go while the office %s', async (step) => {
    const { swarm, backend, office, sessions, agent, rec, start } = await qaRun('local');
    const lookup = gate<never>();
    const uploaded = gate<string>();
    backend.prDetails = vi.fn(() => lookup.promise);
    backend.commentPull = vi.fn(async () => '');
    const render = vi.spyOn(office, 'renderQaComment').mockReturnValue(uploaded.promise);
    start();
    sessions[0].report.finished({ ok: true, text: '', structured: { ...PASS, verdict: 'fail' }, costUsd: 0, turns: 1, errors: [] });
    await vi.waitFor(() => expect(backend.prDetails).toHaveBeenCalled());
    if (step === 'looks the PR up') swarm.fireAgent(agent.id);
    lookup.reject(new Error('HTTP 502'));
    await settled();
    expect(render).toHaveBeenCalledTimes(step === 'looks the PR up' ? 0 : 1);
    if (step !== 'looks the PR up') swarm.fireAgent(agent.id);
    uploaded.resolve('report');
    await settled();
    expect(backend.commentPull).not.toHaveBeenCalled();
    expect(rec).toMatchObject(BACK_IN_LINE);
  });
});

describe('a desk whose set-up hangs', () => {
  const ISSUE = { number: 5, title: 'Next', body: '', url: 'https://example.test/issues/5', labels: [] };

  it('is cut off by a Stop, so the next task gets its own', async () => {
    const { swarm, backend, office, sessions, agent, repo } = await qaRun('local');
    backend.issueState = async () => 'OPEN';
    const hanging = gate<string>();
    const prepareDesk = vi.spyOn(backend.machines, 'prepareDesk').mockReturnValueOnce(hanging.promise).mockResolvedValue('/demo/desk');
    vi.spyOn(backend.machines, 'release').mockImplementation(async () => {
      if (prepareDesk.mock.calls.length) hanging.reject(new Error('killed'));
    });
    const first = office.runTask(agent, repo, ISSUE);
    await vi.waitFor(() => expect(prepareDesk).toHaveBeenCalledOnce());
    swarm.stopAgent(agent.id);
    await Promise.all([first, office.runTask(agent, repo, ISSUE)]);
    expect(prepareDesk).toHaveBeenCalledTimes(2);
    expect(sessions).toHaveLength(1);
  });

  it('keeps the next checkout out until the install it was at is over', async () => {
    const { swarm, backend, office, sessions, agent, repo } = await qaRun('local');
    backend.issueState = async () => 'OPEN';
    const install = gate<string>();
    const prepareDesk = vi.spyOn(backend.machines, 'prepareDesk').mockResolvedValue('/demo/desk');
    const installDeps = vi.spyOn(office, 'installDeps').mockReturnValueOnce(install.promise).mockResolvedValue('none');
    const first = office.runTask(agent, repo, ISSUE);
    await vi.waitFor(() => expect(installDeps).toHaveBeenCalledOnce());
    swarm.stopAgent(agent.id);
    const second = office.runTask(agent, repo, ISSUE);
    await settled();
    expect(prepareDesk).toHaveBeenCalledOnce();
    install.resolve('failed');
    await Promise.all([first, second]);
    expect(prepareDesk).toHaveBeenCalledTimes(2);
    expect(sessions).toHaveLength(1);
  });

  it('has the install in a Box ended by a Stop, which does not wait for it first', async () => {
    const { swarm, backend, office, sessions, box, agent, repo } = await qaRun('box');
    backend.issueState = async () => 'OPEN';
    box.resolve({});
    const install = gate<string>();
    vi.spyOn(office.boxMachines, 'prepareDesk').mockResolvedValue('/demo/desk');
    const installDeps = vi.spyOn(office.boxMachines, 'installDeps').mockReturnValueOnce(install.promise).mockResolvedValue('none');
    const first = office.runTask(agent, repo, ISSUE);
    await vi.waitFor(() => expect(installDeps).toHaveBeenCalledOnce());
    const release = vi.spyOn(office.boxMachines, 'release').mockImplementation(async () => install.resolve('failed')); // npm is killed
    swarm.stopAgent(agent.id);
    expect(release).toHaveBeenCalledOnce();
    await Promise.all([first, office.runTask(agent, repo, ISSUE)]);
    await vi.waitFor(() => expect(sessions).toHaveLength(1));
  });

  it('has its install stopped by a Stop', async () => {
    const { swarm, backend, office, sessions, agent, repo } = await qaRun('local');
    backend.issueState = async () => 'OPEN';
    vi.spyOn(backend.machines, 'prepareDesk').mockResolvedValue('/demo/desk');
    const installDeps = vi.fn<typeof backend.installDeps>(async () => 'none');
    installDeps.mockImplementationOnce((_dir, { signal }) => new Promise((resolve) => signal?.addEventListener('abort', () => resolve('failed'))));
    backend.installDeps = installDeps;
    const first = office.runTask(agent, repo, ISSUE);
    await vi.waitFor(() => expect(installDeps).toHaveBeenCalledOnce());
    swarm.stopAgent(agent.id);
    await Promise.all([first, office.runTask(agent, repo, ISSUE)]);
    expect(sessions).toHaveLength(1);
  });

  it('checks nothing out any more after a Stop', async () => {
    const { swarm, backend, office, agent, repo } = await qaRun('local');
    backend.issueState = async () => 'OPEN';
    const released = gate<void>();
    const release = vi.spyOn(backend.machines, 'release').mockReturnValue(released.promise);
    const prepareDesk = vi.spyOn(backend.machines, 'prepareDesk').mockResolvedValue('/demo/desk');
    const first = office.runTask(agent, repo, ISSUE);
    await vi.waitFor(() => expect(release).toHaveBeenCalled());
    swarm.stopAgent(agent.id);
    released.resolve();
    await first;
    expect(prepareDesk).not.toHaveBeenCalled();
  });

  it('installs nothing any more after a Stop, which would hold the next task up', async () => {
    const { swarm, backend, office, agent, repo } = await qaRun('local');
    backend.issueState = async () => 'OPEN';
    const checkout = gate<string>();
    const prepareDesk = vi.spyOn(backend.machines, 'prepareDesk').mockReturnValue(checkout.promise);
    const installDeps = vi.spyOn(office, 'installDeps').mockResolvedValue('none');
    const first = office.runTask(agent, repo, ISSUE);
    await vi.waitFor(() => expect(prepareDesk).toHaveBeenCalled());
    swarm.stopAgent(agent.id);
    checkout.resolve('/demo/desk');
    await first;
    expect(installDeps).not.toHaveBeenCalled();
  });

  it("isn't waited for once its agent moved to another machine", async () => {
    const { swarm, backend, office, sessions, agent, repo } = await qaRun('box');
    backend.issueState = async () => 'OPEN';
    const inBox = vi.spyOn(office.boxMachines, 'prepareDesk').mockReturnValue(new Promise(() => undefined));
    vi.spyOn(backend.machines, 'prepareDesk').mockResolvedValue('/demo/desk');
    void office.runTask(agent, repo, ISSUE);
    await vi.waitFor(() => expect(inBox).toHaveBeenCalledOnce());
    swarm.stopAgent(agent.id);
    swarm.resetAgent(agent.id);
    swarm.updateAgent(agent.id, { host: 'local' });
    await office.runTask(agent, repo, ISSUE);
    expect(sessions).toHaveLength(1);
  });
});

describe('a task that waits for a sign-in', () => {
  it("doesn't count that wait as its own time", async () => {
    const { office, agent } = await qaRun('box');
    office.holdForSignIn(agent, 'claude', () => undefined);
    agent.startedAt = 1;
    office.signedIn(agent);
    expect(agent.startedAt).toBeGreaterThan(1);
  });

  it('puts its PR back in line at a Stop', async () => {
    const { office, agent, rec, letGo } = await qaRun('box');
    const task = vi.fn();
    office.holdForSignIn(agent, 'claude', task);
    letGo('stopped');
    expect(rec).toMatchObject(BACK_IN_LINE);
    expect(task).not.toHaveBeenCalled();
  });

  it.each([...WAYS, 'still at it'])('goes on after it only for an agent %s', async (how) => {
    const { office, agent, letGo, after } = await qaRun('box');
    const task = vi.fn();
    office.holdForSignIn(agent, 'claude', task);
    const held = office.signIns.get(agent.id)?.held; // signed in: it goes on in a moment
    if (how !== 'still at it') letGo(how);
    held?.();
    expect(task).toHaveBeenCalledTimes(how === 'still at it' ? 1 : 0);
    if (how !== 'still at it') expect(agent).toMatchObject(after(how));
  });
});
