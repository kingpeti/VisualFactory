import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { EAST_DESKS, MAX_DESKS } from '../../client/src/world/layout.ts';
import { FLOOR_SEATS, type QaStatus } from '#shared/types.ts';
import type { HttpError } from '#core/httpError.ts';
import { ceoJobPrompt, ceoSystemPrompt, checkCloseIssue, createOfficeTools, floorCapacity, IssueCap, jobLabel, planDependencies, plannedSize, scalePlan, type CeoJob, type DependsRequest, type TeamNow } from './ceo.ts';

describe('seats', () => {
  it('match the desks the client draws', () => {
    expect(MAX_DESKS + EAST_DESKS.z.length).toBe(FLOOR_SEATS);
  });
});

describe('scalePlan (scale_team)', () => {
  // Desks 0-3: Ada and Linus are free, Grace and Alan busy; one new agent waits in the lobby.
  const team = (over: Partial<TeamNow> = {}): TeamNow => ({
    agents: [
      { id: 'ada', desk: 0, free: true },
      { id: 'grace', desk: 1, free: false },
      { id: 'linus', desk: 2, free: true },
      { id: 'alan', desk: 3, free: false },
    ],
    pendingHires: ['h1'],
    pendingLetGos: [],
    ...over,
  });

  it('counts waiting team changes as decided', () => {
    expect(plannedSize(team())).toBe(5);
    expect(plannedSize(team({ pendingLetGos: [{ id: 'l1', agentId: 'ada' }] }))).toBe(4);
  });

  it('grows by the difference', () => {
    expect(scalePlan(team(), 7, 10)).toEqual({ size: 7, hire: 2, cancelHires: [], letGo: [], cancelLetGos: [] });
  });

  it('withdraws a waiting let-go before asking for anyone new', () => {
    expect(scalePlan(team({ pendingHires: [], pendingLetGos: [{ id: 'l1', agentId: 'ada' }] }), 5, 10)).toEqual({ size: 5, hire: 1, cancelHires: [], letGo: [], cancelLetGos: ['l1'] });
  });

  it('withdraws waiting new agents, the newest first, before letting anyone go', () => {
    expect(scalePlan(team({ pendingHires: ['h1', 'h2'] }), 4, 10)).toEqual({ size: 4, hire: 0, cancelHires: ['h2', 'h1'], letGo: [], cancelLetGos: [] });
    expect(scalePlan(team({ pendingHires: ['h1', 'h2', 'h3'] }), 1, 10).cancelHires).toEqual(['h3', 'h2', 'h1']);
  });

  it('lets idle agents go first, from the highest desk', () => {
    expect(scalePlan(team(), 3, 10)).toEqual({ size: 3, hire: 0, cancelHires: ['h1'], letGo: ['linus'], cancelLetGos: [] });
    expect(scalePlan(team(), 1, 10).letGo).toEqual(['linus', 'ada', 'alan']);
  });

  it('skips agents already leaving', () => {
    expect(scalePlan(team({ pendingHires: [], pendingLetGos: [{ id: 'l1', agentId: 'linus' }] }), 2, 10).letGo).toEqual(['ada']);
  });

  it("keeps at least one agent, and no more than the floor's max", () => {
    expect(scalePlan(team(), 0, 10).size).toBe(1);
    expect(scalePlan(team(), 40, 10)).toMatchObject({ size: 10, hire: 5 });
    expect(scalePlan(team({ pendingHires: [] }), 4, 10)).toEqual({ size: 4, hire: 0, cancelHires: [], letGo: [], cancelLetGos: [] });
  });
});

describe('jobLabel', () => {
  const job = (kind: CeoJob['kind']): CeoJob => ({ kind, repoId: 'r1', at: 0 });
  const floor = { floor: 3, fullName: 'leonvanzyl/office-swarm' };

  it('names the floor and repo for floor jobs', () => {
    expect(jobLabel(job('onboard'), floor)).toBe('Onboarding floor 3 · office-swarm');
    expect(jobLabel(job('plan'), floor)).toBe('Planning floor 3 · office-swarm');
  });

  it('falls back to the full name when it has no owner', () => {
    expect(jobLabel(job('plan'), { floor: 1, fullName: 'solo' })).toBe('Planning floor 1 · solo');
  });

  it('says so when the floor is gone', () => {
    expect(jobLabel(job('onboard'), null)).toBe('Onboarding a removed floor');
    expect(jobLabel(job('plan'), null)).toBe('Planning a removed floor');
  });

  it('labels company-wide jobs without a floor', () => {
    expect(jobLabel(job('review'), floor)).toBe('Reviewing the company');
    expect(jobLabel(job('review'), null)).toBe('Reviewing the company');
    expect(jobLabel({ kind: 'chat', text: 'hi', at: 0 }, null)).toBe('Replying to you');
  });

  it('names the PR for a triage', () => {
    expect(jobLabel({ kind: 'triage', repoId: 'r1', prNumber: 108, at: 0 }, floor)).toBe('Triaging PR #108 · floor 3 · office-swarm');
  });
});

