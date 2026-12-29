import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudError } from '#cloud/box.ts';
import { createDemoBackend } from '#backend/demo.ts';
import { fixOutcome } from '#pipeline/fixOutcome.ts';
import type { PrDetails } from '#repos/github.ts';
import { HttpError } from '#core/httpError.ts';
import { Swarm } from './swarm.ts';
import type { PullInfo } from '#shared/types.ts';

// A passed PR whose head moved after QA's sign-off goes back to QA, on a demo floor: the merge commit of a branch the
// office updated, the manager's Merge on a hand-merge floor, and a sync that sees new commits there.
// And the manager's request for changes on a passed PR, which goes to a developer before QA tests it again.

interface QaRecordLike {
  repoId: string;
  prNumber: number;
  status: string;
  round: number;
  retests: number;
  passedSha: string | null;
  updatedAt: number;
}
type Internals = {
  state: { qa: QaRecordLike[]; repos: { id: string }[] };
  repoRt: Map<string, { pulls: PullInfo[]; fetchedAt?: number; syncing?: boolean }>;
  advanceMerges(repo: unknown): Promise<void>;
};
/** What a QA start needs: the session itself and the desk are stubbed, so only the prompt is built. */
type QaInternals = {
  state: { agents: { name: string }[] };
  schedule(): void;
  setQa(rec: unknown, patch: object): void;
  prepare(...args: unknown[]): Promise<{ cwd: string; deps: null } | null>;
  startAgentSession(...args: unknown[]): void;
  runQa(agent: unknown, repo: unknown, rec: unknown): Promise<void>;
};
/** What a finished fix session and the CEO's triage need. */
type FixInternals = QaInternals & {
  state: { repos: { id: string; floor: number }[]; messages: { from: string; text: string }[]; ceo: { job: object | null; queue: { kind: string }[] } };
  onFixFinished(agent: unknown, repo: unknown, result: object): Promise<void>;
  triageRetryQa(target: { floor: number; pr: number }): Promise<string>;
  triageRerunChecks(target: { floor: number; pr: number }): Promise<string>;
};

const PASSED = 'abc1234';
const MOVED = 'def5678';

const pull = (number: number, overrides: Partial<PullInfo> = {}): PullInfo => ({
  number,
  title: `PR ${number}`,
  url: `https://example.test/pull/${number}`,
  headRefName: `swarm/issue-${number}-luna`,
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  reviewDecision: null,
  closesIssues: [],
  createdAt: new Date().toISOString(),
  mergedAt: null,
  additions: 1,
  deletions: 1,
  checks: 'passing',
  headSha: PASSED,
  mergeState: 'CLEAN',
  failedChecks: [],
  pendingChecks: [],
  labels: [],
  ...overrides,
});

const details = (number: number, headSha: string): PrDetails => ({
  number,
  title: `PR ${number}`,
  body: '',
  url: `https://example.test/pull/${number}`,
  headRefName: `swarm/issue-${number}-luna`,
  headSha,
  isCrossRepository: false,
  closesIssues: [],
  state: 'OPEN',
  mergeable: 'MERGEABLE',
  mergeState: 'CLEAN',
  checks: 'passing',
  checkNames: [],
  failedChecks: [],
  pendingChecks: [],
});

/** A QA record that passed the PR at PASSED in its first round. */
const passed = (repoId: string, prNumber: number) => ({
  repoId,
  prNumber,
  status: 'passed',
  round: 1,
  devAgentId: null,
  qaAgentId: null,
  summary: null,
  checks: [],
  commentUrl: null,
  mergeNote: null,
  heldFor: null,
  updatedAt: 1,
  issueNumber: null,
  devSessionId: null,
  fixInstructions: null,
  sessionFailures: 0,
  testedSha: PASSED,
  passedSha: PASSED,
  fixReason: null,
  mergeFixes: 0,
  retests: 0,
  preQa: null,
  noChangeSha: null,
  pendingSince: null,
  mergeRetryAt: null,
  alerted: false,
  rerunSha: null,
  rerunAt: null,
  qaChecks: null,
  stuckWhy: null,
  triages: 0,
  escalated: false,
});

