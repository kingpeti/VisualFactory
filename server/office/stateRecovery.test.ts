import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { Backend } from '#backend/backend.ts';
import type { CeoJob } from '#agents/ceo.ts';
import { CloudError, type BoxApi } from '#cloud/box.ts';
import { tmuxList, tmuxSocket } from '#cloud/boxScripts.ts';
import { HOME_DIR, STATE_FILE } from '#core/config.ts';
import { createDemoBackend } from '#backend/demo.ts';
import { ADA_ID, ADA_SESSION, heldPull, PIXEL_TODO, RESTARTED_AT, savedOffice, WEATHER_API, type SavedOffice, type SavedRow } from './savedOffice.samples.ts';
import { stateCopyFile, StateFileError } from '#lifecycle/stateFile.ts';
import { Swarm } from './swarm.ts';

// An office whose state file is damaged or gone (#118): it starts from the copy of its last start, drops the work that
// copy names, which may be done by now, and saves nothing before that. stateFile.test.ts has which file it starts from,
// reconcile.test.ts what becomes of one agent.

const COPY = stateCopyFile(STATE_FILE);
const accountOf = (id: string) => ({ id, api: { name: id } as unknown as BoxApi });
const DAMAGED = JSON.stringify(savedOffice()).slice(0, 4000);
const ADA_DESK = '/demo/machines/0ada0000/work/demo-co/pixel-todo';
/** Ada in a session on issue #1. */
const BUILDING = { status: 'working', task: 'issue', issueNumber: 1, issueTitle: 'Add dark mode toggle', branch: 'swarm/issue-1-ada', endedAt: null };
const NOTHING_TO_DO = { status: 'idle', task: null, issueNumber: null, branch: null, prNumber: null, lastError: null };

const CHAT: CeoJob = { kind: 'chat', text: 'File an issue for each page.', at: RESTARTED_AT - 1 };
const PLAN: CeoJob = { kind: 'plan', repoId: PIXEL_TODO, at: RESTARTED_AT - 1 };
const REVIEW: CeoJob = { kind: 'review', at: RESTARTED_AT - 1 };
const ONBOARD: CeoJob = { kind: 'onboard', repoId: WEATHER_API, at: RESTARTED_AT - 1 };
const TRIAGE: CeoJob = { kind: 'triage', repoId: PIXEL_TODO, prNumber: 7, at: RESTARTED_AT - 1 };

interface Internals {
  schedule(): void;
  saveTerminals(all: boolean): Promise<void>;
  sweepMachines(): Promise<void>;
  sweepFloor(repoId: string): Promise<void>;
  beginTask(agent: { name: string }, job: { task: string; issueNumber?: number; prNumber?: number }): unknown;
  runCeoJob(agent: unknown, job: CeoJob): Promise<void>;
  readyIssues(repo: { id: string }): { issue: { number: number } }[];
  removeMachine(machine: string, name: string | null, host: string): Promise<boolean>;
  stopStrayBoxes(): Promise<void>;
  nextRun(agent: SavedRow): unknown;
  startSignIn(agent: SavedRow): Promise<void>;
  startAgentSession(agent: SavedRow, repo: SavedRow, cwd: string, prompt: string, systemAppend: string): void;
  boxTarget(agent: SavedRow, cli: string, browser: boolean, check: boolean): Promise<{ boxId: string; record(rec: object | null): void }>;
  cloud: { boxApi(): object | null; deleteOrphans(remove: (machine: string, boxId: string) => Promise<boolean>): Promise<{ deleted: number }> };
  signIns: Map<string, object>;
  backend: { cloud: { reconnect(...args: unknown[]): Promise<unknown[]>; boxes(key: string): BoxApi } };
  moveAgent(agent: SavedRow, to: string): void;
  reconcileRestart(...args: unknown[]): Promise<unknown>;
  message(id: string, ...rest: unknown[]): Promise<void>;
  onIssueFinished(agent: SavedRow, repo: SavedRow, result: { ok: boolean; text: string }): Promise<void>;
  boxMachines: { remove(machine: string, only?: { keep?: () => boolean; boxId?: string }): Promise<{ removed: boolean; patches: string[]; leftOut?: string[]; problem?: string }>; list(): Promise<string[]>; sweepStrays(machine: string, own: () => { tokens: string[]; startingIn?: string }): Promise<boolean>; saveWork(machine: string, api?: BoxApi): Promise<{ patches: string[]; leftOut: string[]; problem: string | null; box: string | null }>; putAway(machine: string): Promise<void>; prepareDesk(machine: string): Promise<string>; installDeps(machine: string): Promise<string> };
  prepare(agent: unknown, repo: unknown, base: object, branch: string): Promise<{ cwd: string } | null>;
}

let offices: Swarm[] = [];
let warnings: string[];

/** How often an answer was waited for that never comes. */
let waitedFor = 0;
const never = () => {
  waitedFor++;
  return new Promise<never>(() => undefined);
};
const failing = (code: string) => Object.assign(new Error(`${code}: made up`), { code });
const readState = () => fs.readFile(STATE_FILE, 'utf8');
const files = async () => (await fs.readdir(HOME_DIR)).filter((name) => name.startsWith(path.basename(STATE_FILE))).sort();
/** The sample, changed. */
const office = (change: (state: SavedOffice) => void = () => undefined): SavedOffice => {
  const state = savedOffice();
  change(state);
  return state;
};
const withAda = (ada: SavedRow, also: (state: SavedOffice) => void = (state) => { state.qa = []; }) =>
  office((state) => {
    Object.assign(state.agents[0], ada);
    also(state);
  });

/** An office on these files, not started yet, with a clock that stands still. */
async function prepare({ state, copy, backend: patch = {} }: { state?: string | SavedOffice | null; copy?: string | SavedOffice | null; backend?: Partial<Backend> }) {
  await fs.mkdir(HOME_DIR, { recursive: true });
  for (const [file, content] of [[STATE_FILE, state], [COPY, copy]] as const) {
    if (content === null) await fs.rm(file, { force: true });
    else if (content !== undefined) await fs.writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  const backend = createDemoBackend();
  const startSession = vi.fn((_options: { agentId: string }) => ({ send: () => undefined, stop: () => undefined }));
  const mergePull = vi.fn(async () => undefined);
  const remove = vi.fn(async () => ({ removed: true, patches: [] }));
  Object.assign(backend, {
    demo: false, // the demo resumes nobody
    listPulls: async (fullName: string) => (fullName === PIXEL_TODO ? [heldPull()] : []),
    deskExists: (dir: string) => dir === ADA_DESK,
    startSession,
    mergePull,
    closeIssue: async () => undefined, // after a merge: the demo's GitHub would remember it into the next test
    ...patch,
  });
  Object.assign(backend.machines, { list: async () => ['0ada0000', 'stranger'], remove });
  const swarm = new Swarm(backend);
  offices.push(swarm);
  const internals = swarm as unknown as Internals;
  vi.spyOn(internals, 'saveTerminals').mockResolvedValue(undefined); // on shutdown it would wait for a timer, and the clock stands still
  const beginTask = vi.spyOn(internals, 'beginTask').mockImplementation(() => undefined);
  const runCeoJob = vi.spyOn(internals, 'runCeoJob').mockResolvedValue(undefined);
  return {
    swarm,
    internals,
    sessions: () => startSession.mock.calls.map(([options]) => options),
    mergePull,
    remove,
    inLine: () => internals.readyIssues({ id: PIXEL_TODO }).map(({ issue }) => issue.number),
    phone: () => swarm.snapshot().messages.map(({ text }) => text).slice(1), // the sample has one
    /** One pass of the scheduler: the jobs it gives the CEO, and the agents' tasks. */
    handsOut: () => {
      for (const spy of [beginTask, runCeoJob]) spy.mockClear();
      internals.schedule();
      return { ceo: runCeoJob.mock.calls.map(([, job]) => job.kind), team: beginTask.mock.calls.map(([agent, { task }]) => `${agent.name}: ${task}`) };
    },
  };
}

async function start(files: Parameters<typeof prepare>[0]) {
  const opened = await prepare(files);
  await opened.swarm.init();
  return opened;
}

/** Lets the demo's Upstash answer, which takes its time, until this settles. The disk is a real one, so the limit is in real time. */
async function settled<Result>(work: Promise<Result>): Promise<Result> {
  let open = true;
  void work.catch(() => undefined).then(() => (open = false));
  const began = performance.now();
  while (open) {
    if (performance.now() - began > 10_000) throw new Error('still not settled after 10 seconds');
    await vi.advanceTimersByTimeAsync(500);
    await new Promise(setImmediate);
  }
  return work;
}

beforeEach(async () => {
  await fs.rm(HOME_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); // this file's own (vitest.setup.ts)
  offices = [];
  warnings = [];
  waitedFor = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: RESTARTED_AT });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation((...parts) => void warnings.push(parts.join(' ')));
});

