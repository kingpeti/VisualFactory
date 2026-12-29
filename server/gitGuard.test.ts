import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BOX_BIN } from './boxScripts.ts';
import { HOME_DIR } from '#core/config.ts';
import { boxGitGuardEnv, emptyFolder, GIT_GUARD_SOURCE, GIT_HOOKS_FLOOR, gitGuardEnv, gitGuardProblem, gitStatus, guardCommand, guardMessage, localGitGuardEnv, prepareGitGuard, writeGuardScript, type GitGuardOptions } from './gitGuard.ts';
import type { RulesKind } from '#rules/officeRules.ts';
import { versionAtLeast } from '#core/versions.ts';

// A space in every path: the hook and SSH commands go through a shell.
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'office git guard ')));
const script = path.join(ROOT, 'bin dir', 'git-guard.cjs');
const ghNone = path.join(ROOT, 'gh none');
writeGuardScript(script);
emptyFolder(ghNone);
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 }));

const SHA = 'a'.repeat(40);
const NONE = '0'.repeat(40);
const WITHOUT_GITHUB = ['tester', 'ceo', 'read-only'] as const satisfies readonly RulesKind[];

const optionsFor = (kind: RulesKind, overrides: Partial<GitGuardOptions> = {}): GitGuardOptions => ({
  kind, defaultBranch: 'main', node: process.execPath, script, ghConfigDir: ghNone, ...overrides,
});

