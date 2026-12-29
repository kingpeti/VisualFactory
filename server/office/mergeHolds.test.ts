import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDemoBackend } from '#backend/demo.ts';
import { HttpError } from '#core/httpError.ts';
import { Swarm } from './swarm.ts';
import type { PullInfo } from '#shared/types.ts';

// Merge holds (shared/holds.ts) on a demo floor with auto-merge on: a held PR passes QA but never merges itself, and
// neither does one whose changed files can't be read (fail closed). The floor's hold paths are checked by Swarm.
// Also what happens to a passed PR that can't merge: repaired while held, left alone on a floor with auto-merge off.

interface QaRecordLike {
  repoId: string;
  prNumber: number;
  status: string;
  heldFor?: string | null;
  mergeNote: string | null;
}
type Internals = {
  state: { qa: QaRecordLike[]; repos: { id: string; holdPaths: string[] }[]; messages: { text: string }[] };
  repoRt: Map<string, { pulls: PullInfo[]; fetchedAt?: number; syncing?: boolean; merging?: boolean }>;
  schedule(): void;
  setQa(rec: QaRecordLike, patch: object): void;
  advanceMerges(repo: unknown): Promise<void>;
};

const SHA = 'abc1234';

const pull = (number: number, labels: string[] = []): PullInfo => ({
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
  headSha: SHA,
  mergeState: 'CLEAN',
  failedChecks: [],
  pendingChecks: [],
  labels,
});

/** A QA record that passed the PR's head, with everything auto-merge needs to merge it. */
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
  testedSha: SHA,
  passedSha: SHA,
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

/**
 * A demo floor with `holdPaths`, auto-merge on unless `autoMerge` is false, and one passed PR (`labels` on it, head
 * `headSha`, `mergeState`) whose files are `files`, after one merge tick.
 */
async function floor(holdPaths: string[], files: () => Promise<string[]>, labels: string[] = [], headSha = SHA, mergeState = 'CLEAN', autoMerge = true) {
  const backend = createDemoBackend();
  const mergePull = vi.fn(async () => undefined);
  backend.mergePull = mergePull;
  backend.prFiles = vi.fn(files);
  const swarm = new Swarm(backend);
  const notify = vi.spyOn(swarm.notifier, 'notify');
  const view = await swarm.connectRepo('demo-co/pixel-todo');
  const internals = swarm as unknown as Internals;
  const rt = internals.repoRt.get(view.id);
  if (!rt) throw new Error('the demo floor has no runtime');
  swarm.updateRepo(view.id, { holdPaths, autoMerge });
  await vi.waitFor(() => expect(rt.syncing).toBeFalsy()); // the syncs so far, so none replaces the pulls below
  const repo = internals.state.repos.find((candidate) => candidate.id === view.id);
  const rec = passed(view.id, 7);
  internals.state.qa.push(rec);
  rt.pulls = [{ ...pull(7, labels), headSha, mergeState }];
  // GitHub's own view of the PR, which updating its branch moves on to a new head.
  const github = { headSha, mergeState };
  const updateBranch = vi.fn(async () => {
    Object.assign(github, { headSha: 'fed9876', mergeState: 'CLEAN' });
  });
  backend.updateBranch = updateBranch;
  backend.prDetails = vi.fn(async (_fullName: string, number: number) => ({ ...pull(number), body: '', isCrossRepository: false, checkNames: [], failedChecks: [], ...github }));
  /** A merge tick on PR data fetched just now, as after a sync. */
  const tick = async () => {
    rt.fetchedAt = Date.now();
    await internals.advanceMerges(repo);
  };
  /** Changes the PR on GitHub, as the next sync would read it. */
  const setPull = (patch: Partial<PullInfo>) => {
    rt.pulls = rt.pulls.map((current) => ({ ...current, ...patch }));
  };
  await tick();
  return { swarm, backend, internals, rt, rec, mergePull, updateBranch, notify, tick, setPull, messages: internals.state.messages, repoId: view.id };
}

afterEach(() => vi.restoreAllMocks());