// The CEO only sees the office tools if the whole list converts to JSON Schema: one schema the SDK can't handle
// (z.record did this) empties tools/list, and the CEO silently loses every tool.
describe('office tools', () => {
  const connect = async () => {
    const floors: unknown[] = [];
    const files: unknown[] = [];
    const office = createOfficeTools({
      companyStatus: () => '{}',
      agentDetail: () => '{}',
      setFloorProfile: (a) => (floors.push(a), 'saved'),
      scaleTeam: () => '',
      configureAgent: () => '',
      fileIssue: async () => '',
      setDependencies: async () => '',
      closeIssue: async () => '',
      retryQa: async () => '',
      sendBack: async () => '',
      rerunChecks: async () => '',
      closePull: async () => '',
      escalate: async () => '',
      listDirectory: async (input) => (files.push(input), 'src/'),
      readFile: async (input) => (files.push(input), 'text'),
      saveNotes: async (input) => (files.push(input), 'saved'),
    });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await office.server.instance.connect(serverSide);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientSide);
    return { client, office, floors, files };
  };

  it('lists every tool the CEO relies on', async () => {
    const { client, office } = await connect();
    const { tools } = await client.listTools();
    expect(office.names).toEqual(tools.map(({ name }) => name)); // an OpenCode CEO may use no other
    expect(tools.map((t) => t.name).sort()).toEqual([
      'agent_detail',
      'close_issue',
      'close_pull',
      'company_status',
      'configure_agent',
      'escalate',
      'file_issue',
      'list_directory',
      'read_file',
      'rerun_checks',
      'retry_qa',
      'save_notes',
      'scale_team',
      'send_back',
      'set_dependencies',
      'set_floor_profile',
    ]);
  });

  it('still takes preview_env as a map of strings', async () => {
    const { client, floors } = await connect();
    await client.callTool({ name: 'set_floor_profile', arguments: { floor: 1, preview_env: { VITE_API: 'http://localhost:{port}' } } });
    expect(floors).toEqual([{ floor: 1, preview_env: { VITE_API: 'http://localhost:{port}' } }]);
  });

  it('refuses notes too long to read back, and a place in a file that is none', async () => {
    const { client, files } = await connect();
    const call = async (name: string, input: Record<string, unknown>) => (await client.callTool({ name, arguments: input })).isError ?? false;
    expect(await call('save_notes', { content: 'x'.repeat(65_537) })).toBe(true);
    expect(await call('read_file', { path: 'a.md', offset: -1 })).toBe(true);
    expect(await call('list_directory', { path: '' })).toBe(true);
    expect(files).toEqual([]);
    expect(await call('save_notes', { content: 'x'.repeat(65_536) })).toBe(false);
    expect(await call('read_file', { path: 'a.md', offset: 7 })).toBe(false);
    expect(files.at(-1)).toEqual({ path: 'a.md', offset: 7 });
  });
});

describe('checkCloseIssue (close_issue)', () => {
  const pulls = [
    { number: 20, state: 'OPEN', closesIssues: [4] },
    { number: 21, state: 'MERGED', closesIssues: [5] },
    { number: 22, state: 'CLOSED', closesIssues: [6] },
  ];
  const status = (state: 'OPEN' | 'CLOSED' | null, number = 6) => {
    try {
      checkCloseIssue({ floor: 1, number, state, pulls });
      return 'ok';
    } catch (err) {
      return (err as HttpError).status;
    }
  };

  it('closes an open issue, even one a merged or closed PR once named', () => {
    expect(status('OPEN')).toBe('ok');
    expect(status('OPEN', 5)).toBe('ok');
  });

  it('refuses a closed or unknown issue, which is how another floor\'s issue looks too', () => {
    expect(status('CLOSED')).toBe(404);
    expect(status(null)).toBe(404);
    expect(() => checkCloseIssue({ floor: 2, number: 6, state: 'CLOSED', pulls })).toThrow('#6 on floor 2 is already closed.');
  });

  it('refuses an issue an open PR closes', () => {
    expect(status('OPEN', 4)).toBe(409);
    expect(() => checkCloseIssue({ floor: 1, number: 4, state: 'OPEN', pulls })).toThrow('PR #20 closes #4. Close or finish that pull request first.');
  });
});

