import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BOX_HOME,
  boxDeskDir,
  boxLinkedDir,
  boxRepoDir,
  depsOutcome,
  depsScript,
  leftoversScript,
  linkedReposScript,
  prepareDeskScript,
  releaseScript,
  tmuxList,
  tmuxStop,
  setupMarker,
  setupScript,
  signInCheckScript,
  signInCommand,
  signInOutcome,
  signOutScript,
  sq,
  sweepScript,
  tmuxAttach,
  tmuxSocket,
  tmuxStart,
  worktreesScript,
} from './boxScripts.ts';

const versions = { claude: '2.1.283', playwrightMcp: '0.0.83', codex: '0.163.0' };

describe('sq', () => {
  it('makes one shell word of anything, quotes included', () => {
    expect(sq('plain')).toBe("'plain'");
    expect(sq("it's")).toBe(`'it'"'"'s'`);
    expect(sq('$(rm -rf /) `x` "y"')).toBe(`'$(rm -rf /) \`x\` "y"'`);
  });
});

describe('Box folders', () => {
  it("keeps each repo's clone, worktree and linked copy under the Box's home", () => {
    expect(boxRepoDir('acme/web')).toBe('/workspace/home/repos/acme__web');
    expect(boxDeskDir('acme/web')).toBe('/workspace/home/work/acme__web');
    expect(boxLinkedDir('acme/api')).toBe('/workspace/home/linked/acme__api');
  });

  it('gives each session a tmux server of its own, named from its token', () => {
    expect(tmuxSocket('3f2a9c1e-77b0-4c2d-9e5f-0a1b2c3d4e5f')).toBe('cf-3f2a9c1e77b0');
    expect(tmuxStart('3f2a9c1e-77b0-4c2d-9e5f-0a1b2c3d4e5f', 120, 40)).toContain('tmux -L cf-3f2a9c1e77b0');
    expect(tmuxStart('t', 120, 40)).toContain('new-session -A -s main -x 120 -y 40');
    expect(tmuxAttach('t')).toBe('exec tmux -L cf-t attach -t main');
  });
});

describe('setupScript', () => {
  const script = setupScript({ versions, rev: 1, gitName: "Ada O'Neil", gitEmail: 'ada@example.com' });

  it('installs the pinned CLIs and tmux, once per set of versions', () => {
    expect(script).toContain(`npm install -g --prefix '/workspace/home/.cubefarm/cli'`);
    expect(script).toContain(`'@anthropic-ai/claude-code@2.1.283' '@playwright/mcp@0.0.83' '@openai/codex@0.163.0'`);
    expect(script).not.toContain('sudo npm');
    expect(script).toContain('for t in tmux lsof gh');
    expect(script).toContain(`if [ -f '${setupMarker(versions, 1)}' ]`);
    expect(setupMarker(versions, 1)).not.toBe(setupMarker({ ...versions, claude: '2.1.300' }, 1));
    expect(script.trim().endsWith('echo CUBEFARM_SETUP_OK')).toBe(true);
  });

  it("gives git a helper that reads GitHub's token from the environment, never from disk", () => {
    expect(script).toContain('git config --global --unset-all credential.helper');
    expect(script).toContain('password=$GH_TOKEN');
    expect(script).not.toMatch(/ghp_|github_pat_/);
  });

  it("signs commits with the manager's identity, quoted", () => {
    expect(script).toContain(`git config --global user.name 'Ada O'"'"'Neil'`);
    expect(script).toContain(`git config --global user.email 'ada@example.com'`);
  });
});

