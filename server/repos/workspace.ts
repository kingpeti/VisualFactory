import fs from 'node:fs/promises';
import path from 'node:path';
import { HOME_DIR, WORKSPACE_ROOT } from '#core/config.ts';
import { type CommandError, gh, git, run } from '#core/exec.ts';
import { debugLog } from '#core/log.ts';

// Layout on disk:
//   <your projects folder>/<repo>                    the floor's main checkout: your own folder, only fetched and fast-forwarded (syncMain)
//   <WORKSPACE_ROOT>/<owner>__<repo>/desks/<name>    the floor's preview worktrees (and agents' desks from before machines)
//   <HOME_DIR>/machines/<machine>/                   an agent's machine (see "agents' machines" below)
// Desks stay outside your project so its dev server, tsc and linters never see them.
// Floors connected before project folders existed keep their clone at <WORKSPACE_ROOT>/<owner>__<repo>/main.

const locks = new Map<string, Promise<unknown>>();
const localRoots = new Map<string, string>(); // lowercased owner/name -> the user's project folder

/** Serialise git operations per repo so concurrent worktree adds don't fight over index locks. */
function withRepoLock<T>(fullName: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(fullName) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  locks.set(fullName, next);
  return next;
}

export const repoDir = (fullName: string) => path.join(WORKSPACE_ROOT, fullName.replace('/', '__'));
export const mainDir = (fullName: string) => localRoots.get(fullName.toLowerCase()) ?? path.join(repoDir(fullName), 'main');
export const deskDir = (fullName: string, agentSlug: string) => path.join(repoDir(fullName), 'desks', agentSlug);

/** Use the user's own folder as a floor's main checkout (null: back to a clone the office manages). */
export function setLocalPath(fullName: string, dir: string | null) {
  if (dir) localRoots.set(fullName.toLowerCase(), path.resolve(dir));
  else localRoots.delete(fullName.toLowerCase());
}

async function exists(p: string) {
  return fs
    .access(p)
    .then(() => true)
    .catch(() => false);
}

// Tool droppings that should never be committed from a desk (shared by all worktrees of the clone).
// .preview-tmp/ is the preview worktree's {tmp} scratch folder.
const LOCAL_EXCLUDES = ['.playwright-mcp/', '.preview-tmp/'];

// Saved work (<HOME_DIR>/leftovers): every save prunes the patches there, oldest first, to these limits, and a file
// over LEFTOVER_FILE_MAX_BYTES stays out of a patch (a dump or a build output, not unfinished work).
const LEFTOVERS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const LEFTOVERS_MAX_BYTES = 500 * 1024 * 1024;
const LEFTOVER_FILE_MAX_BYTES = 25 * 1024 * 1024;

async function addLocalExcludes(main: string) {
  const file = path.join(main, '.git', 'info', 'exclude');
  const current = await fs.readFile(file, 'utf8').catch(() => '');
  const missing = LOCAL_EXCLUDES.filter((l) => !current.split(/\r?\n/).includes(l));
  if (missing.length === 0) return;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}# added by cubefarm\n${missing.join('\n')}\n`);
}

/** Make sure the floor's worktrees keep LOCAL_EXCLUDES out of git status. */
export const ensureLocalExcludes = (fullName: string) => addLocalExcludes(mainDir(fullName));

export function ensureClone(fullName: string): Promise<void> {
  return withRepoLock(fullName, async () => {
    const dir = mainDir(fullName);
    if (await exists(path.join(dir, '.git'))) {
      // Only remote-tracking refs change: your checkout, branch and uncommitted work are left alone.
      await git(['fetch', 'origin', '--prune'], { cwd: dir, timeoutMs: 180_000 });
    } else {
      await fs.mkdir(path.dirname(dir), { recursive: true });
      await gh(['repo', 'clone', fullName, dir], { timeoutMs: 600_000 });
    }
    await addLocalExcludes(dir);
  });
}

const installs = new Map<string, Promise<unknown>>();

/** npm install in a folder, one at a time per folder. */
function npmInstall(dir: string) {
  const prev = installs.get(dir) ?? Promise.resolve();
  const opts = { cwd: dir, timeoutMs: 600_000 };
  const next = prev
    .catch(() => undefined)
    .then(() => (process.platform === 'win32' ? run('cmd.exe', ['/d', '/s', '/c', 'npm install --no-audit --no-fund'], opts) : run('npm', ['install', '--no-audit', '--no-fund'], opts)));
  installs.set(dir, next);
  return next;
}

/**
 * The paths in `git status --porcelain` output, as git prints them (repo-relative, forward slashes); for a rename
 * or copy (`old -> new`) the new path. Tolerates a first line whose leading space was trimmed (exec trims stdout).
 */
