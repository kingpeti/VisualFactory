import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createLimiter, depsCurrent, depsHash, depsPromptLine, deskDepsPlan, installDesk, MAX_DESK_INSTALLS, npmCi, readDeps, writeMarker, type DepsState } from './deps.ts';

const PKG = '{"name":"app","dependencies":{"left-pad":"^1.3.0"}}';
const LOCK = '{"lockfileVersion":3}';
const state = (s: Partial<DepsState>): DepsState => {
  const pkg = s.pkg === undefined ? PKG : s.pkg;
  const lock = s.lock === undefined ? LOCK : s.lock;
  return { pkg, lock, hash: depsHash(pkg ?? '', lock), marker: '', nodeModules: false, ...s };
};

const ROOT = await fs.mkdtemp(path.join(os.tmpdir(), 'cubefarm deps '));
afterAll(() => fs.rm(ROOT, { recursive: true, force: true, maxRetries: 5 }));
let seq = 0;
/** A checkout with the given files; node_modules (with a marker for its current hash) when `installed`. */
async function checkout(files: { pkg?: string | null; lock?: string | null }, installed = false) {
  const dir = path.join(ROOT, `desk ${++seq}`);
  await fs.mkdir(dir, { recursive: true });
  const pkg = files.pkg === undefined ? PKG : files.pkg;
  const lock = files.lock === undefined ? LOCK : files.lock;
  if (pkg !== null) await fs.writeFile(path.join(dir, 'package.json'), pkg);
  if (lock !== null) await fs.writeFile(path.join(dir, 'package-lock.json'), lock);
  if (installed) {
    await fs.mkdir(path.join(dir, 'node_modules'));
    await writeMarker(dir, depsHash(pkg ?? '', lock));
  }
  return dir;
}

const quiet = { log: () => undefined, installing: () => undefined };
const tick = () => new Promise((r) => setTimeout(r, 20));

describe('deskDepsPlan', () => {
  const hash = depsHash(PKG, LOCK);
  it('skips when the hash matches and node_modules exists', () => {
    expect(deskDepsPlan(state({ marker: hash, nodeModules: true }))).toBe('skip');
  });

  it('installs when node_modules is missing', () => {
    expect(deskDepsPlan(state({ marker: hash, nodeModules: false }))).toBe('install');
    expect(deskDepsPlan(state({}))).toBe('install');
  });

  it('installs when the lockfile changed', () => {
    expect(deskDepsPlan(state({ lock: '{"lockfileVersion":3,"packages":{}}', marker: hash, nodeModules: true }))).toBe('install');
  });

  it('leaves a checkout without a lockfile to the agent', () => {
    expect(deskDepsPlan(state({ lock: null, nodeModules: true }))).toBe('agent');
  });

  it('does nothing without a package.json', () => {
    expect(deskDepsPlan(state({ pkg: null, lock: null }))).toBe('none');
    expect(deskDepsPlan(state({ pkg: null }))).toBe('none');
  });
});

