import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// syncMain against real throwaway repos: a bare "origin", a clone of it as the floor's main checkout, and an
// "upstream" clone that pushes new work. Everything lives in one temp folder whose path has spaces in it.

const npmRuns = vi.hoisted(() => [] as { cmd: string; cwd?: string }[]);

// npm install is stubbed: only what it was asked to do is recorded. git still runs for real.
vi.mock('#core/exec.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#core/exec.ts')>();
  return {
    ...actual,
    run: (cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number }) => {
      if (cmd === 'npm' || (cmd === 'cmd.exe' && args.join(' ').includes('npm install'))) {
        npmRuns.push({ cmd, cwd: opts?.cwd });
        return Promise.resolve('');
      }
      return actual.run(cmd, args, opts);
    },
  };
});

const savedEnv = { SWARM_HOME: process.env.SWARM_HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
const ROOT = await fs.mkdtemp(path.join(os.tmpdir(), 'office swarm sync '));
// Point the office at the temp folder before workspace.ts (and config.ts) load, so mainDir() resolves inside it.
process.env.SWARM_HOME = path.join(ROOT, 'swarm home');
// A known git setup, whoever runs the tests: an identity for test commits, and no user hooks or pull settings.
const gitConfig = path.join(ROOT, 'gitconfig');
await fs.writeFile(gitConfig, '[user]\n\tname = Sync Test\n\temail = sync-test@example.com\n[init]\n\tdefaultBranch = main\n');
process.env.GIT_CONFIG_GLOBAL = gitConfig;

const { git } = await import('#core/exec.ts');
const { HOME_DIR, WORKSPACE_ROOT } = await import('#core/config.ts');
const { branchHolder, byCommandLength, diffPathspecs, deskDir, fileList, leftoversInDesk, leftoversToPrune, listMachines, machineHead, machineDesk, mainDir, overwrittenPaths, parseWorktrees, planSweep, porcelainPaths, prepareDesk, prepareMachineDesk, publishPatch, removeDesk, removeMachine, saveLeftoverPatch, setLocalPath, survivors, sweepDesks, sweepMachine, syncMain: sync, trimDesk } =
  await import('./workspace.ts');
// Most tests only care about the status line.
const syncMain = async (...args: Parameters<typeof sync>) => (await sync(...args))?.status ?? null;

let seq = 0;
let edits = 0;

interface Repos {
  fullName: string;
  dir: string; // the floor's main checkout (mainDir)
  upstream: string; // someone else's clone, pushing to origin
}

async function commitFile(cwd: string, file: string, content: string, message = `change ${file}`) {
  await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
  await fs.writeFile(path.join(cwd, file), content);
  await git(['add', '--', file], { cwd });
  await git(['commit', '-q', '-m', message], { cwd });
}

/** Push `n` new commits to origin's main from the upstream clone. */
async function pushUpstream(r: Repos, n = 1, file = 'notes.txt') {
  for (let i = 0; i < n; i++) await commitFile(r.upstream, file, `upstream edit ${++edits}\n`);
  await git(['push', '-q', 'origin', 'main'], { cwd: r.upstream });
}

/** `local`: the floor's checkout is a project folder of the manager's (setLocalPath), not a clone under the home. */
async function makeRepos(cloneArgs: string[] = [], local = false): Promise<Repos> {
  const n = ++seq;
  const fullName = `sync-test/repo-${n}`;
  if (local) setLocalPath(fullName, path.join(ROOT, 'projects', `repo ${n}`));
  const origin = path.join(ROOT, 'origins', `repo ${n}.git`);
  const upstream = path.join(ROOT, 'upstream', `repo ${n}`);
  await fs.mkdir(origin, { recursive: true });
  await git(['init', '-q', '--bare', '--initial-branch=main', origin]);
  await git(['clone', '-q', origin, upstream]);
  await commitFile(upstream, 'README.md', '# Test\n', 'initial');
  await commitFile(upstream, 'package.json', '{ "name": "sync-test" }\n', 'add package.json');
  await git(['push', '-q', '-u', 'origin', 'main'], { cwd: upstream });
  const dir = mainDir(fullName);
  await fs.mkdir(path.dirname(dir), { recursive: true });
  await git(['clone', '-q', ...cloneArgs, origin, dir]);
  return { fullName, dir, upstream };
}

const head = (cwd: string) => git(['rev-parse', 'HEAD'], { cwd });
const originMain = (cwd: string) => git(['rev-parse', 'origin/main'], { cwd });

/** The one patch saved as `label` on the floor, <label>-<YYYYMMDD>.patch: found on disk, as a save can cross midnight. */
async function savedPatch(fullName: string, label: string): Promise<string> {
  const dir = path.join(HOME_DIR, 'leftovers', fullName.replace('/', '__'));
  const names = (await fs.readdir(dir)).filter((name) => name.startsWith(`${label}-`));
  expect(names).toEqual([expect.stringMatching(new RegExp(`^${label}-\\d{8}\\.patch$`))]);
  return path.join(dir, names[0]);
}

beforeEach(() => {
  npmRuns.length = 0;
});

afterAll(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await fs.rm(ROOT, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
});

describe('syncMain', { timeout: 60_000 }, () => {
  beforeAll(() => {
    // The whole point: the floor's folder is under the temp SWARM_HOME, never a real office's.
    expect(mainDir('sync-test/repo-x').startsWith(path.join(ROOT, 'swarm home'))).toBe(true);
  });

  it('is null when there is no checkout yet', async () => {
    expect(await syncMain('sync-test/nothing-here', 'main', { touch: true })).toBeNull();
  });

  it('reports a checkout that is up to date', async () => {
    const r = await makeRepos();
    expect(await syncMain(r.fullName, 'main', { touch: true })).toBe('in sync');
  });

  it('fast-forwards a clean checkout that is behind', async () => {
    const r = await makeRepos();
    await pushUpstream(r, 2);
    const status = await syncMain(r.fullName, 'main', { touch: true });
    const short = await git(['rev-parse', '--short', 'HEAD'], { cwd: r.dir });
    expect(status).toBe(`updated to ${short}`);
    expect(await head(r.dir)).toBe(await head(r.upstream));
    expect(await fs.readFile(path.join(r.dir, 'notes.txt'), 'utf8')).toMatch(/^upstream/);
    expect(npmRuns).toEqual([]);
    expect(await syncMain(r.fullName, 'main', { touch: true })).toBe('in sync');
  });

  it('leaves local changes alone and reports them', async () => {
    const r = await makeRepos();
    await fs.writeFile(path.join(r.dir, 'README.md'), '# My work in progress\n');
    const before = await head(r.dir);
    await pushUpstream(r);
    expect(await syncMain(r.fullName, 'main', { touch: true })).toBe('1 behind: local changes in README.md');
    expect(await head(r.dir)).toBe(before);
    expect(await fs.readFile(path.join(r.dir, 'README.md'), 'utf8')).toBe('# My work in progress\n');
    expect(await git(['stash', 'list'], { cwd: r.dir })).toBe('');
  });

  it('names the first three changed files, then how many more', async () => {
    const r = await makeRepos();
    for (const f of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']) await commitFile(r.upstream, f, 'one\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: r.upstream });
    await syncMain(r.fullName, 'main', { touch: true });
    for (const f of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']) await fs.writeFile(path.join(r.dir, f), 'mine\n');
    await pushUpstream(r);
    expect(await syncMain(r.fullName, 'main', { touch: true })).toBe('1 behind: local changes in a.txt, b.txt, c.txt +2 more');
  });

  it('names the new path of a renamed file', async () => {
    const r = await makeRepos();
    await git(['mv', 'README.md', 'GUIDE.md'], { cwd: r.dir });
    await pushUpstream(r);
    expect(await syncMain(r.fullName, 'main', { touch: true })).toBe('1 behind: local changes in GUIDE.md');
  });

  it('names a changed file in a subfolder with forward slashes', async () => {
    const r = await makeRepos();
    await commitFile(r.upstream, path.join('src', 'app', 'main.ts'), 'one\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: r.upstream });
    await syncMain(r.fullName, 'main', { touch: true });
    await fs.writeFile(path.join(r.dir, 'src', 'app', 'main.ts'), 'mine\n');
    await pushUpstream(r);
    expect(await syncMain(r.fullName, 'main', { touch: true })).toBe('1 behind: local changes in src/app/main.ts');
  });

  it('names untracked files that are in the way', async () => {
    const r = await makeRepos();
    await fs.writeFile(path.join(r.dir, 'notes.txt'), 'my own notes\n');
    await pushUpstream(r);
    expect(await syncMain(r.fullName, 'main', { touch: true })).toBe('1 behind: local files are in the way: notes.txt');
    expect(await fs.readFile(path.join(r.dir, 'notes.txt'), 'utf8')).toBe('my own notes\n');
  });

  it('leaves a checkout on another branch alone', async () => {
    const r = await makeRepos();
    await git(['checkout', '-q', '-b', 'my-feature'], { cwd: r.dir });
    const before = await head(r.dir);
    expect(await syncMain(r.fullName, 'main', { touch: true })).toBe('on branch my-feature');
    await pushUpstream(r, 3);
    expect(await syncMain(r.fullName, 'main', { touch: true })).toBe('on branch my-feature (main is 3 commits ahead)');
    expect(await head(r.dir)).toBe(before);
    expect(await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: r.dir })).toBe('my-feature');
  });

  it('leaves a detached HEAD alone', async () => {
    const r = await makeRepos();
    await git(['checkout', '-q', '--detach'], { cwd: r.dir });
    const before = await head(r.dir);
    await pushUpstream(r);
    expect(await syncMain(r.fullName, 'main', { touch: true })).toBe('on a detached HEAD (main is 1 commit ahead)');
    expect(await head(r.dir)).toBe(before);
  });

  it('leaves a diverged checkout alone', async () => {
    const r = await makeRepos();
    await commitFile(r.dir, 'mine.txt', 'local only\n');
    const before = await head(r.dir);
    await pushUpstream(r, 2);
    expect(await syncMain(r.fullName, 'main', { touch: true })).toBe('diverged: local commits, and 2 commits to pull');
    expect(await head(r.dir)).toBe(before);
    await expect(fs.access(path.join(r.dir, 'notes.txt'))).rejects.toThrow();
  });

  it('only reports an update with touch: false', async () => {
    const r = await makeRepos();
    const before = await head(r.dir);
    await pushUpstream(r, 1);
    expect(await syncMain(r.fullName, 'main', { touch: false })).toBe('update ready (1 commit)');
    await pushUpstream(r, 1);
    expect(await syncMain(r.fullName, 'main', { touch: false })).toBe('update ready (2 commits)');
    expect(await head(r.dir)).toBe(before);
    // It fetched, so the checkout knows about the update; it just didn't take it.
    expect(await originMain(r.dir)).toBe(await head(r.upstream));
  });

  it('returns how far behind it is, and whether a fast-forward would catch up', async () => {
    const r = await makeRepos();
    expect(await sync(r.fullName, 'main', { touch: false })).toEqual({ status: 'in sync', behind: 0, updatable: false });
    await pushUpstream(r, 2);
    expect(await sync(r.fullName, 'main', { touch: false })).toEqual({ status: 'update ready (2 commits)', behind: 2, updatable: true });
    await git(['checkout', '-q', '-b', 'my-feature'], { cwd: r.dir });
    expect(await sync(r.fullName, 'main', { touch: false })).toMatchObject({ behind: 2, updatable: false });
    await git(['checkout', '-q', 'main'], { cwd: r.dir });
    expect(await sync(r.fullName, 'main', { touch: true })).toMatchObject({ behind: 0, updatable: false });
  });

  it('installs dependencies when package.json changed', async () => {
    const r = await makeRepos();
    await commitFile(r.upstream, 'package.json', '{ "name": "sync-test", "version": "2.0.0" }\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: r.upstream });
    const status = await syncMain(r.fullName, 'main', { touch: true });
    const short = await git(['rev-parse', '--short', 'HEAD'], { cwd: r.dir });
    expect(status).toBe(`updated to ${short} · dependencies installed`);
    expect(npmRuns).toEqual([{ cmd: process.platform === 'win32' ? 'cmd.exe' : 'npm', cwd: r.dir }]);
  });

  it('installs dependencies when the lockfile changed', async () => {
    const r = await makeRepos();
    await commitFile(r.upstream, 'package-lock.json', '{}\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: r.upstream });
    expect(await syncMain(r.fullName, 'main', { touch: true })).toMatch(/^updated to \w+ · dependencies installed$/);
    expect(npmRuns).toHaveLength(1);
  });

  it("doesn't install for a package.json in a subfolder", async () => {
    const r = await makeRepos();
    await commitFile(r.upstream, 'packages/app/package.json', '{}\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: r.upstream });
    expect(await syncMain(r.fullName, 'main', { touch: true })).toMatch(/^updated to \w+$/);
    expect(npmRuns).toEqual([]);
  });

  it('fast-forwards a Windows-style checkout with CRLF line endings', async () => {
    // core.autocrlf=true: the working tree has CRLF while the repo has LF, which must not count as local changes.
    const r = await makeRepos(['-c', 'core.autocrlf=true']);
    expect(await fs.readFile(path.join(r.dir, 'README.md'), 'utf8')).toBe('# Test\r\n');
    await commitFile(r.upstream, 'lines.txt', 'one\ntwo\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: r.upstream });
    expect(await syncMain(r.fullName, 'main', { touch: true })).toMatch(/^updated to \w+$/);
    expect(await head(r.dir)).toBe(await head(r.upstream));
    expect(await fs.readFile(path.join(r.dir, 'lines.txt'), 'utf8')).toBe('one\r\ntwo\r\n');
  });
});

describe('trimDesk', { timeout: 60_000 }, () => {
  const write = async (dir: string, file: string, content: string) => {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), content);
  };
  const present = (dir: string, rel: string) =>
    fs.access(path.join(dir, rel)).then(
      () => true,
      () => false,
    );

  /** A desk (a real worktree of the floor's checkout) with an install, build output and an untracked source file. */
  async function deskWithOutput() {
    const r = await makeRepos();
    await commitFile(r.upstream, '.gitignore', 'node_modules/\ndist/\ntest-results/\n.swarm-home/\n');
    await commitFile(r.upstream, 'src/main.ts', 'export const x = 1;\n');
    await commitFile(r.upstream, 'packages/app/index.ts', 'export {};\n');
    await commitFile(r.upstream, 'playwright-report/README.md', 'tracked on purpose\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: r.upstream });
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'ada-01df', 'swarm/issue-1-ada');
    expect(desk).toBe(deskDir(r.fullName, 'ada-01df'));
    await write(desk, 'node_modules/three/index.js', 'x'.repeat(1000));
    await write(desk, 'node_modules/.bin/vite', 'y'.repeat(200));
    await write(desk, 'packages/app/node_modules/left-pad/index.js', 'z'.repeat(300));
    await write(desk, 'dist/index.html', 'd'.repeat(50));
    await write(desk, 'test-results/run.json', '{}');
    await write(desk, '.swarm-home/demo-state.json', '{}');
    await write(desk, 'notes/draft.ts', 'work in progress\n');
    return { r, desk };
  }

  it('removes node_modules and build output, and nothing else', async () => {
    const { r, desk } = await deskWithOutput();
    const status = await git(['status', '--porcelain'], { cwd: desk });
    const worktrees = await git(['worktree', 'list', '--porcelain'], { cwd: r.dir });

    const result = await trimDesk(r.fullName, 'ada-01df');
    expect(result?.removed.sort()).toEqual(['.swarm-home', 'dist', 'node_modules', 'packages/app/node_modules', 'test-results']);
    expect(result?.skipped).toEqual([]);
    expect(result?.freed).toBe(1000 + 200 + 300 + 50 + 2 + 2);
    for (const gone of ['node_modules', 'packages/app/node_modules', 'dist', 'test-results', '.swarm-home']) expect(await present(desk, gone)).toBe(false);
    for (const kept of ['.git', 'README.md', 'src/main.ts', 'packages/app/index.ts', 'playwright-report/README.md', 'notes/draft.ts']) expect(await present(desk, kept)).toBe(true);
    expect(await git(['status', '--porcelain'], { cwd: desk })).toBe(status);
    expect(await git(['worktree', 'list', '--porcelain'], { cwd: r.dir })).toBe(worktrees);
    // Nothing is left behind in the trash.
    expect(await fs.readdir(path.join(path.dirname(path.dirname(desk)), 'trash'))).toEqual([]);

    expect(await trimDesk(r.fullName, 'ada-01df')).toEqual({ freed: 0, removed: [], skipped: [] });
  });

  it("removes output folders the project doesn't ignore, unless something in them is tracked", async () => {
    const { r, desk } = await deskWithOutput();
    await write(desk, 'dist-server/index.js', 'server');
    await write(desk, 'playwright-report/index.html', 'report');
    const result = await trimDesk(r.fullName, 'ada-01df');
    expect(result?.removed).toContain('dist-server');
    expect(result?.removed).not.toContain('playwright-report');
    expect(await present(desk, 'playwright-report/index.html')).toBe(true);
  });

  it('leaves a desk alone when its agent started a task before the lock came round', async () => {
    const { r, desk } = await deskWithOutput();
    let busy = false;
    const trim = trimDesk(r.fullName, 'ada-01df', () => !busy);
    busy = true; // the task started after the sweep decided, before the trim got the lock
    expect(await trim).toBeNull();
    expect(await present(desk, 'node_modules/three/index.js')).toBe(true);
    expect(await present(desk, 'dist/index.html')).toBe(true);
  });

  it('is null for a desk that does not exist', async () => {
    const r = await makeRepos();
    expect(await trimDesk(r.fullName, 'nobody')).toBeNull();
  });
});

describe('prepareDesk', { timeout: 60_000 }, () => {
  const realRm = fs.rm.bind(fs);
  const branchOf = (cwd: string) => git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });

  /** fs.rm as Windows does it while a process has the desk as its working directory: the folder itself stays. */
  function lockFolder(desk: string, { emptiesIt }: { emptiesIt: boolean }) {
    vi.spyOn(fs, 'rm').mockImplementation(async (p, opts) => {
      if (path.resolve(String(p)) !== desk) return realRm(p, opts);
      if (emptiesIt) for (const f of await fs.readdir(desk)) await realRm(path.join(desk, f), { recursive: true, force: true });
      throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${desk}'`), { code: 'EBUSY' });
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rebuilds a desk whose files are gone but whose locked, empty folder remains', async () => {
    const r = await makeRepos();
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'radia-404e', 'swarm/issue-108-radia');
    expect(desk).toBe(deskDir(r.fullName, 'radia-404e'));
    // What a failed rebuild left behind: everything inside deleted, the folder held open by the idle CLI.
    for (const f of await fs.readdir(desk)) await realRm(path.join(desk, f), { recursive: true, force: true });
    lockFolder(desk, { emptiesIt: true });
    expect(await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'radia-404e', 'swarm/issue-109-radia')).toBe(desk);
    expect(await branchOf(desk)).toBe('swarm/issue-109-radia');
    expect(await head(desk)).toBe(await originMain(r.dir));
    expect(await fs.readFile(path.join(desk, 'README.md'), 'utf8')).toMatch(/^# Test/);
  });

  it('clears a stale index.lock and reuses the desk in place, node_modules and all', async () => {
    const r = await makeRepos();
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'tim-1a2b', 'swarm/issue-108-tim');
    await fs.appendFile(path.join(r.dir, '.git', 'info', 'exclude'), '\nnode_modules/\n');
    await fs.mkdir(path.join(desk, 'node_modules', 'left-pad'), { recursive: true });
    await fs.writeFile(path.join(desk, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');
    // A git that died mid-command left its lock in the worktree's gitdir, 20 minutes ago.
    const gitdir = path.resolve(desk, (await fs.readFile(path.join(desk, '.git'), 'utf8')).replace('gitdir:', '').trim());
    const lock = path.join(gitdir, 'index.lock');
    await fs.writeFile(lock, '');
    const old = new Date(Date.now() - 20 * 60_000);
    await fs.utimes(lock, old, old);
    const notes: string[] = [];
    expect(await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'tim-1a2b', 'swarm/issue-109-tim', (t) => notes.push(t))).toBe(desk);
    expect(await branchOf(desk)).toBe('swarm/issue-109-tim');
    expect(await fs.readFile(path.join(desk, 'node_modules', 'left-pad', 'index.js'), 'utf8')).toBe('module.exports = 1;\n');
    await expect(fs.access(lock)).rejects.toThrow();
    expect(notes).toEqual([expect.stringMatching(/^Removed a stale git lock/)]);
  });

  it("says why it couldn't reuse a desk, and still refuses one whose files can't be removed", async () => {
    const r = await makeRepos();
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'ada-01df', 'swarm/issue-108-ada');
    // Reuse fails: the desk's .git points nowhere. (Replaced, not overwritten: git marks it hidden on Windows.)
    await realRm(path.join(desk, '.git'));
    await fs.writeFile(path.join(desk, '.git'), `gitdir: ${path.join(ROOT, 'nowhere')}\n`);
    lockFolder(desk, { emptiesIt: false });
    const notes: string[] = [];
    await expect(prepareDesk(r.fullName, { defaultBranch: 'main' }, 'ada-01df', 'swarm/issue-109-ada', (t) => notes.push(t))).rejects.toThrow(
      /^Could not clear the desk folder .*EBUSY.*A program started by the previous task is probably still running there\. Close it and try again\.$/,
    );
    expect(notes).toEqual([
      expect.stringMatching(/^Saving the desk's unfinished work failed: /),
      expect.stringMatching(/^Couldn't reuse the desk in place, so it's rebuilt: /),
    ]);
    expect(await fs.readFile(path.join(desk, 'README.md'), 'utf8')).toMatch(/^# Test/);
  });

  it("lets other desks fix a PR whose branch the author's desk has checked out, and leaves the author's desk alone (#199)", async () => {
    const r = await makeRepos();
    const branch = 'swarm/issue-192-barbara';
    // Barbara opened PR #198 and is still at her desk: the branch is checked out there, with work in progress.
    const barbara = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'barbara-1575', branch);
    await commitFile(barbara, 'feature.txt', 'barbara\n');
    await git(['push', '-q', 'origin', branch], { cwd: barbara });
    await git(['push', '-q', 'origin', 'HEAD:refs/pull/198/head'], { cwd: barbara });
    await fs.writeFile(path.join(barbara, 'README.md'), '# Test\nunsaved edit\n');
    const barbaraHead = await head(barbara);

    // Dennis's desk is reused in place; Ken's is new: both check the PR out detached, and both can push to it.
    const dennis = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'dennis-1234', 'swarm/issue-5-dennis');
    for (const [slug, file] of [['dennis-1234', 'fix-1.txt'], ['ken-5678', 'fix-2.txt']]) {
      const notes: string[] = [];
      const desk = await prepareDesk(r.fullName, { defaultBranch: 'main', pr: 198 }, slug, branch, (t) => notes.push(t));
      if (slug === 'dennis-1234') expect(desk).toBe(dennis);
      expect(await branchOf(desk)).toBe('HEAD');
      expect(await head(desk)).toBe(await git(['rev-parse', `origin/${branch}`], { cwd: r.dir }));
      expect(notes).toEqual([expect.stringContaining(`push with git push origin HEAD:${branch}`)]);
      await commitFile(desk, file, 'fixed\n');
      await git(['push', '-q', 'origin', `HEAD:${branch}`], { cwd: desk });
      await git(['push', '-q', '-f', 'origin', 'HEAD:refs/pull/198/head'], { cwd: desk }); // what GitHub does to the PR ref
      expect(await git(['ls-remote', 'origin', `refs/heads/${branch}`], { cwd: desk })).toMatch(new RegExp(`^${await head(desk)}\\s`));
    }

    // Barbara's desk: same branch, same commit, her unsaved edit still there.
    expect(await branchOf(barbara)).toBe(branch);
    expect(await head(barbara)).toBe(barbaraHead);
    expect(await fs.readFile(path.join(barbara, 'README.md'), 'utf8')).toBe('# Test\nunsaved edit\n');
    expect(await git(['rev-parse', branch], { cwd: r.dir })).toBe(barbaraHead);

    // Once she has moved on, her own desk takes the fix on the branch as usual, with everyone's commits.
    await git(['checkout', '-q', '--', 'README.md'], { cwd: barbara });
    await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'dennis-1234', 'swarm/issue-6-dennis');
    await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'ken-5678', 'swarm/issue-7-ken');
    const notes: string[] = [];
    await prepareDesk(r.fullName, { defaultBranch: 'main', pr: 198 }, 'barbara-1575', branch, (t) => notes.push(t));
    expect(notes).toEqual([]);
    expect(await branchOf(barbara)).toBe(branch);
    expect(await fs.readFile(path.join(barbara, 'fix-2.txt'), 'utf8')).toMatch(/^fixed\r?\n$/); // checked out by git: CRLF where autocrlf is on
  });

  it('saves a desk\'s new files, edits and unpushed commits before reusing it, in a patch named after its branch', async () => {
    const r = await makeRepos();
    await git(['push', '-q', 'origin', 'HEAD:refs/pull/7/head'], { cwd: r.upstream }); // PR #7, the desk's next job
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'margaret-5f3a', 'swarm/issue-172-margaret');
    await commitFile(desk, 'work.txt', 'not on GitHub yet\n'); // an unpushed commit
    await fs.writeFile(path.join(desk, 'README.md'), '# Test\nunfinished docs\n'); // an edit to a tracked file
    await fs.writeFile(path.join(desk, 'notes.txt'), 'a new, untracked file\n');
    const notes: string[] = [];
    expect(await prepareDesk(r.fullName, { defaultBranch: 'main', pr: 7 }, 'margaret-5f3a', 'qa/pr-7-margaret', (t) => notes.push(t))).toBe(desk);
    expect(await branchOf(desk)).toBe('qa/pr-7-margaret');
    const patch = await savedPatch(r.fullName, 'swarm-issue-172-margaret');
    expect(notes).toEqual([`Saved unfinished work from swarm/issue-172-margaret to ${patch}.`]);
    // The whole of what she left: the commit, the edit and the new file, and it applies cleanly where she started.
    const text = await fs.readFile(patch, 'utf8');
    expect(text).toContain('work.txt');
    expect(text).toContain('notes.txt');
    expect(text).toContain('unfinished docs');
    await git(['apply', '--check', patch], { cwd: r.upstream });
    await git(['apply', patch], { cwd: r.upstream });
    const read = async (...p: string[]) => (await fs.readFile(path.join(r.upstream, ...p), 'utf8')).replaceAll('\r\n', '\n'); // a system autocrlf may apply
    expect(await read('work.txt')).toBe('not on GitHub yet\n');
    expect(await read('README.md')).toBe('# Test\nunfinished docs\n');
    expect(await read('notes.txt')).toBe('a new, untracked file\n');
  });

  it('keeps ignored files out of a saved patch, and lets them survive the reuse', async () => {
    const r = await makeRepos();
    await commitFile(r.upstream, '.gitignore', 'node_modules/\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: r.upstream });
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'hank-88ab', 'swarm/issue-3-hank');
    await fs.mkdir(path.join(desk, 'node_modules', 'left-pad'), { recursive: true });
    await fs.writeFile(path.join(desk, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n'); // ignored: not saved
    await fs.writeFile(path.join(desk, 'README.md'), '# Test\nunfinished docs\n'); // the reason to save
    const notes: string[] = [];
    expect(await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'hank-88ab', 'swarm/issue-4-hank', (t) => notes.push(t))).toBe(desk);
    expect(notes).toHaveLength(1);
    const patch = await savedPatch(r.fullName, 'swarm-issue-3-hank');
    const text = await fs.readFile(patch, 'utf8');
    expect(text).toContain('unfinished docs');
    expect(text).not.toContain('node_modules');
    // The ignored install is still in the desk, warm for the next job.
    expect(await fs.readFile(path.join(desk, 'node_modules', 'left-pad', 'index.js'), 'utf8')).toBe('module.exports = 1;\n');
  });

  it('writes no patch for a clean desk, or for a desk on a qa/pr-* branch', async () => {
    const r = await makeRepos();
    await git(['push', '-q', 'origin', 'HEAD:refs/pull/7/head'], { cwd: r.upstream });
    // A clean desk has nothing to save on its second job.
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'ivan-0c21', 'swarm/issue-1-ivan');
    const notes: string[] = [];
    expect(await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'ivan-0c21', 'swarm/issue-2-ivan', (t) => notes.push(t))).toBe(desk);
    // A QA desk's branch is the PR's head: its edits belong to the PR, not to a saved patch.
    const qa = await prepareDesk(r.fullName, { defaultBranch: 'main', pr: 7 }, 'judith-9d4f', 'qa/pr-7-judith');
    await fs.writeFile(path.join(qa, 'README.md'), '# Test\nQA notes\n');
    expect(await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'judith-9d4f', 'swarm/issue-3-judith', (t) => notes.push(t))).toBe(qa);
    expect(notes).toEqual([]);
    expect(await fs.readdir(path.join(HOME_DIR, 'leftovers', r.fullName.replace('/', '__')), { withFileTypes: true }).catch(() => [])).toEqual([]);
  });

  it("writes no patch when a preview's desk is set up again", async () => {
    const r = await makeRepos();
    // A preview's install can leave new files and edits (a lockfile) behind: they are not anyone's work.
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'preview', 'swarm-preview');
    await fs.writeFile(path.join(desk, 'README.md'), '# Test\nchanged by an install\n');
    await fs.writeFile(path.join(desk, 'build.log'), 'a new file\n');
    const notes: string[] = [];
    expect(await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'preview', 'swarm-preview', (t) => notes.push(t))).toBe(desk);
    expect(notes).toEqual([]);
    expect(await fs.readdir(path.join(HOME_DIR, 'leftovers', r.fullName.replace('/', '__'))).catch(() => [])).toEqual([]);
  });

  it("writes no patch for a preview's desk that is detached, as another worktree holds swarm-preview", async () => {
    const repos = await makeRepos();
    // An older preview desk (under an old home, say) still has the branch out: this one is set up detached.
    await git(['worktree', 'add', '-q', '-b', 'swarm-preview', path.join(ROOT, 'old previews', `repo ${seq}`), 'origin/main'], { cwd: repos.dir });
    const desk = await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'preview', 'swarm-preview');
    expect(await branchOf(desk)).toBe('HEAD');
    await fs.writeFile(path.join(desk, 'README.md'), '# Test\nchanged by an install\n');
    await fs.writeFile(path.join(desk, 'build.log'), 'a new file\n');
    const notes: string[] = [];
    expect(await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'preview', 'swarm-preview', (text) => notes.push(text))).toBe(desk);
    expect(notes).toEqual([expect.stringContaining('swarm-preview is checked out at')]);
    expect(await fs.readdir(path.join(HOME_DIR, 'leftovers', repos.fullName.replace('/', '__'))).catch(() => [])).toEqual([]);
  });

  it('saves an unpushed merge with its conflict resolution, in a patch that applies where the branch was pushed', async () => {
    const repos = await makeRepos();
    const branch = 'swarm/issue-21-mia';
    const desk = await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'mia-6d1e', branch);
    await commitFile(desk, 'notes.txt', 'from the branch\n');
    await git(['push', '-q', 'origin', branch], { cwd: desk });
    await commitFile(repos.upstream, 'notes.txt', 'from main\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: repos.upstream });
    // The conflict fix: main merged into the branch, resolved by hand, committed, never pushed.
    await git(['fetch', '-q', 'origin'], { cwd: desk });
    await git(['merge', '-q', 'origin/main'], { cwd: desk }).catch(() => undefined);
    await fs.writeFile(path.join(desk, 'notes.txt'), 'resolved by hand\n');
    await git(['add', 'notes.txt'], { cwd: desk });
    await git(['commit', '-q', '--no-edit'], { cwd: desk });
    await fs.writeFile(path.join(desk, 'README.md'), '# Test\nan uncommitted edit\n');
    // The manager's config may turn merge diffs off, or the a/ and b/ prefixes: the patch must still apply as usual.
    await git(['config', 'log.diffMerges', 'off'], { cwd: desk });
    await git(['config', 'diff.noprefix', 'true'], { cwd: desk });
    const notes: string[] = [];
    expect(await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'mia-6d1e', 'swarm/issue-22-mia', (text) => notes.push(text))).toBe(desk);
    const patch = await savedPatch(repos.fullName, 'swarm-issue-21-mia');
    expect(notes).toEqual([`Saved unfinished work from ${branch} to ${patch}.`]);
    await git(['fetch', '-q', 'origin'], { cwd: repos.upstream });
    await git(['checkout', '-q', `origin/${branch}`], { cwd: repos.upstream });
    await git(['apply', patch], { cwd: repos.upstream });
    expect((await fs.readFile(path.join(repos.upstream, 'notes.txt'), 'utf8')).replaceAll('\r\n', '\n')).toBe('resolved by hand\n');
    expect((await fs.readFile(path.join(repos.upstream, 'README.md'), 'utf8')).replaceAll('\r\n', '\n')).toBe('# Test\nan uncommitted edit\n');
  });

  it('saves a new binary file byte for byte, though a textconv driver shows it as text', async () => {
    const repos = await makeRepos();
    const desk = await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'otto-7a1b', 'swarm/issue-70-otto');
    const bytes = Buffer.from([0, 1, 2, 97, 98, 99, 0, 255]);
    await fs.writeFile(path.join(desk, 'data.bin'), bytes);
    await fs.writeFile(path.join(desk, '.gitattributes'), '*.bin diff=shown\n');
    await git(['config', 'diff.shown.textconv', 'echo converted'], { cwd: desk });
    expect(await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'otto-7a1b', 'swarm/issue-71-otto')).toBe(desk);
    const patch = await savedPatch(repos.fullName, 'swarm-issue-70-otto');
    await git(['apply', patch], { cwd: repos.upstream });
    expect(await fs.readFile(path.join(repos.upstream, 'data.bin'))).toEqual(bytes);
  });

  it('saves files by their exact names: a leading space, a glob, pathspec magic, both sides of a staged rename', async () => {
    const repos = await makeRepos();
    const desk = await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'nell-2b7c', 'swarm/issue-8-nell');
    await fs.writeFile(path.join(desk, ' lead.txt'), 'leading space\n');
    // As a glob, [R]EADME.md is README.md too, over 25 MB here: only the small new file may go in.
    await fs.writeFile(path.join(desk, '[R]EADME.md'), 'a glob of a name\n');
    await fs.writeFile(path.join(desk, 'README.md'), Buffer.alloc(26 * 1024 * 1024, 1));
    if (process.platform !== 'win32') await fs.writeFile(path.join(desk, ':magic.txt'), 'pathspec magic\n'); // no ':' in Windows names
    await git(['mv', 'package.json', 'pkg.json'], { cwd: desk });
    const notes: string[] = [];
    expect(await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'nell-2b7c', 'swarm/issue-9-nell', (text) => notes.push(text))).toBe(desk);
    const patch = await savedPatch(repos.fullName, 'swarm-issue-8-nell');
    expect(notes).toEqual(['Left 1 file over 25 MB out of the saved work: README.md.', `Saved unfinished work from swarm/issue-8-nell to ${patch}.`]);
    expect((await fs.stat(patch)).size).toBeLessThan(64 * 1024);
    const text = await fs.readFile(patch, 'utf8');
    expect(text).toContain('leading space');
    expect(text).toContain('a glob of a name');
    if (process.platform !== 'win32') expect(text).toContain('pathspec magic');
    expect(text).toMatch(/diff --git a\/package\.json b\/package\.json\ndeleted file mode/);
    expect(text).toMatch(/diff --git a\/pkg\.json b\/pkg\.json\nnew file mode/);
  });

  it('saves a folder that became a file with each deletion once, in a patch that applies', async () => {
    const repos = await makeRepos();
    // The new file pkg's pathspec would take in every one of the 101 deleted files too (diffPathspecs excludes them).
    await fs.mkdir(path.join(repos.upstream, 'pkg'));
    for (let index = 0; index <= 100; index++) await fs.writeFile(path.join(repos.upstream, 'pkg', `f-${String(index).padStart(3, '0')}.txt`), `file ${index}\n`);
    await git(['add', 'pkg'], { cwd: repos.upstream });
    await git(['commit', '-q', '-m', 'add pkg'], { cwd: repos.upstream });
    await git(['push', '-q', 'origin', 'main'], { cwd: repos.upstream });
    const desk = await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'zora-5e2f', 'swarm/issue-40-zora');
    await fs.rm(path.join(desk, 'pkg'), { recursive: true });
    await fs.writeFile(path.join(desk, 'pkg'), 'a file now\n');
    expect(await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'zora-5e2f', 'swarm/issue-41-zora')).toBe(desk);
    const patch = await savedPatch(repos.fullName, 'swarm-issue-40-zora');
    expect((await fs.readFile(patch, 'utf8')).match(/^deleted file mode/gm)).toHaveLength(101);
    await git(['apply', patch], { cwd: repos.upstream });
    expect((await fs.readFile(path.join(repos.upstream, 'pkg'), 'utf8')).replaceAll('\r\n', '\n')).toBe('a file now\n');
  });

  it('leaves files over 25 MB out when a file became the folder they are in, and saves the rest in a patch that applies', async () => {
    const repos = await makeRepos();
    await commitFile(repos.upstream, 'pkg', 'a file\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: repos.upstream });
    const desk = await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'tomi-8a3c', 'swarm/issue-42-tomi');
    await fs.rm(path.join(desk, 'pkg'));
    await fs.mkdir(path.join(desk, 'pkg'));
    // Oversized files under the new folder, one staged and two not, next to a small one and an edit elsewhere.
    for (const name of ['huge-1.bin', 'huge-2.bin', 'huge-3.bin']) await fs.writeFile(path.join(desk, 'pkg', name), Buffer.alloc(26 * 1024 * 1024, 1));
    await fs.writeFile(path.join(desk, 'pkg', 'small.txt'), 'a small file\n');
    await git(['add', '--', 'pkg/huge-1.bin', 'pkg/small.txt'], { cwd: desk });
    await fs.writeFile(path.join(desk, 'README.md'), '# Test\nan edit beside the folder\n');
    const notes: string[] = [];
    expect(await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'tomi-8a3c', 'swarm/issue-43-tomi', (text) => notes.push(text))).toBe(desk);
    const patch = await savedPatch(repos.fullName, 'swarm-issue-42-tomi');
    expect(notes).toEqual([expect.stringMatching(/^Left 3 files over 25 MB out of the saved work: /), `Saved unfinished work from swarm/issue-42-tomi to ${patch}.`]);
    const text = await fs.readFile(patch, 'utf8');
    expect(text).not.toContain('huge-');
    // Where the desk started: the file pkg goes, the small file comes in its folder, and the edit lands.
    await git(['apply', patch], { cwd: repos.upstream });
    expect((await fs.readFile(path.join(repos.upstream, 'pkg', 'small.txt'), 'utf8')).replaceAll('\r\n', '\n')).toBe('a small file\n');
    expect((await fs.readFile(path.join(repos.upstream, 'README.md'), 'utf8')).replaceAll('\r\n', '\n')).toBe('# Test\nan edit beside the folder\n');
  });

  it('leaves a file over 25 MB out of the saved patch, and names it', async () => {
    const r = await makeRepos();
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'kim-31aa', 'swarm/issue-5-kim');
    await fs.writeFile(path.join(desk, 'dump.bin'), Buffer.alloc(26 * 1024 * 1024, 1));
    await fs.writeFile(path.join(desk, 'README.md'), '# Test\nunfinished docs\n');
    const notes: string[] = [];
    expect(await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'kim-31aa', 'swarm/issue-6-kim', (t) => notes.push(t))).toBe(desk);
    const patch = await savedPatch(r.fullName, 'swarm-issue-5-kim');
    expect(notes).toEqual(['Left 1 file over 25 MB out of the saved work: dump.bin.', `Saved unfinished work from swarm/issue-5-kim to ${patch}.`]);
    const text = await fs.readFile(patch, 'utf8');
    expect(text).toContain('unfinished docs');
    expect(text).not.toContain('dump.bin');
  });

  // Windows: making a symlink needs Developer Mode or admin rights.
  it.skipIf(process.platform === 'win32')('saves a symlink to a file over 25 MB, since git saves only the link', async () => {
    const repos = await makeRepos();
    const desk = await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'lena-4c9d', 'swarm/issue-60-lena');
    const target = path.join(ROOT, 'lena-big-target.bin');
    await fs.writeFile(target, Buffer.alloc(26 * 1024 * 1024, 1));
    await fs.symlink(target, path.join(desk, 'big-link'));
    const notes: string[] = [];
    expect(await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'lena-4c9d', 'swarm/issue-61-lena', (text) => notes.push(text))).toBe(desk);
    const patch = await savedPatch(repos.fullName, 'swarm-issue-60-lena');
    expect(notes).toEqual([`Saved unfinished work from swarm/issue-60-lena to ${patch}.`]);
    expect(await fs.readFile(patch, 'utf8')).toMatch(/diff --git a\/big-link b\/big-link\nnew file mode 120000/);
  });

  it('prunes saved patches older than 30 days when it saves a new one', async () => {
    const r = await makeRepos();
    const other = path.join(HOME_DIR, 'leftovers', 'someone__else');
    await fs.mkdir(other, { recursive: true });
    const old = path.join(other, 'swarm-issue-1-old-20200101.patch');
    const recent = path.join(other, 'swarm-issue-2-recent-20200101.patch');
    await fs.writeFile(old, 'old work\n');
    await fs.writeFile(recent, 'recent work\n');
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    await fs.utimes(old, daysAgo(31), daysAgo(31));
    await fs.utimes(recent, daysAgo(29), daysAgo(29));
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'lea-4b0c', 'swarm/issue-7-lea');
    await fs.writeFile(path.join(desk, 'README.md'), '# Test\nunfinished docs\n');
    await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'lea-4b0c', 'swarm/issue-8-lea');
    expect(await fs.readdir(other)).toEqual([path.basename(recent)]);
    expect(await fs.readdir(path.join(HOME_DIR, 'leftovers', r.fullName.replace('/', '__')))).toHaveLength(1);
  });

  it('saves a desk with a few hundred new files, in a patch that holds them all and applies cleanly', async () => {
    const r = await makeRepos();
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'pete-2c9d', 'swarm/issue-5-pete');
    await fs.mkdir(path.join(desk, 'batch'), { recursive: true });
    for (let i = 0; i < 250; i++) await fs.writeFile(path.join(desk, 'batch', `f-${String(i).padStart(3, '0')}.txt`), `file ${i}\n`);
    const notes: string[] = [];
    expect(await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'pete-2c9d', 'swarm/issue-6-pete', (t) => notes.push(t))).toBe(desk);
    expect(notes).toHaveLength(1);
    const patch = await savedPatch(r.fullName, 'swarm-issue-5-pete');
    const text = await fs.readFile(patch, 'utf8');
    expect((text.match(/new file mode/g) ?? []).length).toBe(250);
    expect(text).toContain('f-000.txt');
    expect(text).toContain('f-249.txt');
    // All 250 of them apply cleanly where the desk started from.
    await git(['apply', '--check', patch], { cwd: r.upstream });
    await git(['apply', patch], { cwd: r.upstream });
    expect((await fs.readdir(path.join(r.upstream, 'batch')))).toHaveLength(250);
  });

  it("doesn't save a desk whose work is already in the default branch, after a squash merge", async () => {
    const r = await makeRepos();
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'ada-9f4c', 'swarm/issue-91-ada');
    await commitFile(desk, 'feature.txt', 'the merged feature\n');
    await git(['push', '-q', 'origin', 'swarm/issue-91-ada'], { cwd: desk }); // the PR's branch, on GitHub
    // The office squash-merges the PR and deletes the branch: the default branch gets the same change, the branch is gone.
    await commitFile(r.upstream, 'feature.txt', 'the merged feature\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: r.upstream });
    await git(['push', '-q', 'origin', '--delete', 'swarm/issue-91-ada'], { cwd: r.upstream });
    const notes: string[] = [];
    expect(await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'ada-9f4c', 'swarm/issue-92-ada', (t) => notes.push(t))).toBe(desk);
    expect(await branchOf(desk)).toBe('swarm/issue-92-ada');
    expect(notes).toEqual([]);
    expect(await fs.readdir(path.join(HOME_DIR, 'leftovers', r.fullName.replace('/', '__')), { withFileTypes: true }).catch(() => [])).toEqual([]);
  });

  it('still saves a new file on a desk whose work is already merged, but not the merged commit', async () => {
    const r = await makeRepos();
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'babs-3e17', 'swarm/issue-44-babs');
    await commitFile(desk, 'feature.txt', 'the merged feature\n');
    await git(['push', '-q', 'origin', 'swarm/issue-44-babs'], { cwd: desk });
    await fs.writeFile(path.join(desk, 'notes.txt'), 'a new, untracked file\n');
    await commitFile(r.upstream, 'feature.txt', 'the merged feature\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: r.upstream });
    await git(['push', '-q', 'origin', '--delete', 'swarm/issue-44-babs'], { cwd: r.upstream });
    const notes: string[] = [];
    expect(await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'babs-3e17', 'swarm/issue-45-babs', (t) => notes.push(t))).toBe(desk);
    const patch = await savedPatch(r.fullName, 'swarm-issue-44-babs');
    expect(notes).toEqual([`Saved unfinished work from swarm/issue-44-babs to ${patch}.`]);
    const text = await fs.readFile(patch, 'utf8');
    expect(text).toContain('notes.txt');
    expect(text).not.toContain('feature.txt');
  });

  it('saves an unmerged commit to a name with a leading space, when a conflict leaves the squash check to its fallback', async () => {
    const repos = await makeRepos();
    await commitFile(repos.upstream, '  earlier.txt', 'base\n');
    await commitFile(repos.upstream, ' lead.txt', 'base\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: repos.upstream });
    const desk = await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'ivy-4d2e', 'swarm/issue-60-ivy');
    await commitFile(desk, ' lead.txt', 'from the branch\n');
    // Main changes the same file another way, so merge-tree can't merge them, and one that sorts before it: the first
    // name of each file list would lose its leading spaces to exec's trim.
    await commitFile(repos.upstream, '  earlier.txt', 'from main\n');
    await commitFile(repos.upstream, ' lead.txt', 'from main\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: repos.upstream });
    const notes: string[] = [];
    expect(await prepareDesk(repos.fullName, { defaultBranch: 'main' }, 'ivy-4d2e', 'swarm/issue-61-ivy', (text) => notes.push(text))).toBe(desk);
    const patch = await savedPatch(repos.fullName, 'swarm-issue-60-ivy');
    expect(notes).toEqual([`Saved unfinished work from swarm/issue-60-ivy to ${patch}.`]);
    expect(await fs.readFile(patch, 'utf8')).toContain('from the branch');
  });

  it('clears a stale index.lock before saving, so the save succeeds and keeps the new file', async () => {
    const r = await makeRepos();
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'gina-77d0', 'swarm/issue-12-gina');
    await fs.writeFile(path.join(desk, 'notes.txt'), 'a new, untracked file\n');
    // A git that died mid-command left its lock in the worktree's gitdir, 20 minutes ago.
    const gitdir = path.resolve(desk, (await fs.readFile(path.join(desk, '.git'), 'utf8')).replace('gitdir:', '').trim());
    const lock = path.join(gitdir, 'index.lock');
    await fs.writeFile(lock, '');
    const old = new Date(Date.now() - 20 * 60_000);
    await fs.utimes(lock, old, old);
    const notes: string[] = [];
    expect(await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'gina-77d0', 'swarm/issue-13-gina', (t) => notes.push(t))).toBe(desk);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatch(/^Removed a stale git lock/);
    expect(notes[1]).toMatch(/^Saved unfinished work from swarm\/issue-12-gina to /);
    await expect(fs.access(lock)).rejects.toThrow();
    const patch = await savedPatch(r.fullName, 'swarm-issue-12-gina');
    const text = await fs.readFile(patch, 'utf8');
    expect(text).toContain('notes.txt');
  });

  it('still reuses a desk when saving its work fails, and names the error', async () => {
    const r = await makeRepos();
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'ola-77f0', 'swarm/issue-1-ola');
    await fs.writeFile(path.join(desk, 'README.md'), '# Test\nunfinished docs\n');
    const exec = await import('#core/exec.ts');
    const original = exec.git;
    // The save's first read of the index fails; the reuse itself never asks the index for that.
    vi.spyOn(exec, 'git').mockImplementation((args, opts) =>
      args[0] === 'status' ? Promise.reject(new Error('boom: the index is sticky')) : original(args, opts),
    );
    const notes: string[] = [];
    expect(await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'ola-77f0', 'swarm/issue-2-ola', (t) => notes.push(t))).toBe(desk);
    expect(notes).toEqual(["Saving the desk's unfinished work failed: boom: the index is sticky"]);
    expect(await branchOf(desk)).toBe('swarm/issue-2-ola');
    expect(await head(desk)).toBe(await originMain(r.dir));
  });
});

