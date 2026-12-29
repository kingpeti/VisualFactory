import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PullInfo } from '#shared/types.ts';
import type { SessionOptions } from '#agents/agentRunner.ts';
import { STATE_FILE } from '#core/config.ts';
import { createDemoBackend } from '#backend/demo.ts';
import { ADA_ID, ADA_SESSION, heldPull, PIXEL_TODO, RESTARTED_AT, savedOffice, type SavedOffice, type SavedRow } from './savedOffice.samples.ts';
import { Swarm } from './swarm.ts';

// The office stops in the middle of work and starts again on the state it had saved: each row is a point it can stop at,
// with who goes on, what goes back in line and what the manager hears. reconcile.test.ts and restartRecovery.test.ts have
// the decisions; this is what a whole office makes of them, so a new status or field that falls through shows here.

const ADA_DESK = '/demo/machines/0ada0000/work/demo-co/pixel-todo';
const BRANCH = 'swarm/issue-1-ada';
const FAILED_CHECK = '- CI / build: https://github.com/demo-co/pixel-todo/actions/runs/1001/job/1';

/** Ada in a session on issue #1, on her own branch. */
const BUILDING = { status: 'working', task: 'issue', issueNumber: 1, issueTitle: 'Add dark mode toggle', branch: BRANCH, endedAt: null };
/** Ada in a session on pull request #7. */
const FIXING = { ...BUILDING, task: 'fix', prNumber: 7, prUrl: 'https://github.com/demo-co/pixel-todo/pull/7' };
const NOTHING_TO_DO = { status: 'idle', task: null, issueNumber: null, issueTitle: null, branch: null, prNumber: null, prUrl: null, lastError: null };
/** #7 as a developer has it who fixes its red check: nothing holds it before it passes again. */
const IN_FIX = { status: 'fixing', heldFor: null, mergeNote: null, fixReason: 'checks', fixInstructions: FAILED_CHECK, sessionFailures: 1 };

interface CrashPoint {
  title: string;
  /** What differs from the sample in the file the office left; qa null: no record of #7. */
  ada: SavedRow;
  qa: SavedRow | null;
  /** #7 on GitHub at the restart, when it isn't open and green; null: nobody opened it yet. */
  pull?: Partial<PullInfo> | null;
  deskGone?: boolean;
  then: {
    ada: SavedRow;
    qa: SavedRow[];
    /** What the one resumed session is told; absent: no session starts. */
    told?: string;
    /** Pixel-todo's issues the scheduler can hand out: #3 is held for the manager throughout. */
    inLine: number[];
    phone: string[];
  };
}

const CRASH_POINTS: CrashPoint[] = [
  {
    title: 'building with a session: the same session goes on at the same desk',
    ada: BUILDING,
    qa: null,
    pull: null,
    then: {
      ada: { ...BUILDING, sessionId: ADA_SESSION, sessionCli: 'claude', lastError: null },
      qa: [],
      told:
        'The office server restarted while you were working on issue #1 (Add dark mode toggle) on branch swarm/issue-1-ada. Finish it, commit, ' +
        'push with: git push -u origin swarm/issue-1-ada, and open the pull request with "Closes #1" (or push to it if it\'s already open). ' +
        'Uncommitted changes in your worktree are yours to finish.',
      inLine: [2, 4, 5, 6],
      phone: ['↻ Restarted: resumed 1 session.'],
    },
  },
  {
    title: 'building before its session had an id: the issue is back in line, without a strike',
    ada: { ...BUILDING, sessionId: null, sessionCli: null },
    qa: null,
    pull: null,
    then: { ada: NOTHING_TO_DO, qa: [], inLine: [1, 2, 4, 5, 6], phone: ['↻ Restarted: put 1 task back in line.'] },
  },
  {
    title: 'in QA: the same round is queued again, without a strike, and the tester is free',
    ada: { ...FIXING, task: 'qa', branch: 'qa/pr-7-ada' },
    qa: { status: 'testing', heldFor: null, mergeNote: null, sessionFailures: 1 },
    then: {
      ada: NOTHING_TO_DO,
      qa: [{ ...savedOffice().qa[0], status: 'queued', heldFor: null, mergeNote: null, sessionFailures: 1, updatedAt: RESTARTED_AT }],
      inLine: [2, 4, 5, 6],
      phone: ['↻ Restarted: put 1 task back in line.'],
    },
  },
  {
    title: 'fixing with a session: the same session goes on at the same desk',
    ada: FIXING,
    qa: IN_FIX,
    then: {
      ada: { ...FIXING, sessionId: ADA_SESSION, sessionCli: 'claude', lastError: null },
      qa: [{ ...savedOffice().qa[0], ...IN_FIX }],
      told:
        'The office server restarted while you were fixing the failing checks on PR #7. Finish the fix, commit, and push with: ' +
        'git push origin HEAD:swarm/issue-1-ada. Uncommitted changes in your worktree are yours to finish.',
      inLine: [2, 4, 5, 6],
      phone: ['↻ Restarted: resumed 1 session.'],
    },
  },
  {
    title: 'fixing at a desk that is gone: the fix waits for a developer with its instructions, without a strike',
    ada: FIXING,
    qa: IN_FIX,
    deskGone: true,
    then: {
      ada: NOTHING_TO_DO,
      qa: [{ ...savedOffice().qa[0], ...IN_FIX, status: 'failed', updatedAt: RESTARTED_AT }],
      inLine: [2, 4, 5, 6],
      phone: ['↻ Restarted: put 1 task back in line.'],
    },
  },
  {
    // GitHub closes the issue a moment after the merge, so it still lists #1 as open here.
    title: 'merged on GitHub before the office saved it: the record goes and the issue is not handed out again',
    ada: { ...FIXING, status: 'done', task: 'issue' },
    qa: { heldFor: null, mergeNote: 'merging…' },
    pull: { state: 'MERGED', mergedAt: new Date(RESTARTED_AT - 60_000).toISOString(), labels: [] },
    then: { ada: NOTHING_TO_DO, qa: [], inLine: [2, 4, 5, 6], phone: ['↻ Restarted: cleared 1 finished task.'] },
  },
  {
    title: 'opened as a pull request but not noted yet: it is queued for QA once, and its author goes on',
    ada: BUILDING,
    qa: null,
    then: {
      ada: { ...BUILDING, sessionId: ADA_SESSION },
      qa: [expect.objectContaining({ prNumber: 7, status: 'queued', round: 1, devAgentId: ADA_ID, issueNumber: 1, passedSha: null })],
      told: expect.stringContaining('while you were working on issue #1'),
      inLine: [2, 4, 5, 6],
      phone: ['↻ Restarted: resumed 1 session.'],
    },
  },
  {
    title: 'passed and held: it stays held as it was, and the manager is not told twice',
    ada: {},
    qa: {},
    then: { ada: { status: 'idle' }, qa: [{ ...savedOffice().qa[0], mergeNote: null }], inLine: [2, 4, 5, 6], phone: [] },
  },
];

