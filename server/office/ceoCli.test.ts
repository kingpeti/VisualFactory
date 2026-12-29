import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CEO_ID, type AgentCli, type CliView, type LogEntry } from '#shared/types.ts';
import type { SessionCallbacks, SessionOptions, SessionResult } from '#agents/agentRunner.ts';
import { createDemoBackend } from '#backend/demo.ts';
import { QA_RESUME_PROMPT } from '#pipeline/qaRetry.ts';
import { Swarm } from './swarm.ts';

// Which coding agent a session runs, the CEO's and after a change, on a demo floor whose sessions are stubbed.

interface Agent {
  id: string;
  name: string;
  cli: AgentCli | '';
  status: string;
  sessionId: string | null;
  sessionCli: AgentCli | null;
  unsaved?: string | null;
  task?: string | null;
  terminal?: unknown;
}

type Internals = {
  state: { agents: Agent[]; repos: { id: string }[]; qa: object[]; ceo: { queue: object[]; lastReviewAt: number | null; failedReviews: number }; settings: { ceoHeartbeatMin: number } };
  repoRt: Map<string, { cloneStatus: string }>;
  agentRt: Map<string, { log: LogEntry[]; session: unknown; qaResume?: object; terminal: { outputAt: number } | null }>;
  activity: Map<string, number>;
  clis: CliView[];
  schedule(): void;
  ensureCeo(interrupted: unknown[]): void;
  startCeoWork(): void;
  maybeHeartbeat(): void;
  ceoIssues: { total: number };
  fileIssue(issue: { floor: number; title: string; body: string }): Promise<string>;
  onQaFinished(agent: unknown, repo: unknown, result: SessionResult): Promise<void>;
  onFixFinished(agent: unknown, repo: unknown, result: SessionResult): Promise<void>;
  runFix(agent: unknown, repo: unknown, rec: unknown): Promise<void>;
  signedOutMidTask(agent: unknown, repo: unknown, result: SessionResult, cli: AgentCli, again: () => void): Promise<void>;
  activeAt(agent: unknown): number;
  recover(agents: unknown[], preparing: Set<unknown>): void;
  afterUpdate(result: object): Promise<void>;
  reconcileRestart(alive: () => boolean): Promise<{ interrupted: unknown[]; preparing: Set<unknown>; requeue: Set<unknown> }>;
  reattachSession(agent: unknown, kept: object): void;
  startAgentSession(agent: unknown, repo: unknown, cwd: string, prompt: string, systemAppend: string, resume?: string, schema?: object, mode?: 'reattach'): void;
};

const DONE: SessionResult = { ok: true, text: 'Done.', costUsd: 0, turns: 1, errors: [] };
/** OpenCode is picked only once its version is known. */
const WITH_OPENCODE: CliView[] = (['claude', 'codex', 'opencode'] as const).map((id) => ({ id, label: id, installed: true, version: '3', integrated: true }));
/** The offices here share a state file: only a test that writes it on purpose does. */
const NO_SAVES = { save: () => undefined };

async function office() {
  const backend = createDemoBackend();
  const startSession = vi.fn((_opts: SessionOptions, _callbacks: SessionCallbacks) => ({ send: () => undefined, stop: () => undefined }));
  backend.startSession = startSession;
  vi.spyOn(backend, 'deskExists').mockReturnValue(true);
  const swarm = new Swarm(backend);
  const internals = swarm as unknown as Internals;
  vi.spyOn(internals, 'schedule').mockImplementation(() => undefined);
  Object.assign(swarm, NO_SAVES);
  swarm.updateSettings({ runtime: 'terminal', defaultCli: 'claude' });
  const repo = await swarm.connectRepo('demo-co/pixel-todo');
  swarm.hireAgent(repo.id, { name: 'Quinn', host: 'local' });
  await vi.waitFor(() => expect([...internals.repoRt.values()].map((rt) => rt.cloneStatus)).toEqual(['ready']));
  internals.ensureCeo([]);
  const agentNamed = (match: (agent: Agent) => boolean) => {
    const agent = internals.state.agents.find(match);
    if (!agent) throw new Error('no such agent');
    return agent;
  };
  /** The next session begun, with its options and callbacks. */
  const started = async (begin: () => unknown) => {
    const before = startSession.mock.calls.length;
    await begin();
    await vi.waitFor(() => expect(startSession.mock.calls).toHaveLength(before + 1), 5_000); // a desk may be set up first
    const [opts, callbacks] = startSession.mock.calls[before];
    return { opts, callbacks };
  };
  const chat = (text: string) =>
    started(async () => {
      await swarm.messageCeo(text);
      internals.startCeoWork(); // the stubbed schedule's part
    });
  const logOf = (id: string) => (internals.agentRt.get(id)?.log ?? []).map(({ text }) => text);
  return { swarm, internals, backend, started, chat, logOf, agentNamed, ceo: () => agentNamed(({ id }) => id === CEO_ID), quinn: agentNamed(({ name }) => name === 'Quinn') };
}