export function porcelainPaths(porcelain: string): string[] {
  return porcelain
    .split(/\r?\n/)
    .map((line) => /^([ MTADRCU?!]{1,2}) (.+)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map(([, xy, file]) => (/[RC]/.test(xy) ? (/^(?:"(?:[^"\\]|\\.)*"|.*?) -> (.+)$/.exec(file)?.[1] ?? file) : file));
}

/** The paths git lists (tab-indented) under "... would be overwritten by merge:" in a failed merge's stderr. */
export function overwrittenPaths(stderr: string): string[] {
  const lines = stderr.split(/\r?\n/);
  const start = lines.findIndex((l) => /would be overwritten by/.test(l));
  if (start < 0) return [];
  const files: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('\t')) break;
    files.push(line.trim());
  }
  return files.filter(Boolean);
}

/** The first few paths, then "+K more": "a, b, c +2 more", kept to about `maxChars` so a status stays short. */
export function fileList(files: string[], max = 3, maxChars = 120): string {
  const shown: string[] = [];
  let length = 0;
  for (const file of files.slice(0, max)) {
    const name = file.length > maxChars ? `…${file.slice(-(maxChars - 1))}` : file;
    const add = name.length + (shown.length ? 2 : 0);
    if (shown.length && length + add > maxChars) break;
    shown.push(name);
    length += add;
  }
  const more = files.length - shown.length;
  return `${shown.join(', ')}${more ? ` +${more} more` : ''}`;
}

/** How a floor's main checkout stands after syncMain. */
export interface MainSync {
  status: string; // e.g. "in sync", "updated to abc1234", "update ready (3 commits)" or "2 behind: local changes in README.md"
  behind: number; // commits it is still behind GitHub's default branch
  updatable: boolean; // on the default branch without local commits, so a fast-forward would bring it up to date
}

/**
 * Bring a floor's main checkout up to date with GitHub. It only ever fast-forwards, and only when the checkout is on
 * the default branch with no local changes: nothing is stashed, reset or discarded, and anything else leaves the
 * folder as it is. Installs dependencies when package.json or the lockfile changed. With `touch: false` it only
 * reports (the office's own folder). Returns how the checkout stands; null when there is no checkout yet.
 */
export async function syncMain(fullName: string, defaultBranch: string, opts: { touch: boolean }): Promise<MainSync | null> {
  const dir = mainDir(fullName);
  const result = await withRepoLock(fullName, async (): Promise<(MainSync & { install?: boolean }) | null> => {
    if (!(await exists(path.join(dir, '.git')))) return null;
    const g = (args: string[], timeoutMs?: number) => git(args, { cwd: dir, timeoutMs });
    let behind = 0;
    try {
      await g(['fetch', 'origin', '--prune'], 180_000);
      const target = `origin/${defaultBranch}`;
      behind = Number(await g(['rev-list', '--count', `HEAD..${target}`]));
      const commits = `${behind} commit${behind === 1 ? '' : 's'}`;
      const branch = await g(['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '');
      const stays = (status: string) => ({ status, behind, updatable: false });
      if (branch !== defaultBranch) return stays(`on ${branch ? `branch ${branch}` : 'a detached HEAD'}${behind ? ` (${defaultBranch} is ${commits} ahead)` : ''}`);
      if (behind === 0) return stays('in sync');
      if (Number(await g(['rev-list', '--count', `${target}..HEAD`])) > 0) return stays(`diverged: local commits, and ${commits} to pull`);
      if (!opts.touch) return { status: `update ready (${commits})`, behind, updatable: true };
      const dirty = await g(['status', '--porcelain', '--untracked-files=no']);
      if (dirty) {
        const files = porcelainPaths(dirty);
        return { status: `${behind} behind: local changes${files.length ? ` in ${fileList(files)}` : ''}`, behind, updatable: true };
      }
      const before = await g(['rev-parse', 'HEAD']);
      try {
        await g(['merge', '--ff-only', target], 120_000);
      } catch (err) {
        const files = overwrittenPaths((err as CommandError).stderr ?? '');
        return { status: `${behind} behind: local files are in the way${files.length ? `: ${fileList(files)}` : ''}`, behind, updatable: true };
      }
      const changed = (await g(['diff', '--name-only', before, 'HEAD'])).split(/\r?\n/);
      const install = changed.some((f) => f === 'package.json' || f === 'package-lock.json') && (await exists(path.join(dir, 'package.json')));
      return { status: `updated to ${await g(['rev-parse', '--short', 'HEAD'])}`, behind: 0, updatable: false, install };
    } catch (err) {
      return { status: `sync failed: ${(err as Error).message.split(/\r?\n/)[0].slice(0, 160)}`, behind, updatable: false };
    }
  });
  if (!result?.install) return result;
  const { install: _install, ...sync } = result;
  // Outside the repo lock: agents' worktrees don't wait for npm.
  try {
    await npmInstall(dir);
    return { ...sync, status: `${sync.status} · dependencies installed` };
  } catch (err) {
    console.warn(`npm install in ${dir} failed:`, (err as Error).message);
    return { ...sync, status: `${sync.status} · npm install failed` };
  }
}

// ---------- your projects folder ----------

export interface LocalFolder {
  name: string;
  path: string;
  git: boolean;
  github: string | null; // owner/name of its GitHub origin
  modified: number;
}

/** owner/name from a git config's origin URL, if it points at GitHub. */
function githubFromConfig(config: string): string | null {
  const url = config.match(/\[remote "origin"\][^[]*?url\s*=\s*(\S+)/)?.[1];
  const m = url?.match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** What a folder is: a git repo? with a GitHub origin? Reads .git/config directly, so scanning is quick. */
export async function inspectFolder(dir: string): Promise<LocalFolder> {
  const full = path.resolve(dir);
  const stat = await fs.stat(full).catch(() => null);
  if (!stat?.isDirectory()) throw new Error(`${full} is not a folder`);
  const dotGit = path.join(full, '.git');
  const gitStat = await fs.stat(dotGit).catch(() => null);
  let config = '';
  if (gitStat?.isDirectory()) config = await fs.readFile(path.join(dotGit, 'config'), 'utf8').catch(() => '');
  else if (gitStat) {
    // a worktree or submodule: .git is a file pointing at the real git dir
    const ref = (await fs.readFile(dotGit, 'utf8').catch(() => '')).match(/gitdir:\s*(.+)/)?.[1]?.trim();
    if (ref) {
      const gitDir = path.resolve(full, ref);
      config = await fs.readFile(path.join(gitDir, 'config'), 'utf8').catch(() => fs.readFile(path.join(gitDir, '..', '..', 'config'), 'utf8').catch(() => ''));
    }
  }
  return { name: path.basename(full), path: full, git: !!gitStat, github: githubFromConfig(config), modified: stat.mtimeMs };
}

/** The folders directly inside the projects folder, most recently changed first. */
export async function scanProjects(root: string): Promise<LocalFolder[]> {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => {
    throw new Error(`Can't read the projects folder ${root}`);
  });
  const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules');
  const folders = await Promise.all(dirs.map((e) => inspectFolder(path.join(root, e.name)).catch(() => null)));
  return folders.filter((f): f is LocalFolder => !!f).sort((a, b) => b.modified - a.modified);
}

async function commitReadme(dir: string, title: string, description: string) {
  const readme = path.join(dir, 'README.md');
  if (!(await exists(readme))) await fs.writeFile(readme, `# ${title}\n\n${description.trim()}\n`);
  await git(['add', 'README.md'], { cwd: dir });
  try {
    await git(['commit', '-m', 'Initial commit'], { cwd: dir });
  } catch (err) {
    if (!/tell me who you are|user\.(name|email)/i.test((err as Error).message)) throw err;
    // No git identity on this machine: commit as the GitHub account gh is signed in to.
    const login = await gh(['api', 'user', '--jq', '.login']);
    await git(['-c', `user.name=${login}`, '-c', `user.email=${login}@users.noreply.github.com`, 'commit', '-m', 'Initial commit'], { cwd: dir });
  }
}

/**
 * Put a folder on GitHub (gh repo create --source --push). Only what's already committed is pushed. A folder with
 * no commits yet gets a README commit, but only when it's empty: the office never decides which of your files go public.
 */
export async function publishFolder(dir: string, opts: { name: string; visibility: 'private' | 'public'; owner?: string; description?: string }): Promise<string> {
  const full = path.resolve(dir);
  const info = await inspectFolder(full);
  if (info.github) return info.github;
  if (!info.git) await git(['init', '-b', 'main'], { cwd: full });
  const hasCommit = await git(['rev-parse', '--verify', 'HEAD'], { cwd: full }).then(
    () => true,
    () => false,
  );
  if (!hasCommit) {
    const files = (await fs.readdir(full)).filter((f) => f !== '.git' && f !== 'README.md');
    if (files.length) {
      throw new Error(`${info.name} has files but no commits yet. Commit what you want on GitHub first (git add, git commit), then publish it.`);
    }
    await commitReadme(full, opts.name, opts.description ?? '');
  }
  const origin = await git(['remote', 'get-url', 'origin'], { cwd: full }).catch(() => '');
  if (origin) throw new Error(`${info.name}'s origin (${origin}) isn't on GitHub. cubefarm needs GitHub for issues and pull requests.`);
  const target = opts.owner ? `${opts.owner}/${opts.name}` : opts.name;
  const args = ['repo', 'create', target, `--${opts.visibility}`, '--source', full, '--remote', 'origin', '--push'];
  if (opts.description) args.push('--description', opts.description);
  const out = await gh(args, { cwd: full, timeoutMs: 120_000 });
  return out.match(/github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?(?:\s|$)/)?.[1] ?? (await inspectFolder(full)).github ?? target;
}

/** A brand-new project: <root>/<name> with a README, pushed to a new GitHub repo. */
export async function createProject(root: string, name: string, opts: { visibility: 'private' | 'public'; owner?: string; description?: string }) {
  const dir = path.join(root, name);
  if (await exists(dir)) {
    const inside = await fs.readdir(dir).catch(() => ['?']);
    if (inside.length) throw new Error(`${dir} already exists. Pick another name, or connect that folder instead.`);
  }
  await fs.mkdir(dir, { recursive: true });
  await git(['init', '-b', 'main'], { cwd: dir });
  await commitReadme(dir, name, opts.description ?? '');
  const fullName = await publishFolder(dir, { name, ...opts });
  return { fullName, path: dir };
}

export interface DeskBase {
  defaultBranch: string;
  /** Start from a pull request's head instead of the default branch (QA testing, fixes after QA). */
  pr?: number;
}

/** Remove a directory, retrying while Windows still has handles open in it. */
async function removeDir(dir: string) {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}

/** A git lock file this old was left by a git that died: nothing still running holds it. */
const STALE_LOCK_MS = 10 * 60_000;

/** A worktree's index.lock (in its gitdir, which its .git file points at) when it is stale, else null. */
async function staleIndexLock(wt: string): Promise<string | null> {
  const ref = (await fs.readFile(path.join(wt, '.git'), 'utf8').catch(() => '')).match(/gitdir:\s*(.+)/)?.[1]?.trim();
  if (!ref) return null;
  const lock = path.join(path.resolve(wt, ref), 'index.lock');
  const stat = await fs.stat(lock).catch(() => null);
  return stat && Date.now() - stat.mtimeMs > STALE_LOCK_MS ? lock : null;
}

/** Put an existing desk worktree on `branch` at `ref` (null: a detached HEAD), keeping ignored files (node_modules, build caches). */
async function reuseDesk(wt: string, branch: string | null, ref: string) {
  await git(branch ? ['checkout', '--force', '-B', branch, ref] : ['checkout', '--force', '--detach', ref], { cwd: wt });
  await git(['reset', '--hard', ref], { cwd: wt });
  // Untracked leftovers from the last task go; ignored files (node_modules, build caches) stay.
  await git(['clean', '-fd'], { cwd: wt }).catch(() => undefined);
}

/**
 * Empty a desk's folder for a fresh worktree. On Windows a folder can't be removed while a process has it as its
 * working directory; if everything inside it is gone, that's fine: `git worktree add` takes an empty folder.
 */
async function clearDeskFolder(wt: string) {
  try {
    await removeDir(wt);
  } catch (err) {
    const left = await fs.readdir(wt).catch(() => null);
    if (left?.length !== 0) {
      throw new Error(
        `Could not clear the desk folder ${wt}: ${(err as Error).message}. A program started by the previous task is probably still running there. Close it and try again.`,
      );
    }
  }
}

/** `note` hears why the desk couldn't be reused in place, when it has to be rebuilt. */
export function prepareDesk(fullName: string, base: DeskBase, agentSlug: string, branch: string, note?: (text: string) => void): Promise<string> {
  return withRepoLock(fullName, () => setUpWorktree(mainDir(fullName), deskDir(fullName, agentSlug), fullName, base, branch, note));
}

/**
 * Save what a desk's last job left before it is reset for the next one, as a patch named after the branch the desk is
 * on (or its short commit, when detached). A `qa/pr-*` desk is checked out at the PR's head and holds no work of its
 * own, and neither does a preview's (`swarm-preview*`, set up again on every preview restart; told by the `target`
 * branch too, as it is detached when another worktree holds that branch). Commits the default
 * branch `baseRef` already has (a squash-merged branch, deleted from the remote) are not saved: they are not
 * unfinished. A stale index.lock is cleared first, or it would make the save fail and the work would be lost. A failed
 * save only leaves a note: the desk still gets reused.
 */
async function saveBeforeReuse(wt: string, fullName: string, baseRef: string, target: string, note?: (text: string) => void) {
  if (target.startsWith('swarm-preview')) return;
  const g = (args: string[]) => git(args, { cwd: wt, timeoutMs: 60_000 });
  try {
    // A git that died mid-command leaves index.lock behind: it would make the save's `add -N` fail and the whole
    // save would be lost.
    const lock = await staleIndexLock(wt);
    if (lock) {
      await fs.rm(lock, { force: true, maxRetries: 3 });
      note?.(`Removed a stale git lock (${lock}) left in the desk.`);
    }
    const branch = (await g(['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '')).trim();
    if (/^(qa\/pr-|swarm-preview)/.test(branch)) return;
    const from = branch || (await g(['rev-parse', '--short', 'HEAD'])).trim();
    const patch = await saveLeftovers(fullName, wt, from.replace(/[^\w.-]+/g, '-'), baseRef, note);
    if (patch) note?.(`Saved unfinished work from ${from} to ${patch}.`);
  } catch (err) {
    const message = (err as Error).message.split(/\r?\n/)[0];
    console.warn('[workspace] saving a desk before reuse failed', { desk: wt, error: message });
    note?.(`Saving the desk's unfinished work failed: ${message}`);
  }
}

/**
 * Put the worktree `wt` of the clone `main` on `branch` at the default branch or a PR's head (fetched first), reusing
 * it in place when it's there. Callers hold the clone's lock.
 */
async function setUpWorktree(main: string, wt: string, fullName: string, base: DeskBase, branch: string, note?: (text: string) => void): Promise<string> {
  await git(['fetch', 'origin', '--prune'], { cwd: main, timeoutMs: 180_000 });
  let ref = `origin/${base.defaultBranch}`;
  if (base.pr) {
    // refs/pull/N/head works for branches in this repo and for forks alike
    ref = `origin/pr/${base.pr}`;
    await git(['fetch', 'origin', `+refs/pull/${base.pr}/head:refs/remotes/${ref}`], { cwd: main, timeoutMs: 180_000 });
  }
  try {
    await git(['rev-parse', '--verify', ref], { cwd: main });
  } catch {
    throw new Error(
      base.pr
        ? `Could not fetch pull request #${base.pr} of ${fullName}.`
        : `${fullName} has no ${base.defaultBranch} branch yet. Push an initial commit (or create the repo with a README) before assigning work.`,
    );
  }

  // git lets a branch be checked out in one worktree only. When another one has it (the PR's author still at their
  // desk, or your own folder), this desk works on it detached and pushes with `git push origin HEAD:<branch>`:
  // the other checkout is never touched.
  await git(['worktree', 'prune'], { cwd: main });
  // Real paths on both sides, or a desk can take itself for the holder (8.3 names, /var vs /private/var on macOS).
  const real = (p: string) => fs.realpath(p).catch(() => p);
  const worktrees = await Promise.all(parseWorktrees(await git(['worktree', 'list', '--porcelain'], { cwd: main })).map(async (w) => ({ ...w, path: await real(w.path) })));
  const holder = branchHolder(worktrees, branch, await real(wt));
  const local = holder ? null : branch;
  if (holder) note?.(`${branch} is checked out at ${holder}, so this desk works on it as a detached HEAD at ${ref}; push with git push origin HEAD:${branch}.`);

  // Reuse the desk's worktree in place. Deleting it fails on Windows while any process (a dev server
  // the agent left running, a browser) still has its working directory inside, and reuse keeps
  // node_modules warm between tasks.
  if (await exists(path.join(wt, '.git'))) {
    // Keep whatever the previous job left (unpushed commits, uncommitted and new files) before the desk is reset.
    await saveBeforeReuse(wt, fullName, `origin/${base.defaultBranch}`, branch, note);
    try {
      try {
        await reuseDesk(wt, local, ref);
      } catch (err) {
        // A git that died mid-command (a crash, a killed CLI) leaves index.lock behind, and every git after it fails.
        const lock = /index\.lock/.test((err as Error).message) ? await staleIndexLock(wt) : null;
        if (!lock) throw err;
        await fs.rm(lock, { force: true, maxRetries: 3 });
        note?.(`Removed a stale git lock (${lock}) left in the desk.`);
        await reuseDesk(wt, local, ref);
      }
      return wt;
    } catch (err) {
      // Rebuild the worktree from scratch, but say why: the rebuild can fail in its own way.
      const why = `Couldn't reuse the desk in place, so it's rebuilt: ${(err as Error).message}`;
      console.warn(`${wt}: ${why}`);
      note?.(why);
    }
  }

  if (await exists(wt)) {
    await git(['worktree', 'remove', '--force', wt], { cwd: main }).catch(() => undefined);
    await clearDeskFolder(wt);
  }
  await git(['worktree', 'prune'], { cwd: main });
  await fs.mkdir(path.dirname(wt), { recursive: true });
  await git(['worktree', 'add', ...(local ? ['-B', local] : ['--detach']), wt, ref], { cwd: main });
  return wt;
}

/** The other worktree (not `desk`) that has `branch` checked out, if any. */
export function branchHolder(worktrees: WorktreeEntry[], branch: string, desk: string): string | null {
  return worktrees.find((w) => w.branch === branch && !samePath(w.path, path.resolve(desk)))?.path ?? null;
}

/** `main`: the floor's checkout when it was let go (a disconnect points mainDir elsewhere before this runs). */
export function removeDesk(fullName: string, agentSlug: string, main = mainDir(fullName)): Promise<void> {
  return withRepoLock(fullName, async () => {
    const wt = deskDir(fullName, agentSlug);
    if (!(await exists(wt))) return;
    await git(['worktree', 'remove', '--force', wt], { cwd: main }).catch(() => undefined);
    await removeDir(wt).catch(() => undefined);
    await git(['worktree', 'prune'], { cwd: main }).catch(() => undefined);
  });
}

// ---------- desk sweep ----------

// Homes the office lived in before (Office Swarm became cubefarm): desks there can still be registered in a checkout.
const OLD_HOMES = ['.office-swarm'];
const OFFICE_BRANCH = /^(swarm\/issue-|qa\/pr-)/;

export interface WorktreeEntry {
  path: string;
  /** The branch it has checked out (null: a detached HEAD). */
  branch: string | null;
  locked: boolean;
}

/** The worktrees in `git worktree list --porcelain` output, the main worktree first. */
export function parseWorktrees(porcelain: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = [];
  for (const line of porcelain.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) out.push({ path: path.resolve(line.slice(9)), branch: null, locked: false });
    else if (!out.length) continue;
    else if (line.startsWith('branch ')) out[out.length - 1].branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (line === 'locked' || line.startsWith('locked ')) out[out.length - 1].locked = true;
  }
  return out;
}

/** What a sweep must leave alone. */
export interface SweepKeep {
  /** Desks in use: the floor's agents' slugs and its preview's. */
  desks: string[];
  /** Branches in use: agents' current branches and open PRs' heads. */
  branches: string[];
}

export interface SweepInput {
  fullName: string;
  /** The office's workspaces folder (WORKSPACE_ROOT). */
  root: string;
  /** The main checkout's worktrees (parseWorktrees), the main worktree first. */
  worktrees: WorktreeEntry[];
  /** The main checkout's local branches. */
  branches: string[];
  /** The folder names in this floor's desks folder under `root`. */
  folders: string[];
}

export interface SweepPlan {
  /** Office desks still registered that nobody uses any more. */
  worktrees: WorktreeEntry[];
  /** Folders in the desks folder that are no worktree and nobody's desk. */
  folders: string[];
  /** Finished swarm/issue-* and qa/pr-* branches. */
  branches: string[];
}

const samePath = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** A worktree is an office desk when it sits at <root>/<owner>__<repo>/desks/<name>, under this home or an older one. */
function isOfficeDesk(p: string, fullName: string, root: string) {
  const desks = path.dirname(p);
  const repo = path.dirname(desks);
  const workspaces = path.dirname(repo);
  if (!samePath(path.basename(desks), 'desks') || !samePath(path.basename(repo), fullName.replace('/', '__'))) return false;
  if (samePath(workspaces, path.resolve(root))) return true;
  return path.basename(workspaces) === 'workspaces' && OLD_HOMES.some((h) => samePath(path.basename(path.dirname(workspaces)), h));
}

/**
 * What a sweep removes: office desks nobody uses (never the main worktree or one outside a desks folder), stray
 * folders in the desks folder, and swarm/issue-* / qa/pr-* branches that no remaining worktree has checked out and
 * nothing in `keep` names. Pure, so it can be tested apart from git.
 */
export function planSweep(input: SweepInput, keep: SweepKeep): SweepPlan {
  const deskRoot = path.join(path.resolve(input.root), input.fullName.replace('/', '__'), 'desks');
  const kept = (p: string) => keep.desks.some((slug) => samePath(p, path.join(deskRoot, slug)));
  const worktrees = input.worktrees.slice(1).filter((w) => !w.locked && isOfficeDesk(w.path, input.fullName, input.root) && !kept(w.path));
  const stays = input.worktrees.filter((w) => !worktrees.includes(w));
  const folders = input.folders.filter((name) => {
    const p = path.join(deskRoot, name);
    return !kept(p) && !input.worktrees.some((w) => samePath(w.path, p));
  });
  const branches = input.branches.filter((b) => OFFICE_BRANCH.test(b) && !keep.branches.includes(b) && !stays.some((w) => w.branch === b));
  return { worktrees, folders, branches };
}

export interface SweepResult {
  desks: number;
  folders: number;
  branches: number;
  /** Patches saved from removed desks (work that was on no remote branch). */
  patches: string[];
  /** Folders still in use by some process: tried again on the next sweep. */
  skipped: string[];
}

/** Windows won't rename a folder a process still has open (its working directory, an open file): skip those. */
async function inUse(dir: string) {
  const probe = `${dir}.sweep`;
  try {
    await fs.rename(dir, probe);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  await fs.rename(probe, dir);
  return false;
}

/** The paths in `git diff --name-status --no-renames -z` output: each entry starts with its status, so exec's trim of
 * stdout can't take a leading space off the first path, as it would with `--name-only`. */
const statusPaths = (output: string) => output.split('\0').filter((_field, index) => index % 2 === 1);

/**
 * The pathspec runs for `git diff HEAD` over `paths`, each change once. A path's pathspec takes in what's under it (a
 * file where a folder was, or the reverse), so a path with anything under it, among `paths` or the `left` out ones
 * (oversized), gets a run of its own with all of that excluded (`P/` only matches inside P): two arguments however
 * much is under it. What's under it comes in by name in the other runs, which go by length (byCommandLength).
 */
export function diffPathspecs(paths: string[], left: Iterable<string> = []): string[][] {
  const unique = [...new Set(paths)];
  const parents = new Set<string>();
  for (const file of [...unique, ...left]) {
    const parts = file.split('/');
    for (let depth = 1; depth < parts.length; depth++) parents.add(parts.slice(0, depth).join('/'));
  }
  const own = unique.filter((file) => parents.has(file)).map((file) => [`:(literal)${file}`, `:(exclude,literal)${file}/`]);
  return [...own, ...byCommandLength(unique.filter((file) => !parents.has(file)).map((file) => [`:(literal)${file}`]))];
}

/** The share of Windows' 32,767-character command line a run of path arguments may take, leaving git's own path and
 * options room. */
const COMMAND_ARGS_BUDGET = 16_000;

/**
 * `groups` (each one path's arguments, kept together) joined into runs whose arguments stay within `budget`
 * characters, a space and quotes counted per argument: a fixed count of paths can pass the limit when they are long.
 * A group over the budget on its own still gets a run.
 */
export function byCommandLength(groups: string[][], budget = COMMAND_ARGS_BUDGET): string[][] {
  const runs: string[][] = [];
  let run: string[] = [];
  let used = 0;
  for (const group of groups) {
    const size = group.reduce((total, arg) => total + arg.length + 3, 0);
    if (run.length && used + size > budget) {
      runs.push(run);
      run = [];
      used = 0;
    }
    run.push(...group);
    used += size;
  }
  if (run.length) runs.push(run);
  return runs;
}

const stamp = (d: Date) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;

/**
 * Save a desk's modified tracked files, its new (untracked, non-ignored) files and the commits that are on no remote
 * branch to <HOME_DIR>/leftovers/<owner>__<repo>/<label>-<YYYYMMDD>.patch (format-patch, or `git log -p` when a merge
 * is among the commits, then `git diff HEAD`, which carries the new files once they're intent-to-added). When
 * `baseRef` (the default branch in the desk's clone) is given, a commit a squash merge already put into it is not
 * saved: the branch was deleted from the remote, so the commits would count as unpushed, but merging the desk into
 * `baseRef` changes nothing; a failed merge (a conflict, an old git without `merge-tree --write-tree`) keeps them.
 * An uncommitted or new file over LEFTOVER_FILE_MAX_BYTES stays out (`note` names it); committed files are saved
 * whatever their size. Each save prunes the saved patches (pruneLeftovers). Null: nothing to save.
 */
async function saveLeftovers(fullName: string, desk: string, label = path.basename(desk), baseRef?: string, note?: (text: string) => void): Promise<string | null> {
  const g = (args: string[]) => git(args, { cwd: desk, timeoutMs: 60_000 });
  if (!(await g(['rev-parse', '--verify', '-q', 'HEAD']).catch(() => ''))) return null;
  // Each list's entries start with a status field: exec trims stdout, which would take a leading space off the first
  // name. No renames, so a staged rename's old path is listed (deleted) too.
  const status = (await g(['status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames'])).split('\0');
  const dirty = status.some((entry) => /^[1u] /.test(entry));
  const edited = dirty ? statusPaths(await g(['diff', 'HEAD', '--name-status', '--no-renames', '-z'])) : [];
  // Untracked files that the project's .gitignore does not cover (ignored ones, like node_modules, stay out).
  const untracked = status.filter((entry) => entry.startsWith('? ')).map((entry) => entry.slice(2));
  const big = new Set(await oversized(desk, [...edited, ...untracked]));
  if (big.size) {
    const names = [...big];
    console.warn('[workspace] left files too big for a patch out of the saved work', { desk, files: names });
    const more = names.length > 3 ? ` and ${names.length - 3} more` : '';
    note?.(`Left ${names.length} file${names.length === 1 ? '' : 's'} over ${LEFTOVER_FILE_MAX_BYTES / 1024 / 1024} MB out of the saved work: ${names.slice(0, 3).join(', ')}${more}.`);
  }
  const edits = edited.filter((file) => !big.has(file));
  // A folder here is a repository of its own inside the desk: `add -N` can't take it, and its work is in it.
  const added = untracked.filter((file) => !big.has(file) && !file.endsWith('/'));
  let commits = Number(await g(['rev-list', '--count', 'HEAD', '--not', '--remotes']));
  if (commits && baseRef && (await alreadyMerged(g, baseRef))) commits = 0;
  if (!edits.length && !added.length && !commits) return null;
  const dir = path.join(HOME_DIR, 'leftovers', fullName.replace('/', '__'));
  await fs.mkdir(dir, { recursive: true });
  const tmp = await fs.mkdtemp(path.join(dir, '.tmp-'));
  try {
    // New files are intent-to-added (index entry, no content) so `git diff HEAD` lists them as new files. Chunked by
    // length (byCommandLength): a few hundred new files, or fewer long paths, would exceed Windows' 32,767-character
    // command line. A chunk git refuses is retried a file at a time, and only the files it still refuses stay out: the
    // commits and edits are saved whatever happens here. Literal pathspecs: a name like `:x` or `[ab].txt` is a file,
    // not magic or a glob.
    const refused: string[] = [];
    for (const chunk of byCommandLength(added.map((file) => [file]))) {
      if (await g(['--literal-pathspecs', 'add', '-N', '--', ...chunk]).then(() => true, () => false)) continue;
      for (const file of chunk) await g(['--literal-pathspecs', 'add', '-N', '--', file]).catch(() => refused.push(file));
    }
    if (refused.length) {
      console.warn('[workspace] left new files git would not add out of the saved work', { desk, files: refused });
      note?.(`Left ${refused.length} new file${refused.length === 1 ? '' : 's'} git would not add out of the saved work: ${refused.slice(0, 3).join(', ')}${refused.length > 3 ? ` and ${refused.length - 3} more` : ''}.`);
    }
    // Written to files, not read from stdout: exec trims it, and a patch's trailing whitespace matters. `git log` and
    // `git diff` (unlike format-patch) follow the manager's diff config: the real bytes, and the a/ b/ prefixes a plain
    // `git apply` expects, whatever textconv drivers, external diffs, colours or diff.noprefix say.
    const patchFormat = ['--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];
    if (commits && Number(await g(['rev-list', '--count', '--merges', 'HEAD', '--not', '--remotes']))) {
      // format-patch leaves merges out, and with them a conflict's resolution: each commit as its diff from its first
      // parent instead. -m follows log.diffMerges (git 2.31+), which the manager's config may turn off: pinned here,
      // and a git older than that ignores the key.
      await g(['-c', 'log.diffMerges=first-parent', 'log', '--reverse', '-p', ...patchFormat, '-m', '--first-parent', '--format=email', `--output=${path.join(tmp, '0000-unpushed.patch')}`, 'HEAD', '--not', '--remotes']);
    } else if (commits) {
      // A git older than 2.41 lets diff.noprefix reach format-patch too.
      await g(['format-patch', '-q', '--src-prefix=a/', '--dst-prefix=b/', '-o', tmp, 'HEAD', '--not', '--remotes']);
    }
    // The uncommitted files by name, each change once, in runs that fit the command line like `add -N` above
    // (diffPathspecs). Each name `:(literal)`, as `--literal-pathspecs` would turn exclude off too.
    const runs = diffPathspecs([...edits, ...added.filter((file) => !refused.includes(file))], big);
    for (const [index, chunk] of runs.entries()) {
      const output = path.join(tmp, `zz-uncommitted-${String(index).padStart(6, '0')}.patch`);
      await g(['diff', 'HEAD', '--no-renames', ...patchFormat, `--output=${output}`, '--', ...chunk]);
    }
    const parts = (await fs.readdir(tmp)).sort();
    const body = Buffer.concat(await Promise.all(parts.map((part) => fs.readFile(path.join(tmp, part)))));
    if (!body.length) throw new Error('git wrote an empty patch');
    // Written whole in the temp folder first, outside the .patch names pruning counts: a write that fails part way
    // leaves no half patch there to keep, or to push complete ones out.
    const staged = path.join(tmp, 'patch.staged');
    await fs.writeFile(staged, body);
    const base = `${label}-${stamp(new Date())}`;
    // One save at a time across this office's floors and machines: a prune that runs next to another save could
    // delete the patch that save just wrote.
    const file = await publishLeftovers(staged, dir, base);
    debugLog('workspace', 'saved leftovers', { desk, commits, files: edits.length + added.length - refused.length, bytes: body.length });
    return file;
  } finally {
    await removeDir(tmp).catch(() => undefined);
  }
}

/** Publish a staged patch and prune the saved ones, one save at a time across this office's floors and machines. */
function publishLeftovers(staged: string, dir: string, base: string): Promise<string> {
  return withRepoLock('leftovers', async () => {
    const patch = await publishPatch(staged, dir, base);
    await pruneLeftovers(patch);
    return patch;
  });
}

/**
 * Save `body`, a whole patch made elsewhere (a cloud machine's leftovers), as the first free `<base>.patch` in the
 * repo's leftovers folder, pruned like any other save. An empty body is refused: an empty .patch reads as a name
 * another save claimed, which size pruning skips (only age takes it), and it would be reported as saved work.
 */
export async function saveLeftoverPatch(fullName: string, base: string, body: Buffer): Promise<string> {
  if (!body.length) throw new Error('a saved patch cannot be empty');
  const dir = path.join(HOME_DIR, 'leftovers', fullName.replace('/', '__'));
  await fs.mkdir(dir, { recursive: true });
  const tmp = await fs.mkdtemp(path.join(dir, '.tmp-'));
  try {
    const staged = path.join(tmp, 'patch.staged');
    await fs.writeFile(staged, body);
    const patch = await publishLeftovers(staged, dir, base);
    debugLog('workspace', 'saved a patch', { base, bytes: body.length });
    return patch;
  } finally {
    await removeDir(tmp).catch(() => undefined);
  }
}

/**
 * Publish `staged`, a whole patch, as the first free one of `<base>.patch`, `<base>-2.patch`, …, never over a patch
 * another save published, not even one from another process (a second office on this SWARM_HOME). A hard link never
 * replaces a file, so the name only ever holds the whole patch. Where linking fails otherwise (a file system without
 * hard links: FAT, some network shares), an empty file only this save can create (`wx`) claims the name and the patch
 * is renamed over it: pruning leaves the empty claim alone (leftoversToPrune), and a crash in between leaves that empty
 * file, never part of a patch.
 */
export async function publishPatch(staged: string, dir: string, base: string): Promise<string> {
  let links = true;
  for (let copy = 1; ; copy++) {
    const patch = path.join(dir, copy === 1 ? `${base}.patch` : `${base}-${copy}.patch`);
    if (links) {
      const error = await fs.link(staged, patch).then(() => null, (err: NodeJS.ErrnoException) => err);
      if (!error) return patch;
      if (error.code === 'EEXIST') continue;
      links = false;
    }
    const claimed = await fs.writeFile(patch, '', { flag: 'wx' }).then(() => true, (err: NodeJS.ErrnoException) => {
      if (err.code === 'EEXIST') return false;
      throw err;
    });
    if (!claimed) continue;
    // Whatever made the rename fail (on Windows, a handle on the claim) may hold up removing it too: the rename's error
    // is the one to report.
    await fs.rename(staged, patch).catch(async (err: unknown) => {
      await fs.rm(patch, { force: true, maxRetries: 3 }).catch(() => undefined);
      throw err;
    });
    return patch;
  }
}

/**
 * Whether merging HEAD into `baseRef` would change nothing: its commits are in already (a squash merge, its branch
 * deleted from the remote). git 2.38+ asks merge-tree; an older git (or a conflict) compares the files the branch
 * changed since it left `baseRef`, which must all read the same there.
 */
async function alreadyMerged(g: (args: string[]) => Promise<string>, baseRef: string): Promise<boolean> {
  const tree = (await g(['merge-tree', '--write-tree', baseRef, 'HEAD']).catch(() => '')).trim();
  if (tree) return tree === (await g(['rev-parse', `${baseRef}^{tree}`]).catch(() => '')).trim();
  const forkPoint = (await g(['merge-base', baseRef, 'HEAD']).catch(() => '')).trim();
  if (!forkPoint) return false;
  const changed = statusPaths(await g(['diff', '--name-status', '--no-renames', '-z', forkPoint, 'HEAD']));
  const differ = new Set(statusPaths(await g(['diff', '--name-status', '--no-renames', '-z', baseRef, 'HEAD'])));
  return changed.length > 0 && !changed.some((file) => differ.has(file));
}

/**
 * The files among `files` (relative to `dir`) over LEFTOVER_FILE_MAX_BYTES; a deleted file is none of them. A symlink
 * counts as its own size, not its target's: git saves only the link's text.
 */
async function oversized(dir: string, files: readonly string[]): Promise<string[]> {
  const sizes = await Promise.all(files.map(async (file) => (await fs.lstat(path.join(dir, file)).catch(() => null))?.size ?? 0));
  return files.filter((_file, index) => (sizes[index] ?? 0) > LEFTOVER_FILE_MAX_BYTES);
}

/** A saved patch in <HOME_DIR>/leftovers. */
export interface LeftoverPatch {
  file: string;
  bytes: number;
  mtimeMs: number;
}

/**
 * The saved patches to delete: those older than `maxAgeMs`, and, oldest first, those that would take the rest past
 * `maxBytes` in all. `keep` (the patch just saved) always stays and counts towards `maxBytes`, unless it alone is over
 * it: one huge save must not push out every other desk's work. An empty one is a name a save claimed and has yet to
 * fill (publishPatch, maybe in another office on this SWARM_HOME): only age takes it, so no other save can take the name
 * that save will rename its patch onto.
 */
export function leftoversToPrune(patches: readonly LeftoverPatch[], now: number, keep: string, maxAgeMs = LEFTOVERS_MAX_AGE_MS, maxBytes = LEFTOVERS_MAX_BYTES): string[] {
  const prune: string[] = [];
  const kept = patches.find((patch) => patch.file === keep)?.bytes ?? 0;
  let total = kept > maxBytes ? 0 : kept;
  let full = false;
  for (const patch of [...patches].sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    if (patch.file === keep) continue;
    // Once one doesn't fit, every older one goes too: the newest work is the one worth keeping.
    full ||= total + patch.bytes > maxBytes;
    if ((full && patch.bytes > 0) || now - patch.mtimeMs > maxAgeMs) prune.push(patch.file);
    else total += patch.bytes;
  }
  return prune;
}

/** Delete the saved patches leftoversToPrune picks, across every floor's folder. Never throws: a save must not fail on it. */
async function pruneLeftovers(keep: string) {
  try {
    const root = path.join(HOME_DIR, 'leftovers');
    const patches: LeftoverPatch[] = [];
    for (const repo of await fs.readdir(root, { withFileTypes: true })) {
      if (!repo.isDirectory()) continue;
      for (const entry of await fs.readdir(path.join(root, repo.name), { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.patch')) continue;
        const file = path.join(root, repo.name, entry.name);
        const stat = await fs.stat(file);
        patches.push({ file, bytes: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
    const prune = new Set(leftoversToPrune(patches, Date.now(), keep));
    if (!prune.size) return;
    for (const file of prune) await fs.rm(file, { force: true, maxRetries: 3 });
    const bytes = patches.filter((patch) => prune.has(patch.file)).reduce((sum, patch) => sum + patch.bytes, 0);
    debugLog('workspace', 'pruned', { removed: prune.size, bytes });
  } catch (err) {
    console.warn('[workspace] pruning saved leftovers failed', { error: (err as Error).message });
  }
}

/** The patches among `files` still there: a later save in the same sweep may have pruned an earlier one. */
export async function survivors(files: string[]): Promise<string[]> {
  const there = await Promise.all(files.map(exists));
  return files.filter((_file, index) => there[index]);
}

/**
 * Clean up after agents who left: their desks (work on no remote branch is saved as a patch first), stray folders in
 * the desks folder, and finished swarm/issue-* / qa/pr-* branches in the main checkout. Only touches what the office
 * made, never kills a process, and skips a folder that is still in use (the next sweep tries again).
 */
export function sweepDesks(fullName: string, keep: SweepKeep): Promise<SweepResult> {
  return withRepoLock(fullName, async () => {
    const result: SweepResult = { desks: 0, folders: 0, branches: 0, patches: [], skipped: [] };
    const main = mainDir(fullName);
    if (!(await exists(path.join(main, '.git')))) return result;
    const g = (args: string[]) => git(args, { cwd: main, timeoutMs: 60_000 });
    await g(['worktree', 'prune']);
    // Real paths on both sides: git may print a path another way than the office spells it (8.3 names, symlinks).
    const real = (p: string) => fs.realpath(p).catch(() => p);
    const worktrees = await Promise.all(parseWorktrees(await g(['worktree', 'list', '--porcelain'])).map(async (w) => ({ ...w, path: await real(w.path) })));
    const refs = await g(['for-each-ref', '--format=%(refname)', 'refs/heads/swarm', 'refs/heads/qa']);
    const branches = refs.split(/\r?\n/).filter(Boolean).map((r) => r.replace(/^refs\/heads\//, ''));
    const root = await real(WORKSPACE_ROOT);
    const deskRoot = path.join(root, fullName.replace('/', '__'), 'desks');
    const folders = (await fs.readdir(deskRoot, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name);
    const plan = planSweep({ fullName, root, worktrees, branches, folders }, keep);

    const held = new Set<string>(); // branches of desks that stay this time
    for (const wt of plan.worktrees) {
      try {
        if (await inUse(wt.path)) throw new Error('in use');
        const patch = await saveLeftovers(fullName, wt.path);
        if (patch) result.patches.push(patch);
        await g(['worktree', 'remove', '--force', wt.path]).catch(() => undefined);
        await removeDir(wt.path);
        result.desks++;
      } catch {
        result.skipped.push(wt.path);
        if (wt.branch) held.add(wt.branch);
      }
    }
    await g(['worktree', 'prune']).catch(() => undefined);
    for (const name of plan.folders) {
      const dir = path.join(deskRoot, name);
      try {
        if (await inUse(dir)) throw new Error('in use');
        await removeDir(dir);
        result.folders++;
      } catch {
        result.skipped.push(dir);
      }
    }
    const doomed = plan.branches.filter((b) => !held.has(b));
    // A few dozen per command (a floor can have hundreds); git deletes what it can and complains about the rest.
    for (let i = 0; i < doomed.length; i += 40) await g(['branch', '-D', ...doomed.slice(i, i + 40)]).catch(() => undefined);
    if (doomed.length) {
      const left = new Set((await g(['for-each-ref', '--format=%(refname)', 'refs/heads/swarm', 'refs/heads/qa'])).split(/\r?\n/));
      result.branches = doomed.filter((b) => !left.has(`refs/heads/${b}`)).length;
    }
    result.patches = await survivors(result.patches);
    return result;
  });
}

// ---------- trimming idle desks ----------

/** What an idle desk loses: build and test output at its top level, and node_modules at any depth. */
export const TRIM_DIRS = ['node_modules', 'dist', 'dist-server', 'test-results', 'playwright-report', '.swarm-home', '.preview-tmp', '.playwright-mcp'];

export interface DeskTrim {
  /** Bytes removed. */
  freed: number;
  /** Desk-relative folders removed (forward slashes). */
  removed: string[];
  /** Folders Windows still had locked: left for the next sweep. */
  skipped: string[];
}

/** The total size of the files under a folder: an async walk a few folders at a time that never follows links. */
export async function dirSize(dir: string, concurrency = 8): Promise<number> {
  let total = 0;
  const queue = [dir];
  let active = 0;
  const visit = async (d: string) => {
    const entries = await fs.readdir(d, { withFileTypes: true }).catch(() => []);
    const sizes = await Promise.all(
      entries.map((e) => {
        const p = path.join(d, e.name);
        if (e.isDirectory()) queue.push(p);
        return e.isFile() ? fs.lstat(p).then((s) => s.size, () => 0) : 0;
      }),
    );
    for (const s of sizes) total += s;
  };
  await new Promise<void>((resolve) => {
    const next = () => {
      while (active < concurrency && queue.length) {
        active++;
        void visit(queue.pop()!).finally(() => {
          active--;
          next();
        });
      }
      if (active === 0 && queue.length === 0) resolve();
    };
    next();
  });
  return total;
}

/** The folders of a desk trimDesk removes: TRIM_DIRS that hold no tracked files (desk-relative, forward slashes). */
async function trimTargets(wt: string): Promise<string[]> {
  // Ignored folders, collapsed: "node_modules/", "packages/app/node_modules/", "dist/".
  const ignored = (await git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { cwd: wt }))
    .split('\0')
    .filter((p) => p.endsWith('/'))
    .map((p) => p.slice(0, -1))
    .filter((p) => (p.includes('/') ? p.endsWith('/node_modules') : TRIM_DIRS.includes(p)));
  // Output folders the project doesn't ignore (e.g. .swarm-home) still go when nothing in them is tracked.
  const present = [];
  for (const name of TRIM_DIRS) if ((await fs.lstat(path.join(wt, name)).catch(() => null))?.isDirectory()) present.push(name);
  const candidates = [...new Set([...ignored, ...present])];
  if (candidates.length === 0) return [];
  const tracked = (await git(['ls-files', '-z', '--', ...candidates], { cwd: wt })).split('\0').filter(Boolean);
  return candidates.filter((c) => !tracked.some((f) => f.startsWith(`${c}/`)));
}

/**
 * Free disk space on an idle desk: remove its node_modules and build/test output (TRIM_DIRS). Tracked files, untracked
 * source and the worktree's .git file stay. `stillIdle` is asked again inside the repo lock, so a task that just started
 * on this desk is never pulled out from under it. Each folder is first moved out of the desk in one rename (a folder
 * Windows has locked fails whole and is skipped until next time, never left half-deleted), then measured and deleted
 * outside the lock. Never stops processes. Returns null when the desk doesn't exist or is busy.
 */
export function trimDesk(fullName: string, agentSlug: string, stillIdle: () => boolean = () => true): Promise<DeskTrim | null> {
  return trimWorktree(deskDir(fullName, agentSlug), path.join(repoDir(fullName), 'trash'), agentSlug, fullName, stillIdle);
}

/** trimDesk's work on the worktree `wt`, under the lock `lock`; what it removes waits in `trash` as <name>-<time>. */
async function trimWorktree(wt: string, trash: string, name: string, lock: string, stillIdle: () => boolean): Promise<DeskTrim | null> {
  // What an earlier trim couldn't delete (files that were still locked).
  for (const old of await fs.readdir(trash).catch(() => [])) {
    if (old.startsWith(`${name}-`)) await removeDir(path.join(trash, old)).catch(() => undefined);
  }
  const bin = path.join(trash, `${name}-${Date.now()}`);
  const moved = await withRepoLock(lock, async () => {
    if (!stillIdle() || !(await exists(path.join(wt, '.git')))) return null;
    const out = { removed: [] as string[], skipped: [] as string[] };
    const targets = await trimTargets(wt);
    for (const [i, rel] of targets.entries()) {
      if (!stillIdle()) break;
      try {
        await fs.mkdir(bin, { recursive: true });
        await fs.rename(path.join(wt, rel), path.join(bin, `${i}-${path.basename(rel)}`));
        out.removed.push(rel);
      } catch {
        out.skipped.push(rel);
      }
    }
    return out;
  });
  if (!moved) return null;
  if (moved.removed.length === 0) return { freed: 0, ...moved };
  const size = await dirSize(bin);
  let left = 0;
  try {
    await removeDir(bin);
  } catch {
    left = await dirSize(bin);
  }
  return { freed: size - left, ...moved };
}

// ---------- leftover processes ----------

// Only these kinds of processes are stopped when walking up from a leftover to its (orphaned) launcher.
const LAUNCHERS = ['node.exe', 'cmd.exe', 'bash.exe', 'sh.exe', 'conhost.exe', 'python.exe', 'npm.exe', 'npx.exe', 'bun.exe', 'deno.exe'];

/** What a desk clean-up leaves alone: the office's own processes, and command lines that carry these paths. */
export interface OfficeProcesses {
  /** The office, its terminal keeper and every CLI running in an agent's terminal. */
  pids: number[];
  /** Paths only the CLIs' own command lines carry (the office's session files): those are agents, not leftovers. */
  markers: string[];
}

/** A path as it can appear in a command line: as is, with forward slashes, and JSON-escaped (Codex's -c values). */
export const pathForms = (p: string) => [...new Set([p, p.replaceAll('\\', '/'), p.replaceAll('\\', '\\\\')])];

/** The processes of a `ps -A -ww -o pid=,args=` listing whose command line points into a desk, except the office's. */
export function leftoversInDesk(listing: string, desk: string, keep: OfficeProcesses): number[] {
  const out: number[] = [];
  for (const line of listing.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!m) continue;
    const [pid, args] = [Number(m[1]), m[2]];
    if (keep.pids.includes(pid) || keep.markers.some((mark) => pathForms(mark).some((f) => args.includes(f)))) continue;
    if (pathForms(desk).some((f) => args.includes(f))) out.push(pid);
  }
  return out;
}

/**
 * Stop what an agent left running: anything listening on its reserved port or whose command line points into its
 * desk, plus the shell/node chain that launched it. Never the office's own processes (the keeper, the CLIs in agents'
 * terminals): the walk up from a leftover stops at them.
 */
export function releaseDesk(fullName: string, agentSlug: string, port: number, keep: OfficeProcesses = { pids: [], markers: [] }): Promise<void> {
  return releaseDirs([deskDir(fullName, agentSlug)], port, keep);
}

/** releaseDesk's work: what listens on `port`, or whose command line points into one of `dirs`. */
async function releaseDirs(dirs: string[], port: number, keep: OfficeProcesses): Promise<void> {
  const spare = [process.pid, ...keep.pids];
  if (process.platform === 'win32') {
    const psList = (paths: string[]) => paths.flatMap(pathForms).map((d) => `'${d.toLowerCase().replaceAll("'", "''")}'`).join(', ');
    const script = `
$ErrorActionPreference = 'SilentlyContinue'
$spare = @(${spare.join(', ')})
$seed = @()
Get-NetTCPConnection -LocalPort ${port} -State Listen | ForEach-Object { $seed += [int]$_.OwningProcess }
$desks = @(${psList(dirs)})
$marks = @(${psList(keep.markers)})
$all = Get-CimInstance Win32_Process
$byId = @{}; foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }
foreach ($p in $all) {
  if (-not $p.CommandLine) { continue }
  $cmd = $p.CommandLine.ToLower()
  $ours = $false
  foreach ($m in $marks) { if ($cmd.Contains($m)) { $ours = $true } }
  if ($ours) { continue }
  foreach ($d in $desks) { if ($cmd.Contains($d)) { $seed += [int]$p.ProcessId } }
}
$launchers = @(${LAUNCHERS.map((n) => `'${n}'`).join(', ')})
$kill = New-Object 'System.Collections.Generic.HashSet[int]'
foreach ($id in $seed) {
  $cur = $byId[$id]
  $first = $true
  while ($cur -and -not ($spare -contains [int]$cur.ProcessId) -and ($first -or $launchers -contains $cur.Name.ToLower())) {
    [void]$kill.Add([int]$cur.ProcessId)
    $first = $false
    $cur = $byId[[int]$cur.ParentProcessId]
  }
}
foreach ($id in $kill) { taskkill /PID $id /T /F 2>&1 | Out-Null }
Write-Output $kill.Count`;
    await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 30_000 }).catch(() => undefined);
    return;
  }
  const listening = await run('sh', ['-c', `lsof -ti tcp:${port} -sTCP:LISTEN 2>/dev/null || true`]).catch(() => '');
  const listing = await run('ps', ['-A', '-ww', '-o', 'pid=,args=']).catch(() => '');
  const pids = new Set([...listening.split(/\s+/).map(Number), ...dirs.flatMap((d) => leftoversInDesk(listing, d, keep))]);
  for (const pid of pids) {
    if (!pid || spare.includes(pid)) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

// ---------- agents' machines ----------

// A local machine (server/repos/machines.ts) is a folder, <HOME_DIR>/machines/<machine>/, holding the agent's own clone of
// each repository it works on (repos/<owner>__<repo>, with no checkout of its own), its worktree of that clone
// (work/<owner>__<repo>), where its branches are checked out, and its temp folder (tmp). Each clone has a lock of its
// own, so agents never wait for each other's git.

export const MACHINES_DIR = path.join(HOME_DIR, 'machines');
const repoFolder = (fullName: string) => fullName.replace('/', '__');
export const machineDir = (machine: string) => path.join(MACHINES_DIR, machine);
const machineClone = (machine: string, fullName: string) => path.join(machineDir(machine), 'repos', repoFolder(fullName));
export const machineDesk = (machine: string, fullName: string) => path.join(machineDir(machine), 'work', repoFolder(fullName));
export const machineTmp = (machine: string) => path.join(machineDir(machine), 'tmp');
const machineLock = (machine: string, fullName: string) => `machine:${machine}:${fullName}`;

/**
 * The machine's own clone, made the first time from the same origin as the floor's checkout, borrowing that
 * checkout's objects so it's quick but sharing nothing afterwards.
 */
async function ensureMachineClone(machine: string, fullName: string): Promise<string> {
  const clone = machineClone(machine, fullName);
  if (await exists(path.join(clone, '.git'))) return clone;
  await removeDir(clone).catch(() => undefined); // a clone that died half-way
  await fs.mkdir(path.dirname(clone), { recursive: true });
  const main = mainDir(fullName);
  const origin = (await exists(path.join(main, '.git'))) ? await git(['remote', 'get-url', 'origin'], { cwd: main }).catch(() => '') : '';
  if (origin) await git(['clone', '-q', '--no-checkout', '--reference-if-able', main, '--dissociate', origin, clone], { timeoutMs: 600_000 });
  else await gh(['repo', 'clone', fullName, clone, '--', '--no-checkout'], { timeoutMs: 600_000 });
  await addLocalExcludes(clone);
  return clone;
}

/** Set an agent's worktree up for a task on its machine: its clone is made the first time, then as prepareDesk. */
export function prepareMachineDesk(machine: string, fullName: string, base: DeskBase, branch: string, note?: (text: string) => void): Promise<string> {
  return withRepoLock(machineLock(machine, fullName), async () => setUpWorktree(await ensureMachineClone(machine, fullName), machineDesk(machine, fullName), fullName, base, branch, note));
}

/** The commit an agent's worktree is on. Asked with -C: Windows looks for git in the working folder first, and that one holds a PR's files. */
export const machineHead = async (machine: string, fullName: string) => (await git(['-C', machineDesk(machine, fullName), 'rev-parse', 'HEAD'])).trim();

/** trimDesk for an agent's worktree on its machine. */
export function trimMachineDesk(machine: string, fullName: string, stillIdle: () => boolean = () => true): Promise<DeskTrim | null> {
  return trimWorktree(machineDesk(machine, fullName), path.join(machineDir(machine), 'trash'), repoFolder(fullName), machineLock(machine, fullName), stillIdle);
}

/**
 * Stop what an agent left running on its machine: on its port, or started in its worktree. Not what's in its temp
 * folder: that's where the browser of a CLI still waiting at its prompt keeps its profile.
 */
export function releaseMachine(machine: string, fullName: string, port: number, keep: OfficeProcesses = { pids: [], markers: [] }): Promise<void> {
  return releaseDirs([machineDesk(machine, fullName)], port, keep);
}

/** Finished swarm/issue-* and qa/pr-* branches in a machine's clone that its worktree doesn't have out and `keep` doesn't name. */
export function sweepMachine(machine: string, fullName: string, keep: string[]): Promise<number> {
  return withRepoLock(machineLock(machine, fullName), async () => {
    const clone = machineClone(machine, fullName);
    if (!(await exists(path.join(clone, '.git')))) return 0;
    const g = (args: string[]) => git(args, { cwd: clone, timeoutMs: 60_000 });
    await g(['worktree', 'prune']);
    const out = parseWorktrees(await g(['worktree', 'list', '--porcelain'])).map((w) => w.branch);
    const list = async () => (await g(['for-each-ref', '--format=%(refname)', 'refs/heads/swarm', 'refs/heads/qa'])).split(/\r?\n/).filter(Boolean).map((r) => r.replace(/^refs\/heads\//, ''));
    const doomed = (await list()).filter((b) => OFFICE_BRANCH.test(b) && !keep.includes(b) && !out.includes(b));
    for (let i = 0; i < doomed.length; i += 40) await g(['branch', '-D', ...doomed.slice(i, i + 40)]).catch(() => undefined);
    if (!doomed.length) return 0;
    const left = new Set(await list());
    return doomed.filter((b) => !left.has(b)).length;
  });
}

/**
 * Remove a machine. Work in its worktrees that is on no remote branch is saved to leftovers first. A machine a
 * process still has open stays (removed: false), for the next try.
 */
export async function removeMachine(machine: string): Promise<{ removed: boolean; patches: string[] }> {
  await Promise.all([...locks].filter(([key]) => key.startsWith(`machine:${machine}:`)).map(([, p]) => p.catch(() => undefined)));
  const dir = machineDir(machine);
  if (!(await exists(dir))) return { removed: true, patches: [] };
  if (await inUse(dir)) return { removed: false, patches: [] };
  const saved: string[] = [];
  for (const name of await fs.readdir(path.join(dir, 'work')).catch(() => [])) {
    const patch = await saveLeftovers(name.replace('__', '/'), path.join(dir, 'work', name), `machine-${machine}`).catch(() => null);
    if (patch) saved.push(patch);
  }
  const patches = await survivors(saved);
  try {
    await removeDir(dir);
    return { removed: true, patches };
  } catch {
    return { removed: false, patches };
  }
}

/** The machines on disk. */
export async function listMachines(): Promise<string[]> {
  return (await fs.readdir(MACHINES_DIR, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name);
}