describe('leftoversToPrune', () => {
  const day = 24 * 60 * 60 * 1000;
  const now = 100 * day;
  const patch = (file: string, bytes: number, ageDays: number) => ({ file, bytes, mtimeMs: now - ageDays * day });

  it('keeps everything within 30 days and the size cap', () => {
    expect(leftoversToPrune([patch('a', 10, 1), patch('b', 10, 29)], now, 'a', 30 * day, 100)).toEqual([]);
  });

  it('prunes patches older than the age limit', () => {
    expect(leftoversToPrune([patch('new', 10, 0), patch('old', 10, 31), patch('mid', 10, 10)], now, 'new', 30 * day, 100)).toEqual(['old']);
  });

  it('prunes oldest first past the size cap, every older one too, even one that would fit', () => {
    const patches = [patch('new', 40, 0), patch('b', 30, 1), patch('c', 50, 2), patch('d', 5, 3)];
    expect(leftoversToPrune(patches, now, 'new', 30 * day, 100)).toEqual(['c', 'd']);
  });

  it("never prunes the patch just saved, and one over the cap alone doesn't push the others out", () => {
    expect(leftoversToPrune([patch('new', 500, 0), patch('b', 60, 1), patch('c', 60, 2)], now, 'new', 30 * day, 100)).toEqual(['c']);
  });

  it('leaves an empty file, a name another save claimed and has yet to fill, to the age limit alone', () => {
    const patches = [patch('new', 40, 0), patch('b', 60, 0.2), patch('c', 10, 0.5), patch('claim', 0, 1), patch('d', 5, 2), patch('stale', 0, 31)];
    expect(leftoversToPrune(patches, now, 'new', 30 * day, 100)).toEqual(['c', 'd', 'stale']);
  });
});