/** A demo floor (auto-merge as given) with PR #7 passed at PASSED; GitHub says its head is now `head`. */
async function floor(autoMerge: boolean, head: string) {
  const backend = createDemoBackend();
  const mergePull = vi.fn(async (_fullName: string, _number: number, _method: string, headSha?: string) => {
    if (headSha && headSha !== head) throw new Error('gh pr merge failed: GraphQL: Head branch was modified. Review and try the merge again.');
  });
  backend.mergePull = mergePull;
  backend.updateBranch = vi.fn(async () => undefined);
  backend.prDetails = vi.fn(async (_fullName: string, number: number) => details(number, head));
  vi.spyOn(backend.machines, 'head').mockResolvedValue(head); // what every desk gets
  const swarm = new Swarm(backend);
  const view = await swarm.connectRepo('demo-co/pixel-todo');
  const internals = swarm as unknown as Internals;
  const rt = internals.repoRt.get(view.id);
  if (!rt) throw new Error('the demo floor has no runtime');
  swarm.updateRepo(view.id, { autoMerge });
  await vi.waitFor(() => expect(rt.syncing).toBeFalsy()); // the syncs so far, so none replaces the pulls below
  backend.listPulls = vi.fn(async () => [pull(7, { headSha: head })]);
  const rec = passed(view.id, 7);
  internals.state.qa.push(rec);
  const repo = internals.state.repos.find((candidate) => candidate.id === view.id);
  return { swarm, backend, internals, rt, repo, rec, mergePull, repoId: view.id };
}

const requeued = { status: 'queued', round: 2, retests: 1, passedSha: PASSED };

/** The prompt QA's next session on the record would get: a hired tester, with the desk and the session stubbed. */
async function qaPromptFor(swarm: Swarm, office: QaInternals, repoId: string, repo: unknown, rec: unknown): Promise<string> {
  swarm.hireAgent(repoId, { name: 'Quinn', host: 'local' });
  const tester = office.state.agents.find((agent) => agent.name === 'Quinn');
  vi.spyOn(office, 'prepare').mockResolvedValue({ cwd: process.cwd(), deps: null });
  const startSession = vi.spyOn(office, 'startAgentSession').mockImplementation(() => undefined);
  await office.runQa(tester, repo, rec);
  return String(startSession.mock.calls.at(-1)?.[3]);
}

/** What is needed to follow a run through its desk, which is prepared for real (the demo's machines). */
type DeskInternals = Omit<QaInternals, 'state'> & {
  state: { agents: { id: string; name: string; status: string }[]; messages: { text: string }[] };
  beginTask(agent: unknown, patch: object, banner: string, preparing: string): void;
  installDeps(...args: unknown[]): Promise<string>;
  restoreDesk(agent: unknown, repo: unknown): Promise<string | null>;
  runFix(agent: unknown, repo: unknown, rec: unknown): Promise<void>;
  runTask(agent: unknown, repo: unknown, issue: object): Promise<void>;
  startPipelineWork(repo: unknown): boolean;
};

/** A floor with PR #7 queued for QA and a free tester; only the session is stubbed, and the demo's wait for a desk. */
async function deskFloor() {
  const { swarm, backend, internals, repo, rec, repoId } = await floor(true, MOVED);
  const office = internals as unknown as DeskInternals;
  vi.spyOn(office, 'schedule').mockImplementation(() => undefined);
  vi.spyOn(backend.machines, 'prepareDesk').mockResolvedValue('/demo/desk');
  const startSession = vi.spyOn(office, 'startAgentSession').mockImplementation(() => undefined);
  swarm.hireAgent(repoId, { name: 'Quinn', host: 'local' });
  const tester = office.state.agents.find((agent) => agent.name === 'Quinn');
  if (!tester) throw new Error('nobody was hired');
  rec.status = 'queued';
  return { swarm, backend, office, startSession, tester, repo, rec };
}

afterEach(() => vi.restoreAllMocks());

