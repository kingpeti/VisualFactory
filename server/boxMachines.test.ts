import { readdirSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxMachines, UnsavedBox, type BoxMachinesDeps, type OwnClis } from './boxMachines.ts';
import { tmuxList, tmuxSocket } from './boxScripts.ts';
import { boxLabels } from './cloud.ts';
import { HOME_DIR } from '#core/config.ts';
import type { BoxApi, BoxInfo } from './box.ts';
import type { CloudMachineState } from '../shared/types.ts';

interface Call {
  op: string;
  id?: string;
  script?: string;
  env?: Record<string, string>;
}

/** A fake Upstash account that records what the office asks of it. `answer` decides each command's output. */
function fakeAccount(boxes: BoxInfo[] = [], answer: (script: string) => { code: number; output: string } = () => ({ code: 0, output: '' })) {
  const calls: Call[] = [];
  const files = new Map<string, string>();
  let seq = 0;
  const api: BoxApi = {
    list: async () => boxes.map((b) => ({ ...b })),
    create: async (o) => {
      calls.push({ op: 'create' });
      const b: BoxInfo = { id: `box-${++seq}`, name: o.name, labels: o.labels, status: 'running' };
      boxes.push(b);
      return { ...b };
    },
    get: async (id) => {
      const b = boxes.find((x) => x.id === id);
      return b ? { ...b } : null;
    },
    resume: async (id) => {
      calls.push({ op: 'resume', id });
      boxes.find((x) => x.id === id)!.status = 'running';
    },
    pause: async (id) => {
      calls.push({ op: 'pause', id });
      boxes.find((x) => x.id === id)!.status = 'paused';
    },
    remove: async (id) => {
      calls.push({ op: 'remove', id });
      boxes.splice(
        boxes.findIndex((x) => x.id === id),
        1,
      );
    },
    run: async (id, script, o) => {
      calls.push({ op: 'run', id, script, env: o?.env });
      if (script.includes('CUBEFARM_SETUP_OK')) return { code: 0, output: 'CUBEFARM_SETUP_OK' };
      return answer(script);
    },
    read: async (_id, file) => files.get(file) ?? null,
    write: async (_id, file, content) => {
      files.set(file, content);
    },
    files: async () => [],
    session: async () => {
      throw new Error('no terminals here');
    },
    browser: async () => true,
  };
  return { api, calls, files, boxes };
}

/** Nothing that runs in the Box is the agent's. */
const nobody = () => ({ tokens: [] });

function machines(api: BoxApi | null | (() => BoxApi), states: [string, CloudMachineState][] = [], deps: Partial<BoxMachinesDeps> = {}) {
  const m: BoxMachines = new BoxMachines({
    api: typeof api === 'function' ? api : () => api,
    office: () => 'k3f9qa',
    size: () => 'small',
    versions: { claude: '2.1.283', playwrightMcp: '0.0.83', codex: '0.163.0' },
    git: async () => ({ name: 'Ada', email: 'ada@example.com' }),
    githubEnv: async () => ({ GH_TOKEN: 'gho_token' }),
    state: (machine) => states.push([machine, m.stateOf(machine)]),
    resettable: () => true,
    made: () => undefined,
    secrets: () => ['gho_token'],
    log: () => undefined,
    ...deps,
  });
  return m;
}