describe('prepareDeskScript', () => {
  it("clones the repo the first time and puts the worktree on a new branch from the default branch's tip", () => {
    const s = prepareDeskScript('acme/web', { defaultBranch: 'main' }, 'swarm/issue-12-ada');
    expect(s).toContain(`git clone -q --no-checkout 'https://github.com/acme/web.git' "$R"`);
    expect(s).toContain(`REF='origin/main'`);
    expect(s).toContain(`B='swarm/issue-12-ada'`);
    expect(s).toContain('git worktree add -q -B "$B" "$W" "$REF"');
    expect(s).not.toContain('refs/pull');
  });

  it("fetches a PR's head for QA and fixes", () => {
    const s = prepareDeskScript('acme/web', { defaultBranch: 'main', pr: 7 }, 'qa/pr-7-ada');
    expect(s).toContain(`'+refs/pull/7/head:refs/remotes/origin/pr/7'`);
    expect(s).toContain(`REF='origin/pr/7'`);
    expect(s).toContain('Could not fetch pull request #7 of acme/web.');
  });

  it('refuses names that could break out of the script', () => {
    expect(() => prepareDeskScript('acme/web; rm -rf ~', { defaultBranch: 'main' }, 'b')).toThrow(/repository/);
    expect(() => prepareDeskScript('acme/web', { defaultBranch: 'main' }, "x'; rm -rf ~")).toThrow(/branch/);
  });
});

describe('the other desk scripts', () => {
  it('fetches linked repos shallowly and never fails the task over them', () => {
    const s = linkedReposScript(['acme/api']);
    expect(s.startsWith('set +e')).toBe(true);
    expect(s).toContain(`git clone -q --depth 1 'https://github.com/acme/api.git' '/workspace/home/linked/acme__api'`);
  });

  it('installs dependencies only from a lockfile that changed', () => {
    expect(depsScript('acme/web')).toContain('npm ci --no-audit --no-fund');
    expect(depsScript('acme/web', false)).toContain('echo DEPS_STALE');
    expect(depsScript('acme/web', false)).not.toContain('npm ci');
  });

  it('reads what the deps script said', () => {
    expect(depsOutcome('DEPS_NONE\n', 0)).toBe('none');
    expect(depsOutcome('DEPS_AGENT', 0)).toBe('agent');
    expect(depsOutcome('DEPS_SKIPPED', 0)).toBe('skipped');
    expect(depsOutcome('DEPS_STALE', 0)).toBe('stale');
    expect(depsOutcome('added 300 packages\nDEPS_INSTALLED\n', 0)).toBe('installed');
    expect(depsOutcome('npm ERR! 404\nDEPS_FAILED', 0)).toBe('failed');
    expect(depsOutcome('DEPS_INSTALLED', 1)).toBe('failed');
    expect(depsOutcome('', 0)).toBe('failed');
  });

  it('keeps the branches it is told to and the one checked out', () => {
    const s = sweepScript('acme/web', ['swarm/issue-3-ada', 'bad branch name']);
    expect(s).toContain('swarm/issue-3-ada');
    expect(s).not.toContain('bad branch name');
    expect(s).toContain('git branch -D "$b"');
  });

  it("stops only the agent's leftovers", () => {
    expect(releaseScript(4105.7, 'acme/web')).toBe(`node '/workspace/home/.cubefarm/bin/release.cjs' 4105 '/workspace/home/work/acme__web' || true`);
  });
});

// Run for real, as a Box does, with a folder of this PC for the Box's home.
// On Windows the first bash on the PATH may be WSL's, which has neither the tests' folders nor their git.
const bash = process.platform === 'win32' ? path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe') : 'bash';