describe('readDeps (the preview and desks)', () => {
  it('finds an unchanged checkout current, so the install is skipped', async () => {
    const dir = await checkout({}, true);
    expect(depsCurrent(await readDeps(dir))).toBe(true);
  });

  it('notices a changed lockfile or package.json', async () => {
    const dir = await checkout({}, true);
    await fs.writeFile(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
    expect(depsCurrent(await readDeps(dir))).toBe(false);
    const other = await checkout({}, true);
    await fs.writeFile(path.join(other, 'package.json'), '{"name":"app"}');
    expect(depsCurrent(await readDeps(other))).toBe(false);
  });

  it('notices node_modules is gone', async () => {
    const dir = await checkout({}, true);
    await fs.rm(path.join(dir, 'node_modules'), { recursive: true, force: true });
    const deps = await readDeps(dir);
    expect(deps.nodeModules).toBe(false);
    expect(depsCurrent(deps)).toBe(false);
  });
});

describe('installDesk', () => {
  it('installs, writes the marker, and skips the next time', async () => {
    const dir = await checkout({});
    const runs: string[] = [];
    const lines: string[] = [];
    const install = async (d: string) => {
      runs.push(d);
      await fs.mkdir(path.join(d, 'node_modules'), { recursive: true });
    };
    expect(await installDesk(dir, { log: (l) => lines.push(...l), installing: () => undefined }, install)).toBe('installed');
    expect(lines).toContain('Installing dependencies…');
    expect(await installDesk(dir, { log: (l) => lines.push(...l), installing: () => undefined }, install)).toBe('skipped');
    expect(runs).toEqual([dir]);
    expect(lines.at(-1)).toMatch(/skipping/);
  });

  it('leaves a checkout without a lockfile, or without package.json, alone', async () => {
    const never = async () => {
      throw new Error('should not install');
    };
    expect(await installDesk(await checkout({ lock: null }), quiet, never)).toBe('agent');
    expect(await installDesk(await checkout({ pkg: null, lock: null }), quiet, never)).toBe('none');
  });

  it('reports a failed or timed-out install without throwing, and the prompt tells the agent to install', async () => {
    const lines: string[] = [];
    const failed = await installDesk(await checkout({}), { log: (l) => lines.push(...l), installing: () => undefined }, async () => {
      throw new Error('npm ci took longer than 15 minutes');
    });
    expect(failed).toBe('failed');
    expect(lines.at(-1)).toMatch(/took longer than 15 minutes/);
    expect(depsPromptLine(failed)).toMatch(/run npm install yourself/);
  });

  it(`runs at most ${MAX_DESK_INSTALLS} installs at once; a third waits for a free slot`, async () => {
    expect(MAX_DESK_INSTALLS).toBe(2);
    const dirs = await Promise.all([checkout({}), checkout({}), checkout({})]);
    const started: string[] = [];
    const release = new Map<string, () => void>();
    const install = (d: string) =>
      new Promise<void>((resolve) => {
        started.push(d);
        release.set(d, resolve);
      });
    const done = dirs.map((d) => installDesk(d, quiet, install));
    await vi.waitFor(() => expect(started).toHaveLength(2));
    await tick();
    expect(started).toHaveLength(2); // the third is queued
    const [first, second] = started;
    release.get(second)!();
    await vi.waitFor(() => expect(started).toHaveLength(3));
    const third = started[2];
    expect([first, second, third].sort()).toEqual([...dirs].sort());
    release.get(first)!();
    release.get(third)!();
    expect(await Promise.all(done)).toEqual(['installed', 'installed', 'installed']);
  });
});

describe('an install whose task was let go', () => {
  it('never starts when it still waits for a slot, and says nothing', async () => {
    const release: (() => void)[] = [];
    const holding = [];
    for (let i = 0; i < MAX_DESK_INSTALLS; i++) holding.push(installDesk(await checkout({}), quiet, () => new Promise<void>((resolve) => release.push(resolve))));
    await vi.waitFor(() => expect(release).toHaveLength(MAX_DESK_INSTALLS));
    const stop = new AbortController();
    const install = vi.fn(async () => undefined);
    const lines: string[] = [];
    const waiting = installDesk(await checkout({}), { log: (added) => lines.push(...added), installing: () => stop.abort(), signal: stop.signal }, install);
    expect(await waiting).toBe('failed'); // at once, while both slots are taken
    for (const free of release) free();
    await Promise.all(holding);
    expect(install).not.toHaveBeenCalled();
    expect(lines).toEqual(['Installing dependencies…']);
  });

  it('leaves the line while others wait', async () => {
    const limit = createLimiter(1);
    let free = () => {};
    const first = limit(() => new Promise<void>((resolve) => (free = resolve)));
    const stop = new AbortController();
    const second = limit(async () => 'second', stop.signal);
    const third = limit(async () => 'third');
    stop.abort();
    await expect(second).rejects.toBe(stop.signal.reason);
    free();
    await first;
    expect(await third).toBe('third');
  });

  it('is stopped with everything npm runs', { timeout: 60_000 }, async () => {
    for (const name of Object.keys(process.env)) if (/^npm_/i.test(name)) vi.stubEnv(name, undefined); // npx passes its own settings on
    vi.stubEnv('npm_config_ignore_scripts', 'false'); // whatever this computer's .npmrc says
    const dir = await checkout({ pkg: '{"name":"app","scripts":{"preinstall":"node wait.cjs"}}', lock: '{"name":"app","lockfileVersion":3,"requires":true,"packages":{"":{"name":"app"}}}' });
    await fs.writeFile(path.join(dir, 'wait.cjs'), "require('fs').writeFileSync('pid', String(process.pid)); setInterval(() => {}, 1000);");
    const stop = new AbortController();
    const run = npmCi(dir, stop.signal);
    const ended = expect(run).rejects.toThrow('npm ci failed');
    const pid = await vi.waitFor(async () => {
      const text = await fs.readFile(path.join(dir, 'pid'), 'utf8');
      expect(text).not.toBe('');
      return Number(text);
    }, { timeout: 30_000, interval: 100 });
    stop.abort();
    await ended;
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
    vi.unstubAllEnvs();
  });
});

describe('createLimiter', () => {
  it('starts the queued task as soon as one finishes, and frees slots after failures', async () => {
    const limit = createLimiter(2);
    let running = 0;
    let peak = 0;
    const job = (ms: number, fail = false) =>
      limit(async () => {
        peak = Math.max(peak, ++running);
        await new Promise((r) => setTimeout(r, ms));
        running--;
        if (fail) throw new Error('boom');
        return ms;
      });
    const results = await Promise.allSettled([job(30, true), job(10), job(10), job(10)]);
    expect(peak).toBe(2);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
    expect(await job(1)).toBe(1);
  });
});

describe('depsPromptLine', () => {
  it('says the dependencies are installed after an install or a skip, and nothing when the office left them alone', () => {
    expect(depsPromptLine('installed')).toBe('Dependencies are already installed for this checkout; run npm install only if you change package.json.');
    expect(depsPromptLine('skipped')).toBe(depsPromptLine('installed'));
    expect(depsPromptLine('agent')).toBe('');
    expect(depsPromptLine('none')).toBe('');
    expect(depsPromptLine(undefined)).toBe('');
  });
});
