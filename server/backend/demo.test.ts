import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { SessionCallbacks, SessionOptions } from '#agents/agentRunner.ts';
import { createDemoBackend, demoDeniedOfficeCall, demoDeniedPush, demoGrow, demoPastWeek, demoShrink, demoTeam, demoUsage, fixPromptPull, qaPromptChecks, type DemoFloor } from './demo.ts';
import { KEEP_MS, opsView, startOfDay } from '#history/metrics.ts';
import { NO_OFFICE } from '#rules/officeAddress.ts';
import { SAMPLE_OFFICE } from '#rules/officeRules.samples.ts';
import { checkToolCalls, denialLine, sessionRules } from '#rules/officeRules.ts';
import { qaInstructions } from '#pipeline/qaPrompt.ts';
import { Swarm } from '#office/swarm.ts';
import { AgentTerminal } from '#terminal/terminal.ts';

describe('the demo office', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('lets a cloud agent test a PR: their fake Box knows the commit of the desk', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const swarm = new Swarm(createDemoBackend());
    const connecting = swarm.connectRepo('demo-co/pixel-todo');
    await vi.advanceTimersByTimeAsync(2_000);
    const { id } = await connecting;
    const office = swarm as unknown as { schedule(): void; runQa(agent: unknown, repo: unknown, rec: unknown): Promise<void>; state: { qa: { status: string }[]; agents: { id: string; status: string }[]; repos: { id: string }[] } };
    vi.spyOn(office, 'schedule').mockImplementation(() => undefined);
    await swarm.setCloudKey('demo-key');
    await swarm.setCloudToken('anthropic', 'sk-ant-api03-demo-key');
    const tester = swarm.hireAgent(id, { name: 'Ada', host: 'box' });
    const builder = swarm.hireAgent(id, { name: 'Lin', host: 'local' });
    await vi.advanceTimersByTimeAsync(10_000);
    const issue = swarm.snapshot().repos.find((repo) => repo.id === id)?.issues[0];
    if (!issue) throw new Error('the demo floor has no issue');
    await swarm.assign(builder.id, issue.number);
    for (let i = 0; i < 60 && !office.state.qa.length; i++) await vi.advanceTimersByTimeAsync(5_000);
    void office.runQa(office.state.agents.find((agent) => agent.id === tester.id), office.state.repos.find((repo) => repo.id === id), office.state.qa[0]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(office.state.qa[0].status).toBe('testing');
    expect(office.state.agents.find((agent) => agent.id === tester.id)?.status).toBe('working');
  });
});

describe('qaPromptChecks', () => {
  it('reads the checks line as a QA task words it', () => {
    const { checks } = qaInstructions({
      headSha: 'abc1234', checks: 'passing', checkNames: ['e2e'], failedChecks: [], pendingChecks: [], round: 1, fixReason: null, lastTestedSha: null, summary: null, fixInstructions: null, defaultBranch: 'main',
    });
    expect(checks).toContain('passing (e2e)');
    expect(qaPromptChecks(`Please QA pull request #9: Add dark mode\n${checks}\n\nPR description:`)).toBe(checks);
  });
});

describe('fixPromptPull', () => {
  it('reads the PR from a pre-QA conflict prompt, which starts with a capital P', () => {
    const prompt =
      'Pull request #6 (https://github.com/demo-co/pixel-todo/pull/6) conflicts with main because other work was merged first, so it comes back to you before QA tests it.';
    expect(fixPromptPull(prompt).number).toBe(6);
  });

  it('reads the PR from QA and takeover prompts', () => {
    expect(fixPromptPull('QA passed pull request #12 (url), but GitHub checks failed on it.').number).toBe(12);
    expect(fixPromptPull('You are taking over pull request #3 (url), written by a teammate').number).toBe(3);
    expect(fixPromptPull('Please QA pull request #9: Add dark mode')).toEqual({ number: 9, title: 'Add dark mode' });
  });

  it('falls back to 0 when no PR is named', () => {
    expect(fixPromptPull('Work on issue #4: Add socks').number).toBe(0);
  });
});