describe('re-QA when a passed PR moves', () => {
  it('send the merge commit of a branch auto-merge updated back to QA instead of merging it untested', async () => {
    const { internals, rt, repo, rec, mergePull } = await floor(true, MOVED);
    rt.pulls = [pull(7, { mergeState: 'BEHIND' })];
    rt.fetchedAt = Date.now();
    await internals.advanceMerges(repo);
    expect(rec).toMatchObject(requeued);
    expect(mergePull).not.toHaveBeenCalled();
  });

  it("refuse the manager's Merge with a 409 when commits arrived after QA passed, and test them", async () => {
    const { swarm, rec, mergePull, repoId } = await floor(false, MOVED);
    const refusal = await swarm.mergePull(repoId, 7).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(HttpError);
    expect(refusal).toMatchObject({ status: 409, message: 'New commits arrived after QA passed; QA is testing them again' });
    expect(mergePull).toHaveBeenCalledWith('demo-co/pixel-todo', 7, 'squash', PASSED);
    expect(rec).toMatchObject(requeued);
  });

  it("merge exactly the commit QA passed when it is still the PR's head", async () => {
    const { swarm, rec, mergePull, repoId } = await floor(false, PASSED);
    await swarm.mergePull(repoId, 7);
    expect(mergePull).toHaveBeenCalledWith('demo-co/pixel-todo', 7, 'squash', PASSED);
    expect(rec).toMatchObject({ round: 1, retests: 0 });
  });

  it("pass GitHub's refusal on, without a QA round, when the head didn't move", async () => {
    const { swarm, rec, mergePull, repoId } = await floor(false, PASSED);
    mergePull.mockRejectedValueOnce(new Error('gh pr merge failed: Head branch is out of date'));
    await expect(swarm.mergePull(repoId, 7)).rejects.toThrow('Head branch is out of date');
    expect(rec).toMatchObject({ status: 'passed', round: 1, passedSha: PASSED });
  });

  it('merge a PR without a QA record as before, at whatever its head is', async () => {
    const { swarm, internals, mergePull, repoId } = await floor(false, MOVED);
    internals.state.qa = [];
    await swarm.mergePull(repoId, 7);
    expect(mergePull).toHaveBeenCalledWith('demo-co/pixel-todo', 7, 'squash', undefined);
  });

  it('send a passed PR with new commits back to QA on a hand-merge floor once, not on every sync', async () => {
    const { swarm, rec, repoId } = await floor(false, MOVED);
    await swarm.syncRepo(repoId);
    expect(rec).toMatchObject(requeued);
    await swarm.syncRepo(repoId);
    expect(rec).toMatchObject({ round: 2, retests: 1 });
  });

  it("give a passed PR's conflict fix the focused conflict review at its next QA start, not a failed round's re-check", async () => {
    const { swarm, internals, rt, repo, rec, repoId } = await floor(true, MOVED);
    const office = internals as unknown as QaInternals;
    vi.spyOn(office, 'schedule').mockImplementation(() => undefined); // the test hands out the work
    rt.pulls = [pull(7, { mergeable: 'CONFLICTING', mergeState: 'DIRTY' })];
    rt.fetchedAt = Date.now();
    await internals.advanceMerges(repo);
    expect(rec).toMatchObject({ status: 'failed', fixReason: 'conflict', passedSha: PASSED });
    office.setQa(rec, fixOutcome(rec, MOVED, 1).set); // the developer pushed MOVED
    rt.pulls = [pull(7, { headSha: MOVED })];
    rt.fetchedAt = Date.now();
    await internals.advanceMerges(repo);
    expect(rec).toMatchObject(requeued);

    const prompt = await qaPromptFor(swarm, office, repoId, repo, rec);
    expect(prompt).toContain('QA passed it before, but since then the branch was updated with main to resolve merge conflicts');
    expect(prompt).toContain(`git log --merges ${PASSED}..HEAD ^origin/main)`);
    expect(prompt).not.toContain('This is a re-test after fixes');
  });

  it('review everything since the last pass when QA was given a later head but never passed it', async () => {
    const { swarm, internals, repo, rec, repoId } = await floor(true, MOVED);
    const office = internals as unknown as QaInternals;
    vi.spyOn(office, 'schedule').mockImplementation(() => undefined);
    // Re-tested at UNREVIEWED, QA gave up on it, then a conflict fix pushed MOVED and came back to QA.
    const UNREVIEWED = '0a1b2c3';
    Object.assign(rec, { status: 'queued', round: 3, retests: 2, testedSha: UNREVIEWED, fixReason: 'conflict' });
    const prompt = await qaPromptFor(swarm, office, repoId, repo, rec);
    expect(prompt).toContain(`git log --no-merges -p ${PASSED}..HEAD ^origin/main)`);
    expect(prompt).not.toContain(UNREVIEWED);
  });

  it('give QA every issue the PR resolves, and the commit its checks are from', async () => {
    const { swarm, backend, internals, repo, rec, repoId } = await floor(true, MOVED);
    const office = internals as unknown as QaInternals;
    vi.spyOn(office, 'schedule').mockImplementation(() => undefined);
    // Its branch is behind; GitHub doesn't answer right after the update, and the branch is still where it was later.
    backend.prDetails = vi.fn(async () => details(7, MOVED))
      .mockResolvedValueOnce({ ...details(7, MOVED), mergeState: 'BEHIND', closesIssues: [12, 13], closesElsewhere: 1 })
      .mockRejectedValueOnce(new Error('HTTP 502'));
    backend.issueDetails = async (_fullName, number) => {
      if (number === 13) throw new Error('HTTP 502');
      return { title: `Issue ${number}`, body: `Text of ${number}` };
    };
    const prompt = await qaPromptFor(swarm, office, repoId, repo, rec);
    expect(prompt).toContain(`GitHub checks on commit ${MOVED} (`);
    expect(prompt).toContain('Linked issue #12: Issue 12\nText of 12');
    expect(prompt).toContain('Linked issue #13: the office has no text of it');
    expect(prompt).toContain('It also closes issues of other repositories (1): the office has no text of them');
    expect(backend.updateBranch).toHaveBeenCalledWith('demo-co/pixel-todo', 7);
    expect(prompt).toContain('Linked issue #7: Issue 7'); // its branch's
  });

  it("leave out the issue a fork's branch is named after: that number is the fork's", async () => {
    const { swarm, backend, internals, repo, rec, repoId } = await floor(true, MOVED);
    const office = internals as unknown as QaInternals;
    vi.spyOn(office, 'schedule').mockImplementation(() => undefined);
    backend.prDetails = vi.fn(async () => ({ ...details(7, MOVED), isCrossRepository: true, closesIssues: [12] }));
    const prompt = await qaPromptFor(swarm, office, repoId, repo, rec);
    expect(prompt).toContain('Linked issue #12');
    expect(prompt).not.toContain('Linked issue #7');
  });

  it('quote ten issues at most, and name the others', async () => {
    const { swarm, backend, internals, repo, rec, repoId } = await floor(true, MOVED);
    const office = internals as unknown as QaInternals;
    vi.spyOn(office, 'schedule').mockImplementation(() => undefined);
    const closesIssues = Array.from({ length: 12 }, (_unused, index) => 20 + index);
    backend.prDetails = vi.fn(async () => ({ ...details(7, MOVED), closesIssues }));
    const issueDetails = vi.fn(async (_fullName: string, number: number) => ({ title: `Issue ${number}`, body: '' }));
    backend.issueDetails = issueDetails;
    const prompt = await qaPromptFor(swarm, office, repoId, repo, rec);
    expect(issueDetails).toHaveBeenCalledTimes(10);
    expect(prompt).toContain('Linked issue #7: Issue 7'); // its branch's comes first
    expect(prompt).toContain('Linked issue #28: Issue 28');
    expect(prompt).toContain('Linked issue #31: the office has no text of it');
  });

  it("quote the record's issue when the office's own PR names none, but not on a fork's", async () => {
    const { swarm, backend, internals, repo, rec, repoId } = await floor(true, MOVED);
    const office = internals as unknown as QaInternals;
    vi.spyOn(office, 'schedule').mockImplementation(() => undefined);
    Object.assign(rec, { issueNumber: 12, devAgentId: 'someone' });
    const unnamed = { ...details(7, MOVED), headRefName: 'feature/x' };
    backend.prDetails = vi.fn(async () => unnamed);
    expect(await qaPromptFor(swarm, office, repoId, repo, rec)).toContain('Linked issue #12');
    backend.prDetails = vi.fn(async () => ({ ...unnamed, isCrossRepository: true }));
    expect(await qaPromptFor(swarm, office, repoId, repo, rec)).not.toContain('Linked issue');
  });

  it('start over when the desk got another commit than the one looked up: the checks would be the wrong ones', async () => {
    const { swarm, office, backend, startSession, tester, repo, rec } = await deskFloor();
    Object.assign(rec, { round: 2, retests: 1, updatedAt: 1000 });
    vi.spyOn(backend.machines, 'head').mockResolvedValue('9f8e7d6');
    const broadcast = vi.spyOn(swarm as unknown as { broadcast(event: { type: string; qa?: { updatedAt: number } }): void }, 'broadcast');
    await office.runQa(tester, repo, rec);
    expect(startSession).not.toHaveBeenCalled();
    expect(rec).toMatchObject({ status: 'queued', qaAgentId: null, round: 2, testedSha: PASSED, updatedAt: 1000 }); // keeps its place in line
    expect(broadcast.mock.calls.findLast(([event]) => event.type === 'qa')?.[0].qa?.updatedAt).toBe(1000); // and the tabs know
    backend.prDetails = vi.fn(async () => details(7, '9f8e7d6'));
    await office.runQa(tester, repo, rec);
    expect(startSession.mock.calls[0]?.[3]).toContain('GitHub checks on commit 9f8e7d6 (');
    expect(rec).toMatchObject({ status: 'testing', testedSha: '9f8e7d6' });
  });

  it('wait a while when the desk gets another commit twice in a row, or none can be read', async () => {
    const { office, backend, startSession, tester, repo, rec } = await deskFloor();
    const messages = () => office.state.messages.filter(({ text }) => text.includes('waits 10 minutes'));
    // A good desk in between starts the count over.
    for (const { head, waits } of [{ head: '9f8e7d6', waits: 0 }, { head: MOVED, waits: 0 }, { head: null, waits: 0 }, { head: '9f8e7d6', waits: 1 }]) {
      Object.assign(rec, { status: 'queued', testedSha: PASSED });
      vi.spyOn(backend.machines, 'head').mockImplementation(async () => {
        if (!head) throw new Error('not a git repository');
        return head;
      });
      startSession.mockClear();
      await office.runQa(tester, repo, rec);
      expect(startSession).toHaveBeenCalledTimes(head === MOVED ? 1 : 0);
      expect(rec).toMatchObject(head === MOVED ? { status: 'testing', testedSha: MOVED } : { status: 'queued', qaAgentId: null, testedSha: PASSED });
      expect(messages()).toHaveLength(waits);
    }
    expect(messages()[0].text).toContain('the desk is at commit 9f8e7d6 instead of def5678');

    const runQa = vi.spyOn(office, 'runQa').mockResolvedValue(undefined);
    tester.status = 'idle';
    expect(office.startPipelineWork(repo)).toBe(false);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
    expect(office.startPipelineWork(repo)).toBe(true);
    expect(runQa).toHaveBeenCalledOnce();
  });

  it("don't hold the cloud's trouble against the PR when its commit can't be read", async () => {
    const { office, backend, tester, repo, rec } = await deskFloor();
    rec.updatedAt = 1000;
    vi.spyOn(backend.machines, 'head').mockRejectedValue(new CloudError('Upstash is rate limiting', 'limit'));
    for (const _attempt of [1, 2, 3]) {
      await office.runQa(tester, repo, rec);
      expect(rec).toMatchObject({ status: 'queued', qaAgentId: null, sessionFailures: 0, updatedAt: 1000 });
      expect(tester).toMatchObject({ status: 'error', lastError: 'Upstash is rate limiting' });
    }
    expect(office.state.messages.some(({ text }) => text.includes('waits 10 minutes'))).toBe(false);
  });

  /** The agent is stopped and given issue #5 while something is awaited. */
  const reassign = ({ swarm, office, tester }: Awaited<ReturnType<typeof deskFloor>>) => {
    swarm.stopAgent(tester.id);
    office.beginTask(tester, { task: 'issue', issueNumber: 5, issueTitle: 'Next', prNumber: null, prUrl: null, branch: 'swarm/issue-5-quinn' }, 'Next', 'Checking out…');
  };
  const NEXT_TASK = { status: 'preparing', task: 'issue', issueNumber: 5, issueTitle: 'Next', prUrl: null };

  it.each(['the PR is looked up', "the desk's commit is read", 'its dependencies install'])('leave the agent to a task they were given while %s', async (step) => {
    const desk = await deskFloor();
    const { office, backend, startSession, tester, repo, rec } = desk;
    if (step === 'the PR is looked up') backend.prDetails = vi.fn(async () => (reassign(desk), details(7, MOVED)));
    else if (step === "the desk's commit is read") vi.spyOn(backend.machines, 'head').mockImplementation(async () => (reassign(desk), '9f8e7d6'));
    else vi.spyOn(office, 'installDeps').mockImplementation(async () => (reassign(desk), 'none'));
    await office.runQa(tester, repo, rec);
    expect(startSession).not.toHaveBeenCalled();
    expect(tester).toMatchObject(NEXT_TASK);
    expect(rec).toMatchObject({ status: 'queued', qaAgentId: null });
  });

  it.each(['the PR is looked up', "the failed run's log is fetched"])('and so does a fix, while %s', async (step) => {
    const desk = await deskFloor();
    const { office, backend, startSession, tester, repo, rec } = desk;
    Object.assign(rec, { status: 'failed', devAgentId: tester.id, fixReason: 'checks', fixInstructions: 'build: https://github.com/demo-co/pixel-todo/actions/runs/42/job/1' });
    if (step === 'the PR is looked up') backend.prDetails = vi.fn(async () => (reassign(desk), details(7, MOVED)));
    else backend.failedRunLog = vi.fn(async () => (reassign(desk), ''));
    await office.runFix(tester, repo, rec);
    expect(startSession).not.toHaveBeenCalled();
    expect(tester).toMatchObject(NEXT_TASK);
    expect(rec).toMatchObject({ status: 'failed', devAgentId: tester.id });
  });

  it("and so does an issue's start, while the issue is looked up", async () => {
    const desk = await deskFloor();
    const { office, backend, startSession, tester, repo } = desk;
    backend.issueState = vi.fn(async (): Promise<'OPEN'> => (reassign(desk), 'OPEN'));
    await office.runTask(tester, repo, { number: 4, title: 'Before', body: '', url: 'https://example.test/issues/4', labels: [] });
    expect(startSession).not.toHaveBeenCalled();
    expect(tester).toMatchObject(NEXT_TASK);
  });

  it("wait for the desk of the run let go, so its checkout can't land on the newer one's", async () => {
    const { swarm, office, backend, startSession, tester, repo, rec } = await deskFloor();
    const steps: string[] = [];
    let finishFirst = () => {};
    vi.spyOn(backend.machines, 'prepareDesk').mockImplementation(async () => {
      const name = steps.length ? 'second' : 'first';
      steps.push(`${name} begins`);
      if (name === 'first') await new Promise<void>((resolve) => (finishFirst = resolve));
      steps.push(`${name} is done`);
      return '/demo/desk';
    });
    const first = office.runQa(tester, repo, rec);
    await vi.waitFor(() => expect(steps).toEqual(['first begins']));
    swarm.stopAgent(tester.id);
    const second = office.runQa(tester, repo, rec);
    await new Promise((resolve) => setImmediate(resolve));
    expect(steps).toEqual(['first begins']);
    finishFirst();
    await Promise.all([first, second]);
    expect(steps).toEqual(['first begins', 'first is done', 'second begins', 'second is done']);
    expect(startSession).toHaveBeenCalledOnce();
    expect(rec).toMatchObject({ status: 'testing', qaAgentId: tester.id });
  });

  it('take the issues from the description they get, the one read after a branch update', async () => {
    const { office, backend, startSession, tester, repo, rec } = await deskFloor();
    backend.prDetails = vi.fn(async () => ({ ...details(7, MOVED), closesIssues: [13] }))
      .mockResolvedValueOnce({ ...details(7, MOVED), mergeState: 'BEHIND', closesIssues: [12] });
    backend.issueDetails = async (_fullName, number) => ({ title: `Issue ${number}`, body: `Text of ${number}` });
    await office.runQa(tester, repo, rec);
    const prompt = startSession.mock.calls[0]?.[3];
    expect(prompt).toContain('Text of 13');
    expect(prompt).not.toContain('Text of 12');
  });

  it('leave the PR to a newer run of the same agent', async () => {
    const { swarm, office, backend, startSession, tester, repo, rec } = await deskFloor();
    vi.spyOn(backend.machines, 'head').mockImplementation(async () => {
      swarm.stopAgent(tester.id);
      office.setQa(rec, { status: 'testing', qaAgentId: tester.id });
      office.beginTask(tester, { task: 'qa', prNumber: 7 }, 'QA again', 'Checking out…');
      return MOVED;
    });
    await office.runQa(tester, repo, rec);
    expect(startSession).not.toHaveBeenCalled();
    expect(tester).toMatchObject({ status: 'preparing', task: 'qa' });
    expect(rec).toMatchObject({ status: 'testing', qaAgentId: tester.id });
  });

  it.each([
    { desk: 'at the commit their task is about', head: async () => MOVED, dir: '/demo/desk' },
    { desk: 'at another commit', head: async () => '9f8e7d6', dir: null },
    { desk: 'whose commit nobody can read', head: async () => Promise.reject(new Error('not a git repository')), dir: null },
    { desk: 'of a tester stopped meanwhile', head: null, dir: null },
  ])('go on in a desk set up again only when it is one $desk', async ({ head, dir }) => {
    const { swarm, office, backend, tester, repo, rec } = await deskFloor();
    office.beginTask(tester, { task: 'qa', prNumber: 7, branch: 'qa/pr-7-quinn' }, 'QA', 'Checking out…');
    Object.assign(rec, { status: 'testing', qaAgentId: tester.id, testedSha: MOVED });
    vi.spyOn(backend.machines, 'head').mockImplementation(head ?? (async () => (swarm.stopAgent(tester.id), MOVED)));
    expect(await office.restoreDesk(tester, repo)).toBe(dir);
    // Nobody finished testing that commit: the next one doesn't take it for reviewed.
    expect(rec).toMatchObject(dir ? { status: 'testing', testedSha: MOVED } : { status: 'queued', qaAgentId: null, testedSha: null, passedSha: PASSED });
  });
});