describe('publishPatch', () => {
  const refused = (call: string) => Object.assign(new Error(`EPERM: operation not permitted, ${call}`), { code: 'EPERM' });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Three saves publishing under one name at once, as two offices on one SWARM_HOME can: no lock between them. */
  async function racingSaves() {
    const dir = await fs.mkdtemp(path.join(ROOT, 'publish-'));
    const staged = await Promise.all(['ada', 'bob', 'cy'].map(async (name) => {
      const file = path.join(dir, `${name}.staged`);
      await fs.writeFile(file, `work from ${name}\n`);
      return file;
    }));
    const published = await Promise.all(staged.map((file) => publishPatch(file, dir, 'swarm-issue-9-ada-20260615')));
    expect(published.map((file) => path.basename(file)).sort()).toEqual(['swarm-issue-9-ada-20260615-2.patch', 'swarm-issue-9-ada-20260615-3.patch', 'swarm-issue-9-ada-20260615.patch']);
    expect((await Promise.all(published.map((file) => fs.readFile(file, 'utf8')))).sort()).toEqual(['work from ada\n', 'work from bob\n', 'work from cy\n']);
  }

  it('gives saves racing for one name a name each, none over another', racingSaves);

  it('does so on a file system without hard links too', async () => {
    vi.spyOn(fs, 'link').mockRejectedValue(refused('link'));
    await racingSaves();
  });

  it('frees the name it claimed when the patch cannot be moved onto it', async () => {
    const dir = await fs.mkdtemp(path.join(ROOT, 'publish-'));
    const staged = path.join(dir, 'ada.staged');
    await fs.writeFile(staged, 'work from ada\n');
    vi.spyOn(fs, 'link').mockRejectedValue(refused('link'));
    vi.spyOn(fs, 'rename').mockRejectedValue(refused('rename'));
    await expect(publishPatch(staged, dir, 'swarm-issue-9-ada-20260615')).rejects.toThrow(/rename/);
    expect(await fs.readdir(dir)).toEqual(['ada.staged']);
  });

  it('keeps its claim when another office prunes and saves before the patch is renamed onto it', async () => {
    const dir = await fs.mkdtemp(path.join(ROOT, 'publish-'));
    const base = 'swarm-issue-9-ada-20260615';
    const stage = async (name: string, text: string) => {
      const file = path.join(dir, name);
      await fs.writeFile(file, text);
      return file;
    };
    const ours = await stage('ada.staged', 'work from ada\n');
    vi.spyOn(fs, 'link').mockRejectedValue(refused('link'));
    const realRename = fs.rename.bind(fs);
    let theirs = '';
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      // Between the claim and the rename, another office saves patches newer than the claim that fill the cap,
      // prunes, and saves under the same name again.
      const later = new Date(Date.now() + 60_000);
      for (const [name, bytes] of [['bob-20260615.patch', 60], ['cy-20260615.patch', 50]] as const) {
        await fs.writeFile(path.join(dir, name), 'x'.repeat(bytes));
        await fs.utimes(path.join(dir, name), later, later);
      }
      const patches = await Promise.all((await fs.readdir(dir)).filter((name) => name.endsWith('.patch')).map(async (name) => {
        const stat = await fs.stat(path.join(dir, name));
        return { file: path.join(dir, name), bytes: stat.size, mtimeMs: stat.mtimeMs };
      }));
      for (const file of leftoversToPrune(patches, Date.now(), path.join(dir, 'bob-20260615.patch'), 30 * 24 * 60 * 60 * 1000, 100)) await fs.rm(file);
      theirs = await publishPatch(await stage('dan.staged', 'work from dan\n'), dir, base);
      return realRename(from, to);
    });
    const published = await publishPatch(ours, dir, base);
    expect(published).not.toBe(theirs);
    expect(await fs.readFile(published, 'utf8')).toBe('work from ada\n');
    expect(await fs.readFile(theirs, 'utf8')).toBe('work from dan\n');
  });

  it("reports the rename's error when the claimed name cannot be freed either", async () => {
    const dir = await fs.mkdtemp(path.join(ROOT, 'publish-'));
    const staged = path.join(dir, 'ada.staged');
    await fs.writeFile(staged, 'work from ada\n');
    vi.spyOn(fs, 'link').mockRejectedValue(refused('link'));
    vi.spyOn(fs, 'rename').mockRejectedValue(refused('rename'));
    vi.spyOn(fs, 'rm').mockRejectedValue(Object.assign(new Error('EBUSY: resource busy or locked, unlink'), { code: 'EBUSY' }));
    await expect(publishPatch(staged, dir, 'swarm-issue-9-ada-20260615')).rejects.toThrow(/EPERM.*rename/);
  });
});

