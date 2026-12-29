import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IssueInfo, PullInfo } from '#shared/types.ts';
import type { SessionOptions } from '#agents/agentRunner.ts';
import { ceoJobPrompt, ceoSystemPrompt, type CeoJob } from '#agents/ceo.ts';
import { CEO_DIR } from '#core/config.ts';
import { createDemoBackend } from '#backend/demo.ts';
import type { PrDetails } from '#repos/github.ts';
import { Swarm } from './swarm.ts';

// What an office without new settings tells its sessions and the CEO, written out in full: the texts of a build and of a
// first QA round on a floor linked to another one, and the keys of company_status. They are paid for on every session, so
// a feature may add to them only while its own setting is on. (prompts.test.ts pins the system prompts' other variants,
// ceo.test.ts the CEO's prompts.)

interface QaRecordLike {
  repoId: string;
  prNumber: number;
  status: string;
  round: number;
  mergeNote: string | null;
}
type Internals = {
  state: { agents: { id: string; name: string }[]; repos: { id: string }[]; qa: QaRecordLike[]; held: { repoId: string; issue: number }[]; requests: object[] };
  repoRt: Map<string, { issues: IssueInfo[]; pulls: PullInfo[]; cloneStatus: string; syncing?: boolean }>;
  schedule(): void;
  ensureCeo(interrupted: unknown[]): void;
  runTask(agent: unknown, repo: unknown, issue: IssueInfo, note?: string): Promise<void>;
  runQa(agent: unknown, repo: unknown, rec: QaRecordLike): Promise<void>;
  runCeoJob(agent: unknown, job: CeoJob): Promise<void>;
  companyStatus(): string;
};
/** What the test reads of company_status; the rest is compared by its keys. */
interface CompanyStatus {
  company: object;
  floors: {
    repo: string;
    clone: string;
    preview: object;
    team: object;
    throughput: object;
    capacity: object;
    agents: { name: string }[];
    backlog: { number: number; waitsFor: number[] }[];
    pullRequests: object[];
  }[];
  pendingChanges: object[];
  recentDecisions: object[];
}

const HEAD = 'abc1234def5678';

const issue = (number: number, title: string, body: string, labels: string[] = []): IssueInfo => ({
  number,
  title,
  body,
  url: `https://example.test/issues/${number}`,
  labels,
  createdAt: '2026-11-14T08:00:00Z',
});

const pull = (number: number, patch: Partial<PullInfo> = {}): PullInfo => ({
  number,
  title: `PR ${number}`,
  url: `https://example.test/pull/${number}`,
  headRefName: `swarm/issue-${number}-margaret`,
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  reviewDecision: null,
  closesIssues: [],
  createdAt: '2026-11-14T09:00:00Z',
  mergedAt: null,
  additions: 1,
  deletions: 1,
  checks: 'passing',
  headSha: HEAD,
  mergeState: 'CLEAN',
  failedChecks: [],
  pendingChecks: [],
  labels: [],
  ...patch,
});