afterEach(() => vi.restoreAllMocks());

describe("the CEO's coding agent", () => {
  it('is their own pick, whatever else is changed about them', async () => {
    const { swarm, internals, ceo } = await office();
    internals.clis = WITH_OPENCODE;
    expect(ceo().cli).toBe('claude');
    swarm.updateAgent(CEO_ID, { cli: 'codex' });
    expect(ceo().cli).toBe('codex');
    swarm.updateAgent(CEO_ID, { model: 'ollama/gpt-oss:20b' });
    expect(ceo().cli).toBe('codex');
    swarm.updateAgent(CEO_ID, { cli: 'opencode' });
    expect(ceo().cli).toBe('opencode');
    swarm.updateAgent(CEO_ID, { cli: '' });
    expect(ceo().cli).toBe('claude');
  });

  it("is refused where it isn't installed", async () => {
    const { swarm, internals, ceo } = await office();
    internals.clis = [
      { id: 'claude', label: 'Claude Code', installed: true, version: '1', integrated: true },
      { id: 'codex', label: 'Codex', installed: false, version: null, integrated: false },
    ];
    expect(() => swarm.updateAgent(CEO_ID, { cli: 'codex' })).toThrow(expect.objectContaining({ status: 400, message: "Codex isn't installed on this computer." }));
    expect(ceo().cli).toBe('claude');
  });

  it('runs their next session, which begins anew after a change and goes on after that', async () => {
    const { swarm, internals, chat, logOf } = await office();
    internals.clis = WITH_OPENCODE;
    const first = await chat('How is it going?');
    expect(first.opts).toMatchObject({ role: 'ceo', cli: 'claude', model: 'claude-opus-5-5' });
    expect(first.opts.systemAppend).toContain('with Read, Glob and Grep.');
    first.callbacks.sessionId('claude-1');
    first.callbacks.finished(DONE);

    swarm.updateAgent(CEO_ID, { cli: 'codex' });
    const second = await chat('And now?');
    expect(second.opts).toMatchObject({ cli: 'codex', model: '', resumeSessionId: undefined });
    expect(second.opts.systemAppend).toContain('with mcp__office__list_directory and mcp__office__read_file.');
    expect(logOf(CEO_ID)).toContain("↺ Their last session was Claude Code's: they start a new one with Codex.");
    second.callbacks.sessionId('thread-1');
    second.callbacks.finished(DONE);

    const third = await chat('Go on.');
    expect(third.opts).toMatchObject({ cli: 'codex', resumeSessionId: 'thread-1' });
    third.callbacks.finished(DONE);

    swarm.updateAgent(CEO_ID, { cli: 'opencode' });
    const fourth = await chat('And on this one?');
    expect(fourth.opts).toMatchObject({ role: 'ceo', cli: 'opencode', model: '', resumeSessionId: undefined });
    expect(fourth.opts.systemAppend).toContain('with cubefarm_list_directory and cubefarm_read_file.');
    for (const tool of ['Call cubefarm_company_status first', 'with cubefarm_save_notes (', 'only through the cubefarm_ tools']) expect(fourth.opts.systemAppend).toContain(tool);
    expect(fourth.opts.systemAppend).not.toContain('mcp__office__');
  });

  it('reviews the company again when a review failed, though nothing changed', async () => {
    const { swarm, internals, started } = await office();
    const { ceo } = internals.state;
    ceo.queue = []; // the floor's onboarding
    for (const ok of [true, false]) {
      const review = await started(() => {
        swarm.requestReview();
        internals.startCeoWork(); // the stubbed schedule's part
      });
      review.callbacks.finished({ ...DONE, ok });
      ceo.lastReviewAt = 0; // a while later
      internals.maybeHeartbeat();
      expect(ceo.queue).toHaveLength(ok ? 0 : 1);
    }
  });

  it('waits longer after each review that fails, until a job goes well', async () => {
    const { swarm, internals, started, chat } = await office();
    const { ceo, settings } = internals.state;
    ceo.queue = [];
    const heartbeat = settings.ceoHeartbeatMin * 60_000;
    /** Whether a review is due this many heartbeats after the last one. */
    const dueAfter = (heartbeats: number) => {
      ceo.lastReviewAt = Date.now() - heartbeats * heartbeat;
      internals.maybeHeartbeat();
      return ceo.queue.splice(0).length > 0;
    };
    for (const wait of [2, 4, 8, 16, 16]) {
      const review = await started(() => {
        swarm.requestReview();
        internals.startCeoWork();
      });
      review.callbacks.finished({ ...DONE, ok: false });
      expect([wait, dueAfter(wait - 0.5), dueAfter(wait + 0.5)]).toEqual([wait, false, true]);
    }
    expect(ceo.failedReviews).toBe(5); // saved with the rest: a restart doesn't start over
    (await chat('Are you there?')).callbacks.finished(DONE);
    expect([dueAfter(0.5), dueAfter(1.5)]).toEqual([false, true]);
  });

  it('counts an issue in the job that filed it, though the next one has begun', async () => {
    const { swarm, internals, backend, chat } = await office();
    let answer = (_issue: number) => {};
    vi.spyOn(backend, 'createIssue').mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const sync = vi.spyOn(swarm, 'syncRepo').mockResolvedValue(undefined);
    const file = () => internals.fileIssue({ floor: 1, title: 'Add a dark mode', body: '' });
    const first = await chat('File an issue.');
    const firstIssues = internals.ceoIssues;
    const filing = file();
    first.callbacks.finished({ ...DONE, ok: false });
    const second = await chat('Did you?');
    expect(sync).not.toHaveBeenCalled();
    answer(7);
    await filing;
    expect([firstIssues.total, internals.ceoIssues.total, sync.mock.calls.length]).toEqual([1, 0, 1]);

    await file();
    expect(sync).toHaveBeenCalledTimes(1); // the end of the job does it
    const late = file();
    second.callbacks.finished(DONE);
    expect(sync).toHaveBeenCalledTimes(2);
    await late;
    expect(sync).toHaveBeenCalledTimes(3); // with no job after it, too
  });

  it('is what the prompt preview and the CEO’s own details go by', async () => {
    const { swarm, chat } = await office();
    swarm.updateAgent(CEO_ID, { cli: 'codex' });
    expect(JSON.stringify(swarm.agentPrompt(CEO_ID))).toContain('mcp__office__read_file');
    const { opts } = await chat('Who are you?');
    expect(JSON.parse(`${await opts.office?.call('agent_detail', { agent_id: CEO_ID })}`)).toMatchObject({ codingAgent: 'codex', model: 'the coding agent default' });
  });

  it('is Claude Code in the Agent SDK runtime', async () => {
    const { swarm, chat } = await office();
    swarm.updateAgent(CEO_ID, { cli: 'codex' });
    swarm.updateSettings({ runtime: 'sdk' });
    expect(JSON.stringify(swarm.agentPrompt(CEO_ID))).toContain('Read, Glob and Grep');
    const { opts, callbacks } = await chat('Hello');
    expect(opts).toMatchObject({ model: 'claude-opus-5-5' });
    expect(opts.terminal).toBeUndefined();
    callbacks.sessionId('claude-1');
    callbacks.finished(DONE);
    expect((await chat('Again')).opts.resumeSessionId).toBe('claude-1');
  });
});