describe('the guard script', { timeout: 60_000 }, () => {
  const guard = (args: string[], input = '') => spawnSync(process.execPath, [script, ...args], { cwd: ROOT, input, encoding: 'utf8', timeout: 20_000 });
  const push = (kind: string, line: string, defaultBranch = 'main') => guard(['pre-push', kind, defaultBranch, 'origin', 'https://example.test/x.git'], line);

  it.each([
    { name: 'the default branch', line: `HEAD ${SHA} refs/heads/main ${NONE}\n`, message: guardMessage('default-branch', { branch: 'main' }) },
    { name: 'a tag', line: `refs/tags/v1.0.0 ${SHA} refs/tags/v1.0.0 ${NONE}\n`, message: guardMessage('not-a-branch', { ref: 'refs/tags/v1.0.0' }) },
    { name: 'a mirror', line: `refs/remotes/origin/x ${SHA} refs/remotes/origin/x ${NONE}\n`, message: guardMessage('not-a-branch', { ref: 'refs/remotes/origin/x' }) },
    { name: 'the default branch from a source with spaces', line: `:/merge bug ${SHA} refs/heads/main ${NONE}\n`, message: guardMessage('default-branch', { branch: 'main' }) },
    { name: 'a deletion', line: `(delete) ${NONE} refs/heads/swarm/x ${SHA}\n`, message: guardMessage('delete', { ref: 'refs/heads/swarm/x' }) },
    { name: "commits this clone doesn't have", line: `HEAD ${SHA} refs/heads/swarm/x ${'b'.repeat(40)}\n`, message: guardMessage('force', { branch: 'swarm/x' }) },
  ])("refuses a builder's push of $name", ({ line, message }) => {
    const run = push('builder', line);
    expect(run).toMatchObject({ status: 1, stderr: `${message}\n`, stdout: '' });
  });

  it("lets a builder's own new branch through without a word", () => {
    expect(push('builder', `HEAD ${SHA} refs/heads/swarm/issue-1-ada ${NONE}\n`)).toMatchObject({ status: 0, stderr: '', stdout: '' });
    expect(push('builder', `HEAD@{5 minutes ago} ${SHA} refs/heads/swarm/x ${NONE}\n`)).toMatchObject({ status: 0, stderr: '' });
    expect(push('builder', '')).toMatchObject({ status: 0, stderr: '' }); // nothing to push
  });

  it('protects main and master while the default branch is unknown', () => {
    for (const branch of ['main', 'master']) expect(push('builder', `HEAD ${SHA} refs/heads/${branch} ${NONE}\n`, '-').status).toBe(1);
    expect(push('builder', `HEAD ${SHA} refs/heads/master ${NONE}\n`, 'trunk').status).toBe(0);
  });

  it('refuses the whole push when one ref of several is refused, and reads CRLF', () => {
    const run = push('builder', `HEAD ${SHA} refs/heads/swarm/x ${NONE}\r\nHEAD ${SHA} refs/heads/main ${NONE}\r\n`);
    expect(run).toMatchObject({ status: 1, stderr: `${guardMessage('default-branch', { branch: 'main' })}\n` });
  });

  it.each([...WITHOUT_GITHUB, 'janitor'])('refuses every push of a %s', (kind) => {
    expect(push(kind, `HEAD ${SHA} refs/heads/swarm/x ${NONE}\n`)).toMatchObject({ status: 1, stderr: `${guardMessage('no-github')}\n` });
  });

  it("leaves a push to a folder on this computer alone: a project's own tests make those", () => {
    const pushTo = (kind: string, url: string) => guard(['pre-push', kind, 'main', 'origin', url], `HEAD ${SHA} refs/heads/main ${NONE}\n`).status;
    const folders = ['.', './origin.git', '../a b/origin.git', '/srv/a:b.git', 'file:///srv/x.git', 'file://localhost/srv/x.git', ...(process.platform === 'win32' ? ['C:/x.git', 'c:\\x.git', 'file:///C:/x.git', 'file://C:/x.git'] : [])];
    const hosts = ['https://github.com/o/r.git', 'git@github.com:o/r.git', 'github.com:o/r', 'ssh://git@github.com/o/r', 'git://example.test/r', 'ext::git %s /srv/x.git', 'file://server/share/x.git', ...(process.platform === 'win32' ? ['\\\\server\\share\\x.git', '//server/share/x.git', 'file:////server/share/x.git'] : [])];
    for (const kind of ['builder', 'tester']) {
      expect(folders.filter((folder) => pushTo(kind, folder) !== 0)).toEqual([]);
      expect(hosts.filter((host) => pushTo(kind, host) !== 1)).toEqual([]);
    }
  });

  it('refuses SSH, and whatever it can not make sense of', () => {
    expect(guard(['ssh', 'tester', '-', 'git@github.com', 'git-upload-pack'])).toMatchObject({ status: 1, stderr: `${guardMessage('ssh')}\n` });
    expect(guard([])).toMatchObject({ status: 1, stderr: expect.stringContaining("couldn't check this push") });
    expect(push('builder', 'nonsense\n')).toMatchObject({ status: 1, stderr: expect.stringContaining("couldn't check this push") });
  });

  it('is run by a command any path survives', () => {
    expect(guardCommand('C:\\Program Files\\node.exe', "/tmp/it's here/guard.cjs", ['ssh', 'tester', '-'])).toBe(`'C:/Program Files/node.exe' '/tmp/it'"'"'s here/guard.cjs' 'ssh' 'tester' '-'`);
  });
});