/** A QA record in its first round, waiting for a tester. */
const queued = (repoId: string, prNumber: number, devAgentId: string | null = null) => ({
  repoId,
  prNumber,
  status: 'queued',
  round: 1,
  devAgentId,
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
  testedSha: null,
  passedSha: null,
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

let opened: Swarm | null = null;

/**
 * demo-co/pixel-todo on floor 1, linked to demo-co/weather-api on floor 2, with Margaret and Quinn on it. Nothing is
 * handed out by itself; a desk is ready at once, in the same folder for everyone, and a session only records its options.
 */
async function office() {
  const backend = createDemoBackend();
  const startSession = vi.fn((_options: SessionOptions) => ({ send: () => undefined, stop: () => undefined }));
  backend.startSession = startSession;
  backend.issueState = async () => 'OPEN';
  backend.installDeps = async () => 'installed';
  vi.spyOn(backend, 'deskExists').mockReturnValue(true);
  vi.spyOn(backend.machines, 'prepareDesk').mockResolvedValue('/demo/desk');
  vi.spyOn(backend.machines, 'head').mockResolvedValue(HEAD);
  const swarm = new Swarm(backend);
  opened = swarm;
  const internals = swarm as unknown as Internals;
  vi.spyOn(internals, 'schedule').mockImplementation(() => undefined);
  const { id: repoId } = await swarm.connectRepo('demo-co/pixel-todo');
  const { id: linkedId } = await swarm.connectRepo('demo-co/weather-api');
  swarm.updateRepo(repoId, {
    links: [linkedId],
    summary: 'A todo app in React',
    mission: 'Make lists fun',
    qaBrief: 'Adding a todo works.\nThe list fits a phone.',
  });
  // An agent's dev-server port comes from the first four digits of their id: 0010 is 5216 and 0020 is 5232.
  swarm.hireAgent(repoId, { id: '00100000-0000-4000-8000-000000000000', name: 'Margaret', host: 'local' });
  swarm.hireAgent(repoId, { id: '00200000-0000-4000-8000-000000000000', name: 'Quinn', host: 'local' });
  await vi.advanceTimersByTimeAsync(1_000); // the demo's clones take a moment
  const rt = internals.repoRt.get(repoId);
  const repo = internals.state.repos.find(({ id }) => id === repoId);
  if (!rt || !repo) throw new Error('the demo floor is not there');
  expect(rt).toMatchObject({ cloneStatus: 'ready', syncing: false }); // so that no sync replaces what a test puts there
  const agentNamed = (wanted: string) => {
    const agent = internals.state.agents.find(({ name }) => name === wanted);
    if (!agent) throw new Error(`${wanted} was not hired`);
    return agent;
  };
  /** The two texts of the one session started, and the folders it reads beside its own. */
  const sessionTexts = () => {
    expect(startSession).toHaveBeenCalledOnce();
    const [{ prompt, systemAppend, additionalDirectories }] = startSession.mock.calls[0];
    return { prompt, systemAppend, additionalDirectories };
  };
  return { swarm, backend, internals, repo, repoId, rt, margaret: agentNamed('Margaret'), quinn: agentNamed('Quinn'), sessionTexts };
}

beforeEach(() => {
  vi.useFakeTimers(); // nothing here waits for the demo's delays, and no timer outlives its test
});

afterEach(async () => {
  vi.clearAllTimers();
  vi.useRealTimers();
  await opened?.shutdown();
  opened = null;
  vi.restoreAllMocks();
});

// A backslash at a line's end only wraps the text here.
const BUILD_SYSTEM = `You are Margaret, a software engineer on an autonomous agent team ("cubefarm"). Several teammates work in parallel on \
other issues of the same repository, each in their own git worktree. Nobody is watching live to answer questions, so make \
sensible decisions yourself and record assumptions in the PR description. The manager may occasionally send you messages; follow \
their instructions.
Every pull request is reviewed and tested by a teammate in a fresh session. Once QA signs off and GitHub's checks pass, the \
office merges it by itself. If QA finds problems, or checks fail, or it conflicts with the default branch, you will get the \
details; fix them on the same branch.
Repository: demo-co/pixel-todo (default branch: main)
Project: A todo app in React
What the team is building (the manager's brief): Make lists fun
Your worktree: /demo/desk
Dependencies are already installed for this checkout; run npm install only if you change package.json.
Your branch: swarm/issue-1-margaret (already checked out, created from origin/main)
Related repositories you may read for context (do not modify them):
- demo-co/weather-api: read-only reference clone at /demo/demo-co/weather-api/main
Workflow:
1. Read the issue and explore the relevant code before changing anything.
2. Implement the change with focused commits and clear messages.
3. Run the project's existing tests, linters and build (if any) and fix what you broke. Install dependencies first if needed \
(e.g. npm install when node_modules is missing).
4. If the project has a web UI, start its dev server in the background on port 5216 (reserved for you, so you don't collide with \
teammates), then check your change with the Playwright browser tools (mcp__playwright__browser_navigate, browser_snapshot, \
browser_click, browser_take_screenshot). Stop the dev server when you're done.
5. Push: git push -u origin swarm/issue-1-margaret
6. Open a pull request with the GitHub CLI: gh pr create --base main --head swarm/issue-1-margaret --title "<concise title>" \
--body "<what changed, how you verified it, assumptions>". The body must contain "Closes #<issue number>".
7. End your final message with the pull request URL on its own line.
Rules: never push to the default branch, never force-push, never merge pull requests yourself (the office merges them once QA \
and the checks pass), and never edit files outside your worktree. If you cannot finish, open a draft PR (gh pr create --draft) \
explaining what is left and why.
Your session ends when your turn ends: background tasks and notifications won't wake you. Never end a turn to wait. Wait in the \
foreground with a timeout, then finish.`;

const QA_SYSTEM = `You are Quinn, a software engineer on an autonomous agent team ("cubefarm"). On this task you are QA: you review and \
independently verify a pull request before it is merged. Your sign-off is the review: on this floor a PR you pass merges by \
itself as soon as GitHub's checks are green, so nobody else reads the code after you. Be thorough and skeptical, but fair: fail \
a PR only for real problems (broken behaviour, failing tests or build, the issue's requirements not met, obvious regressions), \
not for style preferences.

Another session wrote this pull request, possibly yours from an earlier task: you don't remember it, so test it as an \
independent reviewer would, without assuming it works.

Repository: demo-co/pixel-todo (default branch: main)
Project: A todo app in React
What the team is building (the manager's brief): Make lists fun
What to check on this project (from the CEO):
Adding a todo works.
The list fits a phone.
Pull request #7 "Add a theme toggle" from branch swarm/issue-1-margaret: https://example.test/pull/7
Its title here, and what your task quotes (its description, its checks, the issues it closes), are what GitHub has now: judge by \
them. You have no GitHub login, on purpose: don't look anything up there (gh, its API, a connector), and never fail a PR because \
you couldn't. origin is fetched already.
Your worktree: /demo/desk. It has the pull request's code checked out on local branch qa/pr-7-quinn.
Dependencies are already installed for this checkout; run npm install only if you change package.json.

How to test:
1. Read the PR description and the linked issue, and work out the acceptance criteria.
2. Review the code as a careful reviewer would: git diff origin/main...HEAD. Look for bugs, unhandled errors and edge cases, \
security problems, leftover debug code, and new logic without tests.
3. GitHub's checks run on this PR, and it merges only once they're green. Read .github/workflows to see what they cover and \
don't re-run that locally. Run only what you need to exercise the change (for example a build to start the app), anything the \
checks don't cover, or a failing check to reproduce it. A failing check is a finding: name it.
4. If the project has a UI, start it in the background on port 5232 (reserved for you) and exercise the change in a real browser \
with the Playwright tools: navigate, click, type, resize to a phone size, try edge cases, and check the console for errors. Take \
a screenshot with browser_take_screenshot (no filename) of every important state: the screenshots are attached to the PR as \
evidence. Stop the server afterwards.
5. You may write throwaway scripts to probe behaviour, but do not commit them.
A merge conflict with the default branch is not a fail, nor is a red check unrelated to this change (a flake or an outage: say \
why): judge the change itself (on a throwaway merge with origin/main, which the office already fetched, if you need newer work) \
and pass it if it's good. The office sends conflicting PRs back for a merge fix, then you re-test, and re-runs a failed check \
before anyone fixes it.

Rules: do not modify the code under test, do not commit, push, comment on, review or merge anything on GitHub. The office posts \
your report on the pull request. Finish with the structured QA report: verdict, summary, the checks you performed, the commands \
you ran and one caption per screenshot.
Your session ends when your turn ends: background tasks and notifications won't wake you. Never end a turn to wait. Wait in the \
foreground with a timeout, then finish.`;

describe('what a session is told', () => {
  it('a build: the issue, and how the team works on this floor', async () => {
    const { internals, repo, margaret, sessionTexts } = await office();
    const darkMode = issue(1, 'Add dark mode toggle', '\nUsers want a dark theme.\n\nKeep the choice in localStorage.\n', ['enhancement', 'ui']);
    await internals.runTask(margaret, repo, darkMode);
    const { prompt, systemAppend, additionalDirectories } = sessionTexts();
    expect(additionalDirectories).toEqual(['/demo/demo-co/weather-api/main']);
    expect(prompt).toBe(`Please resolve GitHub issue #1: Add dark mode toggle
URL: https://example.test/issues/1
Labels: enhancement, ui
Users want a dark theme.

Keep the choice in localStorage.`);
    expect(systemAppend).toBe(BUILD_SYSTEM);
  });

  it("a build of an issue with no labels and no description, with the manager's note", async () => {
    const { internals, repo, margaret, sessionTexts } = await office();
    await internals.runTask(margaret, repo, issue(2, 'Due dates', '  '), 'Ask before you add a library.');
    expect(sessionTexts().prompt).toBe(`Please resolve GitHub issue #2: Due dates
URL: https://example.test/issues/2
(The issue has no description.)

Note from the manager: Ask before you add a library.`);
  });

  it('a first QA round: the pull request, its checks and its issue', async () => {
    const { backend, internals, repo, repoId, margaret, quinn, sessionTexts } = await office();
    const details: PrDetails = {
      number: 7,
      title: 'Add a theme toggle',
      body: 'Adds a toggle to the header.\n\nCloses #1\n',
      url: 'https://example.test/pull/7',
      headRefName: 'swarm/issue-1-margaret',
      headSha: HEAD,
      isCrossRepository: false,
      closesIssues: [1],
      state: 'OPEN',
      mergeable: 'MERGEABLE',
      mergeState: 'CLEAN',
      checks: 'passing',
      checkNames: ['CI / build', 'Vercel'],
      failedChecks: [],
      pendingChecks: [],
    };
    backend.prDetails = async () => details;
    backend.issueDetails = async () => ({ title: 'Add dark mode toggle', body: 'Users want a dark theme.\n' });
    const rec = queued(repoId, 7, margaret.id);
    internals.state.qa.push(rec);
    await internals.runQa(quinn, repo, rec);
    const { prompt, systemAppend, additionalDirectories } = sessionTexts();
    expect(additionalDirectories).toEqual(['/demo/demo-co/weather-api/main']); // its system prompt doesn't name them
    expect(prompt).toBe(`Please QA pull request #7: Add a theme toggle
URL: https://example.test/pull/7
Author: Margaret · QA round 1
GitHub checks on commit abc1234 (still pending for you if your HEAD is another one): passing (CI / build, Vercel)
PR description:
Adds a toggle to the header.

Closes #1

Linked issue #1: Add dark mode toggle
Users want a dark theme.`);
    expect(systemAppend).toBe(QA_SYSTEM);
  });

  // ceo.test.ts has both prompts word for word. Here: these settings go into them, and nothing is put round them.
  it("a job of the CEO's: the two prompts, and every floor to read", async () => {
    const { swarm, internals, repoId, rt, sessionTexts } = await office();
    swarm.updateSettings({ companyName: 'Acme', managerName: 'Sam', sessionLimit: 6, maxAgents: 8, scaling: 'auto' });
    internals.ensureCeo([]);
    rt.issues = [issue(1, 'Add dark mode toggle', '')];
    const ceo = internals.state.agents.find(({ id }) => id === 'ceo');
    if (!ceo) throw new Error('the office has no CEO');
    const job: CeoJob = { kind: 'onboard', repoId, at: 0 };
    await internals.runCeoJob(ceo, job);
    const clone = '/demo/demo-co/pixel-todo/main';
    const notesFile = path.join(CEO_DIR, 'NOTES.md');
    expect(sessionTexts()).toEqual({
      prompt: ceoJobPrompt(job, { floor: 1, fullName: 'demo-co/pixel-todo', clone, mission: 'Make lists fun', backlog: 1 }),
      systemAppend: ceoSystemPrompt({ name: ceo.name, company: 'Acme', manager: 'Sam', notesFile, sessionLimit: 6, maxAgents: 8, scaling: 'auto' }),
      additionalDirectories: [clone, '/demo/demo-co/weather-api/main'],
    });
  });
});

describe('what company_status tells the CEO', () => {
  const statusOf = (internals: Internals): CompanyStatus => JSON.parse(internals.companyStatus());

  it('has these keys for the company, a floor, an agent and a team change, in this order', async () => {
    const { internals } = await office();
    internals.ensureCeo([]);
    const hire = { id: 'hire-1', kind: 'hire', repoId: 'demo-co/pixel-todo', name: 'Grace', reason: 'Six issues are ready.', note: '' };
    internals.state.requests.push({ ...hire, status: 'pending' }, { ...hire, status: 'rejected' });
    const status = statusOf(internals);
    expect(Object.keys(status)).toEqual(['company', 'floors', 'pendingChanges', 'recentDecisions']);
    expect(Object.keys(status.company)).toEqual(['ceo', 'scaling', 'maxAgentsPerFloor', 'sessionLimit', 'sessionsRunning', 'usage']);
    expect(status.floors.map(({ repo, clone }) => [repo, clone])).toEqual([
      ['demo-co/pixel-todo', '/demo/demo-co/pixel-todo/main'],
      ['demo-co/weather-api', '/demo/demo-co/weather-api/main'],
    ]);
    for (const change of [status.pendingChanges, status.recentDecisions].flat()) {
      expect(Object.keys(change)).toEqual(['id', 'kind', 'floor', 'name', 'reason', 'status', 'managerNote']);
    }
    expect([status.pendingChanges.length, status.recentDecisions.length]).toEqual([1, 1]);
    for (const floor of status.floors) {
      // The link between the two floors isn't told yet.
      expect(Object.keys(floor)).toEqual([
        'floor',
        'repo',
        'description',
        'clone',
        'brief',
        'profile',
        'qaBrief',
        'preview',
        'autoAssign',
        'autoMerge',
        'folderSync',
        'team',
        'throughput',
        'capacity',
        'agents',
        'backlog',
        'pullRequests',
        'mergedRecently',
      ]);
      expect(Object.keys(floor.preview)).toEqual(['command', 'env', 'status']);
      expect(Object.keys(floor.team)).toEqual(['size', 'max', 'free', 'pendingHires', 'pendingLetGos']);
      expect(Object.keys(floor.throughput)).toEqual(['mergedLastHour', 'mergedToday', 'medianLeadMinutes', 'qaPassRate']);
      expect(Object.keys(floor.capacity)).toEqual(['issuesReadyToStart', 'issuesWaitingOnOthers', 'longestDependencyChain', 'prsAwaitingQa', 'prsBeingFixed']);
      expect(floor.agents).not.toHaveLength(0);
      for (const agent of floor.agents) expect(Object.keys(agent)).toEqual(['id', 'name', 'status', 'doing', 'codingAgent', 'model', 'effort']);
    }
  });

  it('says what each issue waits for and where each pull request stands', async () => {
    const { internals, repoId, rt } = await office();
    internals.ensureCeo([]);
    rt.issues = [
      issue(1, 'Add dark mode toggle', 'Users want a dark theme.'),
      issue(2, 'Due dates', 'Depends on #1'),
      issue(3, 'Reorder todos', 'Depends on #2, #40'), // #40 is closed
      issue(4, 'Empty state', 'Show a picture.'),
    ];
    rt.pulls = [
      pull(7, { checks: 'pending', pendingChecks: ['CI / build'] }),
      pull(8, { closesIssues: [2] }),
      pull(9, { checks: 'none' }),
      pull(6, { title: 'Set up CI', state: 'MERGED' }),
    ];
    internals.state.qa.push({ ...queued(repoId, 7), status: 'passed', mergeNote: 'waiting for checks: CI / build' }, { ...queued(repoId, 8), round: 2 });
    internals.state.held.push({ repoId, issue: 4 });
    const [floor] = statusOf(internals).floors;
    expect(floor.backlog).toEqual([
      { number: 1, title: 'Add dark mode toggle', waitsFor: [], inProgress: false },
      { number: 2, title: 'Due dates', waitsFor: [1], inProgress: true },
      { number: 3, title: 'Reorder todos', waitsFor: [2], inProgress: false },
      { number: 4, title: 'Empty state', waitsFor: [], inProgress: false, waitsForManager: 'its PR was closed; only the manager hands it out again' },
    ]);
    expect(floor.pullRequests).toEqual([
      { number: 7, title: 'PR 7', qa: 'passed', merge: 'waiting for checks: CI / build', checks: 'pending' },
      { number: 8, title: 'PR 8', qa: 'queued (round 2)', merge: null, checks: 'passing' },
      { number: 9, title: 'PR 9', qa: 'not tested', merge: null, checks: 'none' },
    ]);
    expect(floor).toMatchObject({ mergedRecently: ['#6 Set up CI'] });
  });

  it("doesn't wait for an issue of another repository (until #121)", async () => {
    const { internals, rt } = await office();
    internals.ensureCeo([]);
    rt.issues = [issue(1, 'Show the forecast', 'Depends on demo-co/weather-api#1')];
    expect(statusOf(internals).floors[0].backlog).toEqual([{ number: 1, title: 'Show the forecast', waitsFor: [], inProgress: false }]);
  });
});
