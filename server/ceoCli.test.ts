import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CEO_ID, type AgentCli, type CliView } from '../shared/types.ts';
import type { LogEntry, SessionCallbacks, SessionOptions, SessionResult } from './agentRunner.ts';
import { createDemoBackend } from './demo.ts';
import { QA_RESUME_PROMPT } from './qaRetry.ts';
import { Swarm } from './swarm.ts';

// Which coding agent a session runs, the CEO's and after a change, on a demo floor whose sessions are stubbed.

interface Agent {
  id: string;
  name: string;
  cli: AgentCli | '';
  status: string;
}

type Internals = {
  state: { agents: Agent[]; repos: { id: string }[]; qa: object[] };
  repoRt: Map<string, { cloneStatus: string }>;
  agentRt: Map<string, { log: LogEntry[]; session: unknown; qaResume?: object }>;
  clis: CliView[];
  schedule(): void;
  ensureCeo(interrupted: unknown[]): void;
  startCeoWork(): void;
  onQaFinished(agent: unknown, repo: unknown, result: SessionResult): Promise<void>;
};

const DONE: SessionResult = { ok: true, text: 'Done.', costUsd: 0, turns: 1, errors: [] };

async function office() {
  const backend = createDemoBackend();
  const startSession = vi.fn((_opts: SessionOptions, _callbacks: SessionCallbacks) => ({ send: () => undefined, stop: () => undefined }));
  backend.startSession = startSession;
  vi.spyOn(backend, 'deskExists').mockReturnValue(true);
  const swarm = new Swarm(backend);
  const internals = swarm as unknown as Internals;
  vi.spyOn(internals, 'schedule').mockImplementation(() => undefined);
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
    await vi.waitFor(() => expect(startSession.mock.calls).toHaveLength(before + 1));
    const [opts, callbacks] = startSession.mock.calls[before];
    return { opts, callbacks };
  };
  const chat = (text: string) =>
    started(async () => {
      await swarm.messageCeo(text);
      internals.startCeoWork(); // the stubbed schedule's part
    });
  const logOf = (id: string) => (internals.agentRt.get(id)?.log ?? []).map(({ text }) => text);
  return { swarm, internals, backend, started, chat, logOf, ceo: () => agentNamed(({ id }) => id === CEO_ID), quinn: agentNamed(({ name }) => name === 'Quinn') };
}

afterEach(() => vi.restoreAllMocks());

describe("the CEO's coding agent", () => {
  it('is Claude Code or Codex, whatever else is changed about them', async () => {
    const { swarm, ceo } = await office();
    expect(ceo().cli).toBe('claude');
    swarm.updateAgent(CEO_ID, { cli: 'codex' });
    expect(ceo().cli).toBe('codex');
    swarm.updateAgent(CEO_ID, { model: 'ollama/gpt-oss:20b' });
    expect(ceo().cli).toBe('codex');
    expect(() => swarm.updateAgent(CEO_ID, { cli: 'opencode' })).toThrow(expect.objectContaining({ status: 400, message: expect.stringContaining('Claude Code or Codex') }));
    expect(ceo().cli).toBe('codex');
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
    const { swarm, chat, logOf } = await office();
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
