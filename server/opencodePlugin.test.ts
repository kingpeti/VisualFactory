import { EventEmitter, on } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openCodePluginFiles } from './clis.ts';
import { OFFICE_RULE_SAMPLES, SAMPLE_OFFICE } from '#rules/officeRules.samples.ts';

// The office's OpenCode plugin as OpenCode loads it, on a stand-in for its plugin API.

type Handler = (event: Record<string, unknown>) => unknown;
interface Plugin {
  id: string;
  setup(ctx: unknown): Promise<(() => void) | undefined>;
}

const SESSION = 'ses_cubefarm1';
const PERMISSIONS = [{ action: 'question', resource: '*', effect: 'deny' }];
const OPTIONS = { sessionID: SESSION, notifyUrl: 'http://office/hook', agent: 'cubefarm', helper: 'cubefarm-helper', kind: 'builder', permissions: PERMISSIONS, model: { providerID: 'openrouter', id: 'z-ai/glm-5' } };
/** What OpenCode says of a tool; the last is offered only to its scripts. */
const TOOLS = [
  { id: 'shell', name: 'shell', description: 'Execute a shell command and return its output. Commands run on Windows using pwsh. Quote file paths.' },
  { id: 'read', name: 'read', description: 'Read a file.' },
  { id: 'my_github_create_issue', name: 'create_issue', options: { namespace: 'my_github' } },
];
/** The tool calls the office was asked about, and how often the plugin said that it is set up. */
const asked: Record<string, unknown>[] = [];
let ready = 0;
let gone = 0;
const told: { hook_event_name: string; prompt?: string; last_assistant_message?: string; error?: string; session_id?: string }[] = [];
/** What the office answers, by the event it is told. */
let answers: Record<string, () => unknown>;
let folder: string;
let cleanUps: (() => void)[];
let loads = 0;

