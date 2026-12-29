import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import type { QaView, ServerEvent } from '#shared/types.ts';
import { savedOffice } from './savedOffice.samples.ts';

// A whole office writes its state, journal and terminals: into a folder of its own, so no run starts from another's.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cubefarm-loop-'));
process.env.SWARM_HOME = home;
const { createDemoBackend } = await import('#backend/demo.ts');
const { seeded } = await import('#history/journalSample.ts');
const { Swarm } = await import('./swarm.ts');

// The whole loop on a demo floor of four: an issue is built, someone else tests its pull request, the office merges it
// and closes the issue. That takes two paid sessions, and an office without new settings must not start needing more.
// Only facts about each pull request, never an order between them: real disk writes fall between the fake timers.

const FLOOR_REPO = 'demo-co/pixel-todo';
const MERGES_WANTED = 3;
const TIME_LIMIT_MS = 30 * 60_000; // on the office's clock; the third merge takes about three minutes

/** A session of one of the floor's agents, with the issue and the pull request the office had them on as it started. */
interface FloorSession {
  task: string;
  agentId: string;
  issueNumber: number | null;
  prNumber: number | null;
}

/** A pull request the fake GitHub merged, and the issue GitHub says it closes. */
interface MergedPull {
  prNumber: number;
  headSha: string | undefined;
  method: string;
  issueNumber: number;
}

const sessions: FloorSession[] = [];
const ceoJobs: string[] = []; // the first sentence of what each of the CEO's sessions is asked
const merged: MergedPull[] = [];
const testedHeads = new Map<number, string>(); // pull request -> its head on GitHub when its QA session started
const closed: { issueNumber: number; comment: string | undefined }[] = []; // by the office, not by GitHub's own link
const qaChanges: QaView[] = []; // as an open tab hears them
const savedFields = new Set<string>(); // every field state.json had at some moment

const demo = createDemoBackend({ floors: 1, agents: 4 }); // a floor sized this way gets no fake usage warning
const swarm = new Swarm({
  ...demo,
  startSession: (options, callbacks) => {
    const agent = swarm.snapshot().agents.find(({ id }) => id === options.agentId);
    if (agent && agent.role !== 'ceo') {
      const { id: agentId, issueNumber, prNumber } = agent;
      sessions.push({ task: options.task ?? 'none', agentId, issueNumber, prNumber });
      if (options.task === 'qa' && prNumber) void demo.prDetails(FLOOR_REPO, prNumber).then(({ headSha }) => testedHeads.set(prNumber, headSha));
    } else ceoJobs.push(options.prompt.split('. ')[0]);
    return demo.startSession(options, callbacks);
  },
  mergePull: async (fullName, prNumber, method, headSha) => {
    noteSavedFields(); // the pull request's record goes with the merge
    await demo.mergePull(fullName, prNumber, method, headSha);
    const { closesIssues } = await demo.prDetails(fullName, prNumber);
    merged.push({ prNumber, headSha, method, issueNumber: closesIssues[0] });
  },
  closeIssue: async (fullName, issueNumber, comment) => {
    await demo.closeIssue(fullName, issueNumber, comment);
    closed.push({ issueNumber, comment });
  },
});

/** Fields that hold a table by id or name: its keys are data. */
const TABLES = ['preview.env', 'progress.prs', 'progress.floors', 'progress.floors.*.owned', 'progress.floors.*.placed', 'progress.careers', 'pong'];

/** The path of every field in a saved office, inside lists and objects too: 'agents.logTail.text', 'pong.*.wins'. */
const fieldsOf = (value: unknown, path = ''): string[] => {
  if (Array.isArray(value)) return value.flatMap((item) => fieldsOf(item, path));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, inside]) => {
    const field = [path, TABLES.some((table) => path.endsWith(table)) ? '*' : key].filter(Boolean).join('.');
    return [field, ...fieldsOf(inside, field)];
  });
};

const noteSavedFields = () => {
  const { state } = swarm as unknown as { state: object };
  for (const field of fieldsOf(JSON.parse(JSON.stringify(state)))) savedFields.add(field); // as the office writes it
};