describe("a Box's stray CLIs", { timeout: 30_000 }, () => {
  const RUNS = '';
  const NONE = 'no server running on /tmp/tmux-1000/cf-a1';
  const NO_SOCKET = 'error connecting to /tmp/tmux-1000/cf-a1 (No such file or directory)';
  const DENIED = 'error connecting to /tmp/tmux-1000/cf-a1 (Permission denied)';
  /** `answers`: what tmux says when asked about a server, each time; the last one stays. Its exit code is 1 for every complaint. */
  const run = async (script: string, answers: string[]) => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'tmux-'));
    await fs.writeFile(path.join(folder, 'answers'), answers.map((answer) => `${answer}\n`).join(''));
    const fakes = `sleep() { :; }
tmux() {
  [ "$3" = has-session ] || return 0
  local answer; answer=$(head -n 1 answers)
  [ "$(wc -l < answers)" -le 1 ] || { tail -n +2 answers > rest && mv rest answers; }
  [ -z "$answer" ] || { echo "$answer" >&2; return 1; }
}
`;
    const { status, stdout } = spawnSync(bash, ['-c', fakes + script], { cwd: folder, encoding: 'utf8' });
    await fs.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return { ok: status === 0, said: stdout.trim() };
  };

  it.each<[string, string[], boolean]>([
    ['gone', [NONE], true],
    ['gone, with their socket', [NO_SOCKET], true],
    ['gone a moment later', [RUNS, RUNS, NONE], true],
    ['still there', [RUNS], false],
    ['out of reach', [DENIED], false],
  ])('are stopped only when tmux says they are %s', async (_what, answers, ok) => {
    expect(await run(tmuxStop('cf-a1'), answers)).toEqual({ ok, said: '' });
  });

  it('are listed without the servers that ended, and not at all when tmux fails', async () => {
    const sockets = await fs.mkdtemp(path.join(os.tmpdir(), 'sockets-'));
    for (const name of ['cf-a1', 'cf-b2', 'default']) await fs.writeFile(path.join(sockets, name), '');
    const script = tmuxList().replace('/tmp/tmux-$(id -u)', sq(sockets.replaceAll('\\', '/'))).replace('[ -S', '[ -e');
    try {
      expect(await run(script, [NONE, RUNS])).toEqual({ ok: true, said: 'cf-b2' });
      expect((await run(script, [DENIED])).ok).toBe(false);
      expect(await run(tmuxList().replace('/tmp/tmux-$(id -u)', '/nowhere'), [DENIED])).toEqual({ ok: true, said: '' });
    } finally {
      await fs.rm(sockets, { recursive: true, force: true });
    }
  });
});