afterEach(async () => {
  for (const swarm of offices) await swarm.shutdown();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// The longer limit is for slow disks: a start makes dozens of disk calls, one after the other.
describe('an office whose state file is damaged or gone', { timeout: 20_000 }, () => {
  it('does not start without a copy, and never saves over the file', async () => {
    const { swarm, remove, sessions } = await prepare({ state: DAMAGED });
    await expect(swarm.init()).rejects.toThrow(StateFileError);
    await vi.advanceTimersByTimeAsync(2000); // a save comes 1.5 s after a change
    expect(await readState()).toBe(DAMAGED);
    expect(await files()).toEqual([path.basename(STATE_FILE)]);
    expect(remove).not.toHaveBeenCalled();
    expect(sessions()).toEqual([]);
  });

  it.each([
    ['cut off', DAMAGED],
    ['one with nobody on its team list', JSON.stringify({ ...savedOffice(), agents: [null] })],
    ['one with a broken phone message', JSON.stringify({ ...savedOffice(), settings: { ...savedOffice().settings, managerName: 'From the damaged file' }, messages: [{ id: 500 }, null] })],
  ])('starts from the copy (%s), says so once, and leaves nobody without a machine', async (_what, damaged) => {
    const { swarm, internals, phone, remove } = await start({ state: damaged, copy: office((state) => { delete state.settings.managerName; }) });
    const { repos, agents, messages, settings } = swarm.snapshot();
    expect(settings.managerName).toBe(''); // the default, for what the copy doesn't have
    expect(repos.map(({ id }) => id)).toEqual([PIXEL_TODO, WEATHER_API]);
    expect(agents.map(({ name }) => name)).toEqual(['Ada', 'Linus', 'Morgan']);
    expect(settings.companyName).toBe('Demo Co.');
    expect(messages.map(({ id }) => id)).toEqual([9, 10]); // counted from the copy's, whatever the damaged file had

    const aside = (await files()).find((name) => name.includes('.damaged-')) ?? 'none';
    expect(await fs.readFile(path.join(HOME_DIR, aside), 'utf8')).toBe(damaged);
    expect(phone()).toHaveLength(1);
    for (const text of ['was damaged', path.basename(COPY), 'Nothing merges by itself on these floors', path.join(HOME_DIR, aside)]) expect(phone()[0]).toContain(text);
    expect(warnings.filter((line) => line.includes(aside) && line.includes(COPY))).toHaveLength(1);

    await internals.sweepMachines();
    expect(remove).not.toHaveBeenCalled(); // 'stranger' may be somebody's who was hired after the copy
    expect(JSON.parse(await readState())).toMatchObject({ officeId: 'a1b2c3' });
  });

  // They may be of people and tasks that only the lost state knows.
  it.each([
    ['leaves the desks and branches nobody has alone', { state: DAMAGED, copy: savedOffice() }, []],
    ['removes them at an ordinary start', { state: savedOffice() }, [PIXEL_TODO, WEATHER_API]],
  ])('%s', async (_what, files, swept) => {
    const sweepDesks = vi.fn(async (_fullName: string) => ({ desks: 0, folders: 0, branches: 0, patches: [], skipped: [] }));
    const { swarm, internals } = await start({ ...files, backend: { sweepDesks } });
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(500); // the demo's clone takes its time
      expect(swarm.snapshot().repos.map(({ cloneStatus }) => cloneStatus)).toEqual(['ready', 'ready']);
    }, { timeout: 10_000 });
    sweepDesks.mockClear();
    for (const { id } of swarm.snapshot().repos) await internals.sweepFloor(id);
    expect(sweepDesks.mock.calls.map(([fullName]) => fullName)).toEqual(swept);
  });

  it('starts from the copy when the file is gone, and says how to get a new office instead', async () => {
    const { swarm, internals, phone, remove } = await start({ state: null, copy: savedOffice() });
    expect(swarm.snapshot().repos.map(({ id }) => id)).toEqual([PIXEL_TODO, WEATHER_API]);
    expect(phone()).toHaveLength(1);
    for (const text of ['was gone', 'Nothing merges by itself', `move both ${STATE_FILE} and ${COPY} away`]) expect(phone()[0]).toContain(text);
    await internals.sweepMachines();
    expect(remove).not.toHaveBeenCalled();
    expect(await files()).toEqual([path.basename(STATE_FILE), path.basename(COPY)]);
  });

  // The clean-up had a part of the damaged copy already.
  it('opens an empty office when the file is gone and the copy is damaged', async () => {
    const { swarm } = await start({ state: null, copy: JSON.stringify({ ...savedOffice(), messages: [{ id: 500 }, null] }) });
    const { repos, messages, settings } = swarm.snapshot();
    expect(repos).toEqual([]);
    expect(settings.companyName).not.toBe('Demo Co.');
    expect(messages).toEqual([]);
  });

  it('is an ordinary office at its next start, which keeps a new copy and removes machines nobody has', async () => {
    const first = await start({ state: DAMAGED, copy: withAda(BUILDING) });
    // Its own state is the copy from now on: damaged once more, the office would not go back behind this recovery.
    expect((JSON.parse(await fs.readFile(COPY, 'utf8')) as SavedOffice).agents[0]).toMatchObject(NOTHING_TO_DO);
    await first.swarm.shutdown();
    const saved = await readState();
    const { phone, internals, remove } = await prepare({}).then(async (next) => {
      vi.spyOn(next.internals.boxMachines, 'list').mockResolvedValue(['stranger']);
      vi.spyOn(next.internals.boxMachines, 'sweepStrays').mockRejectedValue(new Error('not in an ordinary start'));
      await next.swarm.init();
      return next;
    });
    expect(warnings.filter((line) => line.includes('cloud machine'))).toEqual([]);
    expect(await fs.readFile(COPY, 'utf8')).toBe(saved);
    expect(phone().filter((text) => text.includes('was damaged'))).toHaveLength(1); // the first start's
    await internals.sweepMachines();
    expect(remove).toHaveBeenCalledWith('stranger', { keep: expect.any(Function) });
    expect(remove.mock.calls.flat()).not.toContain('0ada0000');
  });

  it('says nothing of a copy at a first run', async () => {
    const { swarm } = await start({ state: null, copy: null });
    expect(swarm.snapshot().messages).toEqual([]);
    expect(warnings.filter((line) => line.includes('saved state'))).toEqual([]);
    expect(await files()).toEqual([]);
  });

  // The clean-up takes such a file; it is a later step of the start that trips over it.
  it('keeps the copy that works when the office cannot start from the file', async () => {
    const { swarm } = await prepare({ state: office((state) => { delete state.qa[0].checks; }), copy: savedOffice() });
    await expect(swarm.init()).rejects.toThrow(TypeError);
    expect(await fs.readFile(COPY, 'utf8')).toBe(JSON.stringify(savedOffice()));
  });

  it('keeps the QA screenshots of pull requests the copy does not know, until the next start', async () => {
    const shot = path.join(HOME_DIR, 'qa-shots', 'demo-co__pixel-todo', 'pr-99', '01.png');
    await fs.mkdir(path.dirname(shot), { recursive: true });
    await fs.writeFile(shot, 'a picture');
    const { swarm } = await start({ state: DAMAGED, copy: savedOffice() });
    await swarm.shutdown();
    expect(await fs.readFile(shot, 'utf8')).toBe('a picture');
    await start({});
    await vi.waitFor(async () => expect(await fs.stat(shot).catch(() => null)).toBeNull(), { timeout: 5000 });
  });
});