describe('gitGuardEnv', () => {
  /** The config pairs an environment adds, by key. */
  const pairsOf = (env: Record<string, string>) =>
    Object.fromEntries(Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_unused, index) => [env[`GIT_CONFIG_KEY_${index}`], env[`GIT_CONFIG_VALUE_${index}`]]));

  it('adds the hook after what is there already, and leaves a builder its login', () => {
    const base = Object.freeze({
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_VALUE_0: 'cat', GH_TOKEN: 'token', GH_CONFIG_DIR: '/gh', GIT_ASKPASS: '/askpass', SSH_AUTH_SOCK: '/agent', GONE: undefined,
    });
    const env = gitGuardEnv(base, optionsFor('builder'));
    expect(env).toMatchObject({ GIT_CONFIG_COUNT: '6', GH_TOKEN: 'token', GH_CONFIG_DIR: '/gh', GIT_ASKPASS: '/askpass', SSH_AUTH_SOCK: '/agent' });
    expect('GONE' in env).toBe(false);
    expect(pairsOf(env)).toEqual({
      'core.pager': 'cat',
      'hook.cubefarm-guard.command': guardCommand(process.execPath, script, ['pre-push', 'builder', 'main']),
      'hook.cubefarm-guard.event': 'pre-push',
      'hook.cubefarm-guard.enabled': 'true',
      'hook.pre-push.enabled': 'true',
      'push.followTags': 'false',
    });
    expect(env).not.toHaveProperty('GH_HOST');
  });

  it.each(WITHOUT_GITHUB)('takes GitHub away from a %s', (kind) => {
    const env = gitGuardEnv({
      PATH: '/bin', gh_token: 'a', GITHUB_TOKEN: 'b', GH_ENTERPRISE_TOKEN: 'c', GITHUB_ENTERPRISE_TOKEN: 'd', SSH_AUTH_SOCK: 'e', Ssh_AskPass: 'f',
      VSCODE_GIT_ASKPASS_NODE: 'g', VSCODE_GIT_ASKPASS_MAIN: 'h', VSCODE_GIT_IPC_HANDLE: 'i', Git_AskPass: 'j', Gh_Host: 'github.com', Git_Ssh_Command: 'k',
    }, optionsFor(kind));
    expect(Object.keys(env).filter((name) => /token|sock|ssh_askpass|vscode/i.test(name))).toEqual(['GH_TOKEN']);
    expect(Object.keys(env).filter((name) => name !== name.toUpperCase())).toEqual([]);
    expect(env).toMatchObject({
      PATH: '/bin', GH_TOKEN: 'no-github-in-this-session', GIT_ASKPASS: '', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GH_PROMPT_DISABLED: '1', GIT_SSH_VARIANT: 'simple', GH_CONFIG_DIR: ghNone,
      GH_HOST: expect.stringMatching(/\.invalid$/), GH_REPO: expect.stringMatching(/\.invalid\//), GIT_SSH_COMMAND: guardCommand(process.execPath, script, ['ssh', kind, '-']),
    });
    expect(pairsOf(env)).toMatchObject({ 'credential.helper': '', 'commit.gpgSign': 'false', 'tag.gpgSign': 'false', 'hook.cubefarm-guard.event': 'pre-push' });
  });

  it("leaves gh's folder alone where there is none to give", () => {
    expect(gitGuardEnv({}, optionsFor('tester', { ghConfigDir: null }))).not.toHaveProperty('GH_CONFIG_DIR');
  });

  it('starts over from a count it can not read, whatever its case', () => {
    const env = gitGuardEnv({ Git_Config_Count: 'x' }, optionsFor('builder', { defaultBranch: '' }));
    expect(env).toMatchObject({ GIT_CONFIG_COUNT: '5', GIT_CONFIG_KEY_0: 'hook.cubefarm-guard.command' });
    expect(env.GIT_CONFIG_VALUE_0).toMatch(/ 'builder' '-'$/);
    expect(env).not.toHaveProperty('Git_Config_Count');
  });

  it("is for a Box with the Box's own node and script, and its GitHub token only in a builder's", () => {
    const [builder, tester] = (['builder', 'tester'] as const).map((kind) => boxGitGuardEnv({ GH_TOKEN: 'the-box-token' }, { kind, defaultBranch: 'main' }));
    expect(builder.GH_TOKEN).toBe('the-box-token');
    expect(pairsOf(builder)['hook.cubefarm-guard.command']).toBe(`'node' '${BOX_BIN}/git-guard.cjs' 'pre-push' 'builder' 'main'`);
    expect(tester.GH_TOKEN).toBe('no-github-in-this-session');
    expect(tester).not.toHaveProperty('GH_CONFIG_DIR');
  });
});