let running: Swarm | null = null;

/** The office starts on `state` with the clock standing still, so nothing but the start itself happens. */
async function restart(state: SavedOffice, point: CrashPoint) {
  await fs.mkdir(path.dirname(STATE_FILE), { recursive: true });
  await fs.writeFile(STATE_FILE, JSON.stringify(state));
  const backend = createDemoBackend();
  const pulls = point.pull === null ? [] : [heldPull(point.pull)];
  const mergePull = vi.fn(async () => undefined);
  const startSession = vi.fn((_options: SessionOptions) => ({ send: () => undefined, stop: () => undefined }));
  Object.assign(backend, {
    demo: false, // the demo resumes nobody
    listPulls: async (fullName: string) => (fullName === PIXEL_TODO ? pulls : []),
    prDetails: async () => ({ ...heldPull(point.pull ?? {}), body: '', isCrossRepository: false, checkNames: ['CI / build'], failedChecks: [] }),
    deskExists: (dir: string) => !point.deskGone && dir === ADA_DESK,
    mergePull,
    startSession,
  });
  const swarm = new Swarm(backend);
  running = swarm;
  const internals = swarm as unknown as {
    saveTerminals(all: boolean): Promise<void>;
    readyIssues(repo: { id: string }): { issue: { number: number } }[];
    issueFailures: Map<string, number>;
  };
  vi.spyOn(internals, 'saveTerminals').mockResolvedValue(undefined); // on shutdown it would wait for a timer, and the clock stands still
  await swarm.init();
  await swarm.syncRepo(PIXEL_TODO); // the next look at GitHub changes nothing more: no second record, message or session
  await swarm.writeState();
  const saved = JSON.parse(await fs.readFile(STATE_FILE, 'utf8')) as SavedOffice;
  return {
    saved,
    mergePull,
    sessions: startSession.mock.calls.map(([options]) => options),
    inLine: internals.readyIssues({ id: PIXEL_TODO }).map(({ issue }) => issue.number),
    strikes: [...internals.issueFailures],
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: RESTARTED_AT });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(async () => {
  // Never by moving the clock: on a slow disk the office would save again, over the next row's file.
  await running?.shutdown();
  running = null;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// The longer limit is for slow disks: a start makes dozens of disk calls, one after the other.
describe('a restart that finds the work', { timeout: 20_000 }, () => {
  // The title as %s: vitest cuts a long $title short.
  it.each(CRASH_POINTS.map((point) => [point.title, point] as const))('%s', async (_title, point) => {
    const before = savedOffice();
    Object.assign(before.agents[0], point.ada);
    if (point.qa) Object.assign(before.qa[0], point.qa);
    else before.qa = [];
    const { saved, mergePull, sessions, inLine, strikes } = await restart(before, point);

    expect(saved.agents[0]).toMatchObject(point.then.ada);
    expect(Object.keys(saved.agents[0]).sort()).toEqual(Object.keys(before.agents[0]).sort());
    expect(saved.qa).toEqual(point.then.qa);
    expect(sessions).toMatchObject(
      point.then.told ? [{ agentId: ADA_ID, resumeSessionId: ADA_SESSION, cwd: ADA_DESK, task: point.ada.task, prompt: point.then.told }] : [],
    );
    expect(inLine).toEqual(point.then.inLine);
    expect(strikes).toEqual([]);
    const phone = (saved.messages as { text: string }[]).map(({ text }) => text);
    expect(phone).toEqual([(before.messages as { text: string }[])[0].text, ...point.then.phone]);
    expect(mergePull).not.toHaveBeenCalled();
  });
});