describe('merge holds', () => {
  it('merge a passed PR whose files match no hold path', async () => {
    const { rec, mergePull } = await floor(['migrations/'], async () => ['src/App.tsx']);
    expect(mergePull).toHaveBeenCalledOnce();
    expect(rec.heldFor).toBeNull();
  });

  it('keep a passed PR that changes a held path, or carries swarm:hold, from merging itself', async () => {
    const byPath = await floor(['migrations/'], async () => ['src/App.tsx', 'db/migrations/0007.sql']);
    expect(byPath.mergePull).not.toHaveBeenCalled();
    expect(byPath.rec.heldFor).toBe('db/migrations/0007.sql');
    const byLabel = await floor([], async () => [], ['swarm:hold']);
    expect(byLabel.mergePull).not.toHaveBeenCalled();
    expect(byLabel.rec.heldFor).toBe('label swarm:hold');
  });

  it('hold a PR by hold paths saved while GitHub was asked about it, instead of merging it', async () => {
    let reads = 0;
    const files = async () => {
      if (!reads++) throw new Error('GitHub is down'); // keeps the first tick from merging
      return ['src/App.tsx', 'docs/setup.md'];
    };
    const { swarm, backend, rec, mergePull, tick, repoId } = await floor(['migrations/'], files, [], SHA, 'UNKNOWN');
    expect(mergePull).not.toHaveBeenCalled();
    backend.prDetails = vi.fn(async (_fullName: string, number: number) => {
      swarm.updateRepo(repoId, { holdPaths: ['docs/'] });
      return { ...pull(number), body: '', isCrossRepository: false, checkNames: [], failedChecks: [], headSha: SHA, mergeState: 'CLEAN' };
    });
    await tick();
    expect(mergePull).not.toHaveBeenCalled();
    expect(rec).toMatchObject({ status: 'passed', heldFor: 'docs/setup.md' });
  });

  it('hold a PR behind its base by hold paths saved while GitHub was asked about it, instead of updating its branch', async () => {
    let reads = 0;
    const files = async () => {
      if (!reads++) throw new Error('GitHub is down'); // keeps the first tick from updating the branch
      return ['src/App.tsx', 'docs/setup.md'];
    };
    const { swarm, backend, rec, updateBranch, tick, repoId } = await floor(['migrations/'], files, [], SHA, 'UNKNOWN');
    backend.prDetails = vi.fn(async (_fullName: string, number: number) => {
      swarm.updateRepo(repoId, { holdPaths: ['docs/'] });
      return { ...pull(number), body: '', isCrossRepository: false, checkNames: [], failedChecks: [], headSha: SHA, mergeState: 'BEHIND' };
    });
    await tick();
    expect(updateBranch).not.toHaveBeenCalled();
    expect(rec).toMatchObject({ status: 'passed', round: 1, heldFor: 'docs/setup.md' });
  });

  it('requeue a head QA never tested without telling the manager it passed and is held', async () => {
    const { rec, mergePull, notify, messages } = await floor(['migrations/'], async () => ['db/migrations/0008.sql'], [], 'def5678');
    expect(mergePull).not.toHaveBeenCalled();
    expect(rec).toMatchObject({ status: 'queued', heldFor: null });
    expect(messages.some((message) => message.text.includes('held for you'))).toBe(false);
    expect(notify.mock.calls.some(([event]) => event === 'needsHuman')).toBe(false);
  });

  it('leave a held PR behind its base as it is: no update, no new QA round, one message', async () => {
    const { rec, updateBranch, notify, tick } = await floor(['migrations/'], async () => ['db/migrations/0007.sql'], [], SHA, 'BEHIND');
    await tick();
    expect(updateBranch).not.toHaveBeenCalled();
    expect(rec).toMatchObject({ status: 'passed', round: 1, heldFor: 'db/migrations/0007.sql', mergeNote: 'behind main: updated when you merge' });
    expect(notify.mock.calls.filter(([event]) => event === 'needsHuman')).toHaveLength(1);
  });

  it("update a held PR behind its base on the manager's merge, and have QA test it again", async () => {
    const { swarm, rec, mergePull, updateBranch, repoId } = await floor(['migrations/'], async () => ['db/migrations/0007.sql'], [], SHA, 'BEHIND');
    mergePull.mockRejectedValueOnce(new Error('gh pr merge failed: the base branch policy prohibits the merge'));
    await expect(swarm.mergePull(repoId, 7)).rejects.toMatchObject({
      status: 409,
      message: 'The branch was behind main: the office updated it and QA is testing it again; merge it once it passes',
    });
    expect(updateBranch).toHaveBeenCalledOnce();
    expect(rec).toMatchObject({ status: 'queued', round: 2 });
  });

  it("say why the manager's merge failed when the branch behind its base can't be updated, and keep it passed", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { swarm, rec, mergePull, updateBranch, repoId } = await floor(['migrations/'], async () => ['db/migrations/0007.sql'], [], SHA, 'BEHIND');
    mergePull.mockRejectedValueOnce(new Error('gh pr merge failed: the base branch policy prohibits the merge'));
    updateBranch.mockRejectedValueOnce(new Error('gh api failed: merge conflict between base and head'));
    await expect(swarm.mergePull(repoId, 7)).rejects.toThrow(/behind main and the office could not update it: .*merge conflict/);
    expect(warn.mock.calls.some(([message]) => /could not update the branch of .*#7/.test(String(message)))).toBe(true);
    expect(rec).toMatchObject({ status: 'passed', round: 1 });
  });

  it('still update a passed PR behind its base that is not held, and have QA test it again', async () => {
    const { rec, mergePull, updateBranch } = await floor(['migrations/'], async () => ['src/App.tsx'], [], SHA, 'BEHIND');
    expect(updateBranch).toHaveBeenCalledOnce();
    expect(mergePull).not.toHaveBeenCalled();
    expect(rec).toMatchObject({ status: 'queued', round: 2 });
  });

  it('fail closed when the changed files cannot be read: no merge, a warning and a note on the card', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { rec, mergePull } = await floor(['migrations/'], async () => {
      throw new Error('gh api failed: HTTP 502');
    });
    expect(mergePull).not.toHaveBeenCalled();
    expect(warn.mock.calls.some(([message]) => /could not read the files .*#7 changes/.test(String(message)))).toBe(true);
    expect(rec.mergeNote).toMatch(/could not read its changed files: .*HTTP 502/);
  });

  it("refuse hold paths over the floor's limits with a 400, and keep them trimmed", async () => {
    const { swarm, repoId } = await floor([], async () => []);
    let refusal: unknown = null;
    try {
      swarm.updateRepo(repoId, { holdPaths: ['x'.repeat(201)] });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(HttpError);
    expect(refusal).toMatchObject({ status: 400 });
    swarm.updateRepo(repoId, { holdPaths: [' migrations/ ', 'migrations/', '*.sql'] });
    expect(swarm.snapshot().repos.find((repo) => repo.id === repoId)?.holdPaths).toEqual(['migrations/', '*.sql']);
  });

  it('stamp every hold-paths save later than the one before, even within one millisecond', async () => {
    const { swarm, repoId } = await floor([], async () => []);
    const stamps = [['a/'], ['b/'], ['c/']].map((holdPaths) => swarm.updateRepo(repoId, { holdPaths }).holdPathsAt ?? 0);
    expect(stamps[0]).toBeGreaterThan(0);
    expect(stamps[1]).toBeGreaterThan(stamps[0]);
    expect(stamps[2]).toBeGreaterThan(stamps[1]);
    expect(swarm.updateRepo(repoId, { autoAssign: true }).holdPathsAt).toBe(stamps[2]);
  });

  it('stamp a floor connected again under the same name later than the hold paths it had before', async () => {
    const { swarm, repoId } = await floor([], async () => []);
    const before = swarm.updateRepo(repoId, { holdPaths: ['a/**'] }).holdPathsAt ?? 0;
    swarm.disconnectRepo(repoId);
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(before));
    const again = await swarm.connectRepo(repoId);
    expect(again.holdPaths).toEqual([]);
    expect(again.holdPathsAt).toBeGreaterThan(before);
  });

  it('refuse a hold-paths save meant for an earlier connection of a floor under the same name, with a 409, even within one millisecond', async () => {
    const { swarm, repoId } = await floor([], async () => []);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now()); // the clock doesn't move between the two connections
    swarm.disconnectRepo(repoId);
    const first = await swarm.connectRepo(repoId);
    swarm.updateRepo(repoId, { holdPaths: ['a/**'], connection: first.connection });
    swarm.disconnectRepo(repoId);
    const again = await swarm.connectRepo(repoId);
    // The tab's answer arrives late and its queued list goes out before it sees the new floor.
    expect(() => swarm.updateRepo(repoId, { holdPaths: ['b/**'], connection: first.connection })).toThrow(expect.objectContaining({ status: 409 }));
    expect(swarm.snapshot().repos.find((repo) => repo.id === repoId)?.holdPaths).toEqual([]);
    expect(swarm.updateRepo(repoId, { holdPaths: ['b/**'], connection: again.connection }).holdPaths).toEqual(['b/**']);
  });
});

describe('repairs of a passed PR that cannot merge', () => {
  const RED: Partial<PullInfo> = { checks: 'failing', failedChecks: [{ name: 'CI / build', url: 'https://example.test/actions/runs/4711/job/1' }] };
  const CONFLICTING: Partial<PullInfo> = { mergeable: 'CONFLICTING', mergeState: 'DIRTY' };
  const HELD_MESSAGE = '✋ PR #7 on demo-co/pixel-todo passed QA and is held for you: PR 7 (label swarm:hold).';
  const FIXED = 'fed9876';
  let opened: Swarm | null = null;

  /** The floor above without hold paths, its re-runs counted. Nothing hands out the repairs, so a record stays as the merge gate left it. */
  const open = async (labels: string[], autoMerge: boolean) => {
    const demo = await floor([], async () => [], labels, SHA, 'CLEAN', autoMerge);
    opened = demo.swarm;
    vi.spyOn(demo.internals, 'schedule').mockImplementation(() => undefined);
    const rerunFailedJobs = vi.fn(async (_fullName: string, _runIds: number[]) => undefined);
    demo.backend.rerunFailedJobs = rerunFailedJobs;
    const heldMessages = () => demo.messages.map(({ text }) => text).filter((text) => text.startsWith('✋'));
    return { ...demo, rerunFailedJobs, heldMessages };
  };

  beforeEach(() => {
    vi.useFakeTimers(); // the re-run's grace period passes on the clock, not in the test
  });

  afterEach(async () => {
    vi.clearAllTimers();
    vi.useRealTimers();
    await opened?.shutdown();
    opened = null;
  });

  it("re-run a held PR's red check once for its head, and send it to a developer when it stays red", async () => {
    const { rec, tick, setPull, rerunFailedJobs, mergePull, heldMessages } = await open(['swarm:hold'], true);
    setPull(RED);
    await tick();
    expect(rec).toMatchObject({ status: 'passed', heldFor: 'label swarm:hold', mergeNote: 're-running a failed check', mergeFixes: 0 });
    vi.setSystemTime(Date.now() + 119_000);
    await tick();
    expect(rec).toMatchObject({ status: 'passed', heldFor: 'label swarm:hold', mergeFixes: 0 });
    vi.setSystemTime(Date.now() + 2_000); // past the two minutes GitHub gets to show the re-run
    await tick();
    expect(rec).toMatchObject({
      status: 'failed',
      fixReason: 'checks',
      fixInstructions: '- CI / build: https://example.test/actions/runs/4711/job/1',
      mergeFixes: 1,
      heldFor: null,
      mergeNote: null,
    });
    expect(Object.keys(rec).sort()).toEqual(Object.keys(passed('', 7)).sort()); // held, re-run and sent back, it saves no new field
    expect(rerunFailedJobs.mock.calls).toEqual([['demo-co/pixel-todo', [4711]]]);
    expect(mergePull).not.toHaveBeenCalled();
    expect(heldMessages()).toEqual([HELD_MESSAGE]);
  });

  it('send a held PR that conflicts to a developer at once', async () => {
    const { rec, tick, setPull, rerunFailedJobs, updateBranch, mergePull } = await open(['swarm:hold'], true);
    setPull(CONFLICTING);
    await tick();
    expect(rec).toMatchObject({ status: 'failed', fixReason: 'conflict', fixInstructions: 'It conflicts with main.', mergeFixes: 1, heldFor: null });
    expect(rerunFailedJobs).not.toHaveBeenCalled();
    expect(updateBranch).not.toHaveBeenCalled();
    expect(mergePull).not.toHaveBeenCalled();
  });

  it('hold a repaired PR again once it passes, and tell the manager a second time', async () => {
    const { internals, rec, tick, setPull, mergePull, heldMessages } = await open(['swarm:hold'], true);
    setPull(CONFLICTING);
    await tick();
    expect(rec.heldFor).toBeNull();
    setPull({ mergeable: 'MERGEABLE', mergeState: 'CLEAN', headSha: FIXED });
    internals.setQa(rec, { status: 'passed', testedSha: FIXED, passedSha: FIXED });
    await tick();
    await tick(); // held already: nothing new to tell
    expect(rec).toMatchObject({ status: 'passed', heldFor: 'label swarm:hold', mergeFixes: 1 });
    expect(heldMessages()).toEqual([HELD_MESSAGE, HELD_MESSAGE]);
    expect(mergePull).not.toHaveBeenCalled();
  });

  // The gap #120 is about: on a floor whose manager merges by hand, nobody repairs what QA passed.
  it.each([
    ['red', RED],
    ['conflicting', CONFLICTING],
  ])('leave a passed PR that is %s alone with auto-merge off (until #120)', async (_state, patch) => {
    const { swarm, backend, rt, rec, tick, setPull, rerunFailedJobs, updateBranch, mergePull, repoId } = await open([], false);
    setPull(patch);
    const { pulls } = rt;
    backend.listPulls = async () => pulls;
    await swarm.syncRepo(repoId);
    await vi.waitFor(() => expect(rt.merging).toBeFalsy()); // the sync doesn't wait for a merge tick it starts
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await tick();
    expect(rt.pulls).toEqual([expect.objectContaining(patch)]);
    expect(rec).toMatchObject({ status: 'passed', round: 1, fixReason: null, fixInstructions: null, mergeFixes: 0, rerunSha: null, mergeNote: null });
    expect(rerunFailedJobs).not.toHaveBeenCalled();
    expect(updateBranch).not.toHaveBeenCalled();
    expect(mergePull).not.toHaveBeenCalled();
  });
});