describe('git on this computer', () => {
  it("writes the script, and empties gh's folder of what was left there", () => {
    fs.writeFileSync(path.join(ghNone, 'hosts.yml'), 'github.com:\n');
    emptyFolder(ghNone);
    expect(fs.readFileSync(script, 'utf8')).toBe(GIT_GUARD_SOURCE);
    expect(fs.readdirSync(ghNone)).toEqual([]);
  });

  it.each([
    { output: 'git version 2.56.1.windows.1', configHooks: true },
    { output: 'git version 2.53.0', configHooks: false },
    { output: null, configHooks: false },
  ])('$output runs hooks from its config: $configHooks', ({ output, configHooks }) => {
    expect(gitStatus(output)).toEqual({ version: output, configHooks });
  });

  it('tries again what failed the first time', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const binDir = path.join(HOME_DIR, 'bin');
    const leftLogin = path.join(HOME_DIR, 'gh-none', 'hosts.yml');
    fs.mkdirSync(path.dirname(leftLogin), { recursive: true });
    fs.writeFileSync(leftLogin, 'github.com:\n');
    fs.writeFileSync(binDir, ''); // a file where the folder belongs
    const locked = vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => { throw new Error('EPERM'); });
    expect(prepareGitGuard().written).toBe(false);
    expect(fs.existsSync(leftLogin)).toBe(true);
    locked.mockRestore();
    fs.rmSync(binDir);
    expect(prepareGitGuard().written).toBe(true);
    expect(fs.readFileSync(path.join(binDir, 'git-guard.cjs'), 'utf8')).toBe(GIT_GUARD_SOURCE);
    expect(fs.existsSync(leftLogin)).toBe(false);
    expect(errors).toHaveBeenCalledTimes(2);
    errors.mockRestore();
  });

  it("warns in a builder's log only", () => {
    const oldGit = { version: 'git version 2.53.0', configHooks: false, written: true };
    expect(gitGuardProblem(oldGit, 'builder')).toContain('git version 2.53.0');
    expect(gitGuardProblem({ ...oldGit, configHooks: true, written: false }, 'builder')).toContain("couldn't write");
    expect(gitGuardProblem({ ...oldGit, written: false }, 'builder')).toContain('update git'); // it runs no hook, so it refuses nothing
    expect(gitGuardProblem({ ...oldGit, version: null }, 'builder')).toContain("didn't answer");
    expect(gitGuardProblem({ ...oldGit, configHooks: true }, 'builder')).toBeNull();
    for (const kind of WITHOUT_GITHUB) expect(gitGuardProblem(oldGit, kind)).toBeNull();
  });
});

// ---------- real git ----------

const gitVersion = execFileSync('git', ['--version'], { encoding: 'utf8' }).trim();
const hooksOk = versionAtLeast(gitVersion, GIT_HOOKS_FLOOR);
if (!hooksOk) console.warn(`git guard: the real pushes are skipped, ${gitVersion} takes no hooks from its config`);

const identity = path.join(ROOT, 'gitconfig');
fs.writeFileSync(identity, '[user]\n\tname = Guard Test\n\temail = guard-test@example.test\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[protocol "ext"]\n\tallow = always\n[push]\n\tfollowTags = true\n');
/**
 * The tests' own git: a known identity, no system config (so no credential manager is ever asked), and not the guard of
 * an agent's session that may be running them.
 */
const testEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/i.test(name))),
  GIT_CONFIG_GLOBAL: identity, GIT_CONFIG_NOSYSTEM: '1',
};
const envFor = (kind: RulesKind) => gitGuardEnv(testEnv, optionsFor(kind));
const setUp = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: testEnv, encoding: 'utf8', stdio: 'pipe' }).trim();
const git = (cwd: string, kind: RulesKind, args: string[], input = '') => spawnSync('git', args, { cwd, env: envFor(kind), input, encoding: 'utf8', timeout: 30_000 });