describe('the work in the copy', { timeout: 20_000 }, () => {
  it('goes on as usual when the file is not damaged', async () => {
    const working = withAda(BUILDING, (state) => {
      state.qa = [];
      (state.ceo as { job: CeoJob; queue: CeoJob[] }).job = CHAT;
      (state.ceo as { queue: CeoJob[] }).queue = [PLAN];
    });
    const { sessions, handsOut } = await start({ state: working, backend: { listPulls: async () => [] } });
    expect(sessions()).toMatchObject([{ agentId: ADA_ID, resumeSessionId: ADA_SESSION }]);
    expect(handsOut().ceo).toEqual(['chat']);
  });

  it('is back in line, and nobody resumes a conversation', async () => {
    const { swarm, sessions, inLine, phone } = await start({ state: DAMAGED, copy: withAda(BUILDING), backend: { listPulls: async () => [] } });
    expect(sessions()).toEqual([]);
    expect(swarm.snapshot().agents[0]).toMatchObject(NOTHING_TO_DO);
    expect(inLine()).toEqual([1, 2, 4, 5, 6]);
    expect(phone()[1]).toBe('↻ Restarted: put 1 task back in line.');
    const saved = JSON.parse(await readState()) as SavedOffice;
    expect(saved.agents[0]).toMatchObject(NOTHING_TO_DO); // already in the first save, so a crash now changes nothing
  });

  // A message to them would resume the old conversation at a desk that may hold a later task's work.
  it.each(['stopped', 'error', 'done'])('is taken from an agent who was %s, with their desk still there', async (status) => {
    const { swarm, sessions } = await start({ state: DAMAGED, copy: withAda({ ...BUILDING, status, lastError: 'x' }), backend: { listPulls: async () => [] } });
    expect(swarm.snapshot().agents[0]).toMatchObject(NOTHING_TO_DO);
    expect(sessions()).toEqual([]);
  });

  it.each([
    ['the conversation in the copy', ADA_SESSION, 'working'],
    ['another conversation', 'another-session', 'idle'],
    ['a conversation nobody knows', null, 'idle'],
  ])('is followed in a CLI that kept working only in %s', async (_what, resumeId, status) => {
    const { swarm, sessions } = await start({
      state: DAMAGED,
      copy: withAda(BUILDING),
      backend: { listPulls: async () => [], reconnectClis: async () => [{ agentId: ADA_ID, cli: 'claude', resumeId, busy: true }] },
    });
    expect(swarm.snapshot().agents[0].status).toBe(status);
    expect(sessions()).toMatchObject(status === 'working' ? [{ agentId: ADA_ID, reattach: true }] : []);
  });

  it('is taken from a tester who was stopped, when their pull request has merged since', async () => {
    const merged = heldPull({ state: 'MERGED', mergedAt: new Date(RESTARTED_AT - 1).toISOString() });
    const { swarm } = await start({
      state: DAMAGED,
      copy: withAda({ ...BUILDING, status: 'stopped', task: 'qa', prNumber: 7, branch: 'qa/pr-7-ada' }, () => undefined),
      backend: { listPulls: async () => [merged], prDetails: async () => ({ ...merged, body: '', isCrossRepository: false, checkNames: [], failedChecks: [] }) },
    });
    expect(swarm.snapshot().agents[0]).toMatchObject(NOTHING_TO_DO);
  });

  it('is not merged on a pass from before the copy: QA looks again', async () => {
    const green = heldPull({ labels: [] });
    const passed = office((state) => Object.assign(state.qa[0], { heldFor: null, mergeNote: null }));
    const backend = { listPulls: async (fullName: string) => (fullName === PIXEL_TODO ? [green] : []) };

    const usual = await start({ state: passed, backend });
    await vi.waitFor(() => expect(usual.mergePull).toHaveBeenCalled());
    await usual.swarm.shutdown();

    const at = Date.now(); // vi.waitFor moved it
    const { swarm, mergePull, handsOut } = await start({ state: DAMAGED, copy: passed, backend });
    await swarm.syncRepo(PIXEL_TODO);
    expect(mergePull).not.toHaveBeenCalled();
    expect((JSON.parse(await readState()) as SavedOffice).qa).toMatchObject([{ prNumber: 7, status: 'queued', round: 3, retests: 2, heldFor: null, updatedAt: at }]);
    expect(handsOut().team[0]).toBe('Ada: qa'); // the only one on the floor
  });

  it('goes to QA without the old conversation of its author when the copy does not know it has QA', async () => {
    const { headRefName } = heldPull();
    await start({ state: DAMAGED, copy: withAda({ status: 'done', task: 'issue', issueNumber: 1, branch: headRefName, prNumber: 7 }) });
    expect((JSON.parse(await readState()) as SavedOffice).qa).toMatchObject([{ prNumber: 7, status: 'queued', devSessionId: null }]);
  });

  // The fix may be pushed by now, or the pass withdrawn: neither old findings nor an old pass decide anything.
  it.each([
    ['failed QA', { status: 'failed', fixReason: 'qa' }],
    ['had a red check after it passed', { status: 'failed', fixReason: 'checks' }],
    ['was being fixed', { status: 'fixing', fixReason: 'checks' }],
    ['was stuck', { status: 'needs-human', escalated: true, sessionFailures: 3 }],
    ['was in QA with nobody on it', { status: 'testing', qaAgentId: 'nobody', round: 3 }],
    ['had its QA stopped once, and failed since', { status: 'failed', fixReason: 'conflict', summary: 'QA was stopped by the manager.' }],
  ])('goes to QA again when the pull request %s', async (_what, before) => {
    const { handsOut } = await start({ state: DAMAGED, copy: office((state) => Object.assign(state.qa[0], before)) });
    // The commit that passed stays noted: the review starts there, and the manager's Merge takes no later one unseen.
    const { passedSha, devSessionId } = savedOffice().qa[0];
    expect(devSessionId).toBeTruthy(); // the author's old conversation: a fix after this round starts one of its own
    expect((JSON.parse(await readState()) as SavedOffice).qa).toMatchObject([{ status: 'queued', round: 3, sessionFailures: 0, escalated: false, passedSha, devSessionId: null }]);
    expect(handsOut().team[0]).toBe('Ada: qa');
  });

  it.each([
    ['asked for changes on it', { status: 'failed', fixReason: 'manager', fixInstructions: 'Use the brand colours.' }, 'Ada: fix'],
    ['stopped its QA', { status: 'needs-human', escalated: true, summary: 'QA was stopped by the manager.' }, 'Ada: issue'],
  ])('stays as the manager left it when they %s', async (_what, left, next) => {
    const { handsOut } = await start({ state: DAMAGED, copy: office((state) => Object.assign(state.qa[0], left)) });
    expect((JSON.parse(await readState()) as SavedOffice).qa).toMatchObject([{ ...left, round: 2, devSessionId: null, devSessionCli: null }]);
    expect(handsOut().team[0]).toBe(next);
  });

  it('tells QA what the manager asked for, when a conflict was found before QA looked at it', async () => {
    const preQa = { sha: 'the conflicting one', fixReason: 'manager' };
    await start({ state: DAMAGED, copy: office((state) => Object.assign(state.qa[0], { status: 'fixing', fixReason: 'conflict', preQa })) });
    expect((JSON.parse(await readState()) as SavedOffice).qa).toMatchObject([{ status: 'queued', fixReason: 'manager', preQa: null }]);
  });

  // They may have turned auto-merge off since, or added a held path.
  it('merges only by hand until the manager turns auto-merge on again', async () => {
    const { swarm } = await start({ state: DAMAGED, copy: savedOffice() });
    expect(savedOffice().repos.map((floor) => floor.autoMerge)).toEqual([true, true]);
    expect(swarm.snapshot().repos.map((floor) => floor.autoMerge)).toEqual([false, false]);
    expect((JSON.parse(await readState()) as SavedOffice).repos.map((floor) => floor.autoMerge)).toEqual([false, false]);
  });

  it('holds no team change the CEO proposed: with changes on auto it would be carried out at once', async () => {
    const letGo = { id: 'let-go', kind: 'let-go', agentId: ADA_ID, name: 'Ada', status: 'pending', note: null, decidedAt: null, decidedBy: null };
    const copy = office((state) => {
      state.settings.scaling = 'auto';
      state.agents.push({ ...state.agents[1], id: 'a-second-one', name: 'Grace', repoId: PIXEL_TODO, desk: 1 });
      const [hire] = state.requests as SavedRow[];
      state.requests = [{ ...hire, ...letGo }];
    });
    const { swarm, handsOut } = await start({ state: DAMAGED, copy });
    handsOut();
    expect(swarm.snapshot().agents.map(({ id }) => id)).toContain(ADA_ID);
    expect(swarm.snapshot().requests).toMatchObject([{ id: 'let-go', status: 'rejected', decidedBy: 'auto', note: expect.stringContaining('older copy') }]);
  });

  it.each<[string, CeoJob | null, CeoJob[], CeoJob['kind'][]]>([
    ['a chat and a plan are dropped', CHAT, [PLAN, REVIEW], []],
    ['the triage of a pull request that stays stuck is done', CHAT, [PLAN, TRIAGE], ['triage']],
    ['an onboarding that had begun is done', ONBOARD, [REVIEW], ['onboard']],
  ])('of the CEO: %s', async (_what, job, queue, done) => {
    const copy = office((state) => {
      Object.assign(state.ceo as SavedRow, { job, queue });
      Object.assign(state.agents[2], { status: 'working', sessionId: 'the-old-plan', sessionCli: 'claude' });
      Object.assign(state.qa[0], { status: 'needs-human', escalated: false, fixReason: 'manager' });
    });
    const { handsOut, swarm } = await start({ state: DAMAGED, copy });
    expect(swarm.snapshot().ceo.queue.map(({ kind }) => kind)).toEqual(done);
    expect((JSON.parse(await readState()) as SavedOffice).agents[2]).toMatchObject({ role: 'ceo', sessionId: null, sessionCli: null }); // the next chat starts afresh
    await vi.waitFor(() => expect(swarm.snapshot().repos.every(({ cloneStatus }) => cloneStatus === 'ready')).toBe(true));
    expect(handsOut().ceo).toEqual(done);
  });

  it('is stopped in every cloud machine but where it is followed, and after a sign-in that is open', async () => {
    const copy = office((state) => {
      Object.assign(state.agents[0], { ...BUILDING, host: 'box', boxCli: { token: 'hers' } });
      Object.assign(state.agents[1], { host: 'box', machine: null }); // no task yet when the copy was made
      state.agents.push({ ...state.agents[1], id: 'c4a4'.padEnd(36, '0'), name: 'Grace', machine: 'c4a40000', desk: 1 });
      state.agents.push({ ...state.agents[1], id: 'a1a0'.padEnd(36, '0'), name: 'Alan', machine: 'a1a00000', desk: 2, needsSignIn: true });
      state.qa = [];
    });
    const { reconcileRestart } = Swarm.prototype as unknown as Internals;
    const { swarm, internals } = await prepare({
      state: DAMAGED,
      copy,
      backend: { listPulls: async () => [], reconnectClis: async () => [{ agentId: ADA_ID, cli: 'claude', resumeId: ADA_SESSION, busy: true }] },
    });
    vi.spyOn(internals.boxMachines, 'list').mockResolvedValue(['0ada0000', '11005000', 'c4a40000', 'a1a00000', 'stranger', 'broken']);
    const sweep = vi.spyOn(internals.boxMachines, 'sweepStrays').mockResolvedValue(true);
    const putAway = vi.spyOn(internals.boxMachines, 'putAway').mockImplementation(async (machine) => {
      if (machine === 'broken') throw failing('ETIMEDOUT');
    });
    internals.signIns.set('a1a0'.padEnd(36, '0'), { run: {} });
    const ada = (): SavedRow => (swarm as unknown as { state: SavedOffice }).state.agents[0];
    vi.spyOn(internals, 'reconcileRestart').mockImplementation(async function (this: unknown, ...args) {
      Object.assign(ada(), { boxCli: { token: 'hers' } }); // init drops the record without a key
      return reconcileRestart.apply(swarm, args);
    });
    await swarm.init();
    expect(sweep.mock.calls.map(([machine, own]) => [machine, own().tokens])).toEqual([['0ada0000', ['hers']], ['11005000', []], ['c4a40000', []]]);
    expect(putAway.mock.calls).toEqual([['stranger'], ['broken']]);
    for (const spy of [sweep, putAway]) spy.mockClear();
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.waitFor(() => expect(putAway.mock.calls).toEqual([['broken'], ['broken']]));
    expect(sweep).not.toHaveBeenCalled();
    internals.signIns.clear(); // Alan is done with it
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.waitFor(() => expect(sweep.mock.calls.map(([machine, own]) => [machine, own().tokens])).toEqual([['a1a00000', []]]));
    expect(warnings.filter((line) => line.includes('cloud machine broken'))).toHaveLength(1);
  });

  it('is stopped at an ordinary start with the key, all but the CLI the office goes on with, whoever has to sign in', async () => {
    const state = office((saved) => {
      Object.assign(saved.agents[0], { ...BUILDING, host: 'box', boxCli: { token: 'hers' } });
      Object.assign(saved.agents[1], { host: 'box', machine: '11005000', needsSignIn: true });
      saved.agents.push({ ...saved.agents[1], id: 'a1a0'.padEnd(36, '0'), name: 'Alan', machine: 'a1a00000', desk: 2, boxCli: { token: 'his' } });
    });
    const { swarm, internals } = await prepare({ state, backend: { listPulls: async () => [] } });
    vi.spyOn(internals.cloud, 'boxApi').mockReturnValue({});
    vi.spyOn(internals.backend.cloud, 'reconnect').mockResolvedValue([]);
    const sweep = vi.spyOn(internals.boxMachines, 'sweepStrays').mockResolvedValue(true);
    await swarm.init();
    expect(sweep.mock.calls.map(([machine, own]) => [machine, own().tokens])).toEqual([['0ada0000', ['hers']], ['11005000', []], ['a1a00000', ['his']]]);
  });

  // The office may have been stopped before a recovery was through with every machine.
  it('is looked for again after an ordinary start, in the cloud machines where that failed', async () => {
    const state = office((saved) => {
      Object.assign(saved.agents[0], { host: 'box' });
      Object.assign(saved.agents[1], { host: 'box', machine: '11005000' });
    });
    const { swarm, internals } = await prepare({ state, backend: { listPulls: async () => [] } });
    vi.spyOn(internals.cloud, 'boxApi').mockReturnValue({});
    vi.spyOn(internals.backend.cloud, 'reconnect').mockResolvedValue([]);
    vi.spyOn(internals.boxMachines, 'list').mockResolvedValue(['0ada0000', '11005000']);
    const fails = new Set(['11005000']);
    const sweep = vi.spyOn(internals.boxMachines, 'sweepStrays').mockImplementation(async (machine) => {
      if (fails.has(machine)) throw failing('ETIMEDOUT');
      return true;
    });
    await swarm.init();
    const looked = () => sweep.mock.calls.map(([machine]) => machine);
    expect(looked()).toEqual(['0ada0000', '11005000']);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(looked().slice(2)).toEqual(['11005000']));
    fails.clear();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(looked().slice(2)).toEqual(['11005000', '11005000']);
  });

  it('is stopped late when Upstash answers after the office opened', async () => {
    const { swarm, internals } = await prepare({ state: DAMAGED, copy: office((state) => Object.assign(state.agents[1], { host: 'box', machine: null })) });
    let answer: (machines: string[]) => void = () => undefined;
    vi.spyOn(internals.boxMachines, 'list').mockImplementation(() => {
      waitedFor++;
      return new Promise((resolve) => { answer = resolve; });
    });
    const sweep = vi.spyOn(internals.boxMachines, 'sweepStrays').mockResolvedValue(true);
    let open = false;
    void swarm.init().then(() => (open = true));
    await vi.waitFor(() => expect(waitedFor).toBeGreaterThan(0), { timeout: 15_000 });
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(open).toBe(true), { timeout: 5000 });
    const putAway = vi.spyOn(internals.boxMachines, 'putAway').mockResolvedValue(undefined);
    answer(['11005000', 'stranger']);
    await vi.waitFor(() => expect(putAway.mock.calls).toEqual([['stranger']]));
    expect(sweep.mock.calls.map(([machine, own]) => [machine, own().tokens])).toEqual([['11005000', []]]);
    const asked = waitedFor;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(waitedFor).toBe(asked);
  });

  it('does not keep the office closed for more than 30 seconds when it cannot be stopped in the Box of an agent', async () => {
    const { swarm, internals } = await prepare({ state: DAMAGED, copy: office((state) => Object.assign(state.agents[1], { host: 'box', machine: '11005000' })) });
    vi.spyOn(internals.cloud, 'boxApi').mockReturnValue({});
    vi.spyOn(internals.backend.cloud, 'reconnect').mockResolvedValue([]);
    vi.spyOn(internals.boxMachines, 'list').mockResolvedValue(['11005000']);
    const sweep = vi.spyOn(internals.boxMachines, 'sweepStrays').mockImplementation(never);
    let open = false;
    void swarm.init().then(() => (open = true));
    await vi.waitFor(() => expect(sweep).toHaveBeenCalledTimes(1), { timeout: 15_000 });
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(open).toBe(true), { timeout: 5000 });
  });

  it('is looked for by one loop, the newest, which looks into every machine again', async () => {
    const { swarm, internals } = await prepare({ state: office((state) => Object.assign(state.agents[1], { host: 'box', machine: '11005000' })), backend: { listPulls: async () => [] } });
    vi.spyOn(internals.cloud, 'boxApi').mockReturnValue({});
    vi.spyOn(internals.backend.cloud, 'reconnect').mockResolvedValue([]);
    const sweep = vi.spyOn(internals.boxMachines, 'sweepStrays').mockResolvedValue(true);
    await swarm.init(); // it looks for the rest in a minute, and by then another key was saved, twice
    sweep.mockClear();
    const putAway = vi.spyOn(internals.boxMachines, 'putAway').mockResolvedValue(undefined);
    const list = vi.spyOn(internals.boxMachines, 'list').mockRejectedValue(failing('ETIMEDOUT'));
    for (const _key of [1, 2]) await internals.stopStrayBoxes();
    expect(list).toHaveBeenCalledTimes(2);
    list.mockResolvedValue(['11005000']);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(list).toHaveBeenCalledTimes(3);
    expect(sweep.mock.calls.map(([machine]) => machine)).toEqual(['11005000']);

    // An answer that comes after another look began is of no use to the one before it.
    let answer: (machines: string[]) => void = () => undefined;
    list.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const before = internals.stopStrayBoxes();
    await internals.stopStrayBoxes();
    answer(['11005000', 'stranger']);
    await before;
    expect(sweep).toHaveBeenCalledTimes(2);
    expect(putAway).not.toHaveBeenCalled();
  });

  /** Linus's session is about to start in his Box; an old CLI runs there, and in a second Box with his machine's label. */
  async function twoBoxes() {
    const { swarm, internals } = await start({ state: office((state) => Object.assign(state.agents[1], { host: 'box', machine: '11005000' })) });
    await swarm.setCloudKey('key-a');
    const linus = (swarm as unknown as { state: SavedOffice }).state.agents[1];
    const account = internals.backend.cloud.boxes('key-a');
    /** The demo's Upstash takes its time. */
    const soon = async <T,>(answer: Promise<T>) => {
      for (let turn = 0; turn < 20; turn++) await vi.advanceTimersByTimeAsync(500);
      return answer;
    };
    const { boxId: theirs, record } = await soon(internals.boxTarget(linus, 'claude', false, false));
    const [{ name, labels }] = await account.list();
    const { id: twin } = await soon(account.create({ name, labels, size: 'small' }));
    const stopped: string[] = [];
    const strays = new Set([theirs, twin]);
    const refuses = { twin: false };
    const { run } = account;
    account.run = async (id, script, options) => {
      if (script === tmuxList()) return { code: 0, output: [...(strays.has(id) ? ['stray'] : []), ...(linus.boxCli && id === theirs ? ['mine'] : [])].map(tmuxSocket).join('\n') };
      if (!script.includes('kill-server')) return run(id, script, options);
      if (id === twin && refuses.twin) return { code: 1, output: '' };
      stopped.push(script.includes(tmuxSocket('mine')) ? 'the session' : id === theirs ? 'theirs' : 'twin');
      strays.delete(id);
      return { code: 0, output: '' };
    };
    return { swarm, internals, linus, account, soon, theirs, record, stopped, refuses };
  }

  // It may be starting, with no record yet. An agent whose desk failed keeps the task, and has none.
  it.each([
    ['in every Box but the one where a CLI of an agent at work is starting, and there once it has a record', { status: 'working', task: 'issue' }, ['twin']],
    ['in every Box of an agent whose next desk is being set up', { status: 'preparing', task: 'issue' }, ['theirs', 'twin']],
    ['in every Box of an agent whose task has no session', { status: 'error', task: 'issue' }, ['theirs', 'twin']],
    ['in every Box of an agent with nothing to do', { status: 'idle', task: null }, ['theirs', 'twin']],
  ])('is stopped %s', async (_where, now, atOnce) => {
    const { internals, linus, theirs, record, stopped } = await twoBoxes();
    if (now.status === 'preparing') internals.nextRun(linus);
    Object.assign(linus, now);
    const asked = vi.spyOn(internals.boxMachines, 'list');
    await internals.stopStrayBoxes();
    expect(stopped).toEqual(atOnce);
    if (now.status === 'working') record({ boxId: theirs, token: 'mine' });
    await vi.advanceTimersByTimeAsync(300_000);
    expect([...stopped].sort()).toEqual(['theirs', 'twin']);
    expect(asked).toHaveBeenCalledTimes(now.status === 'working' ? 2 : 1);
  });

  it.each([
    ['could not be stopped', ['theirs']],
    ['could not be looked for', []],
  ])('is stopped in the second Box although it %s before its agent got a task, and the session of that task is not', async (what, atOnce) => {
    const { internals, linus, account, soon, theirs, stopped, refuses } = await twoBoxes();
    Object.assign(linus, { status: 'idle', task: null });
    refuses.twin = what === 'could not be stopped';
    if (!refuses.twin) vi.spyOn(account, 'list').mockRejectedValueOnce(failing('ETIMEDOUT'));
    await internals.stopStrayBoxes();
    expect(stopped).toEqual(atOnce);

    refuses.twin = false;
    Object.assign(linus, { status: 'working', task: 'issue' });
    internals.nextRun(linus);
    const { record } = await soon(internals.boxTarget(linus, 'claude', false, false));
    record({ boxId: theirs, token: 'mine' });
    await vi.advanceTimersByTimeAsync(300_000);
    expect([...stopped].sort()).toEqual(['theirs', 'twin']);
  });

  it('is stopped in every Box of an agent whose task waits for a sign-in: no CLI of theirs is starting', async () => {
    const { swarm, internals, linus, soon, stopped } = await twoBoxes();
    const repo = (swarm as unknown as { state: SavedOffice }).state.repos.find(({ id }) => id === linus.repoId)!;
    vi.spyOn(internals, 'startSignIn').mockResolvedValue(undefined); // nobody opened it yet
    Object.assign(linus, { status: 'preparing', task: 'issue', issueNumber: 9 });
    internals.startAgentSession(linus, repo, '/desk', 'Build it.', '');
    await soon(Promise.resolve());
    expect(linus).toMatchObject({ status: 'preparing', needsSignIn: true });
    await internals.stopStrayBoxes();
    expect([...stopped].sort()).toEqual(['theirs', 'twin']);
  });

  it('starts nothing new when it ends without a pull request before the recovery is saved: its issue is back on the board', async () => {
    const { swarm, internals, phone } = await prepare({
      state: DAMAGED,
      copy: withAda(BUILDING),
      backend: { prForBranch: async () => null, reconnectClis: async () => [{ agentId: ADA_ID, cli: 'claude', resumeId: ADA_SESSION, busy: true }] },
    });
    vi.spyOn(internals.boxMachines, 'list').mockImplementation(never);
    const message = vi.spyOn(internals, 'message').mockResolvedValue(undefined);
    let open = false;
    void swarm.init().then(() => (open = true));
    await vi.waitFor(() => expect(waitedFor).toBeGreaterThan(0), { timeout: 15_000 });
    const { agents, repos } = (swarm as unknown as { state: SavedOffice }).state;
    await internals.onIssueFinished(agents[0], repos.find((repo) => repo.id === agents[0].repoId)!, { ok: true, text: '' });
    expect(agents[0]).toMatchObject({ status: 'idle', task: null, issueNumber: null });
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(open).toBe(true), { timeout: 5000 });
    expect(message).not.toHaveBeenCalled();
    expect(phone()).toContainEqual(expect.stringContaining('Ada finished #1 on'));
  });

  it('hands out nothing while Upstash is asked', async () => {
    const { swarm, internals, handsOut } = await prepare({ state: DAMAGED, copy: withAda(NOTHING_TO_DO) });
    vi.spyOn(internals.boxMachines, 'list').mockImplementation(never);
    void swarm.init();
    await vi.waitFor(() => expect(waitedFor).toBeGreaterThan(0), { timeout: 15_000 });
    expect(handsOut()).toEqual({ ceo: [], team: [] });
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(handsOut().team).toContain('Ada: issue'), { timeout: 5000 });
  });

  it.each<[string, number, (list: MockInstance<() => Promise<string[]>>) => void]>([
    ['Upstash can be reached again', 1, (list) => list.mockRejectedValue(failing('ETIMEDOUT'))],
    ['the manager adds the key', 0, (list) => list.mockResolvedValue([])],
  ])('is stopped in every cloud machine once %s', async (_when, warned, away) => {
    const { swarm, internals } = await prepare({ state: DAMAGED, copy: office((state) => Object.assign(state.agents[1], { host: 'box', machine: '11005000' })) });
    const list = vi.spyOn(internals.boxMachines, 'list');
    away(list);
    const sweep = vi.spyOn(internals.boxMachines, 'sweepStrays').mockResolvedValue(true);
    const putAway = vi.spyOn(internals.boxMachines, 'putAway').mockResolvedValue(undefined);
    await swarm.init();
    sweep.mockClear();
    await vi.advanceTimersByTimeAsync(150_000);
    list.mockResolvedValue(['11005000', 'stranger']);
    expect(putAway).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(putAway.mock.calls).toEqual([['stranger']]));
    expect(sweep.mock.calls.map(([machine, own]) => [machine, own().tokens])).toEqual([['11005000', []]]);
    list.mockClear();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(list).not.toHaveBeenCalled();
    expect(warnings.filter((line) => line.includes('could not look for cloud machines'))).toHaveLength(warned);
  });

  it('is saved before Settings deletes a machine nobody has', async () => {
    const { swarm, internals } = await start({ state: savedOffice() });
    vi.spyOn(internals.cloud, 'deleteOrphans').mockImplementation(async (remove) => ({ deleted: (await remove('stranger', 'box-1')) ? 1 : 0 }));
    const remove = vi.spyOn(internals.boxMachines, 'remove').mockResolvedValue({ removed: false, patches: [], problem: 'fatal: bad object HEAD' });
    expect(await swarm.deleteCloudOrphans()).toEqual({ deleted: 0 });
    remove.mockResolvedValue({ removed: true, patches: [] });
    expect(await swarm.deleteCloudOrphans()).toEqual({ deleted: 1 });
    expect(remove.mock.calls.map(([machine]) => machine)).toEqual(['stranger', 'stranger']);
    // Not another Box of that name (in an account the manager changed to), nor one whose agent came back.
    const { keep, boxId } = remove.mock.calls[0][1]!;
    expect([keep!(), boxId]).toEqual([false, 'box-1']);
    Object.assign((swarm as unknown as { state: SavedOffice }).state.agents[1], { host: 'box', machine: 'stranger' });
    expect(keep!()).toBe(true);
  });

  it('is not deleted with the machines the copy does not know', async () => {
    const { swarm } = await start({ state: DAMAGED, copy: savedOffice() });
    expect(() => swarm.deleteCloudOrphans()).toThrow('Its next start saves that work');
  });

  it.each([
    ['', 'every now and then', { state: savedOffice() }, 0],
    [' after a recovery, when nobody sweeps', 'at its next start', { state: DAMAGED, copy: savedOffice() }, 2],
  ])('is said to stay in a cloud machine when it cannot be saved, once%s', async (_when, again, files, stops) => {
    const { swarm, internals, phone } = await start(files);
    vi.spyOn(internals.boxMachines, 'remove').mockResolvedValue({ removed: false, patches: [], problem: 'fatal: bad object HEAD' });
    const stop = vi.spyOn(internals, 'stopStrayBoxes').mockResolvedValue(undefined);
    for (const _sweep of [1, 2]) await internals.removeMachine('stranger', null, 'box');
    expect(stop).toHaveBeenCalledTimes(stops); // a CLI may still run there, and until then nobody else looks
    const inConsole = `cubefarm-${(swarm as unknown as { state: { officeId: string } }).state.officeId}-stranger`;
    const told = phone().filter((text) => text.includes(`delete the Box ${inConsole} in your Upstash console`));
    expect(told).toEqual([expect.stringContaining(`The office tries again ${again}.`)]);

    // Removed after all, and another one of that name stays.
    vi.mocked(internals.boxMachines.remove).mockResolvedValueOnce({ removed: true, patches: [], leftOut: ['a: 1', 'a: 2', 'a: 3', 'a: 4'] });
    for (const _sweep of [1, 2]) await internals.removeMachine('stranger', null, 'box');
    expect(phone().filter((text) => text.includes(`delete the Box ${inConsole}`))).toHaveLength(2);
    expect(phone().filter((text) => text.includes('is not saved, and went with it: a: 1, a: 2, a: 3 and 1 more.'))).toHaveLength(1);
  });

  it('is saved before the next desk when its agent moved to this computer and comes back', async () => {
    const { swarm, internals } = await start({ state: office((state) => Object.assign(state.agents[1], { host: 'box', machine: '11005000' })) });
    const [ada, linus] = (swarm as unknown as { state: SavedOffice }).state.agents;
    const savedOn = { account: 'first', box: 'theirs' };
    for (const agent of [ada, linus]) agent.savedOn = savedOn;
    const remove = vi.spyOn(internals.boxMachines, 'remove').mockResolvedValue({ removed: false, patches: [] });
    internals.moveAgent(linus, 'local');
    expect(remove.mock.calls.map(([machine]) => machine)).toEqual(['11005000']);
    expect(remove.mock.calls[0][1]!.keep!()).toBe(false); // it's on this computer that the machine is theirs now
    expect([ada.savedOn, linus.savedOn]).toEqual([savedOn, undefined]);
  });

  // The next desk is a hard reset. A restart before it changes nothing: what is to be saved is in the state.
  it.each([
    ['', { host: 'box', machine: '11005000', savedOn: { account: 'first', box: 'theirs' } }],
    [', also when its agent went there after the copy was made', { machine: '11005000' }],
  ])('is saved from a cloud machine before its next desk, which waits until that works%s', async (_when, copied) => {
    await start({ state: DAMAGED, copy: office((state) => Object.assign(state.agents[1], copied)) });
    const { swarm, internals, phone } = await start({});
    const { agents, repos } = (swarm as unknown as { state: SavedOffice }).state;
    const linus = Object.assign(agents[1], { host: 'box' });
    vi.spyOn(swarm.cloud, 'account').mockReturnValue(accountOf('first'));
    const steps: string[] = [];
    const patch = path.join('leftovers', 'demo-co__pixel-todo', 'work.patch');
    vi.spyOn(internals.boxMachines, 'saveWork').mockImplementation(async (machine) => {
      steps.push(`save ${machine}`);
      if (stopped) linus.status = 'stopped';
      if (steps.length === 1) return { patches: [], leftOut: [], problem: 'the connection dropped', box: 'theirs' };
      return { patches: [patch], leftOut: ['demo-co/pixel-todo: video.bin'], problem: null, box: 'theirs' };
    });
    vi.spyOn(internals.boxMachines, 'prepareDesk').mockImplementation(async () => {
      steps.push('new desk');
      return '/desk';
    });
    vi.spyOn(internals.boxMachines, 'installDeps').mockResolvedValue('none');
    let stopped = false;
    const nextTask = () => {
      Object.assign(linus, { status: 'preparing', task: 'issue', issueNumber: 9 });
      return internals.prepare(linus, repos.find(({ id }) => id === linus.repoId), {}, 'swarm/issue-9-linus');
    };
    expect(await nextTask()).toBeNull();
    expect(linus).toMatchObject({ status: 'error', lastError: expect.stringMatching(/clear their desk and move them to this computer.*the connection dropped/) });
    expect(phone().at(-1)).toContain('clear their desk and move them to this computer: it stays.');
    expect(steps).toEqual(['save 11005000']);
    // The way out it names works.
    expect(() => internals.moveAgent(linus, 'local')).toThrow('is on a task');
    swarm.resetAgent(linus.id as string);
    const stays = vi.spyOn(internals.boxMachines, 'remove').mockResolvedValue({ removed: false, patches: [], problem: 'the connection dropped' });
    internals.moveAgent(linus, 'local');
    expect(stays).toHaveBeenCalledTimes(1);
    Object.assign(linus, { host: 'box' });

    expect(await nextTask()).toMatchObject({ cwd: '/desk' });
    expect(phone()).toContainEqual(`🧳 Work in Linus's cloud machine that was on no GitHub branch is saved in ${path.dirname(patch)}.`);
    expect(phone()).toContainEqual(expect.stringContaining('is not saved, and a new desk there removes it: demo-co/pixel-todo: video.bin.'));
    await nextTask();
    expect(steps).toEqual(['save 11005000', 'save 11005000', 'new desk', 'new desk']);

    // Stopped while it was being saved: nobody is waiting for the desk any more.
    delete linus.savedOn;
    stopped = true;
    expect(await nextTask()).toBeNull();
    expect(steps.slice(4)).toEqual(['save 11005000']);
  });

  /** Linus in the cloud: what is saved and which desks are set up on which account as he gets tasks. */
  async function cloudTasks() {
    const { swarm, internals, phone } = await start({ state: office((state) => Object.assign(state.agents[1], { host: 'box', machine: '11005000' })) });
    const { agents, repos } = (swarm as unknown as { state: SavedOffice }).state;
    const linus = agents[1];
    const now = { account: 'first', steps: [] as string[] };
    vi.spyOn(swarm.cloud, 'account').mockImplementation(() => accountOf(now.account));
    vi.spyOn(internals.boxMachines, 'saveWork').mockImplementation(async (_machine, api) => {
      now.steps.push(`save ${(api as unknown as { name: string }).name}`);
      return { patches: [], leftOut: [], problem: null, box: 'theirs' };
    });
    vi.spyOn(internals.boxMachines, 'prepareDesk').mockImplementation(async () => {
      now.steps.push(`desk ${now.account}`);
      return '/desk';
    });
    vi.spyOn(internals.boxMachines, 'installDeps').mockResolvedValue('none');
    const nextTask = () => {
      Object.assign(linus, { status: 'preparing', task: 'issue', issueNumber: 9 });
      return internals.prepare(linus, repos.find(({ id }) => id === linus.repoId), {}, 'swarm/issue-9-linus');
    };
    return { swarm, linus, now, internals, phone, nextTask };
  }

  it('is not said to be there when Upstash cannot tell: the reason is what the manager reads', async () => {
    const { linus, internals, phone, nextTask } = await cloudTasks();
    vi.mocked(internals.boxMachines.saveWork).mockRejectedValue(new CloudError('Upstash turned the Box API key away.', 'auth'));
    expect(await nextTask()).toBeNull();
    expect(linus).toMatchObject({ status: 'error', lastError: 'Upstash turned the Box API key away.' });
    expect(phone().at(-1)).toContain("Linus's desk couldn't be set up: Upstash turned the Box API key away.");
    expect(linus.savedOn).toBeUndefined();
  });

  it('is saved once on each Upstash account that a key opens, and again after a change back', async () => {
    const { now, nextTask } = await cloudTasks();
    for (const account of ['first', 'first', 'second', 'second', 'first']) {
      now.account = account;
      await nextTask();
    }
    expect(now.steps.join(', ')).toBe('save first, desk first, desk first, save second, desk second, desk second, save first, desk first');
  });

  it.each([
    ['not saved again when the same key is saved', ['key-a'], 1],
    ['saved again after the key was changed there and back with no desk in between', ['key-b', 'key-a'], 2],
    ['saved again after the key was taken out and put back', ['', 'key-a'], 2],
  ])('is %s', async (_what, keys, saves) => {
    const { swarm, internals, nextTask } = await cloudTasks();
    vi.mocked(swarm.cloud.account).mockRestore();
    await swarm.setCloudKey('key-a');
    await nextTask();
    for (const key of keys) await swarm.setCloudKey(key);
    await nextTask();
    expect(internals.boxMachines.saveWork).toHaveBeenCalledTimes(saves);
  });

  it('is saved again when the key was changed there and back during the save', async () => {
    const { swarm, linus, now, internals, nextTask } = await cloudTasks();
    vi.mocked(swarm.cloud.account).mockRestore();
    await swarm.setCloudKey('key-a');
    vi.mocked(internals.boxMachines.saveWork).mockImplementationOnce(async () => {
      now.steps.push('save during the change');
      for (const key of ['key-b', 'key-a']) await swarm.setCloudKey(key);
      return { patches: [], leftOut: [], problem: null, box: 'theirs' };
    });
    await nextTask();
    expect(now.steps.map((step) => step.split(' ')[0])).toEqual(['save', 'save', 'desk']);
    expect(linus.savedOn).toEqual({ account: swarm.cloud.account()?.id, box: 'theirs' });
  });

  // The office may have been started again since: that start is an ordinary one.
  it.each([
    ['after a recovery', { state: DAMAGED, copy: savedOffice() }],
    ['in any other office', { state: savedOffice() }],
  ])('and the Boxes of an account that another key opens are looked into, %s', async (_when, files) => {
    const { swarm, internals } = await start(files);
    const sweep = vi.spyOn(internals, 'stopStrayBoxes').mockResolvedValue(undefined);
    for (const key of ['key-a', 'key-a', '', 'key-b']) await swarm.setCloudKey(key);
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it('is saved on the account that the next desk is on, whenever another Upstash key is saved meanwhile', async () => {
    const { linus, now, nextTask } = await cloudTasks();
    const seen = new Set<string>();
    for (let turns = 0; turns < 30; turns++) {
      Object.assign(now, { account: 'first', steps: [] });
      delete linus.savedOn;
      const ready = nextTask();
      for (let turn = 0; turn < turns; turn++) await Promise.resolve();
      now.account = 'second';
      await ready;
      const history = now.steps.join(', ');
      expect(['save second, desk second', 'save first, save second, desk second', 'save first, desk first']).toContain(history);
      expect([history, linus.savedOn]).toEqual([history, { account: history.split(' ').at(-1), box: 'theirs' }]);
      seen.add(history);
    }
    expect(seen.size).toBe(3); // the key was saved before, during and after the save
  });

  it('is saved from the Box that the next desk is in, when theirs is gone and they have another one', async () => {
    const { swarm, internals } = await start({ state: office((state) => Object.assign(state.agents[1], { host: 'box', machine: '11005000' })) });
    await swarm.setCloudKey('key-a');
    const { agents, repos } = (swarm as unknown as { state: SavedOffice }).state;
    const linus = agents[1];
    const account = internals.backend.cloud.boxes('key-a');
    const steps: string[] = [];
    const { run } = account;
    account.run = (id, script, options) => {
      if (script === tmuxList()) steps.push(`look into ${id}`);
      if (script.includes('git worktree add')) steps.push(`desk in ${id}`);
      return run(id, script, options);
    };
    const nextTask = async () => {
      steps.length = 0;
      Object.assign(linus, { status: 'preparing', task: 'issue', issueNumber: 9 });
      await settled(internals.prepare(linus, repos.find(({ id }) => id === linus.repoId), {}, 'swarm/issue-9-linus'));
      expect(linus.lastError).toBeNull();
      return [...steps];
    };
    linus.lastError = null;
    const inUse = async () => (await account.list()).map(({ id }) => id);

    const first = await nextTask();
    const [theirs] = await inUse();
    expect(first).toEqual([`desk in ${theirs}`]); // a new Box has nothing to save
    expect(linus.savedOn).toMatchObject({ box: theirs });
    expect(await nextTask()).toEqual([`desk in ${theirs}`]);

    const [{ name, labels }] = await account.list();
    const creating = account.create({ name, labels, size: 'small' });
    await vi.advanceTimersByTimeAsync(5000);
    const { id: twin } = await creating;
    await account.remove(theirs); // in the Upstash console
    expect(await nextTask()).toEqual([`look into ${twin}`, `desk in ${twin}`]);
    expect(linus.savedOn).toMatchObject({ box: twin });

    await account.remove(twin);
    const anew = await nextTask();
    expect(anew).toEqual([`desk in ${(await inUse())[0]}`]);
  });

  // The desk was allowed before: what is awaited until its reset is the Box, then GitHub's token.
  it.each([
    ['saved again when the key was changed there and back while their Box was looked for', 'get', ['key-b', 'key-a'], 1],
    ['saved again when the key was changed there and back while the token was asked for', 'githubEnv', ['key-b', 'key-a'], 1],
    ['not saved again when the same key was saved meanwhile', 'get', ['key-a'], 0],
  ])('is %s', async (_what, moment, keys, saves) => {
    const { swarm, internals } = await start({ state: office((state) => Object.assign(state.agents[1], { host: 'box', machine: '11005000' })) });
    await swarm.setCloudKey('key-a');
    const { agents, repos } = (swarm as unknown as { state: SavedOffice }).state;
    const linus = agents[1];
    const account = internals.backend.cloud.boxes('key-a');
    const save = vi.spyOn(internals.boxMachines, 'saveWork');
    let desks = 0;
    const { run } = account;
    account.run = (id, script, options) => {
      if (script.includes('git worktree add')) desks++;
      return run(id, script, options);
    };
    const nextTask = async () => {
      Object.assign(linus, { status: 'preparing', task: 'issue', issueNumber: 9 });
      const ready = await settled(internals.prepare(linus, repos.find(({ id }) => id === linus.repoId), {}, 'swarm/issue-9-linus'));
      expect(ready).toMatchObject({ cwd: expect.any(String) });
    };
    await nextTask();
    save.mockClear();
    const change = async () => {
      for (const key of keys) await swarm.setCloudKey(key);
    };
    if (moment === 'get') {
      const { get } = account;
      vi.spyOn(account, 'get').mockImplementationOnce(async (id) => (await change(), get(id)));
    } else {
      const githubEnv = swarm.cloud.githubEnv.bind(swarm.cloud);
      vi.spyOn(swarm.cloud, 'githubEnv').mockImplementationOnce(async () => (await change(), githubEnv()));
    }
    await nextTask();
    expect([save.mock.calls.length, desks]).toEqual([saves, 2]);
  });

  it('does not hold up the desk of an agent on this computer, whose Box can wait', async () => {
    const { swarm, internals } = await start({ state: DAMAGED, copy: savedOffice() });
    const { agents, repos } = (swarm as unknown as { state: SavedOffice }).state;
    const linus = Object.assign(agents[1], { status: 'preparing', task: 'issue', issueNumber: 9 });
    vi.spyOn(swarm.cloud, 'account').mockReturnValue(accountOf('first'));
    const saveWork = vi.spyOn(internals.boxMachines, 'saveWork');
    const { machinesFor } = swarm as unknown as { machinesFor(agent: SavedRow): { prepareDesk(): Promise<string> } };
    const desk = vi.spyOn(machinesFor.call(swarm, linus), 'prepareDesk').mockRejectedValue(new Error('far enough'));
    await internals.prepare(linus, repos.find(({ id }) => id === linus.repoId), {}, 'swarm/issue-9-linus');
    expect([desk.mock.calls.length, saveWork.mock.calls.length]).toEqual([1, 0]);
    expect(linus.savedOn).toBeUndefined(); // for when they get a Box, or get theirs back
  });

  it.each<[string, () => Promise<string[]>, string]>([
    ['fails', () => Promise.reject(failing('ETIMEDOUT')), 'could not look for cloud machines at work'],
    ['never answers', never, 'Upstash has not answered yet'],
  ])('does not keep the office shut when Upstash %s', async (_how, list, warning) => {
    const { swarm, internals } = await prepare({ state: DAMAGED, copy: savedOffice() });
    vi.spyOn(internals.boxMachines, 'list').mockImplementation(list);
    let open = false;
    void swarm.init().then(() => (open = true));
    await vi.waitFor(() => expect(open || waitedFor > 0).toBe(true), { timeout: 15_000 });
    if (!open) await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(open).toBe(true), { timeout: 5000 });
    expect(warnings.filter((line) => line.includes(warning))).toHaveLength(1);
    expect(JSON.parse(await readState())).toHaveProperty('agents');
  });
});

