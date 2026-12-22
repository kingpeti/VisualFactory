import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LogEntry, SessionOptions } from './agentRunner.ts';
import { createDemoBackend } from './demo.ts';
import type { PrDetails } from './github.ts';
import { denialLine } from './officeRules.ts';
import { Swarm } from './swarm.ts';
import type { AgentTerminal } from './terminal.ts';

// The office rules every session starts with, on a demo floor whose sessions are stubbed.

type Internals = {
  state: { agents: { id: string; name: string }[]; repos: { id: string; defaultBranch: string }[]; qa: object[] };
  repoRt: Map<string, { cloneStatus: string }>;
  agentRt: Map<string, { log: LogEntry[]; terminal: AgentTerminal | null }>;
  interrupted(agent: unknown): void;
  schedule(): void;
  ensureCeo(interrupted: unknown[]): void;
  startCeoWork(): void;
  newTerminal(agentId: string): AgentTerminal;
  runQa(agent: unknown, repo: unknown, rec: unknown): Promise<void>;
  runTask(agent: unknown, repo: unknown, issue: unknown): Promise<void>;
  startAgentSession(agent: unknown, repo: unknown, cwd: string, prompt: string, systemAppend: string, resumeSessionId: undefined, outputSchema: undefined, mode: 'reattach'): void;
};

const TEMP = path.resolve('machine-temp');

/** Floor 1 on trunk, linked to floor 2, with a hired agent; `started` gives the options of each session begun. */
async function office() {
  const backend = createDemoBackend();
  const startSession = vi.fn((_opts: SessionOptions) => ({ send: () => undefined, stop: () => undefined }));
  backend.startSession = startSession;
  vi.spyOn(backend.machines, 'env').mockReturnValue({ TMP: TEMP });
  vi.spyOn(backend, 'prDetails').mockImplementation(async (_fullName, number) => ({ ...pullDetails, number }));
  const swarm = new Swarm(backend);
  const internals = swarm as unknown as Internals;
  vi.spyOn(internals, 'schedule').mockImplementation(() => undefined);
  const linked = await swarm.connectRepo('demo-co/weather-api');
  const view = await swarm.connectRepo('demo-co/pixel-todo');
  swarm.updateRepo(view.id, { links: [linked.id] });
  swarm.hireAgent(view.id, { name: 'Quinn', host: 'local' });
  const agent = internals.state.agents.find((candidate) => candidate.name === 'Quinn');
  const repo = internals.state.repos.find((candidate) => candidate.id === view.id);
  if (!agent || !repo) throw new Error('the demo floor has no agent');
  repo.defaultBranch = 'trunk';
  await vi.waitFor(() => expect([...internals.repoRt.values()].map((rt) => rt.cloneStatus)).toEqual(['ready', 'ready']));
  const started = async (agentId: string | undefined) =>
    vi.waitFor(() => {
      const opts = startSession.mock.calls.map(([options]) => options).find((options) => options.agentId === agentId);
      if (!opts) throw new Error('no session yet');
      return opts;
    });
  return { swarm, internals, agent, repo, started, linkedDir: backend.mainDir('demo-co/weather-api') };
}

const pullDetails: PrDetails = {
  number: 7,
  title: 'PR 7',
  body: '',
  url: 'https://example.test/pull/7',
  headRefName: 'swarm/issue-7-luna',
  headSha: 'abc1234',
  isCrossRepository: false,
  closesIssues: [],
  state: 'OPEN',
  mergeable: 'MERGEABLE',
  mergeState: 'CLEAN',
  checks: 'passing',
  checkNames: [],
  failedChecks: [],
  pendingChecks: [],
};

afterEach(() => vi.restoreAllMocks());

describe("a session's office rules", () => {
  it("are a builder's while building an issue, with the machine's temp folder and read-only linked floors", async () => {
    const { internals, agent, repo, started, linkedDir } = await office();
    await internals.runTask(agent, repo, { number: 1, title: 'Add dark mode', body: '', url: '', labels: [], createdAt: '' });
    const opts = await started(agent.id);
    expect(opts.additionalDirectories).toEqual([linkedDir]);
    expect(opts.rules).toEqual({ kind: 'builder', defaultBranch: 'trunk', workDir: opts.cwd, writable: [TEMP], readOnlyDirs: [linkedDir], notesFile: null });
  });

  it("let a cloud agent write in its Box's /tmp", async () => {
    const { internals, agent, repo, started } = await office();
    Object.assign(agent, { host: 'box', task: 'issue' });
    internals.startAgentSession(agent, repo, '/workspace/home/work', 'go', '', undefined, undefined, 'reattach'); // no Box to wake
    expect((await started(agent.id)).rules).toMatchObject({ kind: 'builder', writable: ['/tmp'] });
  });

  it('put a refusal from a CLI waiting at its prompt in the log', async () => {
    const { internals, agent } = await office();
    internals.newTerminal(agent.id).onIdleRefusal?.('Office rule: no.');
    expect(internals.agentRt.get(agent.id)?.log.at(-1)).toMatchObject({ kind: 'error', text: denialLine('Office rule: no.') });
  });

  it('say how to carry on after an interrupt: in the terminal only while its CLI waits there', async () => {
    const { internals, agent } = await office();
    const rt = internals.agentRt.get(agent.id);
    if (!rt) throw new Error('the agent has no runtime');
    const said = () => {
      Object.assign(agent, { status: 'working', task: 'issue' });
      internals.interrupted(agent);
      return rt.log.at(-1)?.text;
    };
    expect(said()).toContain('Send a message to carry on.');
    rt.terminal = internals.newTerminal(agent.id);
    rt.terminal.releaseIdle = async () => undefined;
    expect(said()).toContain('Type there to carry on.');
  });

  it("are a tester's while testing a PR", async () => {
    const { internals, agent, repo, started, linkedDir } = await office();
    const rec = { repoId: repo.id, prNumber: 7, status: 'queued', round: 1, retests: 0, checks: [], updatedAt: 1, issueNumber: null, testedSha: null, passedSha: null };
    internals.state.qa.push(rec);
    await internals.runQa(agent, repo, rec);
    const opts = await started(agent.id);
    expect(opts.rules).toMatchObject({ kind: 'tester', defaultBranch: 'trunk', workDir: opts.cwd, readOnlyDirs: [linkedDir] });
  });

  it("are the CEO's for a chat: every floor read-only, and only the notes file to write", async () => {
    const { swarm, internals, started } = await office();
    internals.ensureCeo([]);
    await swarm.messageCeo('How is it going?');
    internals.startCeoWork(); // the stubbed schedule's part
    const opts = await started(undefined);
    expect(opts.role).toBe('ceo');
    expect(opts.additionalDirectories).toHaveLength(2);
    expect(opts.rules).toEqual({ kind: 'ceo', defaultBranch: '', workDir: opts.cwd, writable: [], readOnlyDirs: opts.additionalDirectories, notesFile: path.join(opts.cwd, 'NOTES.md') });
  });
});
