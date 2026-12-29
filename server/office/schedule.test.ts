import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentCli, AgentStatus, IssueInfo, PullInfo } from '#shared/types.ts';
import type { CeoJob } from '#agents/ceo.ts';
import { STATE_FILE } from '#core/config.ts';
import { createDemoBackend } from '#backend/demo.ts';
import { Swarm } from './swarm.ts';

// Who gets work, and in what order: Swarm.schedule() on demo floors whose issues, PRs and agents each test sets itself.
// Waits across repositories (#121) and a pause per provider (#125) change what may start, so today's rules are pinned first.
// A title with "(until #n)" names the issue that changes the rule: its PR edits that test.

interface Agent {
  id: string;
  name: string;
  status: AgentStatus;
  task: string | null;
  issueNumber: number | null;
}
interface TaskPatch {
  task: 'issue' | 'qa' | 'fix';
  issueNumber: number | null;
  prNumber: number | null;
}
interface HeldIssue {
  repoId: string;
  issue: number;
  pr: number;
}
type Internals = {
  state: { agents: Agent[]; qa: object[]; held: HeldIssue[]; messages: { text: string }[]; ceo: { job: CeoJob | null; queue: CeoJob[] } };
  repoRt: Map<string, { issues: IssueInfo[]; pulls: PullInfo[]; lastSync: number | null }>;
  ensureCeo(interrupted: never[]): void;
  lookForClis(): Promise<void>;
  syncRepo(repoId: string): Promise<void>;
  saveTerminals(all: boolean): Promise<void>;
  beginTask(agent: Agent, patch: TaskPatch, banner: string, preparing: string): void;
  pauseForLimit(resetsAt: number | null): void;
  schedule(): void;
};

const MINUTE = 60_000;
const TODO = 'demo-co/pixel-todo';
const WEATHER = 'demo-co/weather-api';

let swarm: Swarm;