describe('BoxMachines', () => {
  afterEach(async () => {
    await fs.rm(path.join(HOME_DIR, 'leftovers', 'acme__web'), { recursive: true, force: true, maxRetries: 10 });
  });

  it('creates and sets up a Box the first time, then reuses it', async () => {
    const { api, calls, files } = fakeAccount();
    const states: [string, CloudMachineState][] = [];
    const m = machines(api, states);
    const id = await m.ensure('a1b2c3d4');
    expect(states.map(([, s]) => s)).toEqual(['creating', 'setting-up', 'ready']);
    expect(id).toBe('box-1');
    expect(calls.filter((c) => c.op === 'create')).toHaveLength(1);
    expect([...files.keys()]).toEqual(expect.arrayContaining(['/workspace/home/.cubefarm/bin/hook.cjs', '/workspace/home/.cubefarm/bin/launch.cjs', '/workspace/home/.cubefarm/tmux.conf']));
    expect(await m.ensure('a1b2c3d4')).toBe('box-1');
    expect(calls.filter((c) => c.op === 'create')).toHaveLength(1);
    expect(m.stateOf('a1b2c3d4')).toBe('ready');
  });

  it("finds a machine's Box on the account after a restart, and wakes it when paused", async () => {
    const { api, calls } = fakeAccount([{ id: 'old', name: 'cubefarm-k3f9qa-a1b2c3d4', labels: boxLabels('k3f9qa', 'a1b2c3d4'), status: 'paused' }]);
    const m = machines(api);
    expect(await m.ensure('a1b2c3d4')).toBe('old');
    expect(calls.map((c) => c.op)).toContain('resume');
    expect(calls.some((c) => c.op === 'create')).toBe(false);
  });

  it("prepares the desk with GitHub's token in that command's environment only", async () => {
    const { api, calls } = fakeAccount();
    const m = machines(api);
    expect(await m.prepareDesk('a1b2c3d4', 'acme/web', { defaultBranch: 'main' }, 'swarm/issue-1-ada')).toBe('/workspace/home/work/acme__web');
    const prep = calls.find((c) => c.script?.includes('git worktree add'))!;
    expect(prep.env).toEqual({ GH_TOKEN: 'gho_token' });
    const setup = calls.find((c) => c.script?.includes('CUBEFARM_SETUP_OK'))!;
    expect(setup.env).toBeUndefined();
  });

  it('reads the commit on the desk, or says why it can\'t', async () => {
    const { api, calls } = fakeAccount([], (script) => (script.includes('rev-parse HEAD') ? { code: 0, output: '4b825dc\n' } : { code: 0, output: '' }));
    expect(await machines(api).head('a1b2c3d4', 'acme/web')).toBe('4b825dc');
    expect(calls.at(-1)).toMatchObject({ script: "git -C '/workspace/home/work/acme__web' rev-parse HEAD", env: undefined });
    const broken = fakeAccount([], (script) => (script.includes('rev-parse HEAD') ? { code: 128, output: 'fatal: not a git repository' } : { code: 0, output: '' }));
    await expect(machines(broken.api).head('a1b2c3d4', 'acme/web')).rejects.toThrow("Couldn't read the commit");
  });

  it("says why a desk couldn't be set up, with secrets scrubbed", async () => {
    const { api } = fakeAccount([], (s) => (s.includes('git worktree add') ? { code: 128, output: 'fatal: could not read from https://x:gho_token@github.com' } : { code: 0, output: '' }));
    await expect(machines(api).prepareDesk('a1b2c3d4', 'acme/web', { defaultBranch: 'main' }, 'b')).rejects.toThrow(/Couldn't set up the desk.*x:•••@github/);
  });

  it('starts no install for a task that was let go while it looked, and says nothing', async () => {
    const stop = new AbortController();
    const { api, calls } = fakeAccount([], (script) => {
      if (script.includes('DEPS_')) stop.abort();
      return { code: 0, output: 'DEPS_STALE' };
    });
    const log = vi.fn();
    expect(await machines(api).installDeps('a1b2c3d4', 'acme/web', { log, installing: () => undefined, signal: stop.signal })).toBe('failed');
    expect(calls.some(({ script }) => script?.includes('npm ci'))).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  it('installs dependencies only when the lockfile changed, with no credentials', async () => {
    let installs = 0;
    const { api, calls } = fakeAccount([], (s) => {
      if (!s.includes('DEPS_')) return { code: 0, output: '' };
      if (!s.includes('npm ci')) return { code: 0, output: installs ? 'DEPS_SKIPPED' : 'DEPS_STALE' };
      installs++;
      return { code: 0, output: 'DEPS_INSTALLED' };
    });
    const m = machines(api);
    const log: string[] = [];
    const cb = { log: (l: string[]) => log.push(...l), installing: () => log.push('(installing)') };
    expect(await m.installDeps('a1b2c3d4', 'acme/web', cb)).toBe('installed');
    expect(await m.installDeps('a1b2c3d4', 'acme/web', cb)).toBe('skipped');
    expect(log).toContain('(installing)');
    expect(calls.filter((c) => c.script?.includes('DEPS_')).every((c) => !c.env)).toBe(true);
  });

  it("leaves a paused Box asleep for housekeeping", async () => {
    const { api, calls } = fakeAccount([{ id: 'p', name: 'cubefarm-k3f9qa-a1b2c3d4', labels: boxLabels('k3f9qa', 'a1b2c3d4'), status: 'paused' }]);
    const m = machines(api);
    await m.release('a1b2c3d4', 'acme/web', 4100);
    expect(await m.sweep('a1b2c3d4', 'acme/web', [])).toBe(0);
    expect(await m.trimDesk()).toBeNull();
    expect(calls.filter((c) => c.op === 'run' || c.op === 'resume')).toEqual([]);
  });

  it('deletes finished branches only in a Box whose work is saved', async () => {
    const { api, calls } = fakeAccount([{ id: 'x', name: 'cubefarm-k3f9qa-a1b2c3d4', labels: boxLabels('k3f9qa', 'a1b2c3d4'), status: 'running' }], () => ({ code: 0, output: 'SWEPT swarm/issue-1-ada\n' }));
    let saved: string | null = null;
    const m = machines(api, [], { resettable: (_machine, boxId) => boxId === saved });
    expect(await m.sweep('a1b2c3d4', 'acme/web', [])).toBe(0);
    expect(calls).toEqual([]);
    saved = 'x';
    expect(await m.sweep('a1b2c3d4', 'acme/web', [])).toBe(1);
  });

  it("lists this office's machines only", async () => {
    const { api } = fakeAccount([
      { id: '1', name: 'a', labels: boxLabels('k3f9qa', 'a1b2c3d4'), status: 'running' },
      { id: '2', name: 'b', labels: boxLabels('zzzzzz', 'e5f6a7b8'), status: 'running' },
      { id: '3', name: 'c', labels: boxLabels('k3f9qa', 'c9d0e1f2'), status: 'deleted' },
    ]);
    expect(await machines(api).list()).toEqual(['a1b2c3d4']);
  });

  it("saves unpushed work from every worktree before deleting the Box", async () => {
    const { api, calls, files, boxes } = fakeAccount([{ id: 'x', name: 'cubefarm-k3f9qa-a1b2c3d4', labels: boxLabels('k3f9qa', 'a1b2c3d4'), status: 'running' }], (s) => {
      if (s.includes("ls -1 '/workspace/home/work'")) return { code: 0, output: 'acme/web\nnot a repo\n' };
      if (s.includes('format-patch')) {
        files.set('/workspace/home/.cubefarm/leftovers.patch', Buffer.from('From abc\n+work\n').toString('base64'));
        return { code: 0, output: 'SAVED' };
      }
      return { code: 0, output: '' };
    });
    const r = await machines(api).remove('a1b2c3d4');
    expect(r.removed).toBe(true);
    expect(r.patches).toHaveLength(1);
    expect(r.patches[0]).toMatch(/acme__web[\\/]machine-a1b2c3d4-\d{8}\.patch$/);
    expect(calls.at(-1)).toEqual({ op: 'remove', id: 'x' });
    expect(boxes).toEqual([]);
  });

  it("keeps the Box when its work couldn't be saved", async () => {
    const { api, boxes } = fakeAccount([{ id: 'x', name: 'n', labels: boxLabels('k3f9qa', 'a1b2c3d4'), status: 'running' }], (s) => {
      if (s.includes("ls -1 '/workspace/home/work'")) throw new Error('Upstash is down');
      return { code: 0, output: '' };
    });
    expect(await machines(api).remove('a1b2c3d4')).toEqual({ removed: false, patches: [], problem: 'Upstash is down' });
    expect(boxes).toHaveLength(1);
  });
});

describe('BoxMachines leftovers', () => {
  const box = { id: 'x', name: 'cubefarm-k3f9qa-a1b2c3d4', labels: boxLabels('k3f9qa', 'a1b2c3d4'), status: 'running' as const };
  const folder = path.join(HOME_DIR, 'leftovers', 'acme__leftovers');
  const pruned = path.join(HOME_DIR, 'leftovers', 'acme__pruned');

  /** Makes the script with this text in it end like that. */
  function answerTo(api: BoxApi, text: string, answer: { code: number; output: string }) {
    const { run } = api;
    api.run = (id, script, o) => (script.includes(text) ? Promise.resolve(answer) : run(id, script, o));
  }

  /** A Box with one repo whose leftovers are `work`. */
  function boxWith(work: string) {
    const account = fakeAccount([{ ...box }], (script) => {
      if (script.includes("ls -1 '/workspace/home/work'")) return { code: 0, output: 'acme/leftovers\n' };
      if (script.includes('format-patch')) {
        account.files.set('/workspace/home/.cubefarm/leftovers.patch', Buffer.from(work).toString('base64'));
        return { code: 0, output: 'SAVED' };
      }
      return { code: 0, output: '' };
    });
    return account;
  }

  /**
   * A Box with work in acme/pruned, then acme/leftovers, then `extra`. The acme/leftovers save drops acme/pruned's
   * patch, as its prune would past the size cap; acme/broken fails.
   */
  function prunedBox(...extra: string[]) {
    const account = fakeAccount([{ ...box }], (script) => {
      if (script.includes("ls -1 '/workspace/home/work'")) return { code: 0, output: ['acme/pruned', 'acme/leftovers', ...extra].join('\n') };
      if (!script.includes('format-patch')) return { code: 0, output: '' };
      if (script.includes('acme__broken')) throw new Error('Upstash is down');
      if (script.includes('acme__leftovers')) for (const name of readdirSync(pruned)) rmSync(path.join(pruned, name), { recursive: true, force: true });
      account.files.set('/workspace/home/.cubefarm/leftovers.patch', Buffer.from('From abc\n+work\n').toString('base64'));
      return { code: 0, output: 'SAVED' };
    });
    return account;
  }

  afterEach(async () => {
    vi.useRealTimers();
    for (const saved of [folder, pruned]) await fs.rm(saved, { recursive: true, force: true, maxRetries: 10 });
  });

  it('reports only the patches still saved when a later save of the same removal pruned an earlier one', async () => {
    const result = await machines(prunedBox().api).remove('a1b2c3d4');
    expect(result.removed).toBe(true);
    expect(result.patches.map((file) => path.dirname(file))).toEqual([folder]);
  });

  it("reports only the patches still saved when a later repo's save fails and the Box is kept", async () => {
    const account = prunedBox('acme/broken');
    const result = await machines(account.api).remove('a1b2c3d4');
    expect(result.removed).toBe(false);
    expect(result.patches.map((file) => path.dirname(file))).toEqual([folder]);
    expect(account.boxes).toHaveLength(1);
  });

  // Upstash pauses a Box nobody used for some hours, with what a stopped agent left in it.
  it.each(['running', 'paused'])('saves the work of a %s Box, which stays', async (status) => {
    const account = prunedBox();
    account.boxes[0].status = status as (typeof account.boxes)[number]['status'];
    const { run } = account.api;
    const during = new Set<string>();
    account.api.run = (...args) => {
      during.add(account.boxes[0].status);
      return run(...args);
    };
    const { patches, leftOut, problem } = await machines(account.api).saveWork('a1b2c3d4');
    expect(patches.map((file) => path.dirname(file))).toEqual([folder]);
    expect(leftOut).toEqual(['acme/pruned: its patch (the leftovers folder is full)']);
    expect(problem).toBeNull();
    expect(during).not.toContain('paused'); // nothing runs in a Box that sleeps
    expect(account.boxes).toHaveLength(1);
  });

  it('says what it saved and why the rest is not, when the work of a Box that stays cannot all be saved', async () => {
    const { patches, problem } = await machines(prunedBox('acme/broken').api).saveWork('a1b2c3d4');
    expect(patches.map((file) => path.dirname(file))).toEqual([folder]);
    expect(problem).toBe('Upstash is down');
    const { api } = prunedBox();
    await expect(machines({ ...api, get: () => Promise.reject(new Error('no answer')) }).saveWork('a1b2c3d4')).rejects.toThrow('no answer');
    // Without the key nobody can tell, which isn't the same as a machine that was never made.
    await expect(machines(null).saveWork('a1b2c3d4')).rejects.toThrow('Upstash Box API key');
    await expect(machines(null).sweepStrays('a1b2c3d4', nobody)).rejects.toThrow('Upstash Box API key');
    expect(await machines(api).saveWork('ffffffff')).toEqual({ patches: [], leftOut: [], problem: null, box: null });
    expect(await machines(null).remove('a1b2c3d4')).toEqual({ removed: false, patches: [], problem: expect.stringContaining('Upstash Box API key') });
  });

  // A dropped connection is no error of the call: the command ends with -1 and whatever it said until then.
  it.each<[string, (account: ReturnType<typeof boxWith>) => void, string]>([
    ['the list of desks is cut off', ({ api }) => answerTo(api, "ls -1 '/workspace/home/work'", { code: -1, output: '' }), 'could not list its desks'],
    ['the save is cut off', ({ api }) => answerTo(api, 'format-patch', { code: -1, output: '' }), 'could not look for unpushed work in acme/leftovers'],
    ['the connection drops as the save ends', ({ api }) => answerTo(api, 'format-patch', { code: -1, output: 'NONE\n' }), 'could not look for unpushed work in acme/leftovers'],
    ['a step of the save fails', ({ api }) => answerTo(api, 'format-patch', { code: 128, output: 'fatal: bad object HEAD' }), 'could not look for unpushed work in acme/leftovers'],
    ['the saved patch cannot be read', ({ api }) => void (api.read = async () => null), 'could not read the unpushed work of acme/leftovers'],
  ])('keeps the Box and says so when %s', async (_what, breakIt, problem) => {
    const account = boxWith('From abc\n+work\n');
    breakIt(account);
    expect(await machines(account.api).saveWork('a1b2c3d4')).toMatchObject({ patches: [], problem: expect.stringContaining(problem) });
    expect(await machines(account.api).remove('a1b2c3d4')).toMatchObject({ removed: false, patches: [] });
    expect(account.boxes).toHaveLength(1);
  });

  it('takes no word of git for the answer, which comes last', async () => {
    const account = boxWith('From abc\n+work\n');
    answerTo(account.api, 'format-patch', { code: 0, output: "warning: in the working copy of 'SAVED.md', LF will be replaced by CRLF\nSAVED\nNONE\n" });
    expect(await machines(account.api).saveWork('a1b2c3d4')).toEqual({ patches: [], leftOut: [], problem: null, box: 'x' });
  });

  it('says what git said when a save fails, and saves the other desks once, however often it is tried', async () => {
    const account = prunedBox('acme/broken');
    const { run } = account.api;
    account.api.run = async (id, script, o) => (script.includes('acme__broken') && script.includes('format-patch') ? { code: 128, output: 'fatal: bad object HEAD\n' } : run(id, script, o));
    const provider = machines(account.api);
    const first = await provider.saveWork('a1b2c3d4');
    expect(first.patches.map((file) => path.dirname(file))).toEqual([folder]);
    expect(first.problem).toBe('could not look for unpushed work in acme/broken (exit code 128): fatal: bad object HEAD');
    expect(await provider.saveWork('a1b2c3d4')).toEqual({ ...first, patches: [] });
    expect(await fs.readdir(folder)).toHaveLength(1);
    // Pruned since, or deleted by the manager: then it is no copy of the work any more.
    await fs.rm(first.patches[0]);
    expect((await provider.saveWork('a1b2c3d4')).patches.map((file) => path.dirname(file))).toEqual([folder]);
  });

  it.each(['pause', 'putAway'] as const)('wakes a Box for its new agent only once it is asleep (%s)', async (method) => {
    const account = fakeAccount([{ id: 'old', name: 'cubefarm-k3f9qa-a1b2c3d4', labels: boxLabels('k3f9qa', 'a1b2c3d4'), status: 'running' }]);
    const provider = machines(account.api);
    let asleep: () => void = () => undefined;
    const { pause } = account.api;
    account.api.pause = async (id) => {
      await new Promise<void>((resolve) => { asleep = resolve; });
      await pause(id);
    };
    const resting = provider[method]('a1b2c3d4');
    const awake = provider.ensure('a1b2c3d4');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(account.calls.filter((call) => call.script?.includes('CUBEFARM_SETUP_OK'))).toEqual([]);
    asleep();
    await Promise.all([resting, awake]);
    expect(account.calls.map((call) => call.op).filter((op) => op === 'pause' || op === 'resume')).toEqual(['pause', 'resume']);
    expect(account.boxes[0].status).toBe('running');
  });

  it('stops what runs in a Box nobody has before it is paused, and saves nothing there meanwhile', async () => {
    const account = boxWith('From abc\n+work\n');
    const { run } = account.api;
    account.api.run = async (id, script, o) => (script === tmuxList() ? { code: 0, output: 'cf-stray\n' } : run(id, script, o));
    const provider = machines(account.api);
    await Promise.all([provider.putAway('a1b2c3d4'), provider.saveWork('a1b2c3d4')]);
    const [kill, pause, resume, save] = [
      account.calls.findIndex((call) => call.script?.includes('kill-server')),
      ...['pause', 'resume'].map((op) => account.calls.findIndex((call) => call.op === op)),
      account.calls.findIndex((call) => call.script?.includes('format-patch')),
    ];
    expect(kill).toBeGreaterThanOrEqual(0);
    expect([pause, resume, save]).toEqual([pause, resume, save].sort((left, right) => left - right));
    expect(pause).toBeGreaterThan(kill);
  });

  it.each<[string, { code: number; output: string }, { code: number; output: string }]>([
    ['list', { code: -1, output: '' }, { code: 0, output: '' }],
    ['stop', { code: 0, output: 'cf-stray\n' }, { code: -1, output: '' }],
  ])('saves nothing while it cannot %s the CLIs there, but lets the Box sleep', async (_what, listed, killed) => {
    const account = boxWith('From abc\n+work\n');
    const { run } = account.api;
    account.api.run = async (id, script, o) => (script === tmuxList() ? listed : script.includes('kill-server') ? killed : run(id, script, o));
    const provider = machines(account.api);
    expect(await provider.saveWork('a1b2c3d4')).toEqual({ patches: [], leftOut: [], problem: 'could not stop every CLI running in the cloud machine', box: 'x' });
    expect(account.boxes[0].status).toBe('paused');
    account.boxes[0].status = 'running';
    await expect(provider.putAway('a1b2c3d4')).rejects.toThrow('could not stop every CLI');
    expect(account.boxes[0].status).toBe('paused');
  });

  // Moved to this computer and straight back.
  it.each([
    ['gets a new Box when theirs is removed meanwhile', 'From abc\n+work\n', ['remove', 'create']],
    ['gets their Box back when its work could not be saved', null, ['pause', 'resume']],
  ])('an agent who comes back %s', async (_what, patch, ops) => {
    const account = patch ? boxWith(patch) : prunedBox('acme/broken');
    const provider = machines(account.api);
    const [removal, id] = await Promise.all([provider.remove('a1b2c3d4'), provider.ensure('a1b2c3d4')]);
    expect(removal.removed).toBe(!!patch);
    expect(account.calls.map((call) => call.op).filter((op) => op !== 'run')).toEqual(ops);
    expect(account.boxes).toMatchObject([{ id, status: 'running' }]);
  });

  it('stops what runs in a Box before its work is saved for the removal, and keeps the Box when it cannot', async () => {
    const account = boxWith('From abc\n+work\n');
    const { run } = account.api;
    let stopped = -1;
    account.api.run = async (id, script, o) => (script === tmuxList() ? { code: 0, output: 'cf-stray\n' } : script.includes('kill-server') ? { code: stopped, output: '' } : run(id, script, o));
    expect(await machines(account.api).remove('a1b2c3d4')).toEqual({ removed: false, patches: [], problem: 'could not stop every CLI running in the cloud machine' });
    expect(account.calls.some((call) => call.script?.includes('format-patch'))).toBe(false);
    stopped = 0;
    expect(await machines(account.api).remove('a1b2c3d4')).toMatchObject({ removed: true, patches: [expect.any(String)] });
  });

  it('keeps a Box whose agent came back, also while its work was saved', async () => {
    const account = boxWith('From abc\n+work\n');
    const provider = machines(account.api);
    expect(await provider.remove('a1b2c3d4', { keep: () => true })).toEqual({ removed: false, patches: [] });
    expect(account.calls).toEqual([]);
    const keep = () => account.calls.some((call) => call.script?.includes('format-patch'));
    expect(await provider.remove('a1b2c3d4', { keep })).toEqual({ removed: false, patches: [expect.any(String)] });
    expect(account.boxes).toHaveLength(1);
  });

  it('removes the one of two Boxes with its label that is meant, whichever it knew', async () => {
    const account = boxWith('From abc\n+work\n');
    const [known] = account.boxes;
    account.boxes.push({ ...known, id: 'twin' });
    const provider = machines(account.api);
    await provider.list(); // remembers the first one
    expect(await provider.remove('a1b2c3d4', { boxId: 'twin' })).toMatchObject({ removed: true, patches: [expect.any(String)] });
    expect(account.boxes).toEqual([known]);
    expect(await provider.remove('a1b2c3d4', { boxId: 'twin' })).toEqual({ removed: false, patches: [] });
    expect(account.boxes).toEqual([known]);
  });

  it('looks on the account whose key is saved now, not for the Box it knew on another', async () => {
    const first = boxWith('From abc\n+first\n');
    const second = boxWith('From abc\n+second\n');
    second.boxes.length = 0;
    let current = first.api;
    const provider = machines(() => current);
    expect(await provider.saveWork('a1b2c3d4')).toMatchObject({ patches: [expect.any(String)], problem: null });
    current = second.api;
    expect(await provider.saveWork('a1b2c3d4')).toEqual({ patches: [], leftOut: [], problem: null, box: null });
    // The Box that is meant isn't there: it stays, wherever it is.
    expect(await provider.remove('a1b2c3d4', { boxId: first.boxes[0].id })).toEqual({ removed: false, patches: [] });
    second.boxes.push({ ...first.boxes[0], id: 'box-of-second' });
    expect(await provider.saveWork('a1b2c3d4')).toMatchObject({ patches: [expect.any(String)] });
    current = first.api;
    expect(await provider.remove('a1b2c3d4')).toMatchObject({ removed: true });
    expect([first.boxes, second.boxes.map((left) => left.id)]).toEqual([[], ['box-of-second']]);
  });

  it.each<[string, string, (provider: BoxMachines) => Promise<unknown>]>([
    ['the Boxes were listed', 'theirs', (provider) => provider.list()],
    ['the other one was to be removed, and stays', 'twin', (provider) => provider.remove('a1b2c3d4', { boxId: 'twin' })],
    ['the other one was to be removed, and their agent is back', 'theirs', (provider) => provider.remove('a1b2c3d4', { boxId: 'twin', keep: () => true })],
  ])('saves the Box that the next desk is in, of two with its label, after %s', async (_what, box, meanwhile) => {
    const account = boxWith('From abc\n+work\n');
    account.boxes[0].id = 'theirs';
    account.boxes.push({ ...account.boxes[0], id: 'twin' });
    const { remove } = account.api;
    account.api.remove = (id) => (id === 'twin' ? Promise.reject(new Error('not now')) : remove(id));
    const provider = machines(account.api);
    await provider.ensure('a1b2c3d4');
    await meanwhile(provider);
    account.calls.length = 0;
    await provider.saveWork('a1b2c3d4');
    const saved = account.calls.find((call) => call.script?.includes('format-patch'))?.id;
    expect([saved, await provider.ensure('a1b2c3d4')]).toEqual([box, box]);
  });

  // The next desk is a hard reset, and which of two Boxes it is in may change when one is deleted in the Upstash console.
  it('sets up no desk in a Box that is not saved, and saves that one next', async () => {
    const account = boxWith('From abc\n+work\n');
    account.boxes[0].id = 'theirs';
    account.boxes.push({ ...account.boxes[0], id: 'twin' });
    let saved: string | null = null;
    const provider = machines(account.api, [], { resettable: (_machine, boxId) => boxId === saved });
    const nextDesk = () => provider.prepareDesk('a1b2c3d4', 'acme/leftovers', { defaultBranch: 'main' }, 'swarm/issue-1-ada');
    const desks = () => account.calls.filter((call) => call.script?.includes('git worktree add')).map((call) => call.id);
    ({ box: saved } = await provider.saveWork('a1b2c3d4'));
    await nextDesk();
    account.boxes.shift();
    await expect(nextDesk()).rejects.toBeInstanceOf(UnsavedBox);
    expect(desks()).toEqual(['theirs']);
    ({ box: saved } = await provider.saveWork('a1b2c3d4'));
    await nextDesk();
    expect(desks()).toEqual(['theirs', 'twin']);
  });

  it('saves the Box that the desk was not set up in, also when the last list named another one', async () => {
    const account = boxWith('');
    account.boxes[0].id = 'theirs';
    const twin = { ...account.boxes[0], id: 'twin' };
    const provider = machines(account.api, [], { resettable: () => false });
    await provider.ensure('a1b2c3d4');
    account.boxes.push(twin);
    account.api.list = async () => [twin]; // theirs isn't in it, and is still there
    await provider.list();
    await expect(provider.prepareDesk('a1b2c3d4', 'acme/leftovers', { defaultBranch: 'main' }, 'b')).rejects.toBeInstanceOf(UnsavedBox);
    expect(await provider.saveWork('a1b2c3d4')).toMatchObject({ box: 'theirs' });
  });

  // Whether it was there or is made now, the desk would be asked for on the account of before.
  it.each([
    ['the Box', 1],
    ['a new Box', 0],
  ])('sets up no desk in %s of another account whose key is saved meanwhile', async (_what, boxes) => {
    const first = boxWith('');
    const second = boxWith('');
    second.boxes.length = boxes;
    let current = first.api;
    const { list } = first.api;
    first.api.list = async () => {
      current = second.api;
      return list();
    };
    const provider = machines(() => current);
    await expect(provider.prepareDesk('a1b2c3d4', 'acme/leftovers', { defaultBranch: 'main' }, 'b')).rejects.toBeInstanceOf(UnsavedBox);
    expect(second.boxes).toHaveLength(1);
    expect([...first.calls, ...second.calls].filter((call) => call.script?.includes('git worktree add'))).toEqual([]);
  });

  it('tells which Box it made for a machine, and of none it found', async () => {
    const account = fakeAccount();
    const made: string[][] = [];
    for (const _run of [1, 2]) await machines(account.api, [], { made: (...what) => made.push(what) }).ensure('a1b2c3d4');
    expect(made).toEqual([['a1b2c3d4', account.boxes[0].id]]);
  });

  it('works in the Box the machine has on the account of a new key, rather than in another new one', async () => {
    const first = boxWith('');
    const second = boxWith('');
    second.boxes[0].id = 'box-of-second';
    let current = first.api;
    const provider = machines(() => current);
    await provider.list();
    current = second.api;
    expect(await provider.ensure('a1b2c3d4')).toBe('box-of-second');
    expect(second.boxes).toHaveLength(1);
  });

  it.each([
    ['has', 'a Box it knew'],
    ['has no', 'a Box it knew'],
    ['has', 'any'],
    ['has no', 'any'],
  ])('goes on with the account of a key saved while it looks, which %s Box of theirs, when it looks for %s', async (has, sought) => {
    const first = boxWith('');
    const second = boxWith('');
    if (has === 'has no') second.boxes.length = 0;
    let current = first.api;
    const provider = machines(() => current);
    if (sought === 'a Box it knew') await provider.list();
    first.boxes.length = 0;
    first.api.get = async () => {
      current = second.api;
      return null;
    };
    first.api.list = async () => {
      current = second.api;
      return [];
    };
    const id = await provider.ensure('a1b2c3d4');
    expect([first.boxes, second.boxes.map((box) => box.id)]).toEqual([[], [id]]);
  });

  it('saves on the account it was asked for to the end, whatever key is saved meanwhile', async () => {
    const first = boxWith('From abc\n+work\n');
    const second = boxWith('From abc\n+other\n');
    let current = first.api;
    const { run } = first.api;
    first.api.run = (...asked) => {
      current = second.api;
      return run(...asked);
    };
    expect(await machines(() => current).saveWork('a1b2c3d4')).toEqual({ patches: [expect.any(String)], leftOut: [], problem: null, box: 'x' });
    expect(second.calls).toEqual([]);
  });

  it('does not say a patch is saved that another save pushed out while the Box was deleted', async () => {
    const account = boxWith('From abc\n+work\n');
    const { remove } = account.api;
    account.api.remove = async (id) => {
      for (const name of readdirSync(folder)) rmSync(path.join(folder, name));
      return remove(id);
    };
    expect(await machines(account.api).remove('a1b2c3d4')).toEqual({ removed: true, patches: [], leftOut: [] });
  });

  it('stops what runs in the other of two Boxes with its label, and puts it to sleep, when the first one fails', async () => {
    const account = boxWith('');
    const [{ id: broken }] = account.boxes;
    account.boxes.push({ ...account.boxes[0], id: 'twin' });
    const { run, pause } = account.api;
    const failing = async () => {
      throw new Error('this one is broken');
    };
    account.api.run = (id, script, o) => (id === broken ? failing() : script === tmuxList() ? Promise.resolve({ code: 0, output: 'cf-stray\n' }) : run(id, script, o));
    account.api.pause = (id) => (id === broken ? failing() : pause(id));
    const provider = machines(account.api);
    const stopped = () => account.calls.filter((call) => call.script?.includes('kill-server')).map((call) => call.id);
    await expect(provider.sweepStrays('a1b2c3d4', nobody)).rejects.toThrow('this one is broken');
    expect(stopped()).toEqual(['twin']);
    await expect(provider.putAway('a1b2c3d4')).rejects.toThrow('this one is broken');
    expect([stopped(), account.boxes[1].status]).toEqual([['twin', 'twin'], 'paused']);
  });

  it('says so when a Box that woke after it was listed as asleep cannot be put to sleep', async () => {
    const account = boxWith('');
    const provider = machines(account.api);
    await provider.list();
    account.api.list = async () => account.boxes.map((box) => ({ ...box, status: 'paused' }));
    account.api.pause = () => Promise.reject(new Error('no pause'));
    await expect(provider.putAway('a1b2c3d4')).rejects.toThrow('no pause');
  });

  it.each([
    ['cannot say whether it runs', false],
    ['cannot say whether it runs, nor pause it', true],
  ])('puts a Box nobody has to sleep, or fails, when Upstash %s', async (_what, refused) => {
    const account = boxWith('');
    account.api.list = async () => [{ ...account.boxes[0], status: 'paused' }]; // it woke up since
    account.api.get = () => Promise.reject(new Error('no answer'));
    if (refused) account.api.pause = () => Promise.reject(new Error('no pause'));
    const provider = machines(account.api);
    for (const _try of [1, 2]) {
      if (refused) await expect(provider.putAway('a1b2c3d4')).rejects.toThrow('no pause');
      else await provider.putAway('a1b2c3d4');
    }
    expect(account.boxes[0].status).toBe(refused ? 'running' : 'paused');
  });

  it('leaves a Box alone that is gone or asleep when nobody has it', async () => {
    const account = boxWith('');
    const provider = machines(account.api);
    account.boxes[0].status = 'paused';
    await provider.putAway('a1b2c3d4');
    const listed = account.boxes.splice(0);
    account.api.list = async () => listed;
    await provider.putAway('a1b2c3d4');
    expect(account.calls).toEqual([]);
  });

  it('names what failed in each of two Boxes, once', async () => {
    const account = boxWith('');
    account.boxes.push({ ...account.boxes[0], id: 'twin' });
    account.api.run = (id) => Promise.reject(new Error(`no answer from ${id === 'twin' ? 'the twin' : 'the first'}`));
    account.api.pause = () => Promise.reject(new Error('no pause'));
    await expect(machines(account.api).putAway('a1b2c3d4')).rejects.toThrow(/^no answer from the first; no pause; no answer from the twin$/);
  });

  it('names both failures when a Box can neither be looked for nor put to sleep', async () => {
    const account = boxWith('');
    const provider = machines(account.api);
    await provider.list();
    account.api.list = () => Promise.reject(new Error('no list'));
    account.api.pause = () => Promise.reject(new Error('no pause'));
    await expect(provider.putAway('a1b2c3d4')).rejects.toThrow('no list; no pause');
  });

  it('puts the Box it knows to sleep when Upstash cannot list them', async () => {
    const account = boxWith('');
    const provider = machines(account.api);
    await provider.list();
    account.api.list = () => Promise.reject(new Error('no list'));
    await expect(provider.putAway('a1b2c3d4')).rejects.toThrow('no list');
    expect(account.boxes[0].status).toBe('paused');
  });

  it('stops what runs in both of two Boxes with its label, and puts both to sleep when nobody has them', async () => {
    const account = boxWith('');
    account.boxes.push({ ...account.boxes[0], id: 'twin' });
    const stopped = () => account.calls.filter((call) => call.script?.includes('kill-server')).map((call) => call.id);
    const { run } = account.api;
    account.api.run = async (id, script, o) => (script === tmuxList() ? { code: 0, output: 'cf-stray\n' } : run(id, script, o));
    const provider = machines(account.api);
    const both = account.boxes.map((box) => box.id);
    await provider.sweepStrays('a1b2c3d4', nobody);
    expect([stopped(), account.boxes.map((box) => box.status)]).toEqual([both, ['running', 'running']]);
    await provider.putAway('a1b2c3d4');
    expect([stopped(), account.boxes.map((box) => box.status)]).toEqual([[...both, ...both], ['paused', 'paused']]);
  });

  // Upstash can take a while to list the Boxes, and a session starts or is recorded meanwhile.
  it.each<[string, OwnClis, boolean, string[]]>([
    ['the Box where a CLI is starting', { tokens: [], startingIn: 'theirs' }, false, ['twin stray', 'twin mine']],
    ['the CLI of the record', { tokens: ['mine'] }, true, ['theirs stray', 'twin stray']],
  ])('leaves %s alone, as it is once Upstash has answered', async (_what, later, all, stopped) => {
    const account = boxWith('');
    account.boxes[0].id = 'theirs';
    account.boxes.push({ ...account.boxes[0], id: 'twin' });
    const { run, list } = account.api;
    const names = ['stray', 'mine'];
    account.api.run = async (id, script, o) => (script === tmuxList() ? { code: 0, output: names.map(tmuxSocket).join('\n') } : run(id, script, o));
    let own: OwnClis = { tokens: [] };
    account.api.list = async () => {
      own = later;
      return list();
    };
    expect(await machines(account.api).sweepStrays('a1b2c3d4', () => own)).toBe(all);
    const kills = account.calls.filter((call) => call.script?.includes('kill-server'));
    expect(kills.map((call) => `${call.id} ${names.find((name) => call.script?.includes(tmuxSocket(name)))}`).sort()).toEqual(stopped.sort());
  });

  it('saves the work of a Box that is just being paused, before it is removed', async () => {
    const account = boxWith('From abc\n+work\n');
    const provider = machines(account.api);
    const [, removal] = await Promise.all([provider.pause('a1b2c3d4'), provider.remove('a1b2c3d4')]);
    expect(removal).toMatchObject({ removed: true, patches: [expect.any(String)] });
    expect(account.calls.map((call) => call.op).filter((op) => op !== 'run')).toEqual(['pause', 'resume', 'remove']);
  });

  it.each(['saveWork', 'pause', 'remove'] as const)('leaves a new Box alone until it is set up (%s)', async (method) => {
    const account = fakeAccount();
    const { run } = account.api;
    let meanwhile: unknown[] | undefined;
    account.api.run = async (id, script, o) => {
      const answer = await run(id, script, o);
      if (!script.includes('CUBEFARM_SETUP_OK')) return answer;
      const before = account.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 30));
      meanwhile = account.calls.slice(before);
      return answer;
    };
    const provider = machines(account.api);
    const ready = provider.ensure('a1b2c3d4');
    await new Promise((resolve) => setTimeout(resolve, 10)); // the Box is there
    await Promise.all([ready, provider[method]('a1b2c3d4')]);
    expect(meanwhile).toEqual([]);
    expect(account.calls.length).toBeGreaterThan(2);
  });

  it.each<['ensure' | 'pause' | 'remove', string[]]>([
    ['ensure', ['resume']],
    ['pause', ['resume', 'pause']],
    ['remove', ['resume', 'remove']],
  ])('wakes a Box to the end before anything else happens to it (%s)', async (method, ops) => {
    const account = fakeAccount();
    const provider = machines(account.api);
    await provider.ensure('a1b2c3d4');
    account.boxes[0].status = 'paused';
    account.calls.length = 0;
    const { resume } = account.api;
    account.api.resume = async (id) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await resume(id);
    };
    const awake = provider.ensure('a1b2c3d4');
    await new Promise((resolve) => setTimeout(resolve, 5)); // Upstash is waking it
    await Promise.all([awake, provider[method]('a1b2c3d4')]);
    expect(account.calls.map((call) => call.op).filter((op) => op !== 'run')).toEqual(ops);
  });

  it('gets one new Box when theirs was deleted in the Upstash console, however many ask', async () => {
    const account = fakeAccount();
    const provider = machines(account.api);
    await provider.ensure('a1b2c3d4');
    account.boxes.length = 0;
    expect(await Promise.all([1, 2, 3].map(() => provider.ensure('a1b2c3d4')))).toEqual(['box-2', 'box-2', 'box-2']);
  });

  it('says where the work of a Box is that Upstash does not delete, and what is not saved', async () => {
    const account = boxWith('From abc\n+work\n');
    answerTo(account.api, "ls -1 '/workspace/home/work'", { code: 0, output: 'acme/leftovers\n' });
    account.api.remove = async () => {
      throw new Error('Upstash is down');
    };
    expect(await machines(account.api).remove('a1b2c3d4')).toEqual({ removed: false, patches: [expect.any(String)], leftOut: [] });
    expect(account.boxes[0].status).toBe('paused');
    const pruned = await machines(prunedBox().api).remove('a1b2c3d4');
    expect(pruned).toMatchObject({ removed: true, leftOut: ['acme/pruned: its patch (the leftovers folder is full)'] });
  });

  it('is not held up by a Box that could not be paused', async () => {
    const account = fakeAccount([{ id: 'old', name: 'cubefarm-k3f9qa-a1b2c3d4', labels: boxLabels('k3f9qa', 'a1b2c3d4'), status: 'running' }]);
    const provider = machines(account.api);
    account.api.pause = async () => {
      throw new Error('Upstash is down');
    };
    const resting = provider.pause('a1b2c3d4');
    const awake = provider.ensure('a1b2c3d4');
    await expect(resting).rejects.toThrow('Upstash is down');
    expect(await awake).toBe('old');
  });

  it('stops strays before a new CLI can start, and says so when Upstash cannot tell what runs there', async () => {
    const account = fakeAccount([{ id: 'old', name: 'cubefarm-k3f9qa-a1b2c3d4', labels: boxLabels('k3f9qa', 'a1b2c3d4'), status: 'running' }]);
    const { run, list } = account.api;
    let listed = false;
    account.api.run = async (id, script, o) => {
      if (script === tmuxList()) await new Promise((resolve) => setTimeout(resolve, 20));
      listed ||= script === tmuxList();
      return run(id, script, o);
    };
    const provider = machines(account.api);
    const sweeping = provider.sweepStrays('a1b2c3d4', nobody);
    await provider.ensure('a1b2c3d4');
    expect(listed).toBe(true);
    expect(await sweeping).toBe(true);
    account.api.list = async () => {
      throw new Error('Upstash is down');
    };
    await expect(provider.sweepStrays('a1b2c3d4', nobody)).rejects.toThrow('Upstash is down');
    account.api.list = list;
    account.boxes[0].status = 'paused';
    account.calls.length = 0;
    expect(await provider.sweepStrays('a1b2c3d4', nobody)).toBe(true);
    expect(account.calls).toEqual([]); // nothing runs in a Box that sleeps, and a command would wake it
  });

  it('does not say a Box is gone when Upstash cannot say whether there is one', async () => {
    const account = fakeAccount();
    account.api.list = async () => {
      throw new Error('Upstash is down');
    };
    expect(await machines(account.api).remove('a1b2c3d4')).toEqual({ removed: false, patches: [], problem: 'Upstash is down' });
  });

  // It has no session of the agent's: they are between two tasks.
  it('stops every CLI in a Box that stays before it saves the work there', async () => {
    const account = boxWith('From abc\n+work\n');
    const { run } = account.api;
    account.api.run = async (id, script, o) => (script === tmuxList() ? { code: 0, output: 'cf-stray\n' } : run(id, script, o));
    await machines(account.api).saveWork('a1b2c3d4');
    const scripts = account.calls.flatMap((call) => (call.op === 'run' ? [call.script ?? ''] : []));
    const [kill, save] = ['kill-server', 'format-patch'].map((text) => scripts.findIndex((script) => script.includes(text)));
    expect(scripts[kill]).toContain('cf-stray');
    expect(save).toBeGreaterThan(kill);
  });

  it.each(['remove', 'saveWork'] as const)('lets a Box whose work cannot be saved sleep until the next try (%s)', async (method) => {
    const account = prunedBox('acme/broken');
    account.boxes[0].status = 'paused';
    expect(await machines(account.api)[method]('a1b2c3d4')).toMatchObject({ problem: 'Upstash is down' });
    expect(account.boxes.map(({ status }) => status)).toEqual(['paused']);
  });

  it.each([
    ['saved', async (provider: BoxMachines) => (await provider.saveWork('a1b2c3d4')).problem],
    ['deleted', async (provider: BoxMachines) => {
      const { removed, patches, problem } = await provider.remove('a1b2c3d4');
      return !removed && !problem && patches.length;
    }],
  ])('lets a Box that cannot be %s sleep, also when Upstash cannot say whether it runs', async (what, attempt) => {
    const account = what === 'saved' ? prunedBox('acme/broken') : boxWith('From abc\n+work\n');
    account.boxes[0].status = 'paused';
    const { resume } = account.api;
    account.api.resume = async (id) => {
      await resume(id);
      account.api.get = () => Promise.reject(new Error('Upstash is down'));
    };
    account.api.remove = () => Promise.reject(new Error('Upstash is down'));
    expect(await attempt(machines(account.api))).toBeTruthy();
    expect(account.boxes.map(({ status }) => status)).toEqual(['paused']);
  });

  it('names the new files that are too big to be saved', async () => {
    const account = boxWith('From abc\n+work\n');
    answerTo(account.api, 'format-patch', { code: 0, output: 'LEFT_OUT my video.bin\r\nLEFT_OUT data/dump.sql\nNONE\n' });
    expect(await machines(account.api).saveWork('a1b2c3d4')).toEqual({ patches: [], leftOut: ['acme/leftovers: my video.bin (over 25 MB)', 'acme/leftovers: data/dump.sql (over 25 MB)'], problem: null, box: 'x' });
  });

  it("prunes a patch aged 31 days when it saves a removed machine's work", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 5, 15, 12));
    await fs.mkdir(folder, { recursive: true });
    const stale = path.join(folder, 'old-desk-20260514.patch');
    await fs.writeFile(stale, 'stale work\n');
    const aged = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    await fs.utimes(stale, aged, aged);
    const result = await machines(boxWith('From abc\n+work\n').api).remove('a1b2c3d4');
    expect(result.patches).toHaveLength(1);
    expect(await fs.readFile(result.patches[0] ?? '', 'utf8')).toBe('From abc\n+work\n');
    await expect(fs.stat(stale)).rejects.toThrow();
  });

  it('keeps a patch of the same name, takes the next free one and leaves no .tmp- entry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 5, 16, 12));
    await fs.mkdir(folder, { recursive: true });
    const existing = path.join(folder, 'machine-a1b2c3d4-20260616.patch');
    await fs.writeFile(existing, 'earlier work\n');
    const result = await machines(boxWith('From abc\n+later work\n').api).remove('a1b2c3d4');
    expect(result.patches.map((file) => path.basename(file))).toEqual(['machine-a1b2c3d4-20260616-2.patch']);
    expect(await fs.readFile(existing, 'utf8')).toBe('earlier work\n');
    expect(await fs.readFile(result.patches[0] ?? '', 'utf8')).toBe('From abc\n+later work\n');
    expect((await fs.readdir(folder)).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
  });
});