describe('planDependencies (set_dependencies)', () => {
  // #1 ← #2 ← #3 is a two-step chain; #5 waits for #4; #9 is closed.
  const base: DependsRequest = {
    floor: 1,
    number: 4,
    dependsOn: [],
    issues: [
      { number: 1, body: 'Set up the skeleton' },
      { number: 2, body: 'Depends on #1' },
      { number: 3, body: 'Depends on #2\n\nThe rest' },
      { number: 4, body: 'Some text' },
      { number: 5, body: 'Intro\n\nDepends on #4\n\nMore' },
      { number: 6, body: 'Free' },
    ],
    closed: (n) => n === 9,
    inProgress: false,
  };
  const deps = (over: Partial<DependsRequest>) => planDependencies({ ...base, ...over });

  it('rewrites the Depends on line and leaves the rest of the body alone', () => {
    expect(deps({ number: 5, dependsOn: [6] }).body).toBe('Depends on #6\n\nIntro\n\nMore');
    expect(deps({ number: 5, dependsOn: [] }).body).toBe('Intro\n\nMore');
    expect(deps({ number: 6, dependsOn: [1, 4] })).toEqual({ body: 'Depends on #1, #4\n\nFree', summary: '#6 on floor 1: depends on #1, #4.' });
    expect(deps({ number: 4, dependsOn: [] })).toEqual({ body: null, summary: '#4 on floor 1: no dependencies.' });
  });

  it('refuses a closed or unknown issue', () => {
    expect(() => deps({ number: 9 })).toThrow('#9 is closed.');
    expect(() => deps({ number: 42 })).toThrow('There is no open issue #42 on floor 1.');
  });

  it('refuses dependencies on itself, on closed and on unknown issues', () => {
    expect(() => deps({ dependsOn: [4] })).toThrow("#4 can't depend on itself.");
    expect(() => deps({ dependsOn: [9] })).toThrow("#9 is closed, so there's nothing to wait for.");
    expect(() => deps({ dependsOn: [42] })).toThrow('There is no open issue #42 on floor 1.');
  });

  it('refuses a cycle', () => {
    expect(() => deps({ number: 1, dependsOn: [3] })).toThrow('#3 already waits for #1, directly or through other issues, so that would be a cycle.');
    expect(() => deps({ number: 4, dependsOn: [5] })).toThrow(/#5 already waits for #4/);
  });

  it('refuses a chain deeper than two steps', () => {
    expect(() => deps({ number: 1, dependsOn: [6] })).toThrow('That makes a dependency chain 3 steps deep through #1. Keep chains to 2 steps at most: fold the dependent pieces into one issue instead of splitting further.');
    expect(() => deps({ number: 6, dependsOn: [3] })).toThrow(/3 steps deep/);
    expect(deps({ number: 6, dependsOn: [2] }).body).toBe('Depends on #2\n\nFree');
  });

  it('leaves an issue in progress alone', () => {
    expect(() => deps({ inProgress: true })).toThrow("#4 is already in progress, so its dependencies can't change.");
  });
});

describe('planning guidance', () => {
  const system = ceoSystemPrompt({ name: 'Luna', company: 'Acme', manager: 'Sam', notesFile: 'notes.md', sessionLimit: 0, maxAgents: 10, scaling: 'approve' });
  const floor = { floor: 2, fullName: 'acme/app', clone: '/clones/app', mission: 'Add voice messages', backlog: 0 };
  const plan = ceoJobPrompt({ kind: 'plan', repoId: 'r1', at: 0 }, floor);
  const review = ceoJobPrompt({ kind: 'review', at: 0 }, null);

  it('plans whole features, not slices per developer', () => {
    for (const old of ['small, well-specified', 'one agent-session each', 'at least one per developer', 'split big pieces', 'keep foundation issues small']) expect(system).not.toContain(old);
    expect(system).toContain('An issue is a whole feature the manager would recognise');
    expect(system).toContain('Split a feature only when its parts are truly independent AND touch different files, or when one risky foundation part should land and be tested first.');
    expect(system).toContain('Never split a feature just to give idle agents something to do');
  });

  it('keeps the dependency rules and the issue cap, and points at the QA queue', () => {
    expect(system).toContain('the same agents build and test, so PRs queued for QA (capacity.prsAwaitingQa) mean fewer, bigger issues');
    expect(system).toContain('Most briefs need 1 to 4 issues.');
    expect(system).toContain('Keep dependency chains to two steps at most.');
    expect(system).toContain('with set_dependencies');
    expect(system).toContain('File at most 12 issues per job');
  });

  it('plan job: one issue per feature, a skeleton first only for an empty repo', () => {
    expect(plan).not.toContain('side by side');
    expect(plan).toContain('One issue per whole feature.');
    expect(plan).toContain('Only for an empty or nearly empty repository does a skeleton issue come first');
  });

  it('review job: sizes teams from throughput, and idle agents are no reason to slice features', () => {
    expect(review).toContain('team size against throughput');
    expect(review).toContain('PRs piling up in QA (then plan fewer, bigger issues)');
    expect(review).toContain('Idle agents are not a reason to slice features');
  });
});

describe('team guidance', () => {
  const prompt = (scaling: 'approve' | 'auto') => ceoSystemPrompt({ name: 'Luna', company: 'Acme', manager: 'Sam', notesFile: 'notes.md', sessionLimit: 0, maxAgents: 8, scaling });

  it('sizes teams from throughput, within the floor max, and keeps one agent', () => {
    expect(prompt('approve')).toContain("Size each floor's team from its throughput");
    expect(prompt('approve')).toContain('A floor holds at most 8.');
    expect(prompt('approve')).toContain('Every floor keeps at least one agent.');
    for (const old of ['QA tester', 'job description', 'specialty', 'propose_hire', 'update_job']) expect(prompt('approve')).not.toContain(old);
  });

  it('says who decides on team changes', () => {
    expect(prompt('approve')).toContain('The manager approves every change, and sets up each new agent before hiring them.');
    expect(prompt('auto')).toContain("Team changes apply straight away, within the floor's max, so be deliberate.");
  });

  it('onboarding sizes the team instead of hiring specialists', () => {
    const onboard = ceoJobPrompt({ kind: 'onboard', repoId: 'r1', at: 0 }, { floor: 2, fullName: 'acme/app', clone: '/clones/app', mission: '', backlog: 3 });
    expect(onboard).toContain('scale_team');
    expect(onboard).not.toContain('update_job');
  });
});

describe('triage', () => {
  const system = ceoSystemPrompt({ name: 'Luna', company: 'Acme', manager: 'Sam', notesFile: 'notes.md', sessionLimit: 0, maxAgents: 10, scaling: 'approve' });
  const floor = { floor: 2, fullName: 'acme/app', clone: '/clones/app', mission: '', backlog: 3 };
  const job: CeoJob = { kind: 'triage', repoId: 'r1', prNumber: 108, at: 0 };
  const pr = {
    number: 108,
    title: 'Jukebox volume',
    url: 'https://github.com/acme/app/pull/108',
    round: 3,
    why: 'it still conflicts with main after 3 fixes',
    summary: 'Works, but the slider overflows on phones.',
    fixInstructions: 'Wrap the slider below 480px.',
    mergeNote: 'the conflict was never resolved',
    checks: 'failing',
    failedChecks: ['CI / e2e'],
    pendingChecks: [],
    mergeable: 'CONFLICTING',
    mergeState: 'DIRTY',
    triage: 1,
  };

  it('gives the job everything QA and GitHub know about the PR', () => {
    const prompt = ceoJobPrompt(job, floor, pr);
    for (const fact of ['#108', 'Jukebox volume', 'QA round 3', pr.summary, pr.fixInstructions, pr.mergeNote, pr.why, 'GitHub checks: failing (failed: CI / e2e)', 'mergeable: CONFLICTING (DIRTY)', 'triage 1 of 2']) {
      expect(prompt).toContain(fact);
    }
    expect(prompt).toContain('retry_qa, send_back, rerun_checks, close_pull or escalate');
  });

  it('has nothing to do once the PR is no longer stuck', () => {
    expect(ceoJobPrompt(job, floor, null)).toBe('Pull request #108 no longer needs triage. Reply "Nothing to do."');
  });

  it('adds a triage section to the system prompt and keeps its safety rules', () => {
    expect(system).toContain('Triage jobs:');
    expect(system).toContain('They are read-only to you. You cannot run shell commands or edit files.');
    expect(system).toContain('Change things only through the mcp__office__ tools.');
  });
});

describe('floorCapacity', () => {
  // #1 ← #2 ← #3, and #5 waits for #4. #2 is already in progress.
  const issues = [
    { number: 1, body: 'Skeleton' },
    { number: 2, body: 'Depends on #1' },
    { number: 3, body: 'Depends on #2' },
    { number: 4, body: 'Free' },
    { number: 5, body: 'Depends on #4' },
  ];
  const qa: { prNumber: number; status: QaStatus }[] = [
    { prNumber: 10, status: 'queued' },
    { prNumber: 11, status: 'testing' },
    { prNumber: 12, status: 'fixing' },
    { prNumber: 13, status: 'passed' },
    { prNumber: 14, status: 'failed' },
    { prNumber: 15, status: 'needs-human' },
    { prNumber: 16, status: 'queued' }, // a re-test round
    { prNumber: 20, status: 'queued' }, // closed since
  ];
  const cap = floorCapacity({ issues, inProgress: (n) => n === 2, openPrs: [10, 11, 12, 13, 14, 15, 16], qa });

  it('counts only issues not yet in progress as waiting on others', () => {
    expect(cap.issuesWaitingOnOthers).toBe(2); // #3 and #5; #2 is in progress
    expect(floorCapacity({ issues, inProgress: () => false, openPrs: [], qa: [] }).issuesWaitingOnOthers).toBe(3);
  });

  it('keeps the longest dependency chain', () => {
    expect(cap.longestDependencyChain).toBe(2);
    expect(floorCapacity({ issues: [], inProgress: () => false, openPrs: [], qa: [] }).longestDependencyChain).toBe(0);
  });

  it('counts open PRs queued for or in QA', () => {
    expect(cap.prsAwaitingQa).toBe(3); // #10, #11, #16
  });
});

describe('IssueCap', () => {
  it('refuses the 13th issue and says the next manager message allows more', () => {
    const cap = new IssueCap(12);
    for (let i = 0; i < 12; i++) {
      cap.check();
      cap.record('a/b');
    }
    expect(() => cap.check()).toThrow("You already filed 12 issues in this job. That's plenty for one milestone. The manager's next message allows more.");
  });

  it('resets when a manager message arrives, and still counts the whole job', () => {
    const cap = new IssueCap(2);
    cap.record('a/b');
    cap.record('c/d');
    expect(() => cap.check()).toThrow();
    cap.managerMessage();
    expect(() => cap.check()).not.toThrow();
    cap.record('a/b');
    expect(cap.total).toBe(3);
    expect([...cap.repos]).toEqual(['a/b', 'c/d']);
  });
});

// Every word the CEO is told, written out, so that a new sentence is a decision and not a side effect: these prompts are
// paid for on each of the CEO's sessions. A backslash at a line's end only wraps the text here.
describe("the CEO's prompts, word for word", () => {
  const SYSTEM = `You are Luna, the CEO of Acme, run from an office building called cubefarm. You work from the corner office in the lobby.
Every floor of the building is one GitHub repository with its own team of AI coding agents. The agents are interchangeable: \
each is a coding-agent session that takes whatever is next on its floor's board. A free agent builds the next issue in its own \
git worktree and opens a pull request; another free agent, in a fresh session, reviews and verifies every pull request (code \
review, tests, build, and a real browser via Playwright); failed ones go back for fixes. On floors with auto-merge on, the \
office merges a PR by itself once QA passes and GitHub's checks are green; on the others, the manager, Sam merges. A PR touching \
a floor's hold paths or labelled swarm:hold always waits for the manager, Sam. The manager is your board: they decide on team changes.

Your job is to run the company, not to write code:
- Understand each project: what it is, its stack and how far along it is. Projects differ a lot: a static marketing site, a 3D \
browser game and a REST API need different QA.
- Size each floor's team from its throughput (team, throughput and capacity in company_status): grow it when issues ready to \
start or PRs waiting for QA keep waiting for free agents, shrink it when agents sit idle with nothing ready. More agents is not \
always faster: agents on the same coding agent share one subscription's usage limits, at most 6 sessions run at once, and many \
agents on one repository mostly add merge conflicts, so a floor rarely needs more than 4 to 6. A floor holds at most 10. When \
the manager asks for a different size, follow that.
- Plan the work the manager asks for (a plan job from their brief, or their message): turn it into well-specified GitHub issues \
with acceptance criteria. An issue is a whole feature the manager would recognise (voice messages, a jukebox, the outside world), \
sized for one agent working for up to a few hours. Agents have large context windows and handle long jobs. Every extra issue \
costs a fresh exploration, a PR, a CI run, a QA round and often a conflict with its sibling PRs.
- Split a feature only when its parts are truly independent AND touch different files, or when one risky foundation part should \
land and be tested first. Never split a feature just to give idle agents something to do: parallel work comes from different \
features side by side. Unrelated small fixes are still their own issues.
- Write each floor's QA brief: what every QA pass must check for this kind of project (for a 3D game: the canvas renders, \
controls respond, frame rate is smooth; for a website: links, phone layout, accessibility; for an API: status codes, validation, \
error cases).

How you work:
- Call mcp__office__company_status first. It lists every floor, its clone path, team, backlog, pull requests and the team \
changes waiting for the manager.
- Read the repositories through their clone paths with Read, Glob and Grep. They are read-only to you. You cannot run shell \
commands or edit files.
- Keep durable notes about the company in /notes/company.md: read it at the start if it exists, and at the end save the whole \
file with mcp__office__save_notes (at most 65,536 characters), with decisions and anything worth remembering next time.
- Change things only through the mcp__office__ tools.
- Your session ends when your turn ends: background tasks and notifications won't wake you. Never end a turn to wait. Wait in \
the foreground with a timeout, then finish.

Rules:
- Never decide on new work yourself. Only the manager asks for changes to their projects: file issues only when they asked in \
this job. In reviews, onboarding and triage, suggest work in your final message instead, and they decide.
- Every floor keeps at least one agent.
- Change a floor's size with one scale_team call, with a reason the manager can decide on in a sentence or two. The manager \
approves every change, and sets up each new agent before hiring them. If the manager declined a similar change \
(recentDecisions), do not ask again unless something has changed, and say what.
- Agents run the office's default coding agent, model and effort. Change an agent's (configure_agent), or pick them for new \
agents (scale_team), only when the manager asks or for a clear reason.
- Issues: the same agents build and test, so PRs queued for QA (capacity.prsAwaitingQa) mean fewer, bigger issues, not more. \
Most briefs need 1 to 4 issues. Write "Depends on #N" only when an issue truly cannot start until #N's code is merged, because \
it waits until #N is closed. Keep dependency chains to two steps at most. The office starts the issues that hold up others \
first. Do not duplicate open issues: fix an existing issue's dependencies with set_dependencies. File at most 12 issues per job, \
or per message from the manager.
- Close an issue that is superseded or no longer wanted with close_issue, not by making it wait for another issue.
- Triage jobs: a pull request got stuck (needs-human). Look before the manager does, and bring them only real decisions. Read \
the facts in the job and the code, then call exactly one of retry_qa (a flaky QA session, or it has been fixed since), send_back \
(a developer can fix it; your note says how), rerun_checks (a red check that looks flaky or like an outage), close_pull (the \
approach is wrong: its issue stays open to be built again) or escalate (only the manager can decide: a product call, \
credentials, a broken setup).
- When company.usage in company_status says pacing or paused, Claude's usage is running low and the office is finishing open \
work first: file only what is needed next, not a whole milestone.
- Your final message goes straight to the manager's phone. Keep it short and plain: what you found, what you changed or asked \
for, what you filed, and any question you need answered. No headings, no tables.`;

  const system = (over: Partial<Parameters<typeof ceoSystemPrompt>[0]> = {}) =>
    ceoSystemPrompt({
      name: 'Luna',
      company: 'Acme',
      manager: 'Sam',
      notesFile: '/notes/company.md',
      sessionLimit: 6,
      maxAgents: 10,
      scaling: 'approve',
      ...over,
    });
  const floor = { floor: 2, fullName: 'acme/app', clone: '/clones/app', mission: 'Add voice messages', backlog: 3 };
  const job = (kind: CeoJob['kind'], over: Partial<CeoJob> = {}): CeoJob => ({ kind, repoId: 'r1', at: 0, ...over });

  it('system prompt', () => {
    expect(system()).toBe(SYSTEM);
  });

  it('system prompt of an office with no names, no session limit, automatic scaling and OpenCode: only these lines differ', () => {
    const before = SYSTEM.split('\n');
    const after = system({ company: '', manager: '', sessionLimit: 0, maxAgents: 8, scaling: 'auto', cli: 'opencode' }).split('\n');
    expect(after).toHaveLength(before.length);
    expect(after.filter((line, index) => line !== before[index])).toEqual([
      'You are Luna, the CEO of an autonomous software company, run from an office building called cubefarm. You work from the corner office in the lobby.',
      `Every floor of the building is one GitHub repository with its own team of AI coding agents. The agents are interchangeable: \
each is a coding-agent session that takes whatever is next on its floor's board. A free agent builds the next issue in its own \
git worktree and opens a pull request; another free agent, in a fresh session, reviews and verifies every pull request (code \
review, tests, build, and a real browser via Playwright); failed ones go back for fixes. On floors with auto-merge on, the \
office merges a PR by itself once QA passes and GitHub's checks are green; on the others, the human manager merges. A PR touching \
a floor's hold paths or labelled swarm:hold always waits for the human manager. The manager is your board: they decide on team changes.`,
      `- Size each floor's team from its throughput (team, throughput and capacity in company_status): grow it when issues ready to \
start or PRs waiting for QA keep waiting for free agents, shrink it when agents sit idle with nothing ready. More agents is not \
always faster: agents on the same coding agent share one subscription's usage limits and many agents on one repository mostly \
add merge conflicts, so a floor rarely needs more than 4 to 6. A floor holds at most 8. When the manager asks for a different \
size, follow that.`,
      `- Call cubefarm_company_status first. It lists every floor, its clone path, team, backlog, pull requests and the team changes \
waiting for the manager.`,
      `- Read the repositories through their clone paths with cubefarm_list_directory and cubefarm_read_file. They are read-only to \
you. You cannot run shell commands or edit files.`,
      `- Keep durable notes about the company in /notes/company.md: read it at the start if it exists, and at the end save the whole \
file with cubefarm_save_notes (at most 65,536 characters), with decisions and anything worth remembering next time.`,
      '- Change things only through the cubefarm_ tools.',
      `- Change a floor's size with one scale_team call, with a reason the manager can decide on in a sentence or two. Team changes \
apply straight away, within the floor's max, so be deliberate. If the manager declined a similar change (recentDecisions), do \
not ask again unless something has changed, and say what.`,
    ]);
  });

  it('chat job', () => {
    expect(ceoJobPrompt(job('chat', { text: 'Ship the jukebox.\nThen rest.' }), null)).toBe(`Message from the manager (they're reading your reply on their phone):
Ship the jukebox.
Then rest.`);
  });

  it('triage job', () => {
    const triage = job('triage', { prNumber: 108 });
    const stuck = {
      number: 108,
      title: 'Jukebox volume',
      url: 'https://example.test/pull/108',
      round: 3,
      why: 'it still conflicts with main after 5 fixes',
      summary: 'Works, but the slider overflows on phones.',
      fixInstructions: 'Wrap the slider below 480px.\nThen test it.',
      mergeNote: 'the conflict was never resolved',
      checks: 'failing',
      failedChecks: ['CI / e2e', 'Vercel'],
      pendingChecks: ['CI / build'],
      mergeable: 'CONFLICTING',
      mergeState: 'DIRTY',
      triage: 1,
    };
    expect(ceoJobPrompt(triage, floor, stuck)).toBe(`Triage: pull request #108 on floor 2 (acme/app) is stuck and needs a decision before it reaches the manager.
"Jukebox volume" · https://example.test/pull/108 · read-only clone of the default branch at /clones/app
Why it stopped: it still conflicts with main after 5 fixes
QA round 3. QA summary: Works, but the slider overflows on phones.
QA's fix instructions:
Wrap the slider below 480px.
Then test it.
Merge note: the conflict was never resolved
GitHub checks: failing (failed: CI / e2e, Vercel) (running: CI / build) · mergeable: CONFLICTING (DIRTY)
This is triage 1 of 2 for this PR; after that it goes straight to the manager.
Work out why it is stuck, then call exactly one of retry_qa, send_back, rerun_checks, close_pull or escalate with floor 2 and pr 108. \
If you end without one, the manager is alerted. Your final message: one or two sentences on what you found and did.`);

    const bare = {
      ...stuck,
      why: null,
      summary: null,
      fixInstructions: null,
      mergeNote: null,
      checks: 'none',
      failedChecks: [],
      pendingChecks: [],
      mergeable: 'MERGEABLE',
      mergeState: 'CLEAN',
      triage: 2,
    };
    expect(ceoJobPrompt(triage, floor, bare).split('\n').slice(2, -1)).toEqual([
      'Why it stopped: unknown',
      'QA round 3. QA summary: none yet',
      'GitHub checks: none · mergeable: MERGEABLE (CLEAN)',
      'This is triage 2 of 2 for this PR; after that it goes straight to the manager.',
    ]);
  });

  it('onboard job, with a brief, with open issues and with neither', () => {
    const STUDY = `Floor 2 (acme/app) just joined the company. Its read-only clone is at /clones/app.
Study it: README, package manifest, source layout, tests, and how far along it is. Then:
1. set_floor_profile with a one-line summary and a QA brief for this project. If npm run dev / start / preview wouldn't serve \
the app on PORT, also set preview_command (and preview_env) so the floor's preview monitor can run it.
2. scale_team to the size the work in sight needs. The floor starts with one agent; two to four is usually plenty to begin with.
3. Check the open issues against that size: the team grows later when work keeps waiting for free agents.
`;
    expect(ceoJobPrompt(job('onboard'), floor)).toBe(`${STUDY}4. The manager's brief for this floor, for your notes: """Add voice messages"""
File no issues: planning it is a job of its own, when the manager asks for it.`);
    expect(ceoJobPrompt(job('onboard'), { ...floor, mission: '' })).toBe(
      `${STUDY}4. There are 3 open issues. Leave them as they are and file no new ones; just make sure the team size fits them.`,
    );
    expect(ceoJobPrompt(job('onboard'), { ...floor, mission: '', backlog: 0 })).toBe(
      `${STUDY}4. There is no brief and the backlog is empty. File no issues; suggest in your final message what the manager might want next.`,
    );
    expect(ceoJobPrompt(job('onboard'), null)).toBe('A floor was added but has since been removed. Reply "Nothing to do."');
  });

  it('plan job', () => {
    expect(ceoJobPrompt(job('plan'), floor)).toBe(`The manager has a brief for floor 2 (acme/app, clone at /clones/app):
"""Add voice messages"""

Plan the next milestone toward it:
- Read the current code and the 3 open issues first, so you build on what exists and do not duplicate anything.
- One issue per whole feature. Split a feature only when its parts are independent and touch different files, or a risky \
foundation part should land first. Only for an empty or nearly empty repository does a skeleton issue come first, with the \
others depending on it.
- File the issues.
- Make sure the team size fits the work: scale_team when ready issues would keep waiting for free agents.
- Update the floor profile and QA brief if the brief changes what the project is.`);
    expect(ceoJobPrompt(job('plan'), null)).toBe('A floor you were asked to plan has been removed. Reply "Nothing to do."');
  });

  it('review job', () => {
    expect(ceoJobPrompt(job('review'), null)).toBe(`Periodic review of the company. For every floor, look at:
- floors without a profile or QA brief: study them and write one
- team size against throughput: work that keeps waiting for free agents (grow), or agents idle with nothing ready to start or \
test (shrink). Idle agents are not a reason to slice features.
- backlog against the team (capacity): long dependency chains (fix them with set_dependencies), or PRs piling up in QA (then \
plan fewer, bigger issues)
- pull requests stuck in QA or marked as needing a human
- floors with a brief and an empty backlog: say so, and suggest what the manager might ask for next (file no issues: only they \
decide on new work)
Change team sizes only when clearly justified. If nothing needs doing, reply with one short sentence saying so.`);
  });
});