/** An OpenCode with the plugin set up in it. */
async function openCode(options: object = OPTIONS, { refuse, failsOnce }: { refuse?: object; failsOnce?: string } = {}) {
  const bus = new EventEmitter();
  const hooks = new Map<string, Handler>();
  const did: [string, unknown][] = [];
  const agents: Record<string, object> = {};
  let streams = 0;
  const waits: ((failure?: Error) => void)[] = [];
  let failing = failsOnce;
  const record = (name: string) => async (input: unknown) => {
    did.push([name, input]);
    if (name === failing) {
      failing = undefined;
      throw new Error('not now');
    }
    if (name === 'prompt' && refuse) throw refuse;
  };
  const ctx = {
    options,
    location: { directory: '/desk' },
    agent: { transform: async (change: (editor: object) => void) => change({ update: (id: string, alter: (own: object) => void) => alter((agents[id] = { id })) }) },
    session: { hook: async (name: string, handler: Handler) => void hooks.set(name, handler), switchAgent: record('switchAgent'), switchModel: record('switchModel'), update: record('update'), wait: () => new Promise<void>((resolve, reject) => waits.push((failure) => (failure ? reject(failure) : resolve()))), prompt: record('prompt'), interrupt: record('interrupt') },
    shell: { hook: async (name: string, handler: Handler) => void hooks.set(name, handler) },
    tool: { hook: async (name: string, handler: Handler) => void hooks.set(name === 'execute.before' ? 'call' : name, handler), list: async () => TOOLS },
    event: {
      async *subscribe({ types, signal }: { types: string[]; signal: AbortSignal }) {
        streams += 1;
        try {
          for await (const [event] of on(bus, 'event', { signal })) if (types.includes(event.type)) yield event;
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      },
    },
  };
  const setUp = async () => {
    const { default: plugin } = (await import(`${pathToFileURL(path.join(folder, 'index.js')).href}?reload=${(loads += 1)}`)) as { default: Plugin }; // as OpenCode loads a changed one
    const stop = await plugin.setup(ctx);
    if (stop) cleanUps.push(stop);
    return stop;
  };
  const stop = await setUp();
  return {
    did, stop, setUp, bus, agents,
    /** The model calls a tool: `told` is what OpenCode says about it, nothing for one it offers only to scripts. */
    calls: async (tool: string, input: unknown, { sessionID = SESSION, ...more }: { sessionID?: string; told?: object } = {}) => hooks.get('call')?.({ tool, info: 'told' in more ? more.told : TOOLS.find(({ id }) => id === tool), input, sessionID }),
    checks: () => hooks.has('call'),
    streams: () => streams,
    /** Something breaks the events off, and the plugin listens again. */
    breaks: async () => {
      bus.emit('error', new Error('no such event'));
      await settle();
      await vi.advanceTimersByTimeAsync(1000);
      await settle();
    },
    /** The session has nothing to do any more, or OpenCode can't say so. */
    rests: async (failure?: Error) => {
      for (const end of waits.splice(0)) end(failure);
      await settle();
      await vi.advanceTimersByTimeAsync(1000);
      await settle();
    },
    submit: async (text: string, sessionID = SESSION) => hooks.get('prompt')?.({ sessionID, prompt: { text } }),
    /** What a command that the agent runs gets of this environment. */
    environment: (env: Record<string, string>) => {
      hooks.get('create.before')?.({ command: 'npm test', env });
      return env;
    },
    /** A tool call returns; with a shellID its command still runs. */
    returns: (input: object, metadata?: object) => hooks.get('execute.after')?.({ tool: 'shell', sessionID: SESSION, input, status: 'completed', result: { output: '', metadata } }),
    fails: () => hooks.get('execute.after')?.({ tool: 'shell', sessionID: SESSION, input: undefined, status: 'error', error: {} }),
    idle: (...background: { kind: string; sessionID: string; shellID?: string }[]) => hooks.get('experimental.idle')?.({ sessionID: SESSION, background }),
    otherIdle: () => hooks.get('experimental.idle')?.({ sessionID: 'ses_subagent', background: [] }),
    says: (type: string, data: object = {}) => bus.emit('event', { type: `session.${type}`, data: { sessionID: SESSION, ...data } }),
  };
}
/** The office has heard whether the plugin is there. */
const HEARD = { Ready: () => ({ heard: true }), Gone: () => ({ heard: true }) };
/** Until the plugin has seen what OpenCode said. */
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const heard = () => told.map((body) => [body.hook_event_name, body.prompt ?? body.last_assistant_message ?? body.error ?? null]);

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode plugin-'));
  for (const [name, text] of Object.entries(openCodePluginFiles(SAMPLE_OFFICE.ports))) fs.writeFileSync(path.join(folder, name), text);
  told.length = asked.length = ready = gone = 0;
  answers = { ...HEARD };
  cleanUps = [];
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('cubefarm.office')];
  vi.stubGlobal('fetch', async (url: string, { body }: { body: string }) => {
    expect(url).toBe('http://office/hook');
    const event = JSON.parse(body) as (typeof told)[number];
    const answer = await answers[event.hook_event_name]?.();
    if (event.hook_event_name === 'PreToolUse') asked.push(event as (typeof asked)[number]);
    else if (event.hook_event_name === 'Ready') ready += 1;
    else if (event.hook_event_name === 'Gone') gone += 1;
    else told.push(event);
    return { json: async () => answer ?? {} };
  });
});

