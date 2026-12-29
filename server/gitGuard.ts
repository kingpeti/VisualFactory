import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BOX_BIN, sq } from './boxScripts.ts';
import { HOME_DIR } from '#core/config.ts';
import { debugLog } from '#core/log.ts';
import type { RulesKind } from '#rules/officeRules.ts';
import { versionAtLeast } from '#core/versions.ts';

// The git guard (#18): what git itself refuses in an agent's session, whatever CLI runs it. It lives in the session's
// environment only: a pre-push hook from git's config variables (GIT_CONFIG_COUNT, git 2.54 or later), and no GitHub
// login for sessions that have no business there. Nothing is written into a clone, and a repository's own hooks still
// run. Every git the session starts inherits it, a test suite's too, so pushes to a folder on this computer pass. It
// stops mistakes: a process that clears its environment gets around it, so it is not a security boundary.

type GuardReason = 'no-github' | 'default-branch' | 'not-a-branch' | 'delete' | 'force' | 'ssh' | 'failed';

/** Why git refused, and what to do instead. {branch}, {ref} and {error} are filled in. */
export const GUARD_MESSAGES: Record<GuardReason, string> = {
  'no-github': "Office rule: this session doesn't push to GitHub. The office fetched origin already, and posts your report itself.",
  'default-branch': "Office rule: agents don't push to {branch}, the default branch. Push your own branch (git push -u origin HEAD) and open a pull request instead.",
  'not-a-branch': "Office rule: agents push branches only, no tags or other refs ({ref}). Push just your own branch (git push -u origin HEAD).",
  delete: "Office rule: agents don't delete branches on GitHub ({ref}). Leave it: the office clears a merged pull request's branch.",
  force: "Office rule: {branch} on GitHub has commits this push would drop, and agents don't force-push. Run git fetch and git merge origin/{branch}, then push without --force.",
  ssh: "Office rule: this session doesn't reach GitHub over SSH, nor over https where a git setting turns it into SSH. The office fetched origin already: work with what is here.",
  failed: "Office rule: the office couldn't check this push ({error}), so git refuses it. Try it again.",
};

/** A refusal's text, as the guard script writes it. */
export function guardMessage(reason: GuardReason, values: { branch?: string; ref?: string; error?: string } = {}): string {
  return GUARD_MESSAGES[reason].replace(/\{(branch|ref|error)\}/g, (_placeholder, name: 'branch' | 'ref' | 'error') => values[name] ?? '');
}

/**
 * The program git runs: `<mode> <kind> <default branch, or - when unknown>`. As the pre-push hook git adds the remote's
 * name and URL (the real one, after any insteadOf), and writes a line per ref; as the SSH command (sessions without GitHub) it only refuses. Plain
 * CommonJS, since a Box runs it with its own node. Any failure refuses the push.
 */