describe("the CEO's files", () => {
  it('are their notes, saved whole, and the floors', async () => {
    const { chat, backend } = await office();
    const { opts } = await chat('Take a note.');
    const call = async (name: string, input: Record<string, unknown>) => `${await opts.office?.call(name, input)}`;
    expect(await call('save_notes', { content: '# First\nlong' })).toBe('Saved your notes (12 characters).');
    await call('save_notes', { content: '# Second' });
    const several = [...Array.from({ length: 12 }, (_, i) => `# ${i}`.padEnd(60_000)), '# Second']; // at once: each is saved whole, in turn
    expect(await Promise.all(several.map((content) => call('save_notes', { content })))).toEqual(several.map(({ length }) => `Saved your notes (${length} characters).`));
    expect(fs.readFileSync(path.join(opts.cwd, 'NOTES.md'), 'utf8')).toBe('# Second');
    expect(fs.readdirSync(opts.cwd)).toEqual(['NOTES.md']);
    expect(await call('read_file', { path: 'NOTES.md' })).toBe('# Second');
    expect(await call('list_directory', { path: opts.cwd })).toBe('NOTES.md');
    expect(await call('read_file', { path: path.join(opts.cwd, '..', 'demo-state.json') })).toMatch(/^Refused: That path is outside/);

    const clone = path.join(opts.cwd, '..', 'clone');
    fs.mkdirSync(clone, { recursive: true });
    fs.writeFileSync(path.join(clone, 'README.md'), '# Pixel');
    expect(await call('read_file', { path: path.join(clone, 'README.md') })).toMatch(/^Refused/);
    vi.spyOn(backend, 'mainDir').mockReturnValue(clone);
    expect(await call('read_file', { path: path.join(clone, 'README.md') })).toBe('# Pixel');
  });
});