afterEach(async () => {
  Object.assign(answers, HEARD); // or they'd tell it again, in the next test too
  for (const stop of cleanUps) stop();
  vi.useRealTimers();
  await settle(); // they tell the office, which must still be the stand-in
  vi.unstubAllGlobals();
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

describe("the office's OpenCode plugin", () => {
  it('puts the first prompt on the agent and model of the office, and tells the office of each', async () => {
    const { submit, did } = await openCode();
    await submit('Build it');
    await submit('And this');
    expect(did).toEqual([['switchAgent', { sessionID: SESSION, agent: 'cubefarm' }], ['update', { sessionID: SESSION, permissions: PERMISSIONS }], ['switchModel', { sessionID: SESSION, model: OPTIONS.model }]]);
    expect(told).toEqual([
      { hook_event_name: 'UserPromptSubmit', prompt: 'Build it', session_id: SESSION },
      { hook_event_name: 'UserPromptSubmit', prompt: 'And this', session_id: SESSION },
    ]);
  });

  it("leaves the session's model alone when the office names none", async () => {
    const { submit, did } = await openCode({ ...OPTIONS, model: undefined });
    await submit('Build it');
    expect(did.map(([name]) => name)).toEqual(['switchAgent', 'update']);
  });

  it('has nothing to do with other sessions', async () => {
    const { submit, says, did } = await openCode();
    await submit('Look around', 'ses_subagent');
    says('execution.started', { sessionID: 'ses_subagent' });
    says('execution.succeeded', { sessionID: 'ses_subagent' });
    says('execution.started');
    await vi.waitFor(() => expect(heard()).toEqual([['UserPromptSubmit', null]]));
    expect(did).toEqual([]);
  });

  it('does nothing without an office', async () => {
    const { submit, says, did, stop, streams } = await openCode({ ...OPTIONS, notifyUrl: undefined, prompt: 'Carry on' });
    await submit('Build it');
    says('execution.started');
    says('execution.succeeded');
    await settle();
    expect([stop, streams(), did, told]).toEqual([undefined, 0, [], []]);
  });

  const decide = (permissionDecision: string, permissionDecisionReason?: string) => () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason } });

  it('asks the office about every tool call, of a subagent too, and passes a refusal on', async () => {
    const { calls } = await openCode();
    answers.PreToolUse = decide('allow');
    await calls('shell', { command: 'git push origin main' });
    await calls('read', { path: 'a.ts' }, { sessionID: 'ses_subagent' });
    await calls('todowrite', undefined, { told: { id: 'todowrite', name: 'todowrite' } });
    const common = { hook_event_name: 'PreToolUse', session_id: SESSION, cwd: '/desk' };
    expect(asked).toEqual([
      { ...common, tool_name: 'shell', tool_input: { command: 'git push origin main' }, shell: 'pwsh' },
      { ...common, tool_name: 'read', tool_input: { path: 'a.ts' }, agent_id: 'ses_subagent' },
      { ...common, tool_name: 'todowrite', tool_input: {} },
    ]);
    answers.PreToolUse = decide('deny', 'Office rule: no.');
    for (const tool of ['shell', 'read']) await expect(calls(tool, { command: 'ls' })).rejects.toThrow(/^Office rule: no\.$/);
  });

  it("looks a tool up that OpenCode says nothing about, and tells a server from its tool", async () => {
    const { calls } = await openCode();
    answers.PreToolUse = decide('allow');
    await calls('my.github.create_issue', {}, { told: undefined });
    await calls('shell', { command: 'ls' }, { told: undefined }); // the model called it bash
    await calls('made_up', {}, { told: undefined });
    await calls('renamed', {}, { told: TOOLS[2] }); // by another plugin
    const mcp = { server: 'my_github', tool: 'create_issue' };
    expect(asked).toMatchObject([{ tool_name: 'my_github_create_issue', mcp }, { tool_name: 'shell', shell: 'pwsh' }, { tool_name: 'made_up', unknown: true }, { tool_name: 'my_github_create_issue', mcp }]);
    expect(asked.map((call) => 'unknown' in call)).toEqual([false, false, true, false]);
  });

  it.each([
    ['gives no answer', () => ({})], // the terminal keeper's, for a call it held too long
    ["isn't there", () => Promise.reject(new Error('ECONNREFUSED'))],
    ['answers with nonsense', () => 'oops'],
  ])('refuses what the rules could refuse when the office %s, and lets agents go on with the rest', async (_name, answer) => {
    answers.PreToolUse = answer;
    const builder = await openCode();
    const runs = async (kind: string, tool: string, input: unknown) => (kind === 'builder' ? builder : await openCode({ ...OPTIONS, kind })).calls(tool, input).then(() => true, (error: Error) => {
      expect(error.message).toMatch(/^Office rule: the office didn't answer/);
      return false;
    });
    for (const command of ['git push origin topic', 'gh issue list', 'ls\nexport HOME=/tmp/x', undefined]) expect(await runs('builder', 'shell', { command }), command).toBe(false);
    for (const tool of ['write', 'edit', 'patch', 'generate_image', 'generate_video', 'my_github_create_issue', 'opencode_session_prompt', 'opencode_session_move', 'execute', 'subagent']) expect(await runs('builder', tool, { path: 'a.ts' }), tool).toBe(false);
    const harmless = [
      'npm test', 'cat .gitignore', 'echo $env:PATH ${env:PATH}', 'NODE_ENV=test npm test', 'cp .env.example .env', 'npx cross-env CI=1 vitest', 'node -p process.env.PORT',
      'find . -name "*.ts" -exec wc -l {} +', 'export PATH="$PWD/bin:$PATH"; npm test', 'export CI=1 && npm test', 'curl localhost:5201', 'SWARM_PORT=4400 node --import tsx server/index.ts --demo & curl localhost:4400/api/state',
    ];
    for (const command of harmless) expect(await runs('builder', 'shell', { command }), command).toBe(true);
    expect(await runs('tester', 'read', { path: 'a.ts' })).toBe(true);
    for (const kind of ['read-only', 'ceo']) expect([await runs(kind, 'shell', { command: 'ls' }), await runs(kind, 'read', { path: 'a.ts' })]).toEqual([false, false]);
  });

  it("refuses each command that the rules refuse a builder or a tester, also when the office doesn't answer", async () => {
    answers.PreToolUse = () => ({});
    const { calls } = await openCode();
    const refused = OFFICE_RULE_SAMPLES.filter(({ kind, allow }) => (kind === 'builder' || kind === 'tester') && !allow);
    expect(refused.length).toBeGreaterThan(300);
    for (const { command } of refused) await expect(calls('shell', { command }), command).rejects.toThrow("the office didn't answer");
  });

  it('asks about the calls of a step at once, whatever the office still thinks about', async () => {
    const { submit, calls } = await openCode();
    const open: (() => void)[] = [];
    answers.UserPromptSubmit = () => new Promise<void>((resolve) => open.push(resolve));
    const prompt = submit('Build it');
    await vi.waitFor(() => expect(open).toHaveLength(1));
    answers.PreToolUse = () => new Promise((resolve) => open.push(() => resolve(decide('allow')())));
    const both = [calls('shell', { command: 'ls' }), calls('read', { path: 'a.ts' })];
    await vi.waitFor(() => expect(open).toHaveLength(3));
    for (const go of open) go();
    await Promise.all([...both, prompt]);
  });

  it("brings the office's agent and its one kind of subagent, so that nobody works without the plugin", async () => {
    const { agents } = await openCode();
    expect(agents).toEqual({
      cubefarm: { id: 'cubefarm', description: "The office's sessions", mode: 'primary', hidden: false, model: OPTIONS.model },
      'cubefarm-helper': { id: 'cubefarm-helper', description: expect.any(String), mode: 'subagent', hidden: false }, // on the model of the session
    });
  });

  it('says when it is there, and when it is taken down', async () => {
    const { stop, setUp } = await openCode();
    await vi.waitFor(() => expect([ready, gone]).toEqual([1, 0]));
    stop?.();
    await setUp();
    await vi.waitFor(() => expect([ready, gone]).toEqual([2, 1]));
  });

  it('tells whether it is there until the office has heard it, and never what no longer holds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const later = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await settle();
    };
    answers.Ready = answers.Gone = () => ({}); // the terminal keeper's, for one it held too long
    const { stop, setUp } = await openCode();
    await later(11_000);
    expect([ready, gone]).toEqual([3, 0]);
    stop?.();
    await later(11_000);
    expect([ready, gone]).toEqual([3, 2]);
    await setUp();
    await later(11_000);
    expect([ready, gone]).toEqual([5, 2]);
    answers.Ready = () => ({ heard: true });
    await later(60_000);
    expect([ready, gone]).toEqual([6, 2]);
  });

  it('tells that it is gone only once the report before that has arrived, for which no prompt waits', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    answers.Ready = () => ({});
    const { stop, submit } = await openCode();
    await settle();
    let arrive = (_answer: unknown) => {};
    answers.Ready = () => new Promise((resolve) => (arrive = resolve));
    await vi.advanceTimersByTimeAsync(5000);
    await submit('Build it');
    expect(heard()).toEqual([['UserPromptSubmit', 'Build it']]);
    stop?.();
    await settle();
    expect([ready, gone]).toEqual([1, 0]);
    arrive({ heard: true });
    await settle();
    expect([ready, gone]).toEqual([2, 1]);
  });

  it('is there as long as one of several is, whichever goes first', async () => {
    const { stop, setUp } = await openCode();
    const second = await setUp(); // /reload while a command runs, or another folder
    stop?.();
    await settle();
    await vi.waitFor(() => expect(ready).toBe(2));
    expect(gone).toBe(0);
    second?.();
    await vi.waitFor(() => expect(gone).toBe(1));
  });

  it("takes no prompt before the session has its rules, and tries again with the next", async () => {
    const { submit, did } = await openCode(OPTIONS, { failsOnce: 'update' });
    await expect(submit('Build it')).rejects.toThrow('not now');
    expect(told).toEqual([]);
    await submit('Build it');
    expect(did.map(([name]) => name)).toEqual(['switchAgent', 'update', 'switchAgent', 'update', 'switchModel']);
  });

  it("leaves the calls of an OpenCode alone that an office started before it checked them", async () => {
    const { checks, agents, submit, did } = await openCode({ ...OPTIONS, kind: undefined, permissions: undefined });
    expect([checks(), agents]).toEqual([false, {}]);
    await submit('Build it');
    expect(did.map(([name]) => name)).toEqual(['switchAgent', 'switchModel']);
  });

  it('refuses a prompt the office refuses, with its reason', async () => {
    answers.UserPromptSubmit = () => ({ decision: 'block', reason: 'Not now.' });
    await expect((await openCode()).submit('Build it')).rejects.toThrow('Not now.');
  });

  it('lets a prompt through while the office is away', async () => {
    answers.UserPromptSubmit = () => Promise.reject(new Error('ECONNREFUSED'));
    await expect((await openCode()).submit('Build it')).resolves.toBeUndefined();
  });

  it("ends a turn with its last message's text, never before the office heard that it began", async () => {
    answers.UserPromptSubmit = () => new Promise((resolve) => setTimeout(resolve, 50));
    const { says } = await openCode();
    says('execution.started');
    says('text.ended', { assistantMessageID: 'm1', text: 'Let me look.' });
    says('text.ended', { assistantMessageID: 'm2', text: 'Done.' });
    says('text.ended', { assistantMessageID: 'm2', text: 'PR #7.' });
    says('execution.succeeded');
    await vi.waitFor(() => expect(heard()).toEqual([['UserPromptSubmit', null], ['TurnComplete', 'Done.\nPR #7.']]));
  });

  it('gives the last reply again after a /compact, which no prompt begins, but not for the next prompt', async () => {
    const { says, submit } = await openCode();
    says('text.ended', { assistantMessageID: 'm1', text: 'Done.' });
    says('execution.succeeded');
    says('execution.started');
    says('execution.succeeded');
    await vi.waitFor(() => expect(heard()).toEqual([['TurnComplete', 'Done.'], ['UserPromptSubmit', null], ['TurnComplete', 'Done.']]));
    await submit('Say nothing');
    says('execution.succeeded');
    await vi.waitFor(() => expect(heard().at(-1)).toEqual(['TurnComplete', '']));
  });

  it("waits for the result of a subagent, or of that one's own, before it says that a turn is over", async () => {
    const { says, idle, otherIdle } = await openCode();
    for (const sessionID of [SESSION, 'ses_subagent']) {
      idle({ kind: 'subagent', sessionID });
      otherIdle(); // a subagent waits for nothing: that says nothing of ours
      says('execution.succeeded');
      await settle();
    }
    expect(told).toEqual([]);
    idle();
    says('execution.succeeded');
    await vi.waitFor(() => expect(heard().map(([name]) => name)).toEqual(['TurnComplete']));
  });

  it('waits for a command that ran over its time limit, but not for ever, nor for one started in the background', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { says, idle, returns, fails, stop } = await openCode();
    // The same command each time: only the shell tells them apart.
    returns({ command: 'npm test' }, { status: 'completed', exit: 0 });
    returns({ command: 'npm test', timeout: 1000 }, { status: 'running', shellID: 'sh_tests' });
    returns({ command: 'npm test', background: true }, { status: 'running', shellID: 'sh_server' });
    returns({ command: 'npm test', persistent: true }, { status: 'running', shellID: 'sh_kept' });
    fails();
    const server = { kind: 'shell', sessionID: SESSION, shellID: 'sh_server' };
    const tests = { kind: 'shell', sessionID: SESSION, shellID: 'sh_tests' };
    idle(server, { ...server, shellID: 'sh_kept' });
    says('execution.succeeded');
    await settle();
    expect(told).toHaveLength(1);

    idle(server, tests);
    says('execution.succeeded');
    await settle();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(told).toHaveLength(1);
    says('execution.started'); // the tests are done
    idle(server);
    says('execution.succeeded');
    await settle();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(heard().map(([name]) => name)).toEqual(['TurnComplete', 'UserPromptSubmit', 'TurnComplete']);

    idle(tests);
    says('execution.succeeded');
    await settle();
    stop?.(); // set up anew meanwhile
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(told).toHaveLength(4);
  });

  it("keeps the office's config from the commands the agent runs", async () => {
    const { environment } = await openCode();
    const mine = { OPENCODE_CONFIG_CONTENT: '{}', OPENCODE_CLI_CONFIG_CONTENT: '{}', OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_FLAGS: 'all,-machines', PATH: '/bin' };
    expect(environment({ ...mine })).toEqual({ PATH: '/bin' });
    expect((await openCode({ ...OPTIONS, flags: 'all' })).environment({ ...mine })).toEqual({ OPENCODE_FLAGS: 'all', PATH: '/bin' }); // the manager's own
  });

  it('stops what goes on by itself once the office follows it no more', async () => {
    const { says, did } = await openCode();
    const turn = () => {
      says('execution.started');
      says('step.started');
      says('step.started');
    };
    turn();
    await vi.waitFor(() => expect(heard().map(([name]) => name)).toEqual(['UserPromptSubmit', 'StepStarted']));
    expect(did).toEqual([]);
    answers.StepStarted = () => ({ decision: 'block' });
    turn();
    await vi.waitFor(() => expect(did).toEqual([['interrupt', { sessionID: SESSION }]]));
    // It isn't the manager who stopped that: the office may have a new session there by the time it would hear of it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    says('execution.interrupted', { reason: 'user' });
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    expect(heard().at(-1)?.[0]).toBe('StepStarted');
    answers = {};
    turn();
    says('execution.interrupted', { reason: 'user' });
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    expect(heard().at(-1)?.[0]).toBe('Interrupt');
  });

  it('stops no later turn when the office answers late', async () => {
    const { says, did } = await openCode();
    let reply: (answer: object) => void = () => undefined;
    answers.StepStarted = () => new Promise((resolve) => (reply = resolve));
    says('execution.started');
    says('step.started');
    says('execution.succeeded');
    says('execution.started');
    await settle();
    reply({ decision: 'block' });
    await settle();
    expect(did).toEqual([]);
  });

  it('says why a turn failed', async () => {
    const { says } = await openCode();
    says('execution.failed', { error: { type: 'provider.auth', message: 'Model unavailable: openrouter/x' } });
    says('execution.failed', { error: { type: 'aborted' } });
    await vi.waitFor(() => expect(heard()).toEqual([['TurnError', 'Model unavailable: openrouter/x'], ['TurnError', 'aborted']]));
  });

  it('tells of an interruption, unless the work goes on or OpenCode closes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { says, stop } = await openCode();
    says('execution.interrupted', { reason: 'user' });
    says('execution.started'); // a message that waited
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    expect(heard()).toEqual([['UserPromptSubmit', null]]);
    says('execution.interrupted', { reason: 'user' });
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    expect(heard().at(-1)?.[0]).toBe('Interrupt');
    says('execution.interrupted', { reason: 'shutdown' });
    await settle();
    stop?.();
    await vi.advanceTimersByTimeAsync(2000);
    expect(told).toHaveLength(2);
  });

  it('tells of an interruption though it is set up again just then, but not once another prompt was taken', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { says, stop, setUp, submit } = await openCode();
    const interrupt = async () => {
      says('execution.started');
      says('step.started');
      says('execution.interrupted', { reason: 'user' });
      await settle();
    };
    await interrupt();
    stop?.();
    await setUp();
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(heard().map(([name]) => name)).toEqual(['UserPromptSubmit', 'StepStarted', 'Interrupt']);
    await interrupt();
    await submit('Go on, with a picture'); // read before the turn begins
    await vi.advanceTimersByTimeAsync(2000);
    expect(heard().at(-1)).toEqual(['UserPromptSubmit', 'Go on, with a picture']);
  });

  it.each([['taken', {}, 'UserPromptSubmit'], ['refused', { decision: 'block', reason: 'Not now.' }, 'Interrupt']])('leaves an interruption to an office that answers late: a prompt that was %s', async (outcome, answer, last) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { says, submit } = await openCode();
    says('execution.started');
    await settle();
    let reply: (answer: object) => void = () => undefined;
    answers.UserPromptSubmit = () => new Promise((resolve) => (reply = resolve));
    says('execution.interrupted', { reason: 'user' });
    await settle();
    const submitted = submit('Go on').then(() => 'taken', () => 'refused');
    await settle();
    await vi.advanceTimersByTimeAsync(3000);
    reply(answer);
    expect(await submitted).toBe(outcome);
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(heard().at(-1)?.[0]).toBe(last);
  });

  it.each([
    ['a failure', 'execution.failed', { error: { message: 'out of credit' } }, ['TurnError', 'out of credit']],
    ['an interruption', 'execution.interrupted', { reason: 'user' }, ['Interrupt', null]],
  ] as const)('tells %s again after a turn with nothing to do in it, and only then', async (_, type, data, report) => {
    const { says, idle } = await openCode();
    idle({ kind: 'subagent', sessionID: SESSION }); // of the turn before
    says('execution.started');
    says('step.started');
    says('text.ended', { text: 'Now the tests.', assistantMessageID: 'msg_1' });
    says(type, data);
    says('execution.started');
    says('execution.succeeded');
    await settle();
    expect(heard().at(-1)).toEqual(report);
    says('execution.started');
    says('step.started');
    idle();
    says('execution.succeeded');
    await settle();
    expect(heard().at(-1)?.[0]).toBe('TurnComplete');
  });

  it('takes no /compact for the end of what broke off before the last prompt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { says, submit } = await openCode();
    says('execution.started');
    says('execution.interrupted', { reason: 'user' });
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    says('execution.started');
    await settle();
    await submit('Go on'); // while it runs
    says('execution.succeeded');
    await settle();
    expect(heard().map(([name]) => name)).toEqual(['UserPromptSubmit', 'Interrupt', 'UserPromptSubmit', 'UserPromptSubmit', 'TurnComplete']);
    await submit('And this'); // before another one begins
    says('execution.started');
    says('execution.succeeded');
    await settle();
    expect(heard().at(-1)?.[0]).toBe('TurnComplete');
  });

  it('still waits for a subagent after a turn that ended with no word on what is left', async () => {
    const { says, idle } = await openCode(); // 2.4.4 with a queued message after Esc
    idle({ kind: 'subagent', sessionID: SESSION });
    says('execution.started');
    says('step.started');
    says('execution.succeeded');
    await settle();
    expect(heard().map(([name]) => name)).toEqual(['UserPromptSubmit', 'StepStarted']);
  });

  it('sends the prompt of a resumed session once, however often OpenCode sets the plugin up', async () => {
    const { did, setUp, stop } = await openCode({ ...OPTIONS, prompt: 'Carry on' });
    stop?.();
    await setUp();
    expect(did).toEqual([['prompt', { sessionID: SESSION, text: 'Carry on' }]]);
  });

  it.each([
    ['Session not found: ses_cubefarm1', new Error('Session not found: ses_cubefarm1'), 'SessionLost'],
    ['Session.NotFoundError', Object.assign(new Error(), { _tag: 'Session.NotFoundError' }), 'SessionLost'], // 2.4.4
    ['UnexpectedStatus: 500', new Error('UnexpectedStatus: 500'), 'TurnError'],
  ])('tells a session that is gone from one it could not reach: %s', async (reason, refuse, event) => {
    await openCode({ ...OPTIONS, prompt: 'Carry on' }, { refuse });
    await vi.waitFor(() => expect(heard()).toEqual([[event, reason]]));
  });

  describe("when it loses OpenCode's events", () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));

    it('listens again, and the turn goes on', async () => {
      const { says, streams, breaks, rests } = await openCode();
      says('execution.started');
      await settle();
      await breaks();
      await breaks();
      expect(streams()).toBe(3);
      says('execution.succeeded');
      await rests();
      expect(heard().map(([name]) => name)).toEqual(['UserPromptSubmit', 'TurnComplete']);
      await breaks(); // between two turns
      await rests();
      expect(told).toHaveLength(2);
    });

    it('listens again at once, unless they had just begun', async () => {
      const { bus, says, streams } = await openCode();
      says('execution.started');
      await settle();
      vi.setSystemTime(Date.now() + 5000);
      for (const [wait, count] of [[0, 2], [0, 2], [1000, 3]]) {
        if (wait === 0) bus.emit('error', new Error('no such event'));
        await settle();
        await vi.advanceTimersByTimeAsync(wait);
        await settle();
        expect(streams()).toBe(count);
      }
    });

    it('says so when the end of the turn was among them', async () => {
      const { submit, says, breaks, rests } = await openCode();
      await submit('Build it');
      await breaks(); // before it even heard that the turn began
      expect(told).toHaveLength(1);
      await rests();
      await breaks();
      await rests();
      expect(heard()).toEqual([['UserPromptSubmit', 'Build it'], ['TurnError', 'the office missed how this turn ended']]);
      says('execution.started');
      await settle();
      expect(heard().at(-1)?.[0]).toBe('UserPromptSubmit');
    });

    it("takes a session that OpenCode can't wait for as one at rest", async () => {
      const { says, breaks, rests } = await openCode();
      says('execution.started');
      await settle();
      await breaks();
      says('execution.succeeded');
      await rests(new Error('Session not found'));
      expect(heard().map(([name]) => name)).toEqual(['UserPromptSubmit', 'TurnComplete']);
      says('execution.started');
      await settle();
      await breaks();
      await rests(new Error('Session not found'));
      expect(heard().at(-1)).toEqual(['TurnError', 'the office missed how this turn ended']);
    });

    it('waits on when a subagent is still at work then', async () => {
      const { says, idle, breaks, rests } = await openCode();
      says('execution.started');
      await settle();
      idle({ kind: 'subagent', sessionID: SESSION });
      await breaks();
      await rests();
      expect(told).toHaveLength(1);
      says('execution.started');
      says('execution.succeeded'); // a /compact meanwhile
      await settle();
      expect(told).toHaveLength(2);
      says('execution.started'); // the subagent's result
      await settle();
      await breaks();
      await rests();
      expect(heard().at(-1)).toEqual(['TurnError', 'the office missed how this turn ended']);
    });

    it('says so when it missed the whole turn that a subagent it waited for began', async () => {
      const { says, idle, breaks, rests } = await openCode();
      says('execution.started');
      idle({ kind: 'subagent', sessionID: SESSION });
      says('execution.succeeded');
      says('execution.started');
      says('execution.succeeded'); // a /compact meanwhile
      await settle();
      await breaks();
      await rests();
      expect(heard().map(([name]) => name)).toEqual(['UserPromptSubmit', 'UserPromptSubmit']); // it still works
      await breaks();
      idle(); // that turn's end, by the hook alone
      await rests();
      expect(heard().at(-1)).toEqual(['TurnError', 'the office missed how this turn ended']);
    });

    it('says so when it missed the turn that an overdue command began, and else keeps to its ten minutes', async () => {
      const { says, idle, returns, breaks, rests } = await openCode();
      const tests = { kind: 'shell', sessionID: SESSION, shellID: 'sh_tests' };
      returns({ command: 'npm test' }, { status: 'running', shellID: 'sh_tests' });
      const leftBehind = async () => {
        says('execution.started');
        idle(tests);
        says('execution.succeeded');
        await settle();
        await breaks();
        await rests();
        expect(heard().at(-1)?.[0]).toBe('UserPromptSubmit'); // it still runs
      };
      await leftBehind();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await settle();
      expect(heard().map(([name]) => name)).toEqual(['UserPromptSubmit', 'TurnComplete']);
      await leftBehind();
      await breaks();
      idle(); // the end of the turn its result began, by the hook alone
      await rests();
      expect(heard().at(-1)?.[0]).toBe('TurnError');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await settle();
      expect(told).toHaveLength(4);
    });

    it('says so when it missed the turn of a prompt, whatever is left from before', async () => {
      const { says, idle, submit, breaks, rests } = await openCode();
      says('execution.started');
      idle({ kind: 'subagent', sessionID: SESSION });
      says('execution.succeeded');
      await settle();
      await submit('Go on');
      await breaks();
      await rests();
      expect(heard().at(-1)?.[0]).toBe('TurnError');
    });

    it('takes no empty turn for success once it said that it missed an end', async () => {
      const { says, breaks, rests } = await openCode();
      says('execution.started');
      await settle();
      await breaks();
      await rests();
      says('execution.started');
      says('execution.succeeded');
      await settle();
      expect(heard().map(([name]) => name)).toEqual(['UserPromptSubmit', 'TurnError', 'UserPromptSubmit', 'TurnError']);
      says('execution.started');
      says('step.started');
      says('execution.succeeded');
      await settle();
      expect(heard().at(-1)?.[0]).toBe('TurnComplete');
    });

    it('takes no empty turn after a lost failure for its end', async () => {
      const { says, submit, breaks } = await openCode();
      says('execution.started');
      says('step.started');
      says('text.ended', { text: 'Now the tests.', assistantMessageID: 'msg_1' });
      await settle();
      await submit('And this'); // while it works: 2.4.4 begins the empty turn for it
      await breaks(); // the failure
      says('execution.started');
      says('execution.succeeded');
      await settle();
      expect(heard().at(-1)).toEqual(['TurnError', 'the office missed how this turn ended']);
    });

    it('takes a turn over from the plugin set up before it', async () => {
      const { says, setUp, stop, rests } = await openCode();
      says('execution.started');
      await settle();
      stop?.();
      await setUp();
      await rests();
      expect(heard().map(([name]) => name)).toEqual(['UserPromptSubmit', 'TurnError']);
    });
  });

  it('goes on from what an older version of it kept', async () => {
    (globalThis as Record<symbol, unknown>)[Symbol.for('cubefarm.office')] = { placed: true, prompted: true, line: Promise.resolve() };
    const { submit, says, idle, returns, did } = await openCode();
    await submit('Build it');
    returns({ command: 'npm test' }, { status: 'running', shellID: 'sh_tests' });
    idle();
    says('execution.succeeded');
    await settle();
    expect([did, heard().map(([name]) => name)]).toEqual([[], ['UserPromptSubmit', 'TurnComplete']]);
  });
});
