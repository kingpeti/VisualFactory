import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDemoBackend } from '#backend/demo.ts';
import type { PrDetails } from '#repos/github.ts';
import { Swarm } from './swarm.ts';
import type { PullInfo } from '#shared/types.ts';

// The manager's request for changes landing while the office waits on GitHub about the same PR, on a demo floor with
// auto-merge on: the request stands, the PR neither merges nor gets a passed PR's messages and bookkeeping, and only a
// commit QA passed ever merges.

type Internals = {
  state: { qa: object[]; repos: { id: string; floor: number; holdPaths: string[] }[]; messages: { text: string }[]; ceo: { job: object | null } };
  repoRt: Map<string, { pulls: PullInfo[]; fetchedAt?: number; syncing?: boolean }>;
  schedule(): void;
  advanceMerges(repo: unknown): Promise<void>;
  triageRetryQa(target: { floor: number; pr: number }): Promise<string>;
  triageRerunChecks(target: { floor: number; pr: number }): Promise<string>;
};

const PASSED = 'abc1234';
const MOVED = 'def5678';
const NOTE = 'Use three columns';
const FAILING: Partial<PullInfo> = { checks: 'failing', failedChecks: [{ name: 'test', url: 'https://github.com/o/r/actions/runs/123/job/4' }] };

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

/** A promise the test settles: GitHub still being asked. */
function pending<Value>() {
  let settle: (value: Value) => void = () => undefined;
  let fail: (reason: Error) => void = () => undefined;
  const promise = new Promise<Value>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return { promise, settle, fail };
}

/** An auto-merge floor with PR #7 (listed with `overrides`) passed at PASSED; GitHub's head is `github.headSha`. */
async function floor(overrides: Partial<PullInfo> = {}) {
  const backend = createDemoBackend();
  const github = { headSha: PASSED };
  const mergePull = vi.fn(async (_fullName: string, _number: number, _method: string, headSha?: string) => {
    if (headSha && headSha !== github.headSha) throw new Error('gh pr merge failed: GraphQL: Head branch was modified. Review and try the merge again.');
  });
  const prDetails = vi.fn(async (_fullName: string, number: number) => details(number, github.headSha));
  backend.mergePull = mergePull;
  backend.prDetails = prDetails;
  backend.prFiles = vi.fn(async () => ['src/App.tsx']);
  const swarm = new Swarm(backend);
  const notify = vi.spyOn(swarm.notifier, 'notify');
  const view = await swarm.connectRepo('demo-co/pixel-todo');
  const internals = swarm as unknown as Internals;
  const rt = internals.repoRt.get(view.id);
  if (!rt) throw new Error('the demo floor has no runtime');
  swarm.updateRepo(view.id, { autoMerge: true });
  await vi.waitFor(() => expect(rt.syncing).toBeFalsy()); // the syncs so far, so none replaces the pulls below
  backend.listPulls = vi.fn(async () => [pull(7, { headSha: github.headSha })]);
  vi.spyOn(internals, 'schedule').mockImplementation(() => undefined); // the test hands out the work
  const repo = internals.state.repos.find((candidate) => candidate.id === view.id);
  if (!repo) throw new Error('the demo floor is missing');
  const rec = passed(view.id, 7);
  internals.state.qa.push(rec);
  rt.pulls = [pull(7, overrides)];
  /** A merge tick on PR data fetched just now, as after a sync. */
  const tick = () => {
    rt.fetchedAt = Date.now();
    return internals.advanceMerges(repo);
  };
  return { swarm, internals, backend, rt, repo, rec, github, mergePull, prDetails, notify, tick, repoId: view.id };
}

afterEach(() => vi.restoreAllMocks());