describe('a change of coding agent', () => {
  const ready = async () => {
    const all = await office();
    Object.assign(all.quinn, { cli: 'codex', sessionId: 'claude-1', sessionCli: 'claude', task: 'issue', issueNumber: 5, branch: 'issue-5', status: 'done' });
    return all;
  };

  it("begins a new session for the manager's next message", async () => {
    const { swarm, started, quinn, logOf } = await ready();
    const { opts } = await started(() => swarm.message(quinn.id, 'Rename the button.'));
    expect(opts).toMatchObject({ cli: 'codex', prompt: 'Rename the button.', resumeSessionId: undefined });
    expect(logOf(quinn.id)).toContain("↺ Their last session was Claude Code's: they start a new one with Codex.");
  });

  it("leaves the office's own few words to the conversation they belong to", async () => {
    const { swarm, started, quinn } = await ready();
    const { opts } = await started(() => swarm.message(quinn.id, 'Push your work.', 'office'));
    expect(opts).toMatchObject({ cli: 'claude', resumeSessionId: 'claude-1' });
  });

  it('leaves what is typed at a waiting CLI to that CLI', async () => {
    const { swarm, started, quinn } = await ready();
    const { opts } = await started(() => swarm.message(quinn.id, 'Rename the button.', 'terminal'));
    expect(opts).toMatchObject({ cli: 'claude', resumeSessionId: 'claude-1', typed: true });
  });

  it("does not take what is typed at the new one's CLI to the old conversation", async () => {
    const { swarm, started, quinn } = await ready();
    const { callbacks } = await started(() => swarm.message(quinn.id, 'Rename the button.'));
    callbacks.finished({ ...DONE, ok: false, interrupted: true }); // Esc in its first turn: Codex hasn't told its id yet
    await vi.waitFor(() => expect(quinn.status).toBe('stopped'));
    await expect(swarm.message(quinn.id, 'No, the menu.', 'terminal')).rejects.toMatchObject({ status: 409 });
  });

  it.each([
    { cli: 'codex' as const, resumeId: null },
    { cli: 'claude' as const, resumeId: 'claude-2' }, // Claude Code has its id from the start, before the agent does
  ])('nor after a restart, when that CLI came back: $cli', async (kept) => {
    const { swarm, started, quinn } = await ready();
    const { callbacks } = await started(() => swarm.message(quinn.id, 'Rename the button.'));
    callbacks.finished({ ...DONE, ok: false, interrupted: true });
    await vi.waitFor(() => expect(quinn.status).toBe('stopped'));
    await swarm.writeState();
    const backend = createDemoBackend();
    backend.reconnectClis = async () => [{ agentId: quinn.id, busy: false, ...kept }];
    backend.issueState = async () => 'OPEN'; // or their desk would be cleared
    backend.deskExists = () => true;
    const next = new Swarm(backend);
    Object.assign(next, NO_SAVES);
    await next.init();
    try {
      const them = (next as unknown as Internals).state.agents.find(({ id }) => id === quinn.id);
      expect(them).toMatchObject({ status: 'stopped', task: 'issue', sessionId: 'claude-1' });
      await expect(next.message(quinn.id, 'No, the menu.', 'terminal')).rejects.toMatchObject({ status: 409 });
    } finally {
      await next.shutdown();
    }
  });

  it.each([
    { told: null, resumes: { cli: 'codex', prompt: expect.stringMatching(/^Rename the button\.\n\n\(You may have had this message before/), resumeSessionId: undefined } },
    { told: 'thread-1', resumes: { cli: 'codex', prompt: expect.stringContaining('restarted'), resumeSessionId: 'thread-1' } },
  ])("keeps the manager's message over a restart in the new one's first turn: $told", async ({ told, resumes }) => {
    const { swarm, internals, backend, started, quinn } = await ready();
    const { callbacks } = await started(() => swarm.message(quinn.id, 'Rename the button.'));
    if (told) callbacks.sessionId(told);
    Object.assign(backend, { demo: false }); // the demo resumes nobody
    const runtime = internals.agentRt.get(quinn.id);
    if (runtime) runtime.session = null;
    quinn.status = 'stopped';
    const { opts } = await started(() => internals.recover([quinn], new Set()));
    expect(opts).toMatchObject(resumes);
  });

  it.each([
    { name: 'while they waited to start', cutOff: 'preparing' as const },
    { name: 'after another one, which followed their CLI', cutOff: 'working' as const },
  ])("keeps the manager's message over a restart $name", async ({ cutOff }) => {
    const { swarm, internals, backend, started, quinn } = await ready();
    await started(() => swarm.message(quinn.id, 'Rename the button.'));
    const runtime = internals.agentRt.get(quinn.id);
    if (cutOff === 'working') {
      if (runtime) runtime.session = null;
      const { opts } = await started(() => internals.reattachSession(quinn, { agentId: quinn.id, cli: 'codex', resumeId: null, busy: true }));
      expect(opts).toMatchObject({ cli: 'codex', reattach: true });
      expect(quinn).toMatchObject({ sessionId: null, unsaved: 'Rename the button.' });
    }
    Object.assign(backend, { demo: false }); // the demo resumes nobody
    if (runtime) runtime.session = null;
    quinn.status = 'stopped';
    const { opts, callbacks } = await started(() => internals.recover([quinn], new Set(cutOff === 'preparing' ? [quinn] : [])));
    expect(opts).toMatchObject({ cli: 'codex', prompt: expect.stringMatching(/^Rename the button\.\n\n\(You may have had this message before/), resumeSessionId: undefined });
    expect(quinn.unsaved).toBe(opts.prompt); // for the next one
    callbacks.sessionId('thread-1');
    expect(quinn.unsaved).toBeNull();
  });

  it.each(['a restart', 'a new sign-in'])("keeps every message of the new one's first turn over %s, long ones too", async (cutOff) => {
    const { swarm, internals, backend, started, quinn } = await ready();
    const long = 'word '.repeat(9_000).trim();
    const { callbacks } = await started(() => swarm.message(quinn.id, long));
    await swarm.message(quinn.id, 'And make it blue.');
    await swarm.message(quinn.id, `Then ${long}`, 'terminal');
    const runtime = internals.agentRt.get(quinn.id);
    const begin = () => {
      if (runtime) runtime.session = null;
      if (cutOff === 'a restart') return internals.recover([Object.assign(quinn, { status: 'stopped' })], new Set());
      Object.assign(quinn, { host: 'box' });
      const signedOut = vi.spyOn(internals, 'signedOutMidTask').mockResolvedValue();
      callbacks.finished({ ...DONE, ok: false, signedOut: true });
      Object.assign(quinn, { host: 'local' });
      signedOut.mock.calls[0][4]();
    };
    Object.assign(backend, { demo: false }); // the demo resumes nobody
    const { opts } = await started(begin);
    expect(opts.prompt.startsWith(`${long}\n\nAnd make it blue.\n\nThen ${long}`)).toBe(true);
  });

  /** 'Rename the button.', which nobody has for sure, and the next message. */
  const BOTH = /^Rename the button\.\n\n\(You may have had this message before.*\)\n\nAnd make it blue\.$/s;
  const GOES_ALONG = 'Your message before goes along with it: they may not have had that.';

  it('sends a message along with the next one when a restart found no room to go on with it', async () => {
    const { swarm, internals, backend, started, quinn, agentNamed } = await ready();
    quinn.cli = 'claude';
    await started(() => swarm.message(quinn.id, 'Rename the button.'));
    Object.assign(internals.agentRt.get(quinn.id) ?? {}, { session: null });
    Object.assign(backend, { demo: false }); // the demo resumes nobody
    swarm.updateSettings({ sessionLimit: 1 });
    agentNamed(({ id }) => id !== quinn.id && id !== CEO_ID).status = 'working';
    internals.recover([Object.assign(quinn, { status: 'stopped' })], new Set());
    expect(quinn).toMatchObject({ status: 'stopped', unsaved: 'Rename the button.' });
    swarm.updateSettings({ sessionLimit: 0 });
    const { opts } = await started(() => swarm.message(quinn.id, 'And make it blue.'));
    expect(opts.prompt).toMatch(BOTH);
  });

  it.each([
    { cut: 'in a new conversation, which is gone with it', cli: 'codex' as const, sessionCli: 'claude' as const, taken: false, prompt: expect.stringMatching(BOTH) },
    { cut: 'on Codex, which may have it', cli: 'codex' as const, sessionCli: 'codex' as const, taken: false, prompt: expect.stringMatching(BOTH) },
    { cut: 'before Claude Code said it has it', cli: 'claude' as const, sessionCli: 'claude' as const, taken: false, prompt: expect.stringMatching(BOTH) },
    { cut: 'after Claude Code said it has it', cli: 'claude' as const, sessionCli: 'claude' as const, taken: true, prompt: 'And make it blue.' },
  ])('sends a message along with the next one unless its conversation has it for sure: stopped $cut', async ({ cli, sessionCli, taken, prompt }) => {
    const { swarm, started, quinn, logOf } = await ready();
    Object.assign(quinn, { cli, sessionCli });
    const { callbacks } = await started(() => swarm.message(quinn.id, 'Rename the button.'));
    if (taken) callbacks.sessionId('claude-1');
    swarm.stopAgent(quinn.id);
    callbacks.finished({ ...DONE, ok: false, errors: ['Stopped by manager'] });
    const { opts } = await started(() => swarm.message(quinn.id, 'And make it blue.'));
    expect(opts.prompt).toEqual(prompt);
    expect(quinn.unsaved).toBe(opts.prompt);
    expect(logOf(quinn.id)).toContain('▶ Manager: And make it blue.');
    expect(logOf(quinn.id).includes(GOES_ALONG)).toBe(opts.prompt !== 'And make it blue.');
  });

  it.each([
    { after: 'a sign-in screen that came before it', unheard: true, prompt: 'Rename the button.', restart: false },
    { after: 'a restart while that screen waited', unheard: true, prompt: expect.stringContaining('Rename the button.'), restart: true },
    { after: 'a sign-out in the middle of it', unheard: false, prompt: expect.stringContaining('signed in again'), restart: false },
  ])('sends a message to the same conversation again only if that never had it: $after', async ({ unheard, prompt, restart }) => {
    const { swarm, internals, backend, started, quinn } = await ready();
    quinn.cli = 'claude';
    const { callbacks } = await started(() => swarm.message(quinn.id, 'Rename the button.'));
    if (!unheard) callbacks.sessionId('claude-1');
    Object.assign(quinn, { host: 'box' });
    const signedOut = vi.spyOn(internals, 'signedOutMidTask').mockResolvedValue();
    callbacks.finished({ ...DONE, ok: false, signedOut: true, unheard });
    Object.assign(quinn, { host: 'local' });
    const runtime = internals.agentRt.get(quinn.id);
    if (runtime) runtime.session = null; // as signedOutMidTask leaves it
    Object.assign(backend, { demo: false }); // the demo resumes nobody
    const { opts } = await started(() => (restart ? internals.recover([Object.assign(quinn, { status: 'stopped' })], new Set()) : signedOut.mock.calls[0][4]()));
    expect(opts).toMatchObject({ cli: 'claude', prompt, resumeSessionId: 'claude-1' });
  });

  it.each(['a restart', 'an update without one'])('sets a desk up again that %s left half made, before a session starts there', async (cutOff) => {
    const { internals, backend, started, quinn } = await ready();
    Object.assign(backend, { demo: false, issueState: async () => 'OPEN' });
    Object.assign(quinn, { status: 'preparing', unsaved: 'Rename the button.' });
    const prepareDesk = vi.spyOn(backend.machines, 'prepareDesk').mockResolvedValue('/demo/desk');
    const { opts } = await started(async () => {
      if (cutOff !== 'a restart') return internals.afterUpdate({ from: 'a', to: 'a', ok: false, error: 'no launcher', installed: false, built: false, at: Date.now() });
      const { interrupted, preparing, requeue } = await internals.reconcileRestart(() => false);
      expect({ interrupted, requeue: [...requeue] }).toEqual({ interrupted: [quinn], requeue: [] });
      internals.recover([quinn], preparing);
    });
    expect(prepareDesk).toHaveBeenCalledOnce();
    expect(opts.prompt).toContain('Rename the button.');
    expect(internals.agentRt.get(quinn.id)).toMatchObject({ halfDesk: false });
  });

  it.each([
    { cutOff: 'waiting to sign in again in the middle of a task', needsSignIn: true, sessionId: 'claude-1', back: false },
    { cutOff: 'waiting to sign in for a new task', needsSignIn: true, sessionId: null, back: true },
    { cutOff: 'being given a new desk', needsSignIn: false, sessionId: 'claude-1', back: true },
  ])('after a restart puts work back in line that had no session yet: $cutOff', async ({ needsSignIn, sessionId, back }) => {
    const { internals, backend, quinn } = await ready();
    Object.assign(backend, { demo: false, issueState: async () => 'OPEN' });
    Object.assign(quinn, { host: 'box', status: 'preparing', needsSignIn, sessionId });
    const { preparing, requeue } = await internals.reconcileRestart(() => false);
    expect([preparing.has(quinn), requeue.has(quinn)]).toEqual([back, back]);
  });

  it("goes on with the manager's message after a sign-in, when a restart left no conversation", async () => {
    const { internals, started, quinn } = await ready();
    Object.assign(quinn, { sessionId: null, sessionCli: null, unsaved: 'Rename the button.' });
    const { callbacks } = await started(() => internals.startAgentSession(quinn, internals.state.repos[0], '/demo/desk', '', '', undefined, undefined, 'reattach'));
    Object.assign(quinn, { host: 'box' });
    const signedOut = vi.spyOn(internals, 'signedOutMidTask').mockResolvedValue();
    callbacks.finished({ ...DONE, ok: false, signedOut: true });
    Object.assign(quinn, { host: 'local' });
    const runtime = internals.agentRt.get(quinn.id);
    if (runtime) runtime.session = null; // as signedOutMidTask leaves it
    const { opts } = await started(() => signedOut.mock.calls[0][4]());
    expect(opts).toMatchObject({ cli: 'codex', prompt: expect.stringMatching(/^Rename the button\.\n\n\(You may have had this message before/) });
  });

  it("knows whose conversation an older PR's author had", async () => {
    const { swarm, internals } = await ready();
    internals.state.qa = [{ repoId: internals.state.repos[0].id, prNumber: 7, status: 'passed', checks: [], devSessionId: '0193b2c4-5d6e-7f80-9a1b-2c3d4e5f6071' }];
    await swarm.writeState();
    const next = new Swarm(createDemoBackend());
    Object.assign(next, NO_SAVES);
    await next.init();
    expect((next as unknown as Internals).state.qa).toMatchObject([{ prNumber: 7, devSessionCli: 'codex' }]);
    await next.shutdown();
  });

  it('puts work back in line after a sign-in when a restart left no conversation and no prompt', async () => {
    const { internals, started, quinn } = await ready();
    Object.assign(quinn, { sessionId: null, sessionCli: null });
    const { callbacks } = await started(() => internals.startAgentSession(quinn, internals.state.repos[0], '/demo/desk', '', '', undefined, undefined, 'reattach'));
    Object.assign(quinn, { host: 'box' });
    const signedOut = vi.spyOn(internals, 'signedOutMidTask').mockResolvedValue();
    callbacks.finished({ ...DONE, ok: false, signedOut: true });
    const runtime = internals.agentRt.get(quinn.id);
    if (runtime) runtime.session = null; // as signedOutMidTask leaves it
    signedOut.mock.calls[0][4]();
    expect(quinn).toMatchObject({ status: 'idle', task: null });
  });

  it.each([
    { had: 'no conversation yet', told: null, again: { cli: 'codex', prompt: 'Rename the button.', resumeSessionId: undefined } },
    { had: 'a conversation', told: 'thread-1', again: { cli: 'codex', prompt: expect.stringContaining('signed in again'), resumeSessionId: 'thread-1' } },
  ])('goes on after a new sign-in with the coding agent that was signed out, which had $had', async ({ told, again }) => {
    const { swarm, internals, started, quinn } = await ready();
    const { callbacks } = await started(() => swarm.message(quinn.id, 'Rename the button.'));
    if (told) {
      callbacks.sessionId(told);
      quinn.cli = 'claude'; // changed while they wait to be signed in
    }
    Object.assign(quinn, { host: 'box' });
    const signedOut = vi.spyOn(internals, 'signedOutMidTask').mockResolvedValue();
    callbacks.finished({ ...DONE, ok: false, signedOut: true });
    Object.assign(quinn, { host: 'local' });
    const { opts } = await started(() => signedOut.mock.calls[0][4]());
    expect(opts).toMatchObject(again);
  });

  it("goes on with a PR's own conversation only where the coding agent that made it is picked", async () => {
    const { internals, backend, started, quinn } = await ready();
    const [repo] = internals.state.repos;
    vi.spyOn(backend, 'prDetails').mockRejectedValue(new Error('offline'));
    const rec = { repoId: repo.id, prNumber: 7, status: 'failed', round: 1, retests: 0, mergeFixes: 0, sessionFailures: 0, checks: [], updatedAt: 1, issueNumber: null, testedSha: null, passedSha: null, devAgentId: quinn.id, devSessionId: 'claude-1', devSessionCli: 'claude' };
    internals.state.qa.push(rec);
    const fix = async () => {
      Object.assign(rec, { status: 'failed' });
      quinn.status = 'done';
      return started(() => internals.runFix(quinn, repo, rec));
    };
    const first = await fix();
    expect(first.opts).toMatchObject({ cli: 'codex', resumeSessionId: undefined });
    first.callbacks.sessionId('thread-1'); // and it pushed nothing, so the PR's conversation is still Claude Code's
    expect((await fix()).opts).toMatchObject({ cli: 'codex', resumeSessionId: undefined });
    quinn.cli = 'claude';
    expect((await fix()).opts).toMatchObject({ cli: 'claude', resumeSessionId: 'claude-1' });
  });

  it("is seen at work by its terminal's output, as Codex tells nothing until its turn ends", async () => {
    const { swarm, internals, started, quinn } = await ready();
    await started(() => swarm.message(quinn.id, 'Rename the button.'));
    const { terminal } = internals.agentRt.get(quinn.id) ?? {};
    if (!terminal) throw new Error('no terminal');
    terminal.outputAt = Date.now() + 60_000;
    expect(internals.activeAt(quinn)).toBe(terminal.outputAt);
  });

  it('lets a tester finish the report they began', async () => {
    const { internals, started, quinn } = await ready();
    const [repo] = internals.state.repos;
    internals.state.qa.push({ repoId: repo.id, prNumber: 7, status: 'testing', round: 1, retests: 0, checks: [], updatedAt: 1, issueNumber: null, testedSha: null, passedSha: null });
    Object.assign(quinn, { task: 'qa', prNumber: 7, status: 'working' });
    Object.assign(internals.agentRt.get(quinn.id) ?? {}, { qaResume: { cwd: '/desk', systemAppend: 'You test.' } });
    const { opts } = await started(() => internals.onQaFinished(quinn, repo, DONE));
    expect(opts).toMatchObject({ cli: 'claude', prompt: QA_RESUME_PROMPT, resumeSessionId: 'claude-1' });
  });
});
