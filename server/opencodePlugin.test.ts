import { EventEmitter, on } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OPENCODE_PLUGIN_FILES } from './clis.ts';

// The office's OpenCode plugin as OpenCode loads it, on a stand-in for its plugin API.

type Handler = (event: Record<string, unknown>) => unknown;
interface Plugin {
  id: string;
  setup(ctx: unknown): Promise<(() => void) | undefined>;
}

const SESSION = 'ses_cubefarm1';
const OPTIONS = { sessionID: SESSION, notifyUrl: 'http://office/hook', agent: 'cubefarm', model: { providerID: 'openrouter', id: 'z-ai/glm-5' } };
const told: { hook_event_name: string; prompt?: string; last_assistant_message?: string; error?: string; session_id?: string }[] = [];
/** What the office answers, by the event it is told. */
let answers: Record<string, () => unknown>;
let folder: string;
let cleanUps: (() => void)[];
let loads = 0;

/** An OpenCode with the plugin set up in it. */
async function openCode(options: object = OPTIONS, { refuse }: { refuse?: object } = {}) {
  const bus = new EventEmitter();
  const hooks = new Map<string, Handler>();
  const did: [string, unknown][] = [];
  let streams = 0;
  const waits: ((failure?: Error) => void)[] = [];
  const record = (name: string) => async (input: unknown) => {
    did.push([name, input]);
    if (name === 'prompt' && refuse) throw refuse;
  };
  const ctx = {
    options,
    session: { hook: async (name: string, handler: Handler) => void hooks.set(name, handler), switchAgent: record('switchAgent'), switchModel: record('switchModel'), wait: () => new Promise<void>((resolve, reject) => waits.push((failure) => (failure ? reject(failure) : resolve()))), prompt: record('prompt'), interrupt: record('interrupt') },
    shell: { hook: async (name: string, handler: Handler) => void hooks.set(name, handler) },
    tool: { hook: async (name: string, handler: Handler) => void hooks.set(name, handler) },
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
    did, stop, setUp, bus,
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
/** Until the plugin has seen what OpenCode said. */
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const heard = () => told.map((body) => [body.hook_event_name, body.prompt ?? body.last_assistant_message ?? body.error ?? null]);

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode plugin-'));
  for (const [name, text] of Object.entries(OPENCODE_PLUGIN_FILES)) fs.writeFileSync(path.join(folder, name), text);
  told.length = 0;
  answers = {};
  cleanUps = [];
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('cubefarm.office')];
  vi.stubGlobal('fetch', async (url: string, { body }: { body: string }) => {
    expect(url).toBe('http://office/hook');
    const event = JSON.parse(body) as (typeof told)[number];
    const answer = await answers[event.hook_event_name]?.();
    told.push(event);
    return { json: async () => answer ?? {} };
  });
});

afterEach(() => {
  for (const stop of cleanUps) stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

describe("the office's OpenCode plugin", () => {
  it('puts the first prompt on the agent and model of the office, and tells the office of each', async () => {
    const { submit, did } = await openCode();
    await submit('Build it');
    await submit('And this');
    expect(did).toEqual([['switchAgent', { sessionID: SESSION, agent: 'cubefarm' }], ['switchModel', { sessionID: SESSION, model: OPTIONS.model }]]);
    expect(told).toEqual([
      { hook_event_name: 'UserPromptSubmit', prompt: 'Build it', session_id: SESSION },
      { hook_event_name: 'UserPromptSubmit', prompt: 'And this', session_id: SESSION },
    ]);
  });

  it("leaves the session's model alone when the office names none", async () => {
    const { submit, did } = await openCode({ ...OPTIONS, model: undefined });
    await submit('Build it');
    expect(did.map(([name]) => name)).toEqual(['switchAgent']);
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
    expect(environment({ OPENCODE_CONFIG_CONTENT: '{}', OPENCODE_CLI_CONFIG_CONTENT: '{}', PATH: '/bin' })).toEqual({ PATH: '/bin' });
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