beforeEach(() => {
  // The clock only moves when a test sets it, so none of the office's own later passes comes in between.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: Date.UTC(2026, 9, 4, 12) });
  for (const method of ['log', 'warn', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(async () => {
  await swarm.shutdown();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const issue = (number: number, overrides: Partial<IssueInfo> = {}): IssueInfo => ({
  number,
  title: `Issue ${number}`,
  body: '',
  url: `https://example.test/issues/${number}`,
  labels: [],
  createdAt: '2026-10-01T12:00:00Z',
  ...overrides,
});

const pull = (number: number, headRefName: string): PullInfo => ({
  number,
  title: `PR ${number}`,
  url: `https://example.test/pull/${number}`,
  headRefName,
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  reviewDecision: null,
  closesIssues: [],
  createdAt: '2026-10-01T12:00:00Z',
  mergedAt: null,
  additions: 1,
  deletions: 1,
  checks: 'passing',
  headSha: 'abc1234',
  mergeState: 'CLEAN',
  failedChecks: [],
  pendingChecks: [],
  labels: [],
});

/** An office with these floors on auto-assign and nothing on them: no issue, no PR, no agent. */
async function openOffice(...repoIds: string[]) {
  const backend = createDemoBackend();
  // Every task asks GitHub about its issue or PR first. It never answers, so an agent who got work stays busy with it.
  const unanswered = () => new Promise<never>(() => undefined);
  backend.issueState = unanswered;
  backend.prDetails = unanswered;
  backend.startSession = () => ({ send: () => undefined, stop: () => undefined }); // the CEO's, who works without a desk
  swarm = new Swarm(backend);
  const office = swarm as unknown as Internals;
  vi.spyOn(office, 'syncRepo').mockResolvedValue(undefined);
  vi.spyOn(office, 'saveTerminals').mockResolvedValue(undefined); // on shutdown it would wait for a timer, and the clock stands still
  await office.lookForClis(); // an agent on OpenCode takes no work before its version is known
  const floor = (repoId: string) => {
    const runtime = office.repoRt.get(repoId);
    if (!runtime) throw new Error(`${repoId} is not a floor`);
    return runtime;
  };
  for (const repoId of repoIds) {
    await swarm.connectRepo(repoId, { autoAssign: true });
    floor(repoId).lastSync = Date.now(); // a floor gets no work before its first sync
  }
  swarm.updateSettings({ ceoHeartbeatMin: 0 }); // or the CEO starts a review of their own at the first pass
  office.state.agents = []; // the one each floor opened with
  office.ensureCeo([]);
  office.state.ceo.queue = [];

  const hire = (name: string, status: AgentStatus = 'idle', { repoId = TODO, cli = 'claude' }: { repoId?: string; cli?: AgentCli } = {}) => {
    swarm.hireAgent(repoId, { name, cli, host: 'local' });
    const agent = office.state.agents.find((candidate) => candidate.name === name);
    if (!agent) throw new Error(`${name} was not hired`);
    agent.status = status;
    return agent;
  };
  /** A PR on the first floor that waits for QA, or for a fix after QA failed it. */
  const addPull = (prNumber: number, status: 'queued' | 'failed', author: Agent | null = null) => {
    floor(TODO).pulls.push(pull(prNumber, `feature/${prNumber}`));
    const work = { repoId: TODO, prNumber, status, devAgentId: author?.id ?? null, qaAgentId: null, updatedAt: Date.now() };
    office.state.qa.push({ ...work, round: 1, retests: 0, mergeFixes: 0, checks: [], issueNumber: null, fixReason: null });
  };
  const beginTask = vi.spyOn(office, 'beginTask');
  /** One pass of the scheduler: what it handed out, in that order. */
  const schedulePass = () => {
    beginTask.mockClear();
    office.schedule();
    return beginTask.mock.calls.map(([agent, { task, issueNumber, prNumber }]) => `${agent.name}: ${task} #${task === 'issue' ? issueNumber : prNumber}`);
  };
  return { office, floor, hire, addPull, schedulePass };
}

const managerAsks = (): CeoJob => ({ kind: 'chat', text: 'How is it going?', at: Date.now() });

describe('the order work is handed out in', () => {
  it('is a test, then a fix, then one issue for three free agents', async () => {
    const { floor, hire, addPull, schedulePass } = await openOffice(TODO);
    const author = hire('Ada'); // kept free to fix her own PR: the next one tests
    for (const name of ['Ben', 'Cleo']) hire(name);
    addPull(12, 'failed', author);
    addPull(11, 'queued');
    floor(TODO).issues = [issue(1), issue(2), issue(3)];
    expect(schedulePass()).toEqual(['Ben: qa #11', 'Ada: fix #12', 'Cleo: issue #1']);
  });

  it('is the PR that waits longest first', async () => {
    const { hire, addPull, schedulePass } = await openOffice(TODO);
    hire('Ada');
    for (const prNumber of [11, 13]) addPull(prNumber, 'queued');
    vi.setSystemTime(Date.now() - MINUTE);
    addPull(12, 'queued'); // not the lowest number, the highest or the first in the list
    expect(schedulePass()).toEqual(['Ada: qa #12']);
  });

  it('is PR work on every floor before an issue on any, then one issue a floor in turn', async () => {
    const { floor, hire, addPull, schedulePass } = await openOffice(TODO, WEATHER);
    for (const name of ['Ada', 'Ben']) hire(name);
    for (const name of ['Cleo', 'Dora']) hire(name, 'idle', { repoId: WEATHER });
    addPull(11, 'queued');
    floor(TODO).issues = [issue(1)];
    floor(WEATHER).issues = [issue(2), issue(3)];
    swarm.updateSettings({ sessionLimit: 3 });
    // The first pass begins on the second floor. Dora gets nothing: the last slot is the other floor's.
    expect(schedulePass()).toEqual(['Ada: qa #11', 'Cleo: issue #2', 'Ben: issue #1']);
  });

  it('begins on another floor each time, so with one session slot the floors take turns', async () => {
    const { floor, hire, schedulePass } = await openOffice(TODO, WEATHER);
    const agents = [hire('Ada'), hire('Ben', 'idle', { repoId: WEATHER })];
    floor(TODO).issues = [issue(1)];
    floor(WEATHER).issues = [issue(2)];
    swarm.updateSettings({ sessionLimit: 1 });
    const turns = Array.from({ length: 4 }, () => {
      const started = schedulePass();
      for (const agent of agents) Object.assign(agent, { status: 'idle', task: null, issueNumber: null }); // their issue is free again
      return started;
    });
    expect(turns.slice(0, 2).flat().sort()).toEqual(['Ada: issue #1', 'Ben: issue #2']);
    expect(turns.slice(2)).toEqual(turns.slice(0, 2));
  });

  it('puts the issue with the longest chain behind it first, then the most waiting for it, then the lowest number', async () => {
    const { floor, hire, schedulePass } = await openOffice(TODO);
    for (const name of ['Ada', 'Ben', 'Cleo', 'Dora', 'Eli', 'Fay']) hire(name);
    const waitsFor = (number: number, blocker: number) => issue(number, { body: `Depends on #${blocker}` });
    // Behind #5 a chain of two, behind #4 three issues side by side, behind #3 one, behind #1 and #2 nothing.
    const waiting = [waitsFor(11, 5), waitsFor(12, 11), waitsFor(13, 4), waitsFor(14, 4), waitsFor(15, 4), waitsFor(16, 3)];
    floor(TODO).issues = [issue(2), issue(1), issue(3), issue(4), issue(5), ...waiting];
    expect(schedulePass()).toEqual(['Ada: issue #5', 'Ben: issue #4', 'Cleo: issue #3', 'Dora: issue #1', 'Eli: issue #2']);
  });
});

// A pause (#125) never lets an author test earlier: these two stay as they are.
describe('a PR whose author is the only free agent', () => {
  it('waits 15 minutes for a busy colleague before its author tests it', async () => {
    const { hire, addPull, schedulePass } = await openOffice(TODO);
    const author = hire('Ada');
    hire('Ben', 'working');
    const queuedAt = Date.now();
    addPull(11, 'queued', author);
    expect(schedulePass()).toEqual([]);
    vi.setSystemTime(queuedAt + 15 * MINUTE - 1);
    expect(schedulePass()).toEqual([]);
    vi.setSystemTime(queuedAt + 15 * MINUTE);
    expect(schedulePass()).toEqual(['Ada: qa #11']);
  });

  it('is tested by its author at once when every colleague is stopped', async () => {
    const { hire, addPull, schedulePass } = await openOffice(TODO, WEATHER);
    const author = hire('Ada');
    hire('Ben', 'stopped');
    hire('Cleo', 'idle', { repoId: WEATHER }); // on another floor: no colleague
    addPull(11, 'queued', author);
    expect(schedulePass()).toEqual(['Ada: qa #11']);
  });
});

describe('work that does not start', () => {
  interface PassedOver {
    why: string;
    first?: Partial<IssueInfo>;
    held?: HeldIssue[];
    pulls?: PullInfo[];
    builder?: boolean;
  }
  // Issue #2 is ready in every case and two agents are free, so only the rule under test keeps #1 from starting.
  it.each<PassedOver>([
    { why: 'waits for an open one', first: { body: 'Depends on #2' } },
    { why: 'is labelled swarm:skip', first: { labels: ['swarm:skip'] } },
    { why: 'is held since its PR was closed', held: [{ repoId: TODO, issue: 1, pr: 9 }] },
    { why: 'has an open PR', pulls: [pull(9, 'swarm/issue-1-dora')] },
    { why: 'a colleague is building', builder: true },
  ])('is an issue that $why', async ({ first, held = [], pulls = [], builder }) => {
    const { office, floor, hire, schedulePass } = await openOffice(TODO, WEATHER);
    hire('Ada');
    hire('Ben');
    // The other floor's own #2 is held and being built, which keeps nobody from this one.
    Object.assign(hire('Dora', 'working', { repoId: WEATHER }), { task: 'issue', issueNumber: 2 });
    if (builder) Object.assign(hire('Cleo', 'working'), { task: 'issue', issueNumber: 1 });
    office.state.held = [...held, { repoId: WEATHER, issue: 2, pr: 8 }];
    Object.assign(floor(TODO), { issues: [issue(1, first), issue(2)], pulls });
    expect(schedulePass()).toEqual(['Ada: issue #2']);
  });

  it('is any issue on a floor without auto-assign, whose PRs are still tested', async () => {
    const { floor, hire, addPull, schedulePass } = await openOffice(TODO);
    hire('Ada');
    hire('Ben');
    addPull(11, 'queued');
    floor(TODO).issues = [issue(1)];
    swarm.updateRepo(TODO, { autoAssign: false });
    expect(schedulePass()).toEqual(['Ada: qa #11']);
  });

  it("is anything at the session limit, the CEO's jobs included, and the CEO gets the next free slot", async () => {
    const { office, floor, hire, addPull, schedulePass } = await openOffice(TODO);
    hire('Ada', 'working');
    hire('Ben');
    addPull(11, 'queued');
    floor(TODO).issues = [issue(1)];
    office.state.ceo.queue = [managerAsks()];
    swarm.updateSettings({ sessionLimit: 1 });
    expect(schedulePass()).toEqual([]);
    expect(office.state.ceo).toMatchObject({ job: null, queue: [{ kind: 'chat' }] });
    swarm.updateSettings({ sessionLimit: 2 });
    expect(schedulePass()).toEqual([]);
    expect(office.state.ceo).toMatchObject({ job: { kind: 'chat' }, queue: [] });
  });
});

describe('a dependency the floor cannot see', () => {
  it('(until #121) counts as closed when its number is not in the synced list', async () => {
    const { floor, hire, schedulePass } = await openOffice(TODO);
    hire('Ada');
    floor(TODO).issues = [issue(1, { body: 'Depends on #99' })];
    expect(schedulePass()).toEqual(['Ada: issue #1']);
  });

  it('(until #121) is ignored when it is written as owner/repo#N, even with that issue open on its floor', async () => {
    const { floor, hire, schedulePass } = await openOffice(TODO, WEATHER);
    hire('Ada');
    floor(WEATHER).issues = [issue(2)];
    // This floor has a #2 of its own: read as that one, #1 would wait and #2 would go first.
    floor(TODO).issues = [issue(1, { body: `Depends on ${WEATHER}#2` }), issue(2)];
    expect(schedulePass()).toEqual(['Ada: issue #1']);
  });
});

describe("Claude's usage limit", () => {
  const LIMIT_RESETS_IN = 60 * MINUTE;
  const MARGIN = 30_000; // the office starts again half a minute after the reset

  it('(until #125) stops new work on every floor, for every coding agent and the CEO, until after the reset', async () => {
    const { office, floor, hire, addPull, schedulePass } = await openOffice(TODO, WEATHER);
    hire('Ada', 'idle', { cli: 'codex' });
    hire('Ben', 'idle', { cli: 'opencode' });
    hire('Cleo', 'idle', { repoId: WEATHER });
    addPull(11, 'queued');
    floor(TODO).issues = [issue(1)];
    floor(WEATHER).issues = [issue(2)];
    office.state.ceo.queue = [managerAsks()];
    const resetsAt = Date.now() + LIMIT_RESETS_IN;
    office.pauseForLimit(resetsAt);
    for (const moment of [Date.now(), resetsAt, resetsAt + MARGIN - 1]) {
      vi.setSystemTime(moment);
      expect(schedulePass()).toEqual([]);
      expect(office.state.ceo).toMatchObject({ job: null, queue: [{ kind: 'chat' }] });
    }
    vi.setSystemTime(resetsAt + MARGIN);
    expect(schedulePass().sort()).toEqual(['Ada: qa #11', 'Ben: issue #1', 'Cleo: issue #2']); // which floor is first is not the point here
    expect(office.state.ceo).toMatchObject({ job: { kind: 'chat' }, queue: [] });
  });

  it('(until #125) lasts until the latest reset and reaches the phone once, however many sessions run into it', async () => {
    const { office, floor, hire, schedulePass } = await openOffice(TODO);
    hire('Ada');
    floor(TODO).issues = [issue(1)];
    const resetsAt = Date.now() + LIMIT_RESETS_IN;
    for (const heard of [resetsAt, resetsAt + MINUTE, resetsAt]) office.pauseForLimit(heard);
    vi.setSystemTime(resetsAt + MARGIN);
    expect(schedulePass()).toEqual([]);
    vi.setSystemTime(resetsAt + MINUTE + MARGIN);
    expect(schedulePass()).toEqual(['Ada: issue #1']);
    const aboutUsage = office.state.messages.filter(({ text }) => /usage/i.test(text));
    expect(aboutUsage).toHaveLength(1);
    expect(aboutUsage[0].text).toContain("Claude's usage limit was reached. The office starts no new work until ");
  });

  it('(until #125) is not in the saved file', async () => {
    const { office } = await openOffice(TODO);
    const resetsAt = Date.now() + LIMIT_RESETS_IN;
    office.pauseForLimit(resetsAt);
    await swarm.writeState();
    const saved = await readFile(STATE_FILE, 'utf8');
    expect(saved).toContain('usage limit was reached'); // the phone message: this save came after the pause
    expect(saved).not.toMatch(/"paus/i);
    for (const moment of [resetsAt, resetsAt + MARGIN]) expect(saved).not.toContain(String(moment));
  });
});