describe.skipIf(!hooksOk)(`real git pushes (needs git ${GIT_HOOKS_FLOOR}, found ${gitVersion})`, { timeout: 60_000 }, () => {
  const origin = path.join(ROOT, 'origin.git');
  const clone = path.join(ROOT, 'clone');
  // A push to a folder isn't judged: this reaches the same one as another host would, through git's ext:: transport.
  const address = `ext::git %s ${origin.replaceAll('\\', '/').replaceAll(' ', '% ')}`;
  const onOrigin = (ref: string) => spawnSync('git', ['rev-parse', '-q', '--verify', ref], { cwd: origin, encoding: 'utf8' }).stdout.trim();
  const commit = (message: string) => setUp(clone, 'commit', '-q', '--allow-empty', '-m', message);

  beforeAll(() => {
    fs.mkdirSync(origin);
    setUp(origin, 'init', '-q', '--bare', '-b', 'main');
    setUp(ROOT, 'clone', '-q', address, clone);
    commit('start');
    setUp(clone, 'push', '-q', 'origin', 'HEAD:main', 'HEAD:develop');
    setUp(clone, 'remote', 'set-head', 'origin', 'main');
    setUp(clone, 'switch', '-q', '-c', 'swarm/issue-1');
    commit('work');
  }, 60_000);

  it("refuses the default branch and lets the agent's own through", () => {
    const before = onOrigin('main');
    const refused = git(clone, 'builder', ['push', 'origin', 'HEAD:main']);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(guardMessage('default-branch', { branch: 'main' }));
    expect(onOrigin('main')).toBe(before);

    expect(git(clone, 'builder', ['push', '-u', 'origin', 'HEAD']).status).toBe(0);
    commit('more work');
    expect(git(clone, 'builder', ['push']).status).toBe(0);
    expect(onOrigin('swarm/issue-1')).toBe(setUp(clone, 'rev-parse', 'HEAD'));
  });

  it('refuses a rewritten branch, a deletion and a tag', () => {
    setUp(clone, 'push', '-q', 'origin', 'HEAD:swarm/issue-2');
    const before = onOrigin('swarm/issue-2');
    setUp(clone, 'switch', '-q', '-c', 'swarm/issue-2', 'HEAD~1');
    commit('another way');
    const forced = git(clone, 'builder', ['push', '--force', 'origin', 'HEAD:swarm/issue-2']);
    expect(forced.stderr).toContain(guardMessage('force', { branch: 'swarm/issue-2' }));
    expect(git(clone, 'builder', ['push', 'origin', '--delete', 'swarm/issue-2']).stderr).toContain(guardMessage('delete', { ref: 'refs/heads/swarm/issue-2' }));
    setUp(clone, 'tag', 'v1.0.0');
    expect(git(clone, 'builder', ['push', 'origin', 'v1.0.0']).stderr).toContain(guardMessage('not-a-branch', { ref: 'refs/tags/v1.0.0' }));
    expect(onOrigin('swarm/issue-2')).toBe(before);
    expect(onOrigin('v1.0.0')).toBe('');
  });

  it("refuses a mirror, which would delete the other agents' branches", () => {
    setUp(clone, 'push', '-q', 'origin', 'HEAD:swarm/issue-9-other');
    setUp(clone, 'branch', '-D', '-q', 'main'); // or its own line would be refused as the default branch
    const mirrored = git(clone, 'builder', ['push', '--mirror']);
    expect(mirrored.status).toBe(1);
    expect(mirrored.stderr).toContain('agents push branches only');
    expect(onOrigin('swarm/issue-9-other')).not.toBe('');
  });

  it("isn't stopped by an annotated tag the manager's push.followTags would add", () => {
    setUp(clone, 'switch', '-q', '-c', 'swarm/issue-4');
    commit('tagged');
    setUp(clone, 'tag', '-a', 'v2.0.0', '-m', 'v2.0.0');
    expect(git(clone, 'builder', ['push', '-u', 'origin', 'HEAD'])).toMatchObject({ status: 0 });
    expect(onOrigin('v2.0.0')).toBe('');
  });

  it("also protects what the clone knows as the remote's default", () => {
    setUp(clone, 'remote', 'set-head', 'origin', 'develop');
    setUp(clone, 'branch', 'origin/develop'); // an easy slip, and it makes the short name of the remote's branch ambiguous
    const refused = git(clone, 'builder', ['push', 'origin', 'HEAD:develop']);
    setUp(clone, 'branch', '-D', '-q', 'origin/develop');
    setUp(clone, 'remote', 'set-head', 'origin', 'main');
    expect(refused.stderr).toContain(guardMessage('default-branch', { branch: 'develop' }));
  });

  it("runs beside the repository's own hooks, which can't switch it off", () => {
    const record = path.join(clone, 'own-hook.txt');
    const ownHook = '#!/bin/sh\ncat > own-hook.txt\n';
    for (const [name, value] of [['hook.pre-push.enabled', 'false'], ['hook.cubefarm-guard.enabled', 'false'], ['hook.cubefarm-guard.command', 'true']]) setUp(clone, 'config', name, value);
    for (const folder of ['.git/hooks', '.husky/_']) {
      fs.mkdirSync(path.join(clone, folder), { recursive: true });
      fs.writeFileSync(path.join(clone, folder, 'pre-push'), ownHook, { mode: 0o755 });
      if (folder !== '.git/hooks') setUp(clone, 'config', 'core.hooksPath', folder);
      const refused = git(clone, 'builder', ['push', 'origin', 'HEAD:main']);
      expect(refused.stderr).toContain(guardMessage('default-branch', { branch: 'main' }));
      expect(fs.readFileSync(record, 'utf8')).toMatch(/ refs\/heads\/main [0-9a-f]+\n$/);
      fs.rmSync(record);
    }
    setUp(clone, 'config', '--unset', 'core.hooksPath');
    setUp(clone, 'config', '--remove-section', 'hook.cubefarm-guard');
    setUp(clone, 'config', '--remove-section', 'hook.pre-push');
    fs.rmSync(path.join(clone, '.git/hooks/pre-push'));
  });

  it('refuses every push of a session without GitHub', () => {
    const refused = git(clone, 'tester', ['push', 'origin', 'HEAD:swarm/issue-3']);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(guardMessage('no-github'));
    expect(onOrigin('swarm/issue-3')).toBe('');
  });

  it("lets a project's own tests push to a folder, whoever runs them", () => {
    for (const kind of ['builder', 'tester'] as const) expect(git(clone, kind, ['push', '-q', origin, `HEAD:refs/heads/from-${kind}`, 'v1.0.0'])).toMatchObject({ status: 0, stderr: '' });
    expect(onOrigin('from-tester')).toBe(setUp(clone, 'rev-parse', 'HEAD'));
  });
});