describe('saveLeftoverPatch', () => {
  const base = 'machine-a1b2c3d4-20260615';
  const leftoversOf = (fullName: string) => path.join(HOME_DIR, 'leftovers', fullName.replace('/', '__'));

  it('publishes the whole body at <base>.patch', async () => {
    const fullName = 'leftover-test/whole';
    const body = Buffer.from('From abc\n+work\né\0binary tail');
    const file = await saveLeftoverPatch(fullName, base, body);
    expect(file).toBe(path.join(leftoversOf(fullName), `${base}.patch`));
    expect((await fs.readFile(file)).equals(body)).toBe(true);
  });

  it('gives two concurrent saves of one base a name each, with their own bytes, and leaves no .tmp- entry', async () => {
    const fullName = 'leftover-test/race';
    const files = await Promise.all([saveLeftoverPatch(fullName, base, Buffer.from('work one\n')), saveLeftoverPatch(fullName, base, Buffer.from('work two\n'))]);
    expect(files.map((file) => path.basename(file)).sort()).toEqual([`${base}-2.patch`, `${base}.patch`]);
    expect((await Promise.all(files.map((file) => fs.readFile(file, 'utf8')))).sort()).toEqual(['work one\n', 'work two\n']);
    expect((await fs.readdir(leftoversOf(fullName))).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
  });

  it('rejects an empty body and writes nothing', async () => {
    const fullName = 'leftover-test/empty';
    await expect(saveLeftoverPatch(fullName, base, Buffer.alloc(0))).rejects.toThrow(/empty/);
    expect(await fs.readdir(leftoversOf(fullName)).catch(() => [])).toEqual([]);
  });

  it('drops the patches a later save pruned from survivors', async () => {
    const fullName = 'leftover-test/survivors';
    const first = await saveLeftoverPatch(fullName, base, Buffer.from('old work\n'));
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    await fs.utimes(first, old, old);
    const second = await saveLeftoverPatch(fullName, `${base}-b`, Buffer.from('new work\n'));
    expect(await survivors([first, second])).toEqual([second]);
  });
});

describe('byCommandLength', () => {
  const cost = (run: string[]) => run.reduce((total, arg) => total + arg.length + 3, 0);

  it('splits 100 long paths that would pass the Windows command line into runs within the budget, in order', () => {
    const paths = Array.from({ length: 100 }, (_unused, index) => `${'deep/'.repeat(70)}file-${index}.txt`);
    expect(paths.join(' ').length).toBeGreaterThan(32_767);
    const runs = byCommandLength(paths.map((file) => [file]));
    expect(runs.length).toBeGreaterThan(1);
    for (const run of runs) expect(cost(run)).toBeLessThanOrEqual(16_000);
    expect(runs.flat()).toEqual(paths);
  });

  it("keeps a path's excludes in its run, and gives a path over the budget a run of its own", () => {
    const runs = byCommandLength([['a', 'b'], ['c'.repeat(50)], ['d', 'e']], 40);
    expect(runs).toEqual([['a', 'b'], ['c'.repeat(50)], ['d', 'e']]);
    expect(byCommandLength([])).toEqual([]);
  });
});

describe('diffPathspecs', () => {
  it('gives a path with others under it a run of its own that excludes them, and lists those by name once', () => {
    expect(diffPathspecs(['pkg/a.txt', 'pkg', 'pkg/deep/b.txt', 'pkgx/c.txt', 'other.txt', 'other.txt'])).toEqual([
      [':(literal)pkg', ':(exclude,literal)pkg/'],
      [':(literal)pkg/a.txt', ':(literal)pkg/deep/b.txt', ':(literal)pkgx/c.txt', ':(literal)other.txt'],
    ]);
  });

  it('keeps every run within the command line when a file became a folder of many oversized files', () => {
    const huge = Array.from({ length: 200 }, (_unused, index) => `pkg/${'very-long-name-'.repeat(12)}${index}.bin`);
    const runs = diffPathspecs(['pkg', 'src/edit.ts'], huge);
    expect(runs).toEqual([[':(literal)pkg', ':(exclude,literal)pkg/'], [':(literal)src/edit.ts']]);
    expect(huge.join(' ').length).toBeGreaterThan(32_767);
  });

  it('runs by name only when nothing is under another path', () => {
    expect(diffPathspecs(['a/b.txt', 'a/c.txt', ' lead.txt'])).toEqual([[':(literal)a/b.txt', ':(literal)a/c.txt', ':(literal) lead.txt']]);
  });
});

describe('branchHolder', () => {
  const wt = (p: string, branch: string | null) => ({ path: path.resolve(p), branch, locked: false });
  it('names the other worktree that has the branch, never the desk itself', () => {
    const list = [wt('main', 'main'), wt('desks/barbara', 'swarm/issue-1-barbara'), wt('desks/dennis', null)];
    expect(branchHolder(list, 'swarm/issue-1-barbara', 'desks/dennis')).toBe(path.resolve('desks/barbara'));
    expect(branchHolder(list, 'swarm/issue-1-barbara', 'desks/barbara')).toBeNull();
    expect(branchHolder(list, 'main', 'desks/dennis')).toBe(path.resolve('main'));
    expect(branchHolder(list, 'swarm/issue-2-ken', 'desks/dennis')).toBeNull();
  });
});

describe('blocking files', () => {
  it('reads the paths from porcelain status, including a first line whose leading space was trimmed', () => {
    const porcelain = ['M package-lock.json', 'MM README.md', 'M  src/app.ts', 'R  old name.md -> docs/new name.md', 'R  "a -> b.md" -> c.md'].join('\n');
    expect(porcelainPaths(porcelain)).toEqual(['package-lock.json', 'README.md', 'src/app.ts', 'docs/new name.md', 'c.md']);
    expect(porcelainPaths('')).toEqual([]);
  });

  it('reads the files a failed merge says it would overwrite', () => {
    const stderr = [
      'error: The following untracked working tree files would be overwritten by merge:',
      '\tnotes.txt',
      '\tsrc/new.ts',
      'Please move or remove them before you merge.',
      'Aborting',
    ].join('\n');
    expect(overwrittenPaths(stderr)).toEqual(['notes.txt', 'src/new.ts']);
    expect(overwrittenPaths('fatal: Not possible to fast-forward, aborting.')).toEqual([]);
  });

  it('lists the first three, then how many more, in about 120 characters', () => {
    expect(fileList(['a'])).toBe('a');
    expect(fileList(['a', 'b', 'c'])).toBe('a, b, c');
    expect(fileList(['a', 'b', 'c', 'd', 'e'])).toBe('a, b, c +2 more');
    const long = `${'x'.repeat(70)}.ts`;
    expect(fileList([long, long, long])).toBe(`${long} +2 more`);
    const huge = fileList([`${'deep/'.repeat(40)}file.ts`]);
    expect(huge.length).toBe(120);
    expect(huge.endsWith('/file.ts')).toBe(true);
  });
});

describe('leftoversInDesk', () => {
  const desk = '/Users/ada/.cubefarm/workspaces/me__app/desks/ada-01df';
  const keep = { pids: [300], markers: ['/Users/ada/.cubefarm/sessions', '/Users/ada/.cubefarm/bin'] };

  it("finds what an agent left running in its desk, but never an agent's own CLI or the office's processes", () => {
    const listing = [
      `  101 node ${desk}/node_modules/.bin/vite --port 5401`, // a dev server it left: a leftover
      `  102 /bin/zsh -c cd ${desk} && npm test`, // a command still running there
      `  103 node /opt/homebrew/bin/codex -c notify=["node","/Users/ada/.cubefarm/bin/notify.cjs"] -c developer_instructions="Your worktree: ${desk}"`,
      `  104 /opt/homebrew/lib/codex/codex -c notify=["node","/Users/ada/.cubefarm/bin/notify.cjs"] -c developer_instructions="Your worktree: ${desk}"`,
      `  300 node /Users/ada/project/${desk}`, // spared by pid
      '  105 node /somewhere/else/server.js',
    ].join('\n');
    expect(leftoversInDesk(listing, desk, keep)).toEqual([101, 102]);
  });

  it('recognises Windows paths as Codex escapes them in its command line', () => {
    const winDesk = String.raw`C:\Users\Ada\.cubefarm\workspaces\me__app\desks\ada-01df`;
    const winKeep = { pids: [], markers: [String.raw`C:\Users\Ada\.cubefarm\bin`] };
    const escaped = (s: string) => s.replaceAll('\\', '\\\\'); // how -c values carry a path (JSON strings)
    const listing = [
      `  7 codex.exe -c notify=["node","${escaped(String.raw`C:\Users\Ada\.cubefarm\bin\notify.cjs`)}"] -c developer_instructions="Your worktree: ${escaped(winDesk)}"`,
      `  8 node ${winDesk}\\server.js`,
    ].join('\n');
    expect(leftoversInDesk(listing, winDesk, winKeep)).toEqual([8]);
  });
});

describe('planSweep', () => {
  const top = path.parse(process.cwd()).root;
  const root = path.join(top, 'home', 'ada', '.cubefarm', 'workspaces');
  const desks = path.join(root, 'me__app', 'desks');
  const oldDesks = path.join(top, 'home', 'ada', '.office-swarm', 'workspaces', 'me__app', 'desks');
  const main = path.join(top, 'projects', 'app');
  const wt = (p: string, branch: string | null = null, locked = false) => ({ path: p, branch, locked });
  const keep = { desks: ['ada-1', 'preview'], branches: ['swarm/issue-9-ada', 'swarm/issue-4-open'] };

  it("removes desks nobody uses, here and under an older home, but never the manager's worktrees or branches", () => {
    const plan = planSweep(
      {
        fullName: 'me/app',
        root,
        worktrees: [
          wt(main, 'main'),
          wt(path.join(desks, 'ada-1'), 'swarm/issue-9-ada'),
          wt(path.join(desks, 'preview'), 'swarm-preview'),
          wt(path.join(desks, 'bob-2'), 'swarm/issue-5-bob'),
          wt(path.join(oldDesks, 'ada-1'), 'swarm/issue-2-ada'), // a current agent's slug, but in the old home
          wt(path.join(desks, 'held-3'), 'swarm/issue-6-held', true), // locked by someone: left alone
          wt(path.join(top, 'projects', 'app-feature'), 'swarm/issue-7-manual'), // the manager's own worktree
          wt(path.join(root, 'other__repo', 'desks', 'x'), 'swarm/issue-8-x'), // another floor's desk
          wt(path.join(top, 'tmp', 'workspaces', 'me__app', 'desks', 'y')), // not under an office home
        ],
        branches: [
          'main',
          'fix/my-work',
          'swarm/issue-1-old',
          'qa/pr-3-x',
          'swarm/issue-9-ada',
          'swarm/issue-4-open',
          'swarm/issue-5-bob',
          'swarm/issue-2-ada',
          'swarm/issue-6-held',
          'swarm/issue-7-manual',
          'swarm-preview',
        ],
        folders: ['ada-1', 'preview', 'bob-2', 'stray', 'eve-5'],
      },
      { ...keep, desks: [...keep.desks, 'eve-5'] },
    );
    expect(plan.worktrees.map((w) => w.path)).toEqual([path.join(desks, 'bob-2'), path.join(oldDesks, 'ada-1')]);
    expect(plan.folders).toEqual(['stray']);
    expect(plan.branches).toEqual(['swarm/issue-1-old', 'qa/pr-3-x', 'swarm/issue-5-bob', 'swarm/issue-2-ada']);
  });

  it('never removes the main worktree, even where a desk would be', () => {
    const plan = planSweep({ fullName: 'me/app', root, worktrees: [wt(path.join(desks, 'odd'), 'swarm/issue-1-a')], branches: ['swarm/issue-1-a'], folders: [] }, keep);
    expect(plan).toEqual({ worktrees: [], folders: [], branches: [] });
  });

  it.runIf(process.platform === 'win32')('matches Windows paths whatever their case', () => {
    const upper = desks.toUpperCase();
    const plan = planSweep({ fullName: 'Me/App', root, worktrees: [wt(main), wt(path.join(upper, 'ADA-1')), wt(path.join(upper, 'bob-2'))], branches: [], folders: [] }, keep);
    expect(plan.worktrees.map((w) => w.path)).toEqual([path.join(upper, 'bob-2')]);
  });

  it('reads git worktree list --porcelain', () => {
    const porcelain = ['worktree /projects/app', 'HEAD 1111', 'branch refs/heads/main', '', 'worktree /home/ada/desks/x', 'HEAD 2222', 'detached', '', 'worktree /home/ada/desks/y', 'HEAD 3333', 'branch refs/heads/qa/pr-3-y', 'locked', ''].join('\n');
    expect(parseWorktrees(porcelain)).toEqual([
      { path: path.resolve('/projects/app'), branch: 'main', locked: false },
      { path: path.resolve('/home/ada/desks/x'), branch: null, locked: false },
      { path: path.resolve('/home/ada/desks/y'), branch: 'qa/pr-3-y', locked: true },
    ]);
  });
});

describe('sweepDesks', { timeout: 120_000 }, () => {
  const branchesOf = async (cwd: string) => (await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd })).split(/\r?\n/).sort();
  // Compared as real paths: git may spell a temp folder differently (8.3 names on Windows, symlinks on macOS).
  const reals = async (ps: string[]) => (await Promise.all(ps.map((p) => fs.realpath(p)))).sort();
  const worktreesOf = async (cwd: string) => reals(parseWorktrees(await git(['worktree', 'list', '--porcelain'], { cwd })).map((w) => w.path));
  const isDir = (p: string) => fs.stat(p).then((s) => s.isDirectory(), () => false);
  const nothing = { desks: 0, folders: 0, branches: 0, patches: [], skipped: [] };

  beforeAll(() => {
    expect(WORKSPACE_ROOT.startsWith(path.join(ROOT, 'swarm home'))).toBe(true);
  });

  it('removes old desks, stray folders and finished branches, keeps what is in use, and saves unpushed work first', async () => {
    const r = await makeRepos([], true);
    const base = { defaultBranch: 'main' };
    const ada = await prepareDesk(r.fullName, base, 'ada-1234', 'swarm/issue-9-ada'); // a current agent
    const bob = await prepareDesk(r.fullName, base, 'bob-5678', 'swarm/issue-5-bob'); // left long ago, clean
    const dan = await prepareDesk(r.fullName, base, 'dan-9999', 'swarm/issue-7-dan'); // left with work on no remote branch
    await commitFile(dan, path.join('src', 'feature.ts'), 'export const x = 1;\n\n');
    await fs.writeFile(path.join(dan, 'README.md'), '# Test\n\nUnfinished docs\n');
    await fs.writeFile(path.join(dan, 'scratch.txt'), 'untracked notes\n'); // a new file, too
    // A desk from before the rename, under the old home.
    const oldDesk = path.join(ROOT, 'old home', '.office-swarm', 'workspaces', r.fullName.replace('/', '__'), 'desks', 'cara-0001');
    await git(['worktree', 'add', '-q', '-b', 'swarm/issue-6-cara', oldDesk, 'origin/main'], { cwd: r.dir });
    // The manager's own worktree and branches.
    const mine = path.join(ROOT, 'projects', `repo ${seq} feature`);
    await git(['worktree', 'add', '-q', '-b', 'feature/mine', mine, 'origin/main'], { cwd: r.dir });
    for (const b of ['swarm/issue-1-old', 'qa/pr-3-x', 'fix/my-work', 'swarm/issue-4-open']) await git(['branch', b, 'origin/main'], { cwd: r.dir });
    // A stray folder, and the folder of a current agent whose worktree isn't made yet.
    const desks = path.dirname(deskDir(r.fullName, 'x'));
    await fs.mkdir(path.join(desks, 'stray'), { recursive: true });
    await fs.writeFile(path.join(desks, 'stray', 'left.txt'), 'x\n');
    await fs.mkdir(path.join(desks, 'eve-0000'), { recursive: true });

    // swarm/issue-4-open is an open PR's head.
    const keep = { desks: ['ada-1234', 'eve-0000', 'preview'], branches: ['swarm/issue-9-ada', 'swarm/issue-4-open'] };
    const result = await sweepDesks(r.fullName, keep);

    expect(result).toMatchObject({ desks: 3, folders: 1, branches: 5, skipped: [] });
    expect(await worktreesOf(r.dir)).toEqual(await reals([r.dir, ada, mine]));
    for (const gone of [bob, dan, oldDesk, path.join(desks, 'stray')]) expect(await isDir(gone)).toBe(false);
    for (const kept of [ada, mine, path.join(desks, 'eve-0000')]) expect(await isDir(kept)).toBe(true);
    expect(await branchesOf(r.dir)).toEqual(['feature/mine', 'fix/my-work', 'main', 'swarm/issue-4-open', 'swarm/issue-9-ada']);

    // Dan's commit, uncommitted change and new file are in one patch that applies cleanly where Dan started from.
    expect(result.patches).toEqual([await savedPatch(r.fullName, 'dan-9999')]);
    expect(await fs.readFile(result.patches[0], 'utf8')).toContain('scratch.txt');
    await git(['apply', '--check', result.patches[0]], { cwd: r.upstream });
    await git(['apply', result.patches[0]], { cwd: r.upstream });
    const text = async (...p: string[]) => (await fs.readFile(path.join(r.upstream, ...p), 'utf8')).replaceAll('\r\n', '\n'); // a system autocrlf may apply
    expect(await text('src', 'feature.ts')).toBe('export const x = 1;\n\n');
    expect(await text('README.md')).toBe('# Test\n\nUnfinished docs\n');
    expect(await text('scratch.txt')).toBe('untracked notes\n');

    // Nothing left to do the second time.
    expect(await sweepDesks(r.fullName, keep)).toEqual(nothing);
    expect(await branchesOf(r.dir)).toHaveLength(5);
  });

  it('reports only the patches still there, when a later save in the sweep pruned an earlier one', async () => {
    const repos = await makeRepos([], true);
    for (const [slug, branch] of [['fay-1111', 'swarm/issue-11-fay'], ['gus-2222', 'swarm/issue-12-gus']]) {
      const desk = await prepareDesk(repos.fullName, { defaultBranch: 'main' }, slug, branch);
      await fs.writeFile(path.join(desk, 'notes.txt'), `unfinished by ${slug}\n`);
    }
    // A month on by the prune's clock: the second save prunes the first one's patch as too old.
    const monthOn = Date.now() + 31 * 24 * 60 * 60 * 1000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(monthOn);
    const result = await sweepDesks(repos.fullName, { desks: [], branches: [] }).finally(() => now.mockRestore());
    expect(result).toMatchObject({ desks: 2, skipped: [] });
    const dir = path.join(HOME_DIR, 'leftovers', repos.fullName.replace('/', '__'));
    expect(result.patches).toEqual((await fs.readdir(dir)).map((name) => path.join(dir, name)));
    expect(result.patches).toHaveLength(1);
  });

  it.runIf(process.platform === 'win32')('skips a desk some process still works in, and removes it on a later sweep', async () => {
    const r = await makeRepos([], true);
    const bob = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'bob-5678', 'swarm/issue-5-bob');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { cwd: bob, windowsHide: true, stdio: 'ignore' });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const first = await sweepDesks(r.fullName, { desks: [], branches: [] });
      expect(first).toMatchObject({ desks: 0, branches: 0, skipped: [await fs.realpath(bob)] });
      expect(await isDir(bob)).toBe(true);
      expect(await branchesOf(r.dir)).toContain('swarm/issue-5-bob');
    } finally {
      child.kill();
      await exited;
    }
    expect(await sweepDesks(r.fullName, { desks: [], branches: [] })).toMatchObject({ desks: 1, branches: 1, skipped: [] });
    expect(await isDir(bob)).toBe(false);
  });

  it('does nothing without a checkout', async () => {
    expect(await sweepDesks('sync-test/nothing-here', { desks: [], branches: [] })).toEqual(nothing);
  });

  it('lets a desk go from the project folder after the floor stopped pointing at it (a disconnect)', async () => {
    const r = await makeRepos([], true);
    const desk = await prepareDesk(r.fullName, { defaultBranch: 'main' }, 'ada-1234', 'swarm/issue-9-ada');
    const main = mainDir(r.fullName);
    setLocalPath(r.fullName, null); // disconnectRepo does this before the let-go's clean-up runs
    await removeDesk(r.fullName, 'ada-1234', main);
    expect(await worktreesOf(r.dir)).toEqual(await reals([r.dir]));
    expect(await isDir(desk)).toBe(false);
  });
});