export const GIT_GUARD_SOURCE = String.raw`// cubefarm: the office's git guard. Refuses pushes an agent may not make (server/gitGuard.ts)
const { spawnSync } = require('node:child_process');
const messages = ${JSON.stringify(GUARD_MESSAGES)};
const [mode, kind, defaultBranch, remote, url] = process.argv.slice(2);
const message = (reason, values) => messages[reason].replace(/\{(branch|ref|error)\}/g, (_placeholder, name) => (values && values[name]) || '');
const refuse = (lines) => {
  process.exitCode = 1;
  process.stderr.write([...new Set(lines)].slice(0, 5).join('\n') + '\n');
};
const git = (args) => spawnSync('git', args, { encoding: 'utf8', windowsHide: true });
const zero = (sha) => /^0+$/.test(sha);

/** A folder on this computer, told from host:path the way git does. A network share is on another one. */
function isLocal(address) {
  const folder = address.replace(/^file:\/\/(localhost(?=\/))?/i, '');
  if (process.platform === 'win32') {
    if (/^[\\\/]{2}/.test(folder)) return false;
    if (/^[a-z]:/i.test(folder)) return true;
  }
  return folder === address ? !/^[^\/]*:/.test(address) : folder.startsWith('/');
}

/** Why a builder may not push this ref, or null. */
function refusal(localSha, remoteRef, remoteSha, protectedBranches) {
  // Tags, and what git push --mirror sends besides branches: git doesn't list the branches a mirror deletes.
  if (!remoteRef.startsWith('refs/heads/')) return message('not-a-branch', { ref: remoteRef });
  const branch = remoteRef.slice('refs/heads/'.length);
  if (protectedBranches.has(branch)) return message('default-branch', { branch });
  if (zero(localSha)) return message('delete', { ref: remoteRef });
  // Not an ancestor, or a commit this clone doesn't have: the push would drop it.
  if (!zero(remoteSha) && git(['merge-base', '--is-ancestor', remoteSha, localSha]).status !== 0) return message('force', { branch });
  return null;
}

function check(input) {
  if (url && isLocal(url)) return;
  // From the end: the source can be written with spaces (HEAD@{5 minutes ago}), the last three fields can't.
  const refs = input.split(/\r?\n/).filter((line) => line.trim()).map((line) => line.trim().split(' ').slice(-3));
  if (kind !== 'builder') return refs.length ? refuse([message('no-github')]) : undefined;
  const protectedBranches = new Set(defaultBranch && defaultBranch !== '-' ? [defaultBranch] : ['main', 'master']);
  // What the clone itself knows as the remote's default; a push to a plain URL has no such ref.
  const tracked = 'refs/remotes/' + remote + '/';
  const head = git(['symbolic-ref', '-q', tracked + 'HEAD']);
  if (head.status === 0 && head.stdout.startsWith(tracked)) protectedBranches.add(head.stdout.trim().slice(tracked.length));
  const refused = refs.map(([localSha, remoteRef, remoteSha]) => {
    if (!/^[0-9a-f]{40,}$/.test(localSha) || !/^[0-9a-f]{40,}$/.test(remoteSha)) throw new Error('unexpected line from git');
    return refusal(localSha, remoteRef, remoteSha, protectedBranches);
  });
  if (refused.some(Boolean)) refuse(refused.filter(Boolean));
}

const failed = (error) => refuse([message('failed', { error: String((error && error.message) || error) })]);
if (mode === 'ssh') refuse([message('ssh')]);
else if (mode !== 'pre-push') failed('unknown mode');
else {
  // Read as it comes: reading the whole of stdin at once can fail on a Windows pipe.
  const chunks = [];
  process.stdin.on('error', failed);
  process.stdin.on('data', (chunk) => chunks.push(chunk));
  process.stdin.on('end', () => {
    try {
      check(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      failed(error);
    }
  });
}
`;

/** A command line for the shell git runs hooks and SSH in (Git for Windows' own sh on Windows). */
export function guardCommand(node: string, script: string, args: string[]): string {
  return [node.replaceAll('\\', '/'), script.replaceAll('\\', '/'), ...args].map(sq).join(' ');
}

/**
 * Where gh looks in a session without GitHub: a host that doesn't exist, whose name explains the error. A command that
 * names github.com itself (a pull request's address does) gets a token that isn't one, or gh takes the system keyring's.
 */
const NO_GITHUB = 'no-github-in-this-session';
const NO_GITHUB_HOST = `${NO_GITHUB}.invalid`;

/** GitHub logins and login helpers a session can inherit from the office. `*` ends a prefix. */
const LOGIN_VARIABLES = [
  'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
  'SSH_AUTH_SOCK', 'SSH_ASKPASS', 'VSCODE_GIT_ASKPASS_*', 'VSCODE_GIT_IPC_HANDLE',
];

export interface GitGuardOptions {
  kind: RulesKind;
  /** '' when unknown: main and master are both refused. */
  defaultBranch: string;
  /** The node and the guard script (GIT_GUARD_SOURCE) as the session's machine names them. */
  node: string;
  script: string;
  /** An empty folder for gh's settings, in sessions without GitHub. null: leave gh's own (a Box has no login there). */
  ghConfigDir: string | null;
  /** The session's git settings that send a header to a part of github.com only (scopedHeaders). null: unknown. */
  headerKeys?: readonly string[] | null;
}

/**
 * A session's environment with the guard in it. Everyone gets the pre-push hook. A session that isn't a builder's also
 * loses GitHub: tokens, gh's login, git's credential helpers and headers, askpass and SSH.
 */