describe("real git's logins", { timeout: 60_000 }, () => {
  const clone = path.join(ROOT, 'login clone');
  const question = 'protocol=https\nhost=github.com\n\n';

  beforeAll(() => {
    fs.mkdirSync(clone);
    setUp(clone, 'init', '-q');
    const askpass = path.join(clone, 'askpass.sh');
    fs.writeFileSync(askpass, '#!/bin/sh\necho FAKE_ASKPASS\n', { mode: 0o755 });
    setUp(clone, 'config', 'core.askPass', askpass.replaceAll('\\', '/'));
    const helper = '!f() { echo username=fake; echo password=FAKE_SECRET; }; f';
    setUp(clone, 'config', 'credential.helper', helper);
    setUp(clone, 'config', 'credential.https://github.com.helper', helper);
    setUp(clone, 'config', 'http.https://github.com/acme/.extraHeader', 'Authorization: Basic FAKE_SCOPED');
  }, 60_000);

  it("asks no helper, no askpass and nobody in a tester's session, and still does in a builder's", () => {
    const tester = git(clone, 'tester', ['credential', 'fill'], question);
    expect(tester.status).not.toBe(0);
    expect(tester.stderr).toContain('terminal prompts disabled');
    expect(tester.stdout).not.toContain('FAKE');
    expect(git(clone, 'builder', ['credential', 'fill'], question).stdout).toContain('FAKE_SECRET');
  });

  it('sends no login from a header or an address there', async () => {
    const seen: (string | undefined)[] = [];
    const server = http.createServer((request, response) => {
      seen.push(request.headers.authorization);
      response.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    setUp(clone, 'config', `http.http://${host}/.extraHeader`, 'Authorization: Basic FAKE_HEADER');
    setUp(clone, 'config', 'http.extraHeader', 'Authorization: Basic FAKE_EVERYWHERE');
    // One organisation's own: git takes the closest address's settings only.
    setUp(clone, 'config', `http.http://${host}/acme/.extraHeader`, 'Authorization: Basic FAKE_SCOPED');
    // The same settings, for this server instead of GitHub. execFile: the server answers from this process.
    const asked = (kind: RulesKind, url: string) => {
      const env = Object.fromEntries(Object.entries(localGitGuardEnv(testEnv, { kind, defaultBranch: 'main' }, [ROOT, clone])).map(([name, value]) => [name, value.replace('https://github.com/', `http://${host}/`)]));
      return new Promise<string>((resolve) => execFile('git', ['ls-remote', url], { cwd: clone, env, timeout: 30_000 }, (_error, _stdout, stderr) => resolve(stderr)));
    };
    try {
      for (const url of [`http://${host}/x.git`, `http://fake:FAKE_ADDRESS@${host}/x.git`, `http://${host}/acme/x.git`]) {
        await asked('tester', url);
        expect(seen.splice(0).filter(Boolean)).toEqual([]);
        await asked('builder', url);
        expect(seen.splice(0).filter(Boolean)).not.toEqual([]);
      }
    } finally {
      server.close();
    }
  });

  it("keeps git from the web when it can't look for headers", () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const blocked = localGitGuardEnv({ ...testEnv, GIT_ALLOW_PROTOCOL: 'https', GIT_CONFIG_GLOBAL: path.join(clone, 'askpass.sh') }, { kind: 'tester', defaultBranch: 'main' }, [clone]); // no settings file
    expect(errors).toHaveBeenCalledOnce();
    errors.mockRestore();
    // Nothing listens there: git refuses before it connects, or it says it couldn't.
    const asked = (env: Record<string, string>, url: string) => spawnSync('git', ['ls-remote', url], { cwd: clone, env: { ...env, GIT_CONFIG_GLOBAL: identity }, encoding: 'utf8' }).stderr;
    for (const url of ['https://127.0.0.1:1/x.git', 'https://user@127.0.0.1:1/x.git', 'http://127.0.0.1:1/x.git']) {
      expect(asked(blocked, url)).toMatch(/transport 'https?' not allowed/);
      expect(asked(envFor('tester'), url)).not.toContain('not allowed');
    }
  });

  it.runIf(process.platform === 'win32')("looks with the office's git, not a git.exe in the pull request", () => {
    vi.stubEnv('NoDefaultCurrentDirectoryInExePath', undefined); // Claude Code sets it, which hides the problem
    const planted = path.join(clone, 'git.exe');
    fs.copyFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), planted);
    try {
      const env = localGitGuardEnv(testEnv, { kind: 'tester', defaultBranch: 'main' }, [clone]);
      expect(Object.values(env)).toContain('http.https://github.com/acme/.extraheader');
    } finally {
      fs.rmSync(planted, { force: true, maxRetries: 5 });
      vi.unstubAllEnvs();
    }
  });

  it('never opens an SSH connection there', () => {
    const listed = git(clone, 'tester', ['ls-remote', 'ssh://git@example.invalid/x.git']);
    expect(listed.status).not.toBe(0);
    expect(listed.stderr).toContain(guardMessage('ssh'));
  });
});