describe("agents' machines", { timeout: 60_000 }, () => {
  const realPaths = async (ps: string[]) => (await Promise.all(ps.map((p) => fs.realpath(p)))).sort();
  const worktrees = async (cwd: string) => realPaths(parseWorktrees(await git(['worktree', 'list', '--porcelain'], { cwd })).map((w) => w.path));
  const branches = async (cwd: string) => (await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd })).split(/\r?\n/).filter(Boolean).sort();
  const isDir = (p: string) => fs.stat(p).then((st) => st.isDirectory(), () => false);

  it("works in a clone of its own, never a worktree of the floor's checkout", async () => {
    const r = await makeRepos();
    const desk = await prepareMachineDesk('ada00001', r.fullName, { defaultBranch: 'main' }, 'swarm/issue-1-ada');
    expect(desk).toBe(machineDesk('ada00001', r.fullName));
    expect(await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: desk })).toBe('swarm/issue-1-ada');
    expect(await head(desk)).toBe(await originMain(r.dir));
    expect(await machineHead('ada00001', r.fullName)).toBe(await originMain(r.dir));
    expect(await worktrees(r.dir)).toEqual(await realPaths([r.dir])); // the floor's checkout knows nothing of it
    expect(await git(['remote', 'get-url', 'origin'], { cwd: desk })).toBe(await git(['remote', 'get-url', 'origin'], { cwd: r.dir }));
    // borrowed objects are copied, not linked: the clone stands on its own
    const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: desk });
    expect(await fs.readFile(path.join(common, 'objects', 'info', 'alternates'), 'utf8').catch(() => '')).toBe('');
    expect(await listMachines()).toContain('ada00001');
  });

  it('reuses its worktree from task to task, at the latest commit', async () => {
    const r = await makeRepos();
    await commitFile(r.upstream, '.gitignore', 'node_modules/\n');
    await git(['push', '-q', 'origin', 'main'], { cwd: r.upstream });
    const desk = await prepareMachineDesk('ada00002', r.fullName, { defaultBranch: 'main' }, 'swarm/issue-1-ada');
    await fs.mkdir(path.join(desk, 'node_modules'), { recursive: true });
    await fs.writeFile(path.join(desk, 'node_modules', 'kept.js'), 'warm');
    await pushUpstream(r);
    expect(await prepareMachineDesk('ada00002', r.fullName, { defaultBranch: 'main' }, 'swarm/issue-2-ada')).toBe(desk);
    expect(await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: desk })).toBe('swarm/issue-2-ada');
    expect(await head(desk)).toBe(await git(['rev-parse', 'main'], { cwd: r.upstream }));
    expect(await fs.readFile(path.join(desk, 'node_modules', 'kept.js'), 'utf8')).toBe('warm');
  });

  it('saves unfinished work before a new job, in a patch named after the branch it was on', async () => {
    const r = await makeRepos();
    await git(['push', '-q', 'origin', 'HEAD:refs/pull/7/head'], { cwd: r.upstream });
    const desk = await prepareMachineDesk('margaret00007', r.fullName, { defaultBranch: 'main' }, 'swarm/issue-172-margaret');
    await commitFile(desk, 'work.txt', 'not on GitHub yet\n');
    await fs.writeFile(path.join(desk, 'notes.txt'), 'a new, untracked file\n');
    const notes: string[] = [];
    expect(await prepareMachineDesk('margaret00007', r.fullName, { defaultBranch: 'main', pr: 7 }, 'qa/pr-7-margaret', (t) => notes.push(t))).toBe(desk);
    expect(await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: desk })).toBe('qa/pr-7-margaret');
    const patch = await savedPatch(r.fullName, 'swarm-issue-172-margaret');
    expect(notes).toEqual([`Saved unfinished work from swarm/issue-172-margaret to ${patch}.`]);
    const text = await fs.readFile(patch, 'utf8');
    expect(text).toContain('work.txt');
    expect(text).toContain('notes.txt');
  });

  it('saves two machines on one branch at the same time to two patches, neither over the other', { timeout: 120_000 }, async () => {
    const repos = await makeRepos();
    const machines = ['ada00030', 'bob00030'];
    for (const machine of machines) {
      const desk = await prepareMachineDesk(machine, repos.fullName, { defaultBranch: 'main' }, 'swarm/issue-30-ada');
      await fs.writeFile(path.join(desk, 'notes.txt'), `unfinished on ${machine}\n`);
    }
    const notes: string[] = [];
    // One day for both saves: across midnight they would get different names, and no -2 would show they met.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 5, 15, 12) });
    await Promise.all(machines.map((machine) => prepareMachineDesk(machine, repos.fullName, { defaultBranch: 'main' }, `swarm/issue-31-${machine}`, (text) => notes.push(text)))).finally(() => vi.useRealTimers());
    const patches = notes.map((text) => /^Saved unfinished work from swarm\/issue-30-ada to (.+)\.$/.exec(text)?.[1] ?? text).sort();
    expect(patches.map((file) => path.basename(file))).toEqual([expect.stringMatching(/^swarm-issue-30-ada-\d{8}-2\.patch$/), expect.stringMatching(/^swarm-issue-30-ada-\d{8}\.patch$/)]);
    const texts = await Promise.all(patches.map((file) => fs.readFile(file, 'utf8')));
    for (const machine of machines) expect(texts.filter((text) => text.includes(`unfinished on ${machine}`))).toHaveLength(1);
  });

  it("never overwrites a patch another office saved under the same name, even between the check and the save", async () => {
    const r = await makeRepos();
    const desk = await prepareMachineDesk('ada00032', r.fullName, { defaultBranch: 'main' }, 'swarm/issue-32-ada');
    await fs.writeFile(path.join(desk, 'notes.txt'), 'unfinished here\n');
    // Another process on this SWARM_HOME saves the same branch the moment before this one publishes.
    const realLink = fs.link.bind(fs);
    const theirs = vi.spyOn(fs, 'link').mockImplementationOnce(async (from, to) => {
      await fs.writeFile(to, 'their patch\n');
      return realLink(from, to);
    });
    const notes: string[] = [];
    try {
      await prepareMachineDesk('ada00032', r.fullName, { defaultBranch: 'main' }, 'swarm/issue-33-ada', (text) => notes.push(text));
    } finally {
      theirs.mockRestore();
    }
    const ours = /^Saved unfinished work from swarm\/issue-32-ada to (.+)\.$/.exec(notes[0] ?? '')?.[1] ?? '';
    expect(path.basename(ours)).toMatch(/^swarm-issue-32-ada-\d{8}-2\.patch$/);
    expect(await fs.readFile(ours, 'utf8')).toContain('unfinished here');
    expect(await fs.readFile(ours.replace(/-2\.patch$/, '.patch'), 'utf8')).toBe('their patch\n');
  });

  it('saves with a rename where the file system has no hard links', async () => {
    const r = await makeRepos();
    const desk = await prepareMachineDesk('ada00034', r.fullName, { defaultBranch: 'main' }, 'swarm/issue-34-ada');
    await fs.writeFile(path.join(desk, 'notes.txt'), 'unfinished on FAT\n');
    const noLinks = vi.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' }));
    try {
      await prepareMachineDesk('ada00034', r.fullName, { defaultBranch: 'main' }, 'swarm/issue-35-ada');
    } finally {
      noLinks.mockRestore();
    }
    expect(await fs.readFile(await savedPatch(r.fullName, 'swarm-issue-34-ada'), 'utf8')).toContain('unfinished on FAT');
  });

  it("checks out a branch another agent has out too: each has its own clone", async () => {
    const r = await makeRepos();
    const ada = await prepareMachineDesk('ada00003', r.fullName, { defaultBranch: 'main' }, 'swarm/issue-3-ada');
    await commitFile(ada, 'feature.txt', 'from ada\n');
    await git(['push', '-q', 'origin', 'swarm/issue-3-ada'], { cwd: ada });
    const notes: string[] = [];
    const bob = await prepareMachineDesk('bob00003', r.fullName, { defaultBranch: 'main' }, 'swarm/issue-3-ada', (t) => notes.push(t));
    expect(notes).toEqual([]);
    expect(await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: bob })).toBe('swarm/issue-3-ada');
    expect(await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ada })).toBe('swarm/issue-3-ada');
  });

  it('deletes finished branches in its clone, never the one it has out or one still in use', async () => {
    const r = await makeRepos();
    const desk = await prepareMachineDesk('ada00004', r.fullName, { defaultBranch: 'main' }, 'swarm/issue-1-ada');
    await prepareMachineDesk('ada00004', r.fullName, { defaultBranch: 'main' }, 'qa/pr-7-ada');
    await prepareMachineDesk('ada00004', r.fullName, { defaultBranch: 'main' }, 'swarm/issue-2-ada');
    const clone = path.dirname(await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: desk }));
    expect(await sweepMachine('ada00004', r.fullName, ['qa/pr-7-ada'])).toBe(1);
    expect(await branches(clone)).toEqual(['main', 'qa/pr-7-ada', 'swarm/issue-2-ada']);
    expect(await sweepMachine('nobody00', r.fullName, [])).toBe(0);
  });

  it('saves work on no remote branch before it goes, and leaves a machine still in use', async () => {
    const r = await makeRepos();
    const desk = await prepareMachineDesk('ada00005', r.fullName, { defaultBranch: 'main' }, 'swarm/issue-5-ada');
    await commitFile(desk, 'unpushed.txt', 'not on GitHub\n');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { cwd: desk, windowsHide: true, stdio: 'ignore' });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (process.platform === 'win32') expect(await removeMachine('ada00005')).toEqual({ removed: false, patches: [] });
    } finally {
      child.kill();
      await exited;
    }
    const gone = await removeMachine('ada00005');
    expect(gone.removed).toBe(true);
    expect(gone.patches).toHaveLength(1);
    expect(path.basename(gone.patches[0])).toMatch(/^machine-ada00005-\d{8}\.patch$/);
    expect(await fs.readFile(gone.patches[0], 'utf8')).toContain('unpushed.txt');
    expect(await isDir(path.dirname(path.dirname(desk)))).toBe(false);
    expect(await removeMachine('ada00005')).toEqual({ removed: true, patches: [] });
  });
});