export function gitGuardEnv(base: Readonly<Record<string, string | undefined>>, options: GitGuardOptions): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) if (value !== undefined) env[name] = value;
  // Windows takes a variable's name in any case, so an inherited `gh_token` is GH_TOKEN too.
  const remove = (pattern: string) => {
    const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : null;
    for (const name of Object.keys(env)) {
      const upper = name.toUpperCase();
      if (prefix === null ? upper === pattern : upper.startsWith(prefix)) delete env[name];
    }
  };
  const set = (name: string, value: string) => {
    remove(name);
    env[name] = value;
  };

  const countName = Object.keys(env).find((name) => name.toUpperCase() === 'GIT_CONFIG_COUNT');
  const inherited = countName !== undefined && /^\d+$/.test(env[countName]) ? Number(env[countName]) : 0;
  const pairs: [key: string, value: string][] = [
    ['hook.cubefarm-guard.command', guardCommand(options.node, options.script, ['pre-push', options.kind, options.defaultBranch || '-'])],
    ['hook.cubefarm-guard.event', 'pre-push'],
    // Read after a repository's own config, so that can't switch them off.
    ['hook.cubefarm-guard.enabled', 'true'],
    ['hook.pre-push.enabled', 'true'],
    // The manager's own setting would add tags to a plain git push, which the hook then refuses as a whole.
    ['push.followTags', 'false'],
  ];

  if (options.kind !== 'builder') {
    for (const name of LOGIN_VARIABLES) remove(name);
    set('GIT_ASKPASS', ''); // empty also passes over core.askPass and SSH_ASKPASS
    set('GIT_TERMINAL_PROMPT', '0');
    set('GCM_INTERACTIVE', 'never');
    set('GIT_SSH_COMMAND', guardCommand(options.node, options.script, ['ssh', options.kind, '-']));
    set('GIT_SSH_VARIANT', 'simple'); // git tries the command with -G first otherwise
    set('GH_PROMPT_DISABLED', '1');
    set('GH_TOKEN', NO_GITHUB);
    set('GH_HOST', NO_GITHUB_HOST);
    set('GH_REPO', `${NO_GITHUB_HOST}/no/repository`); // without it gh advises to unset GH_HOST
    if (options.ghConfigDir !== null) set('GH_CONFIG_DIR', options.ghConfigDir);
    pairs.push(
      ['credential.helper', ''], // empties the list of helpers, a repository's own too
      // A login in a header, in an address (insteadOf) or in .netrc: drop the headers, then send no Authorization at all.
      ...['http.https://github.com/.extraHeader', ...(options.headerKeys ?? [])].flatMap((key): [string, string][] => [[key, ''], [key, 'Authorization:']]),
      // A key in the SSH agent can't sign now, and QA's throwaway merges need no signature.
      ['commit.gpgSign', 'false'],
      ['tag.gpgSign', 'false'],
    );
    if (options.headerKeys === null) {
      // One of those headers may be a login, and an address has too many spellings to block github.com alone.
      remove('GIT_ALLOW_PROTOCOL'); // would win over the settings
      pairs.push(['protocol.https.allow', 'never'], ['protocol.http.allow', 'never']);
    }
  }

  set('GIT_CONFIG_COUNT', String(inherited + pairs.length));
  pairs.forEach(([key, value], index) => {
    set(`GIT_CONFIG_KEY_${inherited + index}`, key);
    set(`GIT_CONFIG_VALUE_${inherited + index}`, value);
  });
  return env;
}

// ---------- on this computer ----------

/** The first git that takes hooks from its config. */
export const GIT_HOOKS_FLOOR = '2.54.0';

const GIT_GUARD_FILE = path.join(HOME_DIR, 'bin', 'git-guard.cjs');
const GH_NONE_DIR = path.join(HOME_DIR, 'gh-none');

export interface GitGuardStatus {
  /** What `git --version` said; null when git didn't answer. */
  version: string | null;
  /** This git runs hooks from its config. */
  configHooks: boolean;
  /** The guard script is in place. Without it git can't run the hook, so it refuses every push. */
  written: boolean;
}

export function writeGuardScript(script: string) {
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, GIT_GUARD_SOURCE);
}

/** gh's settings folder for sessions without GitHub, without what a session may have left there. */
export function emptyFolder(folder: string) {
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  fs.mkdirSync(folder, { recursive: true });
}

export function gitStatus(output: string | null): Pick<GitGuardStatus, 'version' | 'configHooks'> {
  return { version: output, configHooks: versionAtLeast(output, GIT_HOOKS_FLOOR) };
}

let prepared: GitGuardStatus | null = null;
let ghFolderEmptied = false;

function askGit(): string | null {
  const git = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  return git.status === 0 ? git.stdout.trim() : null;
}