describe("auto-merge while the manager's request lands", () => {
  it("don't tell the manager a PR passed and is held when they requested changes while its files were read", async () => {
    const { swarm, internals, backend, repo, rec, mergePull, notify, tick, repoId } = await floor();
    repo.holdPaths = ['migrations/'];
    const files = pending<string[]>();
    const read = vi.fn(() => files.promise);
    backend.prFiles = read;
    const merging = tick();
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    await swarm.requestChanges(repoId, 7, NOTE);
    files.settle(['db/migrations/0007.sql']);
    await merging;
    expect(rec).toMatchObject({ status: 'failed', fixReason: 'manager', heldFor: null });
    expect(internals.state.messages).not.toContainEqual(expect.objectContaining({ text: expect.stringContaining('held for you') }));
    expect(notify.mock.calls.some(([event]) => event === 'needsHuman')).toBe(false);
    expect(mergePull).not.toHaveBeenCalled();
  });

  it("leave no auto-merge problem on a PR the manager requested changes on while its files were read", async () => {
    const { swarm, backend, repo, rec, tick, repoId } = await floor();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    repo.holdPaths = ['migrations/'];
    const files = pending<string[]>();
    const read = vi.fn(() => files.promise);
    backend.prFiles = read;
    const merging = tick();
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    await swarm.requestChanges(repoId, 7, NOTE);
    files.fail(new Error('gh: API rate limit exceeded'));
    await merging;
    expect(rec).toMatchObject({ status: 'failed', fixReason: 'manager', mergeNote: null });
  });

  it.each([
    ['starts', false],
    ['fails', true],
  ])("keep the manager's request and instructions when a failed check's re-run %s meanwhile", async (_outcome, fails) => {
    const { swarm, backend, rec, tick, repoId } = await floor(FAILING);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const rerun = pending<void>();
    const asked = vi.fn(() => rerun.promise);
    backend.rerunFailedJobs = asked;
    const merging = tick();
    await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
    await swarm.requestChanges(repoId, 7, NOTE);
    if (fails) rerun.fail(new Error('gh api failed: HTTP 502'));
    else rerun.settle();
    await merging;
    expect(rec).toMatchObject({ status: 'failed', fixReason: 'manager', fixInstructions: `From the manager: ${NOTE}`, mergeFixes: 0, mergeNote: null, rerunSha: null });
  });

  it('refuse a change request, a QA retry and a second merge while auto-merge waits on GitHub, and take them once it failed', async () => {
    const { swarm, rec, mergePull, tick, repoId } = await floor();
    const squash = pending<void>();
    mergePull.mockImplementationOnce(() => squash.promise);
    const merging = tick();
    await vi.waitFor(() => expect(mergePull).toHaveBeenCalledOnce());
    const busy = { status: 409, message: expect.stringContaining('being merged') };
    await expect(swarm.requestChanges(repoId, 7, NOTE)).rejects.toMatchObject(busy);
    await expect(swarm.sendToQa(repoId, 7)).rejects.toMatchObject(busy);
    await expect(swarm.mergePull(repoId, 7)).rejects.toMatchObject(busy); // the second merge leaves the first one's claim alone
    await expect(swarm.requestChanges(repoId, 7, NOTE)).rejects.toMatchObject(busy);
    expect(mergePull).toHaveBeenCalledOnce();
    expect(rec).toMatchObject({ status: 'passed', fixReason: null, round: 1 });
    squash.fail(new Error('gh pr merge failed: Base branch was modified. Review and try the merge again.'));
    await merging;
    await swarm.requestChanges(repoId, 7, NOTE);
    expect(rec).toMatchObject({ status: 'failed', fixReason: 'manager' });
  });

  it('refuse a change request whose read of GitHub ends after auto-merge started merging', async () => {
    const { swarm, rec, mergePull, prDetails, tick, repoId } = await floor();
    const read = pending<PrDetails>();
    prDetails.mockImplementationOnce(() => read.promise);
    const requesting = swarm.requestChanges(repoId, 7, NOTE);
    await vi.waitFor(() => expect(prDetails).toHaveBeenCalledOnce());
    const squash = pending<void>();
    mergePull.mockImplementationOnce(() => squash.promise);
    const merging = tick();
    await vi.waitFor(() => expect(mergePull).toHaveBeenCalledOnce());
    read.settle(details(7, PASSED));
    await expect(requesting).rejects.toMatchObject({ status: 409, message: expect.stringContaining('being merged right now') });
    expect(rec).toMatchObject({ status: 'passed', fixReason: null });
    squash.settle();
    await merging;
  });

  it('refuse a change request whose read of GitHub ends while auto-merge updates the branch, and have QA test the updated head', async () => {
    const { swarm, backend, rec, github, prDetails, tick, repoId } = await floor({ mergeState: 'BEHIND' });
    const read = pending<PrDetails>();
    prDetails.mockImplementationOnce(() => read.promise);
    const requesting = swarm.requestChanges(repoId, 7, NOTE);
    await vi.waitFor(() => expect(prDetails).toHaveBeenCalledOnce());
    const update = pending<void>();
    const updateBranch = vi.fn(() => update.promise);
    backend.updateBranch = updateBranch;
    const merging = tick();
    await vi.waitFor(() => expect(updateBranch).toHaveBeenCalledOnce());
    read.settle(details(7, PASSED)); // the head before the update: a request taken now would ask to change that
    await expect(requesting).rejects.toMatchObject({ status: 409, message: expect.stringContaining('being brought up to date with main right now') });
    await expect(swarm.sendToQa(repoId, 7)).rejects.toMatchObject({ status: 409 });
    expect(rec).toMatchObject({ status: 'passed', fixReason: null });
    github.headSha = MOVED;
    prDetails.mockRejectedValueOnce(new Error('gh: API rate limit exceeded')); // the update landed either way
    update.settle();
    await merging;
    expect(rec).toMatchObject({ status: 'queued', fixReason: null, round: 2 });
  });

  it("refuse a change request while the manager's Merge updates the branch, and have QA test the updated head", async () => {
    const { swarm, backend, rec, github, mergePull, prDetails, repoId } = await floor();
    mergePull.mockRejectedValueOnce(new Error('gh pr merge failed: the head branch is not up to date with the base branch'));
    prDetails.mockResolvedValueOnce({ ...details(7, PASSED), mergeState: 'BEHIND' });
    const update = pending<void>();
    const updateBranch = vi.fn(() => update.promise);
    backend.updateBranch = updateBranch;
    const merging = swarm.mergePull(repoId, 7);
    await vi.waitFor(() => expect(updateBranch).toHaveBeenCalledOnce());
    await expect(swarm.requestChanges(repoId, 7, NOTE)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('being brought up to date with main right now') });
    expect(rec).toMatchObject({ status: 'passed', fixReason: null });
    github.headSha = MOVED;
    update.settle();
    await expect(merging).rejects.toMatchObject({ status: 409, message: expect.stringContaining('QA is testing it again') });
    expect(rec).toMatchObject({ status: 'queued', fixReason: null, round: 2 });
  });

  it("refuse a change request while the manager's Merge waits on GitHub, and take one once GitHub refused it", async () => {
    const { swarm, rec, mergePull, repoId } = await floor();
    const merge = pending<void>();
    mergePull.mockImplementationOnce(() => merge.promise);
    const merging = swarm.mergePull(repoId, 7);
    await vi.waitFor(() => expect(mergePull).toHaveBeenCalledOnce());
    await expect(swarm.requestChanges(repoId, 7, NOTE)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('being merged right now') });
    expect(rec).toMatchObject({ status: 'passed', fixReason: null });
    merge.fail(new Error('gh pr merge failed: Base branch was modified. Review and try the merge again.'));
    await expect(merging).rejects.toThrow('Base branch was modified');
    await swarm.requestChanges(repoId, 7, NOTE);
    expect(rec).toMatchObject({ status: 'failed', fixReason: 'manager' });
  });

  it('hold a PR by hold paths saved while a merge method was tried, instead of trying the next one', async () => {
    const { swarm, backend, rec, mergePull, tick, repoId } = await floor();
    backend.prFiles = vi.fn(async () => ['docs/setup.md']);
    const squash = pending<void>();
    mergePull.mockImplementationOnce(() => squash.promise);
    const merging = tick();
    await vi.waitFor(() => expect(mergePull).toHaveBeenCalledOnce());
    swarm.updateRepo(repoId, { holdPaths: ['docs/'] });
    squash.fail(new Error('gh pr merge failed: Squash merges are not allowed on this repository.'));
    await merging;
    expect(mergePull).toHaveBeenCalledOnce();
    expect(rec).toMatchObject({ status: 'passed', heldFor: 'docs/setup.md' });
  });

  it("leave a stuck PR as it is when the tester the manager picked can't take it", async () => {
    const { swarm, rec, repoId } = await floor(FAILING);
    Object.assign(rec, { status: 'needs-human', fixReason: 'checks', sessionFailures: 2 });
    const tester = swarm.hireAgent(repoId, { cli: 'opencode' }); // whose version this office hasn't read
    await expect(swarm.sendToQa(repoId, 7, tester.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("can't take work") });
    expect(rec).toMatchObject({ status: 'needs-human', round: 1, fixReason: 'checks', sessionFailures: 2 });
  });

  it("refuse a Retry QA, a Send back and the CEO's check re-run while the manager's Merge anyway waits on GitHub", async () => {
    const { swarm, internals, backend, rec, mergePull, repoId } = await floor(FAILING);
    Object.assign(rec, { status: 'needs-human', fixReason: 'checks' });
    internals.state.ceo.job = { kind: 'triage', repoId, prNumber: 7, at: Date.now() };
    const target = { floor: internals.state.repos.find((candidate) => candidate.id === repoId)?.floor ?? 0, pr: 7 };
    const rerun = vi.fn(async () => undefined);
    backend.rerunFailedJobs = rerun;
    const merge = pending<void>();
    mergePull.mockImplementationOnce(() => merge.promise);
    const merging = swarm.mergePull(repoId, 7);
    await vi.waitFor(() => expect(mergePull).toHaveBeenCalledOnce());
    const busy = { status: 409, message: expect.stringContaining('being merged right now') };
    await expect(swarm.sendToQa(repoId, 7)).rejects.toMatchObject(busy);
    await expect(swarm.sendBackToDev(repoId, 7, 'Fix the flaky test')).rejects.toMatchObject(busy);
    await expect(internals.triageRerunChecks(target)).rejects.toMatchObject(busy);
    expect(rerun).not.toHaveBeenCalled(); // GitHub re-ran nothing for a refused re-run
    expect(rec).toMatchObject({ status: 'needs-human', round: 1, fixReason: 'checks' });
    merge.settle();
    await merging;
  });

  it("leave a stuck PR the manager started merging while the CEO's check re-run was asked as they left it", async () => {
    const { swarm, internals, backend, rec, mergePull, repoId } = await floor(FAILING);
    Object.assign(rec, { status: 'needs-human', fixReason: 'checks' });
    internals.state.ceo.job = { kind: 'triage', repoId, prNumber: 7, at: Date.now() };
    const target = { floor: internals.state.repos.find((candidate) => candidate.id === repoId)?.floor ?? 0, pr: 7 };
    const rerun = pending<void>();
    const asked = vi.fn(() => rerun.promise);
    backend.rerunFailedJobs = asked;
    const triage = internals.triageRerunChecks(target);
    await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
    const merge = pending<void>();
    mergePull.mockImplementationOnce(() => merge.promise);
    const merging = swarm.mergePull(repoId, 7);
    await vi.waitFor(() => expect(mergePull).toHaveBeenCalledOnce());
    rerun.settle();
    await expect(triage).resolves.toContain('stays as they left it');
    expect(rec).toMatchObject({ status: 'needs-human', round: 1 });
    merge.settle();
    await merging;
  });

  it('try no other merge method, and raise no alert, once the PR left passed during a merge', async () => {
    const { swarm, internals, rec, mergePull, tick, repoId } = await floor();
    const squash = pending<void>();
    mergePull.mockImplementationOnce(() => squash.promise);
    const merging = tick();
    await vi.waitFor(() => expect(mergePull).toHaveBeenCalledOnce());
    Object.assign(rec, { status: 'queued' }); // e.g. a sync saw a new head and re-queued it
    squash.fail(new Error('gh pr merge failed: Squash merges are not allowed on this repository.'));
    await merging;
    expect(mergePull).toHaveBeenCalledOnce();
    expect(rec).toMatchObject({ status: 'queued', mergeRetryAt: null, alerted: false });
    expect(internals.state.messages).not.toContainEqual(expect.objectContaining({ text: expect.stringContaining("GitHub won't merge it") }));
    Object.assign(rec, { status: 'passed' }); // the merge's claim went with it
    await swarm.requestChanges(repoId, 7, NOTE);
    expect(rec).toMatchObject({ status: 'failed', fixReason: 'manager' });
  });
});