describe('leftoversScript', { timeout: 60_000 }, () => {
  let env: NodeJS.ProcessEnv;
  let home: string;
  let desk: string;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' });
  const write = (name: string, text: string | Buffer) => fs.writeFile(path.join(desk, name), text);
  const save = (fakes = '') => {
    const script = fakes + leftoversScript('acme/web').replaceAll(BOX_HOME, sq(home.replaceAll('\\', '/')).slice(1, -1));
    const { status, stdout, stderr } = spawnSync(bash, ['-c', script], { env, encoding: 'utf8' });
    return { status, said: stdout.trim(), leftOut: stderr.split('\n').filter((line) => line.startsWith('LEFT_OUT')) };
  };
  /** What a clone of the pushed work has once the saved patch is applied to it. */
  const restored = async () => {
    const clone = path.join(home, 'clone');
    await fs.rm(clone, { recursive: true, force: true });
    git(home, 'clone', '-q', 'origin.git', 'clone');
    git(clone, 'apply', path.join(home, '.cubefarm', 'leftovers.patch'));
    const names = (await fs.readdir(clone)).filter((name) => name !== '.git');
    return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await fs.readFile(path.join(clone, name), 'utf8')])));
  };

  const at = (folder: string) => {
    home = folder;
    desk = path.join(home, 'work', 'acme__web');
  };
  let ready: string; // a home with a desk whose work is pushed: each test gets a copy

  beforeAll(async () => {
    ready = await fs.mkdtemp(path.join(os.tmpdir(), "ada's box "));
    at(ready);
    env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
    await fs.writeFile(path.join(home, 'gitconfig'), ['[user]', 'name = Ada', 'email = ada@example.com'].join('\n'));
    await fs.mkdir(path.join(home, '.cubefarm'));
    await fs.mkdir(desk, { recursive: true });
    git(home, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
    git(desk, 'init', '-q', '-b', 'main');
    await write('app.txt', 'one\n');
    await write('.gitignore', 'dist.txt\n');
    git(desk, 'add', '.');
    git(desk, 'commit', '-q', '-m', 'first');
    git(desk, 'remote', 'add', 'origin', '../../origin.git');
    git(desk, 'push', '-q', '-u', 'origin', 'main');
  });
  const remove = (folder: string) => fs.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  afterAll(() => remove(ready));

  beforeEach(async () => {
    delete env.TMPDIR;
    at(await fs.mkdtemp(path.join(os.tmpdir(), "ada's box ")));
    await fs.cp(ready, home, { recursive: true });
  });
  afterEach(() => remove(home));

  it('saves new files with the edits, but no ignored one, and leaves the desk as it is', async () => {
    await write('app.txt', 'two\n');
    await write('new file.txt', 'new\n');
    await write('dist.txt', 'built\n');
    git(desk, 'config', 'status.showUntrackedFiles', 'no'); // the agent's own, or the repo's
    const before = git(desk, 'status', '--porcelain', '-uall');
    expect(save()).toEqual({ status: 0, said: 'SAVED', leftOut: [] });
    expect(await restored()).toEqual({ '.gitignore': 'dist.txt\n', 'app.txt': 'two\n', 'new file.txt': 'new\n' });
    expect(git(desk, 'status', '--porcelain', '-uall')).toBe(before);
  });

  it('saves a desk that has nothing but a new file, whatever its git settings hide', async () => {
    git(desk, 'config', 'status.showUntrackedFiles', 'no');
    await write('new.txt', 'new\n');
    expect(save()).toMatchObject({ status: 0, said: 'SAVED' });
    expect(await restored()).toMatchObject({ 'new.txt': 'new\n' });
  });

  it('saves a commit nobody pushed', async () => {
    await write('app.txt', 'committed\n');
    git(desk, 'commit', '-q', '-a', '-m', 'second');
    expect(save()).toMatchObject({ status: 0, said: 'SAVED' });
    expect(await restored()).toMatchObject({ 'app.txt': 'committed\n' });
  });

  // The office has them merge the default branch into theirs, and a merge commit is in no format-patch.
  it('saves the resolution of a conflict that was committed and not pushed', async () => {
    const commit = async (text: string, message: string) => {
      await write('app.txt', text);
      git(desk, 'commit', '-q', '-a', '-m', message);
    };
    git(desk, 'checkout', '-q', '-b', 'swarm/issue-1-ada');
    await commit('ours\n', 'ours');
    git(desk, 'push', '-q', 'origin', 'swarm/issue-1-ada');
    git(desk, 'checkout', '-q', 'main');
    await commit('theirs\n', 'theirs');
    git(desk, 'push', '-q', 'origin', 'main');
    git(desk, 'checkout', '-q', 'swarm/issue-1-ada');
    expect(() => git(desk, 'merge', 'main')).toThrow();
    await commit('both\n', 'merge main');
    expect(save()).toMatchObject({ status: 0, said: 'SAVED' });
    git(path.join(home, 'origin.git'), 'symbolic-ref', 'HEAD', 'refs/heads/swarm/issue-1-ada');
    expect(await restored()).toMatchObject({ 'app.txt': 'both\n' });
  });

  it("saves the branch's commits when the desk is off it, as in a stopped rebase", async () => {
    await write('second.txt', 'second\n');
    git(desk, 'add', '.');
    git(desk, 'commit', '-q', '-m', 'second');
    git(desk, 'checkout', '-q', 'origin/main');
    expect(save()).toMatchObject({ status: 0, said: 'SAVED' });
    expect(await restored()).toMatchObject({ 'second.txt': 'second\n' });
  });

  // Their pull requests were squash-merged and the branches deleted on GitHub.
  it('does not take the branches of earlier tasks for work that is left', async () => {
    git(desk, 'checkout', '-q', '-b', 'swarm/issue-1-ada');
    await write('merged.txt', 'merged\n');
    git(desk, 'add', '.');
    git(desk, 'commit', '-q', '-m', 'issue 1');
    git(desk, 'checkout', '-q', '-b', 'swarm/issue-2-ada', 'origin/main');
    expect(save()).toEqual({ status: 0, said: 'NONE', leftOut: [] });
  });

  it('saves the files of a new branch without a commit', async () => {
    git(desk, 'checkout', '-q', '--orphan', 'pages');
    git(desk, 'rm', '-q', '-r', '-f', '.');
    await write('page.html', 'page\n');
    git(desk, 'add', '.');
    await write('new.html', 'new\n');
    expect(save()).toMatchObject({ status: 0, said: 'SAVED' });
    expect(await restored()).toMatchObject({ 'page.html': 'page\n', 'new.html': 'new\n' });
  });

  it('works on a desk whose checkout was cut off before it had an index', async () => {
    await write('dist.txt', 'tracked, though ignored\n');
    git(desk, 'add', '-f', 'dist.txt');
    git(desk, 'commit', '-q', '-m', 'second');
    git(desk, 'push', '-q');
    await fs.rm(path.join(desk, '.git', 'index'));
    await write('new.txt', 'new\n');
    expect(save()).toMatchObject({ status: 0, said: 'SAVED' });
    expect(await restored()).toMatchObject({ 'app.txt': 'one\n', 'dist.txt': 'tracked, though ignored\n', 'new.txt': 'new\n' });
  });

  it.each([
    ['diff.external', 'true'],
    ['diff.noprefix', 'true'],
    ['color.ui', 'always'],
    ['diff.upper.textconv', 'tr a-z A-Z <'],
  ])('saves a patch git can apply with %s set there', async (setting, value) => {
    git(desk, 'config', setting, value);
    await fs.appendFile(path.join(desk, '.git', 'info', 'attributes'), '*.txt diff=upper\n');
    await write('app.txt', 'committed\n');
    git(desk, 'commit', '-q', '-a', '-m', 'second');
    await write('app.txt', 'edited\n');
    expect(save()).toMatchObject({ status: 0, said: 'SAVED' });
    expect(await restored()).toMatchObject({ 'app.txt': 'edited\n' });
  });

  it('has nothing to save on a clean desk, and names a new file over 25 MB, which it leaves out', async () => {
    expect(save()).toEqual({ status: 0, said: 'NONE', leftOut: [] });
    await write('my video.bin', Buffer.alloc(25 * 1024 * 1024 + 1));
    expect(save()).toEqual({ status: 0, said: 'NONE', leftOut: ['LEFT_OUT my video.bin'] });
  });

  // Windows allows no such name.
  it.skipIf(process.platform === 'win32')('has nothing to save in a folder without git, whatever its files are called', async () => {
    await fs.rm(path.join(desk, '.git'), { recursive: true });
    await write('notes\n.git', '');
    expect(save()).toEqual({ status: 0, said: 'NONE', leftOut: [] });
  });

  // Nor this one.
  it.skipIf(process.platform === 'win32')('keeps the name of a file left out on one line', async () => {
    await write('video\nNONE', Buffer.alloc(25 * 1024 * 1024 + 1));
    expect(save()).toEqual({ status: 0, said: 'NONE', leftOut: ['LEFT_OUT video?NONE'] });
  });

  it('lists the desks to save, none without the folder, and fails when it cannot', async () => {
    const list = (from: string) => {
      const { status, stdout } = spawnSync(bash, ['-c', worktreesScript().replaceAll(BOX_HOME, sq(from.replaceAll('\\', '/')).slice(1, -1)).replace('ls -1', path.basename(from) === 'broken' ? 'ls --no-such-option' : 'ls -1')], { env, encoding: 'utf8' });
      return { status, repos: stdout.trim() };
    };
    expect(list(home)).toEqual({ status: 0, repos: 'acme/web' });
    expect(list(path.join(home, '.cubefarm'))).toEqual({ status: 0, repos: '' });
    await fs.mkdir(path.join(home, 'broken', 'work'), { recursive: true });
    await fs.mkdir(path.join(home, 'file'));
    await fs.writeFile(path.join(home, 'file', 'work'), '');
    await fs.mkdir(path.join(home, 'lost'));
    await fs.symlink(path.join(home, 'gone'), path.join(home, 'lost', 'work'), 'junction'); // there, but it can't be looked at
    for (const folder of ['broken', 'nowhere', 'file', 'lost']) expect(list(path.join(home, folder)).status).not.toBe(0);
  });

  // As a file the agent may not read is: it is not too big, and a new desk would remove it.
  it('says neither when a new file cannot be read', async () => {
    await write('new.txt', 'new\n');
    expect(save('wc() { return 1; }; ')).toMatchObject({ said: '', leftOut: [] });
    expect(save('wc() { return 1; }; ').status).not.toBe(0);
  });

  it('says neither when git cannot look into a new folder, of which it only warns', async () => {
    const warns = `git() { command git "$@" || return; [ "$1" != ls-files ] || echo "warning: could not open directory 'data/': Permission denied" >&2; }; `;
    expect(save(warns)).toMatchObject({ status: 1, said: '' });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('says neither when a new folder is closed to the agent', async () => {
    await fs.mkdir(path.join(desk, 'data'), { mode: 0 });
    try {
      expect(save()).toMatchObject({ status: 1, said: '' });
    } finally {
      await fs.chmod(path.join(desk, 'data'), 0o700);
    }
  });

  it('says neither when the desk cannot be read or is not there, but a file in its place has nothing to save', async () => {
    expect(save('find() { return 1; }; ')).toMatchObject({ status: 1, said: '' });
    await fs.rm(desk, { recursive: true, maxRetries: 5, retryDelay: 200 });
    expect(save()).toMatchObject({ status: 1, said: '' });
    await fs.writeFile(desk, 'a backup');
    expect(save()).toMatchObject({ status: 0, said: 'NONE' });
  });

  it.each([
    ['a step fails', '.cubefarm'],
    ['git cannot read the desk', path.join('work', 'acme__web', '.git', 'HEAD')],
  ])('says neither when %s, and leaves no temporary file', async (_what, gone) => {
    const temp = path.join(home, 'temp');
    await fs.mkdir(temp);
    env.TMPDIR = temp.replaceAll('\\', '/');
    await write('new.txt', 'new\n');
    await fs.rm(path.join(home, gone), { recursive: true });
    const { status, said } = save();
    expect(status).not.toBe(0);
    expect(said).toBe('');
    expect(await fs.readdir(temp)).toEqual([]);
  });

  it('has nothing to save in a folder without git', async () => {
    await fs.rm(path.join(desk, '.git'), { recursive: true, maxRetries: 5, retryDelay: 200 });
    expect(save()).toEqual({ status: 0, said: 'NONE', leftOut: [] });
  });
});

describe('signing a CLI in', () => {
  it("asks the Box's own CLI whether it's signed in, by its exit code only", () => {
    expect(signInCheckScript('claude')).toBe(`if '/workspace/home/.cubefarm/cli/bin/claude' auth status --json >/dev/null 2>&1; then echo CUBEFARM_SIGNED_IN; else echo CUBEFARM_SIGNED_OUT; fi`);
    expect(signInCheckScript('codex')).toContain(`'/workspace/home/.cubefarm/cli/bin/codex' login status >/dev/null 2>&1`);
  });

  it('reads what the check said, and nothing when it never ran', () => {
    expect(signInOutcome('CUBEFARM_SIGNED_IN\n')).toBe(true);
    expect(signInOutcome('some noise\nCUBEFARM_SIGNED_OUT')).toBe(false);
    expect(signInOutcome('bash: line 1: claude: not found')).toBeNull();
    expect(signInOutcome('')).toBeNull();
  });

  it("runs each CLI's own login, the one that works without a browser on the Box", () => {
    expect(signInCommand('claude')).toEqual({ file: '/workspace/home/.cubefarm/cli/bin/claude', args: ['auth', 'login'] });
    expect(signInCommand('codex')).toEqual({ file: '/workspace/home/.cubefarm/cli/bin/codex', args: ['login', '--device-auth'] });
    expect(signOutScript('claude')).toContain(`claude' auth logout`);
    expect(signOutScript('codex')).toContain(`codex' logout`);
  });
});