function attempt(problem: string, step: () => void): boolean {
  try {
    step();
    return true;
  } catch (error) {
    console.error(problem, error);
    return false;
  }
}

/** Puts the guard's files in place and looks at git, once per office start: again while something failed or git is old. */
export function prepareGitGuard(): GitGuardStatus {
  if (prepared?.written && prepared.configHooks && ghFolderEmptied) return prepared;
  const first = prepared === null;
  ghFolderEmptied ||= attempt(`could not empty ${GH_NONE_DIR}, gh's folder for sessions without GitHub`, () => emptyFolder(GH_NONE_DIR));
  prepared = {
    ...(prepared?.configHooks ? prepared : gitStatus(askGit())),
    written: prepared?.written || attempt(`could not write the git guard to ${GIT_GUARD_FILE}: git will refuse agents' pushes`, () => writeGuardScript(GIT_GUARD_FILE)),
  };
  if (first && !prepared.configHooks) console.warn(`agents' pushes aren't checked by git: ${prepared.version ?? 'git'} takes no hooks from its config (needs ${GIT_HOOKS_FLOOR})`);
  debugLog('gitguard', 'prepared', { ...prepared });
  return prepared;
}

/** What to tell the manager in a builder's log; the other kinds have no login to push with. */
export function gitGuardProblem(status: GitGuardStatus, kind: RulesKind): string | null {
  if (kind !== 'builder') return null;
  if (status.version === null) return "⚠ git didn't answer, so the office can't tell whether it refuses this agent's pushes to the default branch.";
  if (!status.configHooks) return `⚠ ${status.version} can't run the office's pre-push guard (needs git ${GIT_HOOKS_FLOOR} or later): update git.`;
  if (!status.written) return "⚠ The office couldn't write its git guard, so git refuses this agent's pushes: see the office's console.";
  return null;
}

/**
 * What a session's environment was made for. A CLI that is already running keeps its environment, so one with another
 * mark, or none, is replaced and not picked up again. Count the number up when what sessions get here changes.
 */
const GUARD_VERSION = 1;
export const gitGuardMark = (rules: { kind: RulesKind; defaultBranch: string }): string => `${GUARD_VERSION} ${rules.kind} ${rules.defaultBranch}`;

/** Whether a CLI has this version of the guard, whatever its kind of session. */
export const hasGitGuard = (mark: string | undefined): boolean => !!mark?.startsWith(`${GUARD_VERSION} `);

/**
 * The settings in reach of cwd that send a header to one organisation or user on github.com. git takes only the closest
 * address's settings, so the guard's own for the whole host don't reach these. null: git couldn't say.
 */
function scopedHeaders(cwd: string, env: Record<string, string>): string[] | null {
  // -C, not the cwd option: Windows would first look for git.exe in that folder, a pull request's checkout.
  const asked = spawnSync('git', ['-C', cwd, 'config', '--null', '--name-only', '--get-regexp', String.raw`^http\..*\.extraheader$`], { env, encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  if (asked.status !== 0 && asked.status !== 1) { // 1: there are none
    console.error(`could not look for login headers in git's settings, so git can't use http or https in the session in ${cwd}: ${asked.error?.message ?? asked.stderr}`);
    return null;
  }
  return asked.stdout.split('\0').filter((key) => /github\.com/i.test(key));
}

/** gitGuardEnv for a session in a Box, where gh has no login but the token in its environment. */
export function boxGitGuardEnv(base: Readonly<Record<string, string>>, rules: { kind: RulesKind; defaultBranch: string }): Record<string, string> {
  return gitGuardEnv(base, { kind: rules.kind, defaultBranch: rules.defaultBranch, node: 'node', script: `${BOX_BIN}/git-guard.cjs`, ghConfigDir: null });
}

/** gitGuardEnv for a session on this computer that runs git in these folders. */
export function localGitGuardEnv(base: Readonly<Record<string, string | undefined>>, rules: { kind: RulesKind; defaultBranch: string }, folders: readonly string[]): Record<string, string> {
  const found = rules.kind === 'builder' ? [] : folders.map((folder) => scopedHeaders(folder, base as Record<string, string>));
  const headerKeys = found.includes(null) ? null : [...new Set(found.flatMap((keys) => keys ?? []))];
  return gitGuardEnv(base, { kind: rules.kind, defaultBranch: rules.defaultBranch, node: process.execPath, script: GIT_GUARD_FILE, ghConfigDir: GH_NONE_DIR, headerKeys });
}