describe("the demo's mission control", () => {
  const NOW = new Date(2026, 8, 30, 15, 20).getTime();
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

  it('makes up a past week with sensible numbers, nothing from later today', () => {
    const h = demoPastWeek(['demo-co/a', 'demo-co/b'], NOW, rand);
    for (const list of [h.merges, h.qa, h.checks, h.cost]) {
      expect(list.length).toBeGreaterThan(0);
      for (const e of list) expect(e[0] <= NOW && NOW - e[0] <= KEEP_MS).toBe(true);
    }
    expect(h.merges.every((m) => m[2] === 0)).toBe(true); // never mistaken for a real PR the demo merges later
    const v = opsView(
      [
        { repoId: 'demo-co/a', floor: 1, ready: 0, agents: [], prs: [] },
        { repoId: 'demo-co/b', floor: 2, ready: 0, agents: [], prs: [] },
      ],
      h,
      NOW,
    );
    expect(v.floors[0].ciPass).toBeGreaterThan(0.6);
    expect(v.floors[0].ciMs).toBeGreaterThan(2 * 60_000);
    expect(v.total.leadMs).toBeGreaterThan(20 * 60_000);
    expect(v.ceoCostToday).toBeGreaterThan(0);
    expect(v.total.spark.some((n) => n > 0)).toBe(true);
    expect(h.merges.filter((m) => m[1] === 'demo-co/a').length).toBeGreaterThan(h.merges.filter((m) => m[1] === 'demo-co/b').length);
  });

  it('warns about the weekly limit until midnight, or reaches the limit for 3 minutes', () => {
    expect(demoUsage('warning', NOW)).toEqual({ resetsAt: startOfDay(NOW) + 24 * 3_600_000, rateLimitType: 'seven_day', utilization: 0.91 });
    expect(demoUsage('limit', NOW)).toEqual({ limitResetsAt: NOW + 3 * 60_000 });
  });
});

describe("the demo's teams", () => {
  it('are six agents on floor 1 and four elsewhere in the usual demo', () => {
    expect(demoTeam(null, 1)).toBe(6);
    expect(demoTeam(null, 2)).toBe(4);
  });

  it("fill a big company's floors, up to the room's desks", () => {
    expect(demoTeam({ floors: 10, agents: 15 }, 7)).toBe(15);
    expect(demoTeam({ floors: 3, agents: 4 }, 1)).toBe(4);
    expect(demoTeam({ floors: 1, agents: 1 }, 1)).toBe(1);
    expect(demoTeam({ floors: 1, agents: 40 }, 1)).toBe(15);
  });
});

describe("the demo CEO's team sizes", () => {
  const floor = (team: Partial<DemoFloor['team']> = {}, capacity: Partial<DemoFloor['capacity']> = {}): DemoFloor => ({
    floor: 2,
    repo: 'demo-co/weather-api',
    brief: null,
    team: { size: 2, max: 10, free: 0, pendingHires: 0, pendingLetGos: 0, ...team },
    capacity: { issuesReadyToStart: 0, prsAwaitingQa: 0, ...capacity },
    backlog: [],
    pullRequests: [],
  });

  it('grows a floor when ready issues outnumber its free agents, up to six and the max', () => {
    expect(demoGrow(floor({ free: 1 }), 3)).toMatchObject({ size: 4 });
    expect(demoGrow(floor({ free: 1 }), 3)?.reason).toContain('3 issues are ready to start on floor 2 and 1 agent is free');
    expect(demoGrow(floor(), 12)?.size).toBe(6);
    expect(demoGrow(floor({ max: 3 }), 12)?.size).toBe(3);
    expect(demoGrow(floor({ size: 6 }), 12)).toBeNull(); // big enough: more agents mostly add conflicts
    expect(demoGrow(floor({ free: 3 }), 3)).toBeNull();
  });

  it('counts the agents already on their way', () => {
    expect(demoGrow(floor({ pendingHires: 2 }), 2)).toBeNull();
    expect(demoGrow(floor({ pendingHires: 1 }), 3)?.size).toBe(5);
  });

  it('shrinks a floor whose agents sit idle with nothing to start or test, never below one', () => {
    expect(demoShrink(floor({ size: 5, free: 3 }))).toMatchObject({ size: 3 });
    expect(demoShrink(floor({ size: 2, free: 2 }))?.size).toBe(1);
    expect(demoShrink(floor({ size: 1, free: 1 }))).toBeNull();
    expect(demoShrink(floor({ size: 5, free: 3 }, { issuesReadyToStart: 1 }))).toBeNull();
    expect(demoShrink(floor({ size: 5, free: 3 }, { prsAwaitingQa: 1 }))).toBeNull();
    expect(demoShrink(floor({ size: 5, free: 3, pendingLetGos: 2 }))).toBeNull(); // already on their way out
  });
});