describe('request changes after QA passed', () => {
  it('hand a passed PR to a developer with the note, the old pass kept on record but no longer passed', async () => {
    const { swarm, rt, rec, repoId } = await floor(false, PASSED);
    rt.pulls = [pull(7)];
    await swarm.requestChanges(repoId, 7, 'Use three columns');
    expect(rec).toMatchObject({ status: 'failed', fixReason: 'manager', requestedSha: PASSED, passedSha: PASSED, fixInstructions: 'From the manager: Use three columns', retests: 1 });
  });

  it('refuse, with a warning, a PR that has not passed QA', async () => {
    const { swarm, rt, rec, repoId } = await floor(false, PASSED);
    rt.pulls = [pull(7)];
    rec.status = 'failed';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(swarm.requestChanges(repoId, 7, 'Use three columns')).rejects.toMatchObject({ status: 409 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[refine]'), expect.objectContaining({ pr: 7, status: 'failed' }));
    expect(rec).toMatchObject({ status: 'failed', fixReason: null, retests: 0 });
  });

  it("send a developer's NO CHANGE NEEDED answer to the manager with the reason, not back to QA", async () => {
    const { swarm, internals, rt, repo, rec, repoId } = await floor(false, PASSED);
    const office = internals as unknown as FixInternals;
    vi.spyOn(office, 'schedule').mockImplementation(() => undefined); // the test hands out the work
    rt.pulls = [pull(7)];
    await swarm.requestChanges(repoId, 7, 'Use three columns');
    swarm.hireAgent(repoId, { name: 'Luna', host: 'local' });
    const dev = office.state.agents.find((agent) => agent.name === 'Luna');
    if (!dev) throw new Error('Luna was not hired');
    Object.assign(dev, { status: 'working', task: 'fix', prNumber: 7 });
    office.setQa(rec, { status: 'fixing' });
    await office.onFixFinished(dev, repo, { ok: true, text: 'NO CHANGE NEEDED: the list already has three columns.', costUsd: 0, turns: 1, errors: [] });
    const why = 'the developer says no change is needed: the list already has three columns';
    expect(rec).toMatchObject({ status: 'needs-human', escalated: true, stuckWhy: why, fixReason: 'manager', requestedSha: PASSED });
    expect(office.state.messages.at(-1)).toMatchObject({ from: 'office', text: expect.stringContaining(`needs you: ${why}.`) });
    expect(office.state.ceo.queue).not.toContainEqual(expect.objectContaining({ kind: 'triage' })); // the manager decides
  });

  it("send a NO CHANGE NEEDED answer to the manager when GitHub can't say whether the fix pushed, not to QA", async () => {
    const { swarm, internals, rt, repo, rec, repoId } = await floor(false, PASSED);
    const office = internals as unknown as FixInternals;
    vi.spyOn(office, 'schedule').mockImplementation(() => undefined); // the test hands out the work
    rt.pulls = [pull(7)];
    await swarm.requestChanges(repoId, 7, 'Use three columns');
    const backend = (swarm as unknown as { backend: { prDetails: (fullName: string, number: number) => Promise<PrDetails> } }).backend;
    vi.spyOn(backend, 'prDetails').mockRejectedValue(new Error('gh: API rate limit exceeded'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    swarm.hireAgent(repoId, { name: 'Luna', host: 'local' });
    const dev = office.state.agents.find((agent) => agent.name === 'Luna');
    if (!dev) throw new Error('Luna was not hired');
    Object.assign(dev, { status: 'working', task: 'fix', prNumber: 7 });
    office.setQa(rec, { status: 'fixing' });
    await office.onFixFinished(dev, repo, { ok: true, text: 'NO CHANGE NEEDED: already done.', costUsd: 0, turns: 1, errors: [] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not read the head of'), expect.any(Error));
    // A Merge anyway would ship whatever the head is: the manager hears it couldn't be checked.
    const unknown = "GitHub couldn't say whether the PR has new commits since the request, which QA wouldn't have seen";
    expect(rec).toMatchObject({
      status: 'needs-human',
      escalated: true,
      stuckWhy: `the developer says no change is needed: already done; ${unknown}`,
      mergeNote: `the developer says no change is needed; ${unknown}`,
      fixReason: 'manager',
      requestedSha: PASSED,
    });
  });

  it("send a NO CHANGE NEEDED answer to the manager when the head moved since the request, told about the commits QA hasn't seen, not to QA", async () => {
    const { swarm, internals, rt, repo, rec, repoId } = await floor(false, PASSED);
    const office = internals as unknown as FixInternals;
    vi.spyOn(office, 'schedule').mockImplementation(() => undefined); // the test hands out the work
    rt.pulls = [pull(7)];
    await swarm.requestChanges(repoId, 7, 'Use three columns');
    // Pushed meanwhile (one of two things asked, or someone updated the branch on GitHub): the answer still drops a change.
    const backend = (swarm as unknown as { backend: { prDetails: (fullName: string, number: number) => Promise<PrDetails> } }).backend;
    vi.spyOn(backend, 'prDetails').mockResolvedValue(details(7, MOVED));
    swarm.hireAgent(repoId, { name: 'Luna', host: 'local' });
    const dev = office.state.agents.find((agent) => agent.name === 'Luna');
    if (!dev) throw new Error('Luna was not hired');
    Object.assign(dev, { status: 'working', task: 'fix', prNumber: 7 });
    office.setQa(rec, { status: 'fixing' });
    await office.onFixFinished(dev, repo, { ok: true, text: 'Stacked the list.\nNO CHANGE NEEDED: the footer is already fine.', costUsd: 0, turns: 1, errors: [] });
    const unseen = "the PR has new commits since the request, which QA hasn't seen";
    expect(rec).toMatchObject({
      status: 'needs-human',
      escalated: true,
      stuckWhy: `the developer says no change is needed: the footer is already fine; ${unseen}`,
      mergeNote: `the developer says no change is needed; ${unseen}`,
      fixReason: 'manager',
      requestedSha: PASSED,
    });
  });

  it("refuse the CEO's triage tools that send the commit the manager asked to change back to QA", async () => {
    const { swarm, internals, rt, rec, repoId } = await floor(false, PASSED);
    const office = internals as unknown as FixInternals;
    const backend = (swarm as unknown as { backend: { rerunFailedJobs: (...args: unknown[]) => Promise<void> } }).backend;
    const rerun = vi.spyOn(backend, 'rerunFailedJobs').mockResolvedValue(undefined);
    rt.pulls = [pull(7)];
    await swarm.requestChanges(repoId, 7, 'Use three columns');
    rt.pulls = [pull(7, { checks: 'failing', failedChecks: [{ name: 'test', url: 'https://github.com/o/r/actions/runs/123/job/4' }] })];
    office.setQa(rec, { status: 'needs-human' }); // e.g. fix sessions that pushed nothing
    office.state.ceo.job = { kind: 'triage', repoId, prNumber: 7, at: Date.now() };
    const target = { floor: office.state.repos.find((candidate) => candidate.id === repoId)?.floor ?? 0, pr: 7 };
    const refusal = { status: 409, message: 'PR #7 waits for changes the manager requested; only the manager can send it to QA unchanged.' };
    await expect(office.triageRetryQa(target)).rejects.toMatchObject(refusal);
    await expect(office.triageRerunChecks(target)).rejects.toMatchObject(refusal);
    expect(rerun).not.toHaveBeenCalled();
    expect(rec).toMatchObject({ status: 'needs-human', fixReason: 'manager' });
  });
});

describe('auto-merge while the manager requests changes', () => {
  /** A promise the test settles: GitHub still being asked. */
  function pending<Value>() {
    let settle: (value: Value) => void = () => undefined;
    const promise = new Promise<Value>((resolve) => {
      settle = resolve;
    });
    return { promise, settle };
  }

  it("don't merge a PR sent back for changes while GitHub was asked about it", async () => {
    const { swarm, internals, rt, repo, rec, mergePull, repoId } = await floor(true, PASSED);
    const office = internals as unknown as FixInternals;
    vi.spyOn(office, 'schedule').mockImplementation(() => undefined);
    const backend = (swarm as unknown as { backend: { prDetails: (fullName: string, number: number) => Promise<PrDetails> } }).backend;
    const answer = pending<PrDetails>();
    const asked = vi.fn(() => answer.promise);
    vi.spyOn(backend, 'prDetails').mockImplementationOnce(asked);
    rt.pulls = [pull(7, { mergeable: 'UNKNOWN' })]; // mergeability is asked about the PR itself
    rt.fetchedAt = Date.now();
    const merging = internals.advanceMerges(repo);
    await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
    await swarm.requestChanges(repoId, 7, 'Use three columns');
    office.setQa(rec, { status: 'fixing' });
    answer.settle(details(7, PASSED));
    await merging;
    expect(mergePull).not.toHaveBeenCalled();
    expect(rec).toMatchObject({ status: 'fixing', passedSha: PASSED });
  });

  it("don't weigh a PR sent back for changes while an earlier PR merged as held for the manager", async () => {
    const { swarm, internals, rt, repo, rec, mergePull, repoId } = await floor(true, PASSED);
    const office = internals as unknown as FixInternals;
    vi.spyOn(office, 'schedule').mockImplementation(() => undefined);
    if (!repo) throw new Error('the demo floor is missing');
    Object.assign(repo, { holdPaths: ['migrations/'] });
    const backend = (swarm as unknown as { backend: { prFiles: (fullName: string, number: number) => Promise<string[]> } }).backend;
    backend.prFiles = vi.fn(async (_fullName: string, number: number) => (number === 7 ? ['db/migrations/0007.sql'] : ['src/App.tsx']));
    const merged = pending<void>();
    mergePull.mockImplementationOnce(() => merged.promise);
    internals.state.qa.unshift(passed(repoId, 6));
    rt.pulls = [pull(6), pull(7)];
    rt.fetchedAt = Date.now();
    const merging = internals.advanceMerges(repo);
    await vi.waitFor(() => expect(mergePull).toHaveBeenCalledOnce()); // #6 is merging
    await swarm.requestChanges(repoId, 7, 'Use three columns');
    office.setQa(rec, { status: 'fixing' });
    rt.fetchedAt = Date.now() + 1; // a sync meanwhile listed #7 after the request
    merged.settle();
    await merging;
    expect(rec).toMatchObject({ status: 'fixing', heldFor: null });
    expect(office.state.messages).not.toContainEqual(expect.objectContaining({ text: expect.stringContaining('PR #7 on demo-co/pixel-todo passed QA and is held for you') }));
    expect(mergePull).toHaveBeenCalledOnce();
  });
});