describe('a recovery that is cut short', { timeout: 20_000 }, () => {
  const busy = withAda(BUILDING, (state) => {
    state.qa = [];
    Object.assign(state.ceo as SavedRow, { job: CHAT, queue: [PLAN] });
  });
  const noPulls = { listPulls: async () => [] };

  it.each<[string, Partial<Backend>]>([
    ['while GitHub is asked about the work', { ...noPulls, issueState: never }],
    ['in the first sync', { listPulls: never }],
    ['while GitHub is asked who the manager is', { ...noPulls, user: never }],
  ])('%s saves nothing, and the next start recovers again', async (_when, backend) => {
    const { swarm, sessions } = await prepare({ state: DAMAGED, copy: busy, backend });
    void swarm.init();
    await vi.waitFor(() => expect(waitedFor).toBeGreaterThan(0), { timeout: 15_000 });
    await vi.advanceTimersByTimeAsync(4000); // well past the save the phone message asked for
    await swarm.writeState(); // which would wait for it
    expect(await readState()).toBe(DAMAGED);
    expect(sessions()).toEqual([]);

    offices = []; // it never gets further: a crash
    vi.clearAllTimers();
    vi.setSystemTime(RESTARTED_AT);
    const next = await start({ backend: noPulls });
    expect(next.phone()[0]).toContain('was damaged');
    expect(next.sessions()).toEqual([]);
    expect(next.inLine()).toEqual([1, 2, 4, 5, 6]);
    expect(next.swarm.snapshot().ceo).toMatchObject({ job: null, queue: [] });
    expect((JSON.parse(await readState()) as SavedOffice).agents[0]).toMatchObject(NOTHING_TO_DO);
  });

  it('stops the office when its first save fails, before any work is handed out', async () => {
    const { swarm, sessions, handsOut } = await prepare({ state: DAMAGED, copy: busy, backend: noPulls });
    const rename = fs.rename;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === STATE_FILE) throw failing('ENOSPC');
      return rename(from, to);
    });
    const error: Error = await swarm.init().then(() => Promise.reject(new Error('it started')), (refusal: Error) => refusal);
    expect(error).toBeInstanceOf(StateFileError);
    expect(error.message).toContain('ENOSPC');
    expect(error.message).toContain(STATE_FILE);
    expect(handsOut()).toEqual({ ceo: [], team: [] });
    expect(sessions()).toEqual([]);
    expect(await readState()).toBe(DAMAGED);
    expect(await fs.readFile(COPY, 'utf8')).toBe(JSON.stringify(busy));
  });
});