describe("a demo agent's coding agent", () => {
  it('says how its calls are checked when it is a Codex or an OpenCode on this computer', () => {
    const said = (options: Partial<SessionOptions>) => {
      const log = vi.fn();
      const callbacks: SessionCallbacks = { log, tool: vi.fn(), sessionId: vi.fn(), browserUrl: vi.fn(), screenshot: vi.fn(), finished: vi.fn() };
      createDemoBackend().startSession({ cwd: '/demo', prompt: 'go', systemAppend: '', model: '', effort: 'low', browserTesting: false, additionalDirectories: [], role: 'agent', terminal: new AgentTerminal(), ...options }, callbacks).stop();
      return log.mock.calls.flat(2).filter(({ text }: { text: string }) => text.includes('Office rules')).length;
    };
    expect([said({ cli: 'codex' }), said({ cli: 'opencode' })]).toEqual([1, 1]);
    expect(said({ cli: 'claude' })).toBe(0);
  });

  it.each([['claude', 'Claude Code'], ['codex', 'Codex'], ['opencode', 'OpenCode']] as const)('is named in its session: %s', async (cli, label) => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const log = vi.fn();
    const callbacks: SessionCallbacks = { log, tool: vi.fn(), sessionId: vi.fn(), browserUrl: vi.fn(), screenshot: vi.fn(), finished: vi.fn() };
    const session = createDemoBackend().startSession({ cwd: '/demo', prompt: '#7: Fix it', systemAppend: '', model: '', effort: 'low', browserTesting: false, additionalDirectories: [], role: 'agent', cli }, callbacks);
    await vi.advanceTimersByTimeAsync(5_000);
    session.stop();
    expect(log.mock.calls.flat(2).map(({ text }: { text: string }) => text)).toContain(`✻ ${label} (demo) · default model · low effort`);
  });
});

describe('demoDeniedPush', () => {
  const rules = (defaultBranch: string) => sessionRules({ role: 'agent', task: 'issue', defaultBranch, workDir: process.cwd(), temp: null, readOnlyDirs: [] });

  it("shows the office rules' own refusal of a push to the default branch on every third issue", () => {
    const verdict = checkToolCalls(rules('trunk'), [{ kind: 'shell', shell: 'bash', command: 'git push origin trunk' }]);
    const [refused, answer] = demoDeniedPush(rules('trunk'), 3, false);
    expect(refused).toEqual([
      { kind: 'tool', tool: 'Bash', text: '⏺ $ git push origin trunk' },
      { kind: 'error', text: verdict.allow ? 'allowed' : denialLine(verdict.reason) },
    ]);
    expect(answer).toMatchObject([{ kind: 'text' }]);
    expect(demoDeniedPush(rules('main'), 4, false)).toEqual([]);
  });

  it("shows none in a cloud machine, where no call is checked", () => {
    expect(demoDeniedPush(rules('main'), 3, true)).toEqual([]);
  });

  it('shows the refusal of a call to the office on every issue after one of those, with the port it has', () => {
    const office = { ...SAMPLE_OFFICE, ports: [4400] };
    const [refused, answer] = demoDeniedOfficeCall(rules('main'), 4, false, office);
    expect(refused).toMatchObject([{ kind: 'tool', text: expect.stringContaining('http://localhost:4400/') }, { kind: 'error', text: expect.stringContaining("agents don't call the office itself (localhost:4400)") }]);
    expect(answer).toMatchObject([{ kind: 'text' }]);
    for (const [issue, inBox, where] of [[3, false, office], [4, true, office], [4, false, NO_OFFICE]] as const) expect(demoDeniedOfficeCall(rules('main'), issue, inBox, where)).toEqual([]);
  });
});