/** Moves the office's clock on, then waits for its disk writes: a slow disk must not cost it minutes on that clock. */
const advance = async (milliseconds: number) => {
  await vi.advanceTimersByTimeAsync(milliseconds);
  while (process.getActiveResourcesInfo().some((resource) => resource.startsWith('FSReq'))) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/** Waits for something the office does while its clock runs. */
const finish = async (work: Promise<void>) => {
  let done = false;
  const ended = work.finally(() => (done = true));
  ended.catch(() => undefined); // thrown below, once the loop ends
  while (!done) await advance(100);
  await ended;
};

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: Date.UTC(2026, 9, 5, 9) });
  for (const method of ['log', 'warn', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  // From 0.4 to 0.9 the fake QA passes, the fake checks are green and no merge leaves another pull request in conflict.
  const nextRandom = seeded(25);
  vi.spyOn(Math, 'random').mockImplementation(() => 0.4 + nextRandom() * 0.5);

  await finish(swarm.init());
  const hear = (message: string) => {
    const event = JSON.parse(message) as ServerEvent;
    if (event.type === 'qa') qaChanges.push(event.qa);
  };
  swarm.addClient({ OPEN: 1, readyState: 1, send: hear, on: () => undefined } as unknown as WebSocket);
  const opened = Date.now();
  while (merged.length < MERGES_WANTED && Date.now() - opened < TIME_LIMIT_MS) {
    await advance(1000);
    noteSavedFields();
  }
  await advance(1000); // the last one's issue is closed after its merge
  // The tests look at each merged pull request, so they would say nothing about an office that merged none.
  if (merged.length < MERGES_WANTED) throw new Error(`the office merged ${merged.length} pull requests in half an hour, not ${MERGES_WANTED}`);
}, 180_000); // on a slow disk: the loop makes hundreds of disk calls, one after the other

afterAll(async () => {
  await finish(swarm.shutdown());
  vi.clearAllTimers();
  vi.useRealTimers();
  // The console stays quiet: a terminal still being saved warns once its folder is gone, which would fail the run.
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}, 30_000);

describe('one issue from the backlog to its merge', () => {
  it('merges each pull request once', () => {
    const numbers = merged.map(({ prNumber }) => prNumber);
    expect(numbers).toEqual([...new Set(numbers)]);
  });

  it('has each pull request queued, tested and passed, in one round', () => {
    for (const { prNumber } of merged) {
      const steps = qaChanges.filter((change) => change.prNumber === prNumber).map(({ status, round }) => `${status} in round ${round}`);
      // The card is sent again as it waits for its checks and merges: only its changes of status count.
      expect(steps.filter((step, index) => step !== steps[index - 1])).toEqual(['queued in round 1', 'testing in round 1', 'passed in round 1']);
    }
  });

  it('starts one session to build an issue and one to test it, and no other', () => {
    for (const { issueNumber, prNumber } of merged) {
      const spent = sessions.filter((session) => session.issueNumber === issueNumber || session.prNumber === prNumber);
      expect(spent.map(({ task }) => task)).toEqual(['issue', 'qa']);
    }
    // Nor for the issues still on their way: none is built or tested twice, or needs a fix.
    const started = sessions.map(({ task, issueNumber }) => `${task} #${issueNumber}`);
    expect(started).toEqual([...new Set(started)]);
    expect(sessions.filter(({ task }) => task !== 'issue' && task !== 'qa')).toEqual([]);
    // The CEO studies the new floor, once: the first review comes after an hour.
    expect(ceoJobs).toEqual([`Floor 1 (${FLOOR_REPO}) just joined the company`]);
  });

  it('has someone other than its author test it', () => {
    for (const { issueNumber, prNumber } of merged) {
      const author = sessions.find((session) => session.task === 'issue' && session.issueNumber === issueNumber)?.agentId;
      const tester = sessions.find((session) => session.task === 'qa' && session.prNumber === prNumber)?.agentId;
      expect(author).toBeDefined();
      expect(tester).toBeDefined();
      expect(tester).not.toBe(author);
      expect(qaChanges.findLast((change) => change.prNumber === prNumber)).toMatchObject({ devAgentId: author, qaAgentId: tester });
    }
  });

  it('squashes the commit QA passed', () => {
    for (const { prNumber, headSha, method } of merged) {
      expect(method).toBe('squash');
      expect(headSha).toMatch(/^[0-9a-f]{40}$/);
      expect(headSha).toBe(testedHeads.get(prNumber));
    }
  });

  it('closes its issue, saying where it shipped', () => {
    for (const { issueNumber, prNumber } of merged) {
      expect(closed.filter((issue) => issue.issueNumber === issueNumber)).toEqual([{ issueNumber, comment: `Shipped in #${prNumber}` }]);
    }
  });

  // savedState.test.ts has an office where nobody works yet: a task, a QA round, a merge or a phone message adds no field either.
  it('saves no field that the sample office does not have', () => {
    const known = fieldsOf(savedOffice());
    const added = [...savedFields].filter((field) => !known.includes(field));
    expect(added.sort()).toEqual(['ceo.job.at', 'ceo.job.kind', 'ceo.job.repoId']); // the sample's CEO is at no job
  });
});