describe('the pass a record keeps outside passed', () => {
  it("merge only the commit QA passed on the manager's Merge while the PR is back in QA, without another round", async () => {
    const { swarm, rec, github, mergePull, repoId } = await floor();
    Object.assign(rec, { status: 'queued', round: 2, retests: 1 }); // the moved head's retest keeps the pass
    github.headSha = MOVED;
    await expect(swarm.mergePull(repoId, 7)).rejects.toMatchObject({ status: 409, message: "QA hasn't passed the PR's latest commits yet; merge it once QA passes them" });
    expect(mergePull).toHaveBeenCalledWith('demo-co/pixel-todo', 7, 'squash', PASSED);
    expect(rec).toMatchObject({ status: 'queued', round: 2, retests: 1 });
    github.headSha = PASSED;
    await swarm.mergePull(repoId, 7);
    expect(mergePull).toHaveBeenLastCalledWith('demo-co/pixel-todo', 7, 'squash', PASSED);
  });

  it("let the manager's Merge anyway on a stuck PR merge its current head, though QA once passed an older one", async () => {
    const { swarm, rec, github, mergePull, repoId } = await floor();
    Object.assign(rec, { status: 'needs-human', round: 2, retests: 1, escalated: true }); // e.g. the moved head's QA was stopped
    github.headSha = MOVED;
    await swarm.mergePull(repoId, 7);
    expect(mergePull).toHaveBeenCalledWith('demo-co/pixel-todo', 7, 'squash', undefined);
  });

  it("refuse a change request with a 502 when GitHub can't say which commit the PR is on, and keep the pass", async () => {
    const { swarm, rec, prDetails, repoId } = await floor();
    prDetails.mockRejectedValue(new Error('gh: API rate limit exceeded'));
    await expect(swarm.requestChanges(repoId, 7, NOTE)).rejects.toMatchObject({ status: 502, message: expect.stringContaining('API rate limit exceeded') });
    expect(rec).toMatchObject({ status: 'passed', fixReason: null, retests: 0 });
    // An ordinary send-back records no head, so the last sync's view of the PR still does for it.
    Object.assign(rec, { status: 'needs-human' });
    await swarm.sendBackToDev(repoId, 7, 'Try a smaller fix');
    expect(rec).toMatchObject({ status: 'failed', fixReason: 'qa' });
  });

  it("refuse the CEO's QA retry when GitHub can't say whether the manager's changes arrived, whatever the last sync listed", async () => {
    const { swarm, internals, rt, rec, github, prDetails, repoId } = await floor();
    await swarm.requestChanges(repoId, 7, NOTE);
    Object.assign(rec, { status: 'needs-human' }); // e.g. fix sessions that pushed nothing
    internals.state.ceo.job = { kind: 'triage', repoId, prNumber: 7, at: Date.now() };
    const target = { floor: internals.state.repos.find((candidate) => candidate.id === repoId)?.floor ?? 0, pr: 7 };
    rt.pulls = [pull(7, { headSha: MOVED })]; // a listing GitHub no longer agrees with
    prDetails.mockRejectedValueOnce(new Error('gh: API rate limit exceeded'));
    await expect(internals.triageRetryQa(target)).rejects.toMatchObject({ status: 502 });
    expect(rec).toMatchObject({ status: 'needs-human', fixReason: 'manager', requestedSha: PASSED });
    github.headSha = MOVED; // the changes did arrive, and GitHub says so
    await expect(internals.triageRetryQa(target)).resolves.toContain('queued for QA');
    expect(rec).toMatchObject({ status: 'queued' });
  });

  it("leave a stuck PR the manager sent back while the CEO's check re-run started with the developer, not passed", async () => {
    const { swarm, internals, backend, rec, repoId } = await floor(FAILING);
    Object.assign(rec, { status: 'needs-human', fixReason: 'checks' }); // its merge fixes ran out
    internals.state.ceo.job = { kind: 'triage', repoId, prNumber: 7, at: Date.now() };
    const target = { floor: internals.state.repos.find((candidate) => candidate.id === repoId)?.floor ?? 0, pr: 7 };
    const rerun = pending<void>();
    const asked = vi.fn(() => rerun.promise);
    backend.rerunFailedJobs = asked;
    const triage = internals.triageRerunChecks(target);
    await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
    await swarm.sendBackToDev(repoId, 7, 'Fix the flaky test');
    rerun.settle();
    await expect(triage).resolves.toContain('stays as they left it');
    expect(rec).toMatchObject({ status: 'failed', fixReason: 'qa', fixInstructions: 'From the manager: Fix the flaky test' });
  });
});
