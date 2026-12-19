// The office rules (#17): a pure policy over an agent's tool calls. Each CLI's adapter (cliRules.ts, PR 11 on) turns
// its tool calls into ToolCall and the Verdict into its own reply; nothing here knows a CLI. Shell lines are read by
// shellCommands.ts. Kinds: builder, tester (QA), read-only and the CEO (D1).
// Pure: no fs, no env, no logging (process.platform only as a default argument).
import path from 'node:path';
import { z } from 'zod';
import type { AgentRole, AgentTask } from '../shared/types.ts';
import { type ShellCommand, splitCommands } from './shellCommands.ts';

export type RulesKind = 'builder' | 'tester' | 'read-only' | 'ceo';

/** What one session may do, with the context the rules need (D4). */
export interface OfficeRules {
  kind: RulesKind;
  /** The branch no push may reach; empty protects both main and master. */
  defaultBranch: string;
  /** The session's checkout: relative paths resolve against it, builders and testers write in it. */
  workDir: string;
  /** Other folders builders and testers may write in (the machine's temp folder). */
  writable: string[];
  /** Folders nobody writes in, even inside workDir or writable. */
  readOnlyDirs: string[];
  /** The one file the CEO may write (NOTES.md) until PR 14's save_notes tool replaces it (D2). */
  notesFile: string | null;
}

export type ToolCall =
  | { kind: 'shell'; shell: 'bash' | 'powershell'; command: string }
  | { kind: 'write'; path: string }
  | { kind: 'mcp'; server: string; tool: string }
  | { kind: 'other'; name: string };

export type RuleId = 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6' | 'tester' | 'read-only' | 'ceo' | 'write';

export type Verdict = { allow: true } | { allow: false; reason: string; rule: RuleId };

type Denial = Extract<Verdict, { allow: false }>;

// Frozen: every caller gets this same object back.
const ALLOW: Verdict = Object.freeze({ allow: true });

function denial(rule: RuleId, reason: string): Denial {
  return { allow: false, reason: `Office rule: ${reason}`, rule };
}

/** The rules kind of a session: 'read-only' never comes from a role, only from tests and later workflows (D32). */
export function rulesFor(role: AgentRole, task?: AgentTask | null): RulesKind {
  if (role === 'ceo') return 'ceo';
  return task === 'qa' ? 'tester' : 'builder';
}

/** A session's rules: builders and testers may also write in the machine's temp folder; only the CEO keeps notesFile. */
export function sessionRules(options: {
  role: AgentRole;
  task?: AgentTask | null;
  defaultBranch: string;
  workDir: string;
  temp: string | null;
  readOnlyDirs: string[];
  notesFile?: string | null;
}): OfficeRules {
  const kind = rulesFor(options.role, options.task);
  const writes = kind === 'builder' || kind === 'tester';
  return {
    kind,
    defaultBranch: options.defaultBranch,
    workDir: options.workDir,
    writable: writes && options.temp ? [options.temp] : [],
    readOnlyDirs: [...options.readOnlyDirs],
    notesFile: kind === 'ceo' ? options.notesFile ?? null : null,
  };
}

/** OfficeRules as saved with a kept CLI (CliMeta), checked when the office restores it. */
export const officeRulesSchema = z.object({
  kind: z.enum(['builder', 'tester', 'read-only', 'ceo']),
  defaultBranch: z.string(),
  workDir: z.string(),
  writable: z.array(z.string()),
  readOnlyDirs: z.array(z.string()),
  notesFile: z.string().nullable(),
}) satisfies z.ZodType<OfficeRules>;

/** The line a denial shows in the agent's terminal, shaped like cliRunner.ts's error lines. */
export function denialLine(reason: string): string {
  return `  ⎿ ⛔ ${reason}`;
}

/** Variables git and gh find their global config through, common words that only count where something sets them. */
const HOME_VARIABLES = 'HOME|XDG_CONFIG_HOME|APPDATA|HOMEDRIVE|HOMEPATH|USERPROFILE';

/**
 * Words that make an unreadable shell line worth refusing (match it with the `i` flag). Shared with the Codex hook
 * script (PR 15) and the OpenCode plugin (PR 18), which embed this source. HOME_VARIABLES count only as set or
 * removed: an assignment starting a command (`HOME=x git`, `export HOME=x`, `eval "HOME=x ..."`, `sh -c 'HOME=x ...'`,
 * cmd's `set HOME=x`, `${HOME=x}`),
 * PowerShell's `$env:HOME = x` and `Env:HOME` items, `unset`, `env -u`, `for`/`select`, `read` and `printf -v`.
 */
export const GUARDED_COMMAND_SOURCE = String.raw`\b(?:push|merge|review|release|workflow|commit|credential|hooksPath|GH_TOKEN|GITHUB_TOKEN|GH_CONFIG_DIR|GIT_ASKPASS|graphql|mirror|(?:ssh|gpg|deploy)-key|SetEnvironmentVariable)\b|GIT_CONFIG|\bgh(?:\.exe)?\s+(?:api|auth|alias)\b`
  + String.raw`|(?:^|[;&|({\n]|\b(?:export|declare|typeset|local|readonly|env|sudo|set|do|then|else|eval|iex)\s|\s[-/]c\s)\s*["']?(?:[-/]\w+\s+|\w+=\S*\s+)*["']?(?:${HOME_VARIABLES})\+?=`
  + String.raw`|\$\{?env:(?:${HOME_VARIABLES})\}?\s*\+?=|(?<![\w$:{])env:\\?(?:${HOME_VARIABLES})\b`
  + String.raw`|\b(?:unset|for|select)\s+(?:[\w-]+\s+)*?(?:${HOME_VARIABLES})\b|\benv\s+(?:\S+\s+)*?(?:-u\s*|--unset[=\s])(?:${HOME_VARIABLES})\b`
  + String.raw`|\b(?:read|readarray|mapfile)\s+(?:\S+\s+)*?(?:${HOME_VARIABLES})\b|\bprintf\s+(?:\S+\s+)*?-v\s*(?:${HOME_VARIABLES})\b`;

const GUARDED_COMMAND = new RegExp(GUARDED_COMMAND_SOURCE, 'i');

/** The read-only kind's commands (D3), as leading words; flag exclusions are checked in checkToolCalls. */
export const READ_ONLY_COMMANDS: readonly string[] = [
  'git status', 'git diff', 'git log', 'git show', 'git blame', 'git grep', 'git ls-files', 'git ls-tree',
  'git rev-parse', 'git rev-list', 'git describe', 'git cat-file', 'git shortlog', 'git merge-base',
  'git branch', 'git tag', 'git remote', 'git config',
  'gh pr view', 'gh pr diff', 'gh pr checks', 'gh pr list', 'gh pr status', 'gh issue view', 'gh issue list',
  'gh issue status', 'gh run view', 'gh run list', 'gh repo view', 'gh api',
  'rg', 'grep', 'ls', 'dir', 'cat', 'head', 'tail', 'wc', 'pwd', 'tree', 'echo', 'printf', 'which', 'where', 'type',
  'Get-Content', 'Get-ChildItem', 'Select-String', 'Get-Item', 'Test-Path', 'Resolve-Path', 'Get-Location',
];

/** Whether the calls may run: the first denial wins. */
export function checkToolCalls(rules: OfficeRules, calls: ToolCall[], platform: NodeJS.Platform = process.platform): Verdict {
  for (const call of calls) {
    const verdict = checkCall(rules, call, platform);
    if (!verdict.allow) return verdict;
  }
  return ALLOW;
}

function checkCall(rules: OfficeRules, call: ToolCall, platform: NodeJS.Platform): Verdict {
  switch (call.kind) {
    case 'shell':
      return checkShell(rules, call.command, call.shell);
    case 'write':
      return checkWrite(rules, call.path, platform);
    case 'mcp':
      return checkMcp(rules, call.server, call.tool);
    case 'other':
      return ALLOW;
  }
}

function kindRule(kind: RulesKind): RuleId {
  if (kind === 'tester') return 'tester';
  if (kind === 'read-only') return 'read-only';
  if (kind === 'ceo') return 'ceo';
  return 'write';
}

// ---------- paths ----------

function pathApi(platform: NodeJS.Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** `\\?\` long-path prefix; `\\?\UNC\` keeps the UNC shape. */
const LONG_PATH_PREFIX = /^[\\/]{2}\?[\\/](UNC[\\/])?/i;

/** A home (`~`) or network (UNC) path: never inside a session's folders. */
function outsideShape(target: string, platform: NodeJS.Platform): boolean {
  if (target.startsWith('~')) return true;
  if (platform !== 'win32') return false;
  const match = LONG_PATH_PREFIX.exec(target);
  if (match) return Boolean(match[1]);
  return /^[\\/]{2}/.test(target);
}

/**
 * A path in the platform's own form: on win32 the `\\?\` prefix is stripped and Git Bash's `/c/work` becomes
 * `C:\work`. Case is kept; isInside compares win32 paths case-insensitively.
 */
export function normalizePath(target: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return path.posix.normalize(target);
  const literal = LONG_PATH_PREFIX.test(target);
  const unprefixed = target.replace(LONG_PATH_PREFIX, (_prefix: string, unc: string | undefined) => (unc ? '\\\\' : ''));
  const mapped = unprefixed.replace(/^\/([a-zA-Z])(?=\/|$)/, (_drive: string, letter: string) => `${letter.toUpperCase()}:\\`);
  // Win32 drops trailing dots and spaces from each name (`hooks.\pre-push` is hooks\pre-push); a \\?\ path keeps them.
  const trimmed = literal ? mapped : mapped
    .split(/[\\/]/)
    .map((part) => (part === '.' || part === '..' ? part : part.replace(/[. ]+$/, '')))
    .join('\\');
  return path.win32.normalize(trimmed);
}

/** The absolute path a target names, relative ones resolved against base; null for home and UNC paths. */
function resolveTarget(target: string, base: string, platform: NodeJS.Platform): string | null {
  if (outsideShape(target, platform) || outsideShape(base, platform)) return null;
  const resolved = pathApi(platform).resolve(normalizePath(base, platform), normalizePath(target, platform));
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Whether target is root or under it (a relative target resolves against root). Home and UNC paths are outside. */
export function isInside(target: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  return contains(resolveTarget(root, root, platform), resolveTarget(target, root, platform), platform);
}

/** isInside for paths resolveTarget already made, so a literal `\\?\` name (`cache.`) isn't trimmed a second time. */
function contains(base: string | null, full: string | null, platform: NodeJS.Platform): boolean {
  if (base === null || full === null) return false;
  const api = pathApi(platform);
  const relative = api.relative(base, full);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${api.sep}`) && !api.isAbsolute(relative));
}

function checkWrite(rules: OfficeRules, target: string, platform: NodeJS.Platform): Verdict {
  if (rules.kind === 'read-only') {
    return denial('read-only', `read-only sessions change no files (${target}). Describe the change in your reply instead.`);
  }
  const resolved = resolveTarget(target, rules.workDir, platform);
  if (rules.kind === 'ceo') {
    const notes = rules.notesFile === null ? null : resolveTarget(rules.notesFile, rules.workDir, platform);
    if (resolved !== null && resolved === notes) return ALLOW;
    const only = rules.notesFile === null ? '' : ` except ${rules.notesFile}`;
    return denial('ceo', `the CEO writes no files${only} (${target}). Use the office tools instead.`);
  }
  if (resolved === null) {
    return denial('write', `${target} is a home or network path. Write inside your checkout (${rules.workDir}) instead.`);
  }
  const under = (root: string): boolean => contains(resolveTarget(root, root, platform), resolved, platform);
  const locked = rules.readOnlyDirs.find(under);
  if (locked !== undefined) {
    return denial('write', `${target} is in a read-only folder (${locked}). Change files in your checkout (${rules.workDir}) instead.`);
  }
  if ([rules.workDir, ...rules.writable].some(under)) return ALLOW;
  return denial('write', `${target} is outside your checkout. Write inside ${rules.workDir} or the machine's temp folder instead.`);
}

// ---------- MCP ----------

const MCP_MERGE_OR_REVIEW = /merge_pull_request|pull_request_review/;
const MCP_CONTENT_WRITES = new Set(['push_files', 'create_or_update_file', 'delete_file']);
const MCP_WRITE_PREFIXES = ['create_', 'update_', 'delete_', 'merge_', 'push_', 'add_', 'submit_', 'request_', 'fork_'];

function checkMcp(rules: OfficeRules, server: string, tool: string): Verdict {
  if (server === 'office') return ALLOW;
  const name = tool.toLowerCase();
  if (MCP_MERGE_OR_REVIEW.test(name) || MCP_CONTENT_WRITES.has(name)) {
    const instead = rules.kind === 'builder' ? 'Push your branch with git and leave merging and reviews to the office.' : insteadFor(rules.kind);
    return denial('R5', `agents don't merge, review or write files through ${server}'s ${tool}. ${instead}`);
  }
  if (rules.kind !== 'builder' && MCP_WRITE_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return denial(kindRule(rules.kind), `${kindName(rules.kind)} change nothing through ${server}'s ${tool}. ${insteadFor(rules.kind)}`);
  }
  return ALLOW;
}

function kindName(kind: RulesKind): string {
  if (kind === 'tester') return 'testers';
  if (kind === 'ceo') return 'the CEO can';
  return 'read-only sessions';
}

function insteadFor(kind: RulesKind): string {
  if (kind === 'tester') return 'Put what you found in your QA verdict instead.';
  if (kind === 'ceo') return 'Use the office tools (mcp__office__*) instead.';
  return 'Describe the change in your reply instead.';
}

// ---------- shell ----------

function checkShell(rules: OfficeRules, line: string, shell: 'bash' | 'powershell'): Verdict {
  if (rules.kind === 'ceo') {
    return denial('ceo', 'the CEO has no shell. Use the office tools (mcp__office__*) instead.');
  }
  const commands = splitCommands(line, shell);
  if (commands === null) return unreadableLine(rules.kind, line);
  for (const command of commands) {
    const verdict = checkCommand(rules, command);
    if (!verdict.allow) return verdict;
  }
  return ALLOW;
}

/** A line splitCommands can't read: read-only refuses it, builders and testers only when it looks guarded. */
function unreadableLine(kind: RulesKind, line: string): Verdict {
  if (kind === 'read-only') {
    return denial('read-only', "this command line can't be read safely. Run one plain read-only command at a time instead.");
  }
  const match = GUARDED_COMMAND.exec(line);
  if (!match) return ALLOW;
  return denial(kind === 'tester' ? 'tester' : 'R3', `this command line can't be read safely and it mentions "${match[0]}". Run that step as a plain command, without eval, nested substitutions or a computed command name, instead.`);
}

function checkCommand(rules: OfficeRules, command: ShellCommand): Verdict {
  const git = parseGit(command);
  const gh = parseGh(command);
  if (git?.subcommandDynamic) {
    // Like computedGh: nothing else here can tell a computed subcommand from a push to the default branch.
    return denial('R1', `computed git subcommands are refused (git ${git.subcommand || 'with xargs input'}). Write the git command out instead.`);
  }
  const universal = pushDestination(rules, git)
    ?? pushForce(git)
    ?? bypass(command, git, gh)
    ?? pushTags(git)
    ?? mergeOrReview(gh)
    ?? releaseOrSettings(gh);
  if (universal) return universal;
  if (rules.kind === 'tester') return testerRules(git, gh) ?? ALLOW;
  if (rules.kind === 'read-only') return readOnlyRules(command, git, gh) ?? ALLOW;
  return ALLOW;
}

// ---------- options ----------

interface Option {
  /** `--name` or `-x`. */
  name: string;
  value: string | null;
  dynamic: boolean;
}

/**
 * The options in one word starting with '-': a long `--name[=value]` or a short cluster (`-fu` is -f and -u).
 * valued: options taking a value, attached or the next word. attachedOnly: short options whose optional value is only
 * ever attached (`git commit -S -n` is -S and -n). next: the index after the words used.
 */
function readOption(
  words: string[],
  dynamic: boolean[],
  index: number,
  valued: ReadonlySet<string>,
  attachedOnly: ReadonlySet<string> = new Set(),
): { options: Option[]; next: number } {
  const word = words[index];
  if (word.startsWith('--')) {
    const equals = word.indexOf('=');
    const name = equals < 0 ? word : word.slice(0, equals);
    if (equals >= 0) return { options: [{ name, value: word.slice(equals + 1), dynamic: dynamic[index] }], next: index + 1 };
    if (!valued.has(name)) return { options: [{ name, value: null, dynamic: false }], next: index + 1 };
    return { options: [{ name, value: words[index + 1] ?? null, dynamic: dynamic[index + 1] ?? false }], next: index + 2 };
  }
  const options: Option[] = [];
  for (let letterIndex = 1; letterIndex < word.length; letterIndex += 1) {
    const name = `-${word[letterIndex]}`;
    if (attachedOnly.has(name)) {
      return { options: [...options, { name, value: word.slice(letterIndex + 1) || null, dynamic: dynamic[index] }], next: index + 1 };
    }
    if (!valued.has(name)) {
      options.push({ name, value: null, dynamic: false });
      continue;
    }
    const attached = word.slice(letterIndex + 1);
    if (attached) return { options: [...options, { name, value: attached, dynamic: dynamic[index] }], next: index + 1 };
    return { options: [...options, { name, value: words[index + 1] ?? null, dynamic: dynamic[index + 1] ?? false }], next: index + 2 };
  }
  return { options, next: index + 1 };
}

interface Positional {
  text: string;
  dynamic: boolean;
}

/** A command's options and positional words, `--` ending the options. */
function readArguments(
  words: string[],
  dynamic: boolean[],
  valued: ReadonlySet<string>,
  attachedOnly: ReadonlySet<string> = new Set(),
): { options: Option[]; positionals: Positional[] } {
  const options: Option[] = [];
  const positionals: Positional[] = [];
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    if (word === '--') {
      for (let rest = index + 1; rest < words.length; rest += 1) positionals.push({ text: words[rest], dynamic: dynamic[rest] });
      break;
    }
    if (!word.startsWith('-') || word === '-') {
      positionals.push({ text: word, dynamic: dynamic[index] });
      index += 1;
      continue;
    }
    const read = readOption(words, dynamic, index, valued, attachedOnly);
    options.push(...read.options);
    index = read.next;
  }
  return { options, positionals };
}

// ---------- git ----------

interface GitCall {
  /** null: no subcommand (`git --version`). */
  subcommand: string | null;
  subcommandDynamic: boolean;
  /** The words after the subcommand. */
  args: string[];
  dynamic: boolean[];
  /** The global options given (`-C`, `-c`, `--exec-path`, ...). */
  globals: string[];
  /** Keys set with -c or --config-env, lowercased; null for a computed one. */
  configKeys: (string | null)[];
}

const GIT_VALUE_GLOBALS = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source', '--list-cmds',
]);

function parseGit(command: ShellCommand): GitCall | null {
  const { argv, dynamic } = command;
  if (argv[0] !== 'git') return null;
  const globals: string[] = [];
  const configKeys: (string | null)[] = [];
  let index = 1;
  while (index < argv.length && argv[index].startsWith('-')) {
    const word = argv[index];
    const equals = word.startsWith('--') ? word.indexOf('=') : -1;
    const name = equals > 0 ? word.slice(0, equals) : word;
    let value: string | null = null;
    let valueDynamic = false;
    if (equals > 0) {
      value = word.slice(equals + 1);
      valueDynamic = dynamic[index];
      index += 1;
    } else if (GIT_VALUE_GLOBALS.has(name)) {
      value = argv[index + 1] ?? '';
      valueDynamic = dynamic[index + 1] ?? false;
      index += 2;
    } else {
      index += 1;
    }
    globals.push(name);
    if (name === '-c' || name === '--config-env') {
      configKeys.push(valueDynamic ? null : (value ?? '').split('=')[0].toLowerCase());
    }
  }
  return {
    subcommand: argv[index] ?? null,
    subcommandDynamic: dynamic[index] ?? false,
    args: argv.slice(index + 1),
    dynamic: dynamic.slice(index + 1),
    globals,
    configKeys,
  };
}

interface PushCall {
  options: string[];
  /** Refspecs after the repository; a computed one is left out (it counts as HEAD, PR 12's git guard covers it). */
  refspecs: string[];
  /** Every refspec as written, computed ones included: a literal + or : still forces or deletes (`+$branch`). */
  written: string[];
}

const PUSH_VALUED = new Set(['--repo', '--receive-pack', '--exec', '-o', '--push-option', '--recurse-submodules']);

/** Long push options R2 and R4 refuse. git takes any unambiguous prefix of a long option (`--del`, `--tag`), so a prefix counts. */
const PUSH_GUARDED_LONG = [
  '--force', '--force-with-lease', '--force-if-includes', '--delete', '--mirror', '--all', '--branches', '--prune', '--tags',
  '--follow-tags',
];

/** A push option's full name when it is one of PUSH_GUARDED_LONG or a prefix of one. */
function pushOptionName(name: string): string {
  if (!name.startsWith('--') || name.length <= 2) return name;
  return PUSH_GUARDED_LONG.find((full) => full === name) ?? PUSH_GUARDED_LONG.find((full) => full.startsWith(name)) ?? name;
}

function parsePush(git: GitCall | null): PushCall | null {
  if (git?.subcommand !== 'push' || git.subcommandDynamic) return null;
  const { options, positionals } = readArguments(git.args, git.dynamic, PUSH_VALUED);
  return {
    options: options.map((option) => pushOptionName(option.name)),
    refspecs: positionals.slice(1).filter((refspec) => !refspec.dynamic).map((refspec) => refspec.text),
    written: positionals.slice(1).map((refspec) => refspec.text),
  };
}

/**
 * The ref a refspec writes: `+topic:main`, `HEAD:refs/heads/main`, `HEAD:heads/main` (git's refs/%s rule) and `main`
 * all write main; null for HEAD. A pattern (`*:*`, `refs/heads/ma*`) stays as written: reachesBranch reads its prefix.
 */
function pushTarget(refspec: string): string | null {
  const unforced = refspec.startsWith('+') ? refspec.slice(1) : refspec;
  const colon = unforced.indexOf(':');
  const target = colon < 0 ? unforced : unforced.slice(colon + 1);
  if (target === 'HEAD' || target === '') return null;
  return target.includes('*') ? target : target.replace(/^(refs\/)?heads\//, '');
}

function protectedBranches(rules: OfficeRules): string[] {
  return rules.defaultBranch ? [rules.defaultBranch] : ['main', 'master'];
}

/** Whether a push target is a protected branch, or a pattern (`refs/heads/*`, `*`) that matches one. */
function reachesBranch(target: string, branches: string[]): boolean {
  const parts = target.split('*');
  if (parts.length === 1) return branches.includes(target);
  // git allows one * in a refspec; reading more is not worth a matcher that could backtrack.
  if (parts.length > 2) return true;
  const [prefix, suffix] = parts;
  // A pattern starting refs/ names full refs (refs/heads/heads/ma* isn't main); a shorter one may be any spelling.
  const spellings = (branch: string): string[] => (target.startsWith('refs/') ? [`refs/heads/${branch}`] : [branch, `heads/${branch}`, `refs/heads/${branch}`]);
  return branches.some((branch) => spellings(branch).some((ref) => (
    ref.length >= prefix.length + suffix.length && ref.startsWith(prefix) && ref.endsWith(suffix)
  )));
}

function pushDestination(rules: OfficeRules, git: GitCall | null): Denial | null {
  const push = parsePush(git);
  if (!push) return null;
  const branches = protectedBranches(rules);
  const target = push.refspecs.map(pushTarget).find((name) => name !== null && reachesBranch(name, branches));
  if (target === undefined || target === null) return null;
  const what = branches.includes(target) ? `${target}, the default branch` : `${target}, which matches the default branch`;
  return denial('R1', `agents don't push to ${what}. Push your own branch (git push -u origin HEAD) and let the pull request merge instead.`);
}

const FORCE_OR_DELETE = new Set([
  '-f', '--force', '--force-with-lease', '--force-if-includes', '-d', '--delete', '--mirror', '--all', '--branches', '--prune',
]);

function pushForce(git: GitCall | null): Denial | null {
  const push = parsePush(git);
  if (!push) return null;
  const option = push.options.find((name) => FORCE_OR_DELETE.has(name));
  const refspec = push.written.find((spec) => spec.startsWith('+') || spec.startsWith(':'));
  const used = option ?? refspec;
  if (used === undefined) return null;
  return denial('R2', `no force pushes, deletions or pushes of every branch (${used}). Push your branch with a plain git push; if it is rejected, pull and merge first.`);
}

function pushTags(git: GitCall | null): Denial | null {
  const push = parsePush(git);
  if (!push) return null;
  const option = push.options.find((name) => name === '--tags' || name === '--follow-tags');
  const refspec = push.written.find((spec) => spec === 'tag' || spec.replace(/^\+/, '').split(':').some((ref) => ref.startsWith('refs/tags/')));
  const used = option ?? refspec;
  if (used === undefined) return null;
  return denial('R4', `agents don't push tags (${used}). Push your branch only; the manager tags releases.`);
}

// ---------- gh ----------

interface GhCall {
  group: string | null;
  action: string | null;
  /** The group or action is computed (`gh "$GROUP" merge`, `gh pr "$ACTION"`). */
  groupDynamic: boolean;
  actionDynamic: boolean;
  /** The word after the action (gh repo deploy-key add), null when there is none. */
  subAction: Positional | null;
  /** Every word but the group (`gh api`'s options and endpoint, wherever they stand). */
  rest: string[];
  restDynamic: boolean[];
}

/** Flags gh knows take no value while it looks for the subcommand (-h isn't one below the top). */
const GH_BOOLEAN_FLAGS = new Set(['--help', '--version']);

/** A table's own entry for key: `gh constructor` must not find Object's constructor. */
function own<Value>(table: Record<string, Value>, key: string | null): Value | undefined {
  return key !== null && Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * gh's subcommand words as cobra finds them: a `--name` or `-x` without `=` takes the next word as its value, even one it
 * doesn't know (`gh --clobber pm alias set` is gh alias set, `gh pr --squash 5 merge` is gh pr merge); other dash words
 * and empty words are skipped, and `--` ends the search. A computed dash word makes what follows computed.
 */
function parseGh(command: ShellCommand): GhCall | null {
  const { argv, dynamic } = command;
  if (argv[0] !== 'gh') return null;
  const words = argv.slice(1);
  const wordsDynamic = dynamic.slice(1);
  const found: Positional[] = [];
  let groupIndex: number | undefined;
  let computedFlag = false;
  let index = 0;
  while (index < words.length && found.length < 3) {
    const word = words[index];
    if (word === '--') break;
    // A computed word (xargs' input is one, with no text) may be any subcommand.
    if (wordsDynamic[index] ? !word.startsWith('-') : word !== '' && !word.startsWith('-')) {
      if (found.length === 0) groupIndex = index;
      found.push({ text: word, dynamic: wordsDynamic[index] || computedFlag });
      index += 1;
      continue;
    }
    if (wordsDynamic[index]) computedFlag = true;
    const takesValue = !word.includes('=') && !GH_BOOLEAN_FLAGS.has(word) && (word.startsWith('--') ? word.length > 2 : word.length === 2);
    index += takesValue ? 2 : 1;
  }
  const [group, action, subAction] = found;
  return {
    group: group?.text ?? null,
    action: action?.text ?? null,
    groupDynamic: group?.dynamic ?? computedFlag,
    actionDynamic: action?.dynamic ?? (group !== undefined && computedFlag),
    subAction: subAction ?? null,
    rest: words.filter((_word, wordIndex) => wordIndex !== groupIndex),
    restDynamic: wordsDynamic.filter((_dynamic, wordIndex) => wordIndex !== groupIndex),
  };
}

interface ApiCall {
  endpoint: string;
  endpointDynamic: boolean;
  /** The path the rules match: apiPath(endpoint), null when it doesn't decode. */
  path: string | null;
  graphql: boolean;
  /** Upper case; null when computed. */
  method: string | null;
  /** -f/-F/--field/--raw-field values. */
  fields: Option[];
  /** The body or a field comes from a file (--input, -F name=@file). */
  fromFile: boolean;
}

const API_VALUED = new Set([
  '-X', '--method', '-H', '--header', '-f', '--raw-field', '-F', '--field', '--input', '-q', '--jq', '-t', '--template',
  '--hostname', '-p', '--preview', '--cache',
]);
const API_FIELDS = new Set(['-f', '--raw-field', '-F', '--field']);
/**
 * Placeholders gh api fills, in the endpoint and in -F values, from the current repository and branch, which the agent
 * can set (git checkout -b, GH_REPO, a remote): `GH_REPO='o/r#'` makes `repos/{owner}/{repo}/x` the repository itself.
 */
const API_PLACEHOLDER = /:(?:owner|repo|branch)\b|\{(?:owner|repo|branch)\}/;

function parseApi(gh: GhCall | null): ApiCall | null {
  if (gh?.group !== 'api') return null;
  const { options, positionals } = readArguments(gh.rest, gh.restDynamic, API_VALUED);
  const endpoint = (positionals[0]?.text ?? '').replace(/^https:\/\/api\.github\.com\//i, '').replace(/^\//, '');
  const fields = options
    .filter((option) => API_FIELDS.has(option.name))
    .map((field) => (field.name === '-F' || field.name === '--field') && API_PLACEHOLDER.test(field.value ?? '') ? { ...field, dynamic: true } : field);
  const input = options.some((option) => option.name === '--input');
  const methodOption = options.findLast((option) => option.name === '-X' || option.name === '--method');
  let method: string | null = fields.length > 0 || input ? 'POST' : 'GET';
  if (methodOption) method = methodOption.dynamic || methodOption.value === null ? null : methodOption.value.toUpperCase();
  const fileField = fields.some((field) => (field.name === '-F' || field.name === '--field') && /^[^=]*=@/.test(field.value ?? ''));
  const path = apiPath(endpoint);
  return {
    endpoint,
    endpointDynamic: (positionals[0]?.dynamic ?? false) || API_PLACEHOLDER.test(endpoint),
    path,
    graphql: path !== null && /(^|\/)graphql$/i.test(path),
    method,
    fields,
    fromFile: input || fileField,
  };
}

/**
 * The path GitHub routes an endpoint to: without scheme, host (a URL is read as a URL parser reads it, so
 * `https://a%3Fb@host/...` has user a%3Fb), GHES's api/v3, query or fragment; split into segments before each is
 * percent-decoded (a label `area%2Freleases` stays one segment, kept as `area%2Freleases`), with `.`, `..` and empty
 * segments resolved, so `graphql?x=1`, `/graphql/`, `%67raphql` and `pulls/7/./merge` match. Null when it doesn't parse.
 */
function apiPath(endpoint: string): string | null {
  let path = endpoint;
  if (endpoint.includes('://')) {
    // gh sends an endpoint with :// as the URL itself.
    try {
      path = new URL(endpoint).pathname;
    } catch {
      return null;
    }
  }
  const segments: string[] = [];
  for (const encoded of path.split(/[?#]/)[0].split('/')) {
    let segment: string;
    try {
      segment = decodeURIComponent(encoded);
    } catch {
      return null;
    }
    if (segment === '..') segments.pop();
    else if (segment !== '' && segment !== '.') segments.push(segment.replace(/\//g, '%2F'));
  }
  if (segments[0]?.toLowerCase() === 'api' && segments[1]?.toLowerCase() === 'v3') segments.splice(0, 2);
  return segments.join('/');
}

const API_MERGE_OR_REVIEW = /(^|\/)(pulls\/[^/]+\/merge|merges|pulls\/[^/]+\/reviews|git\/refs|contents|statuses|pending_deployments)(\/|$)/i;
const API_RELEASE_OR_DISPATCH = /(^|\/)(dispatches|releases)(\/|$)/i;
/**
 * Settings `gh repo edit|delete|rename|archive|sync` and the settings page change: the repository itself (by name or
 * by id), who and what may access or push to it, its hooks, Actions permissions, runners and OIDC, its security
 * alerts; and every organization, team, account and admin setting.
 */
const API_SETTINGS = new RegExp(
  String.raw`^(?:(?:repos/[^/]+/[^/]+|repositories/[^/]+)(?:/(?:transfer|merge-upstream|rulesets|collaborators|invitations`
  + String.raw`|hooks|keys|environments|pages|autolinks|topics|interaction-limits|properties|vulnerability-alerts`
  + String.raw`|immutable-releases|lfs|check-suites/preferences`
  + String.raw`|automated-security-fixes|private-vulnerability-reporting|code-scanning|secret-scanning|dependabot/alerts`
  + String.raw`|actions/(?:permissions|runners|runner-groups|oidc)|actions/workflows/[^/]+/(?:enable|disable)`
  + String.raw`|branches/.+/(?:protection|rename))(?:/.*)?)?`
  + String.raw`|(?:orgs|organizations|user|admin|enterprises|teams)(?:/.*)?)$`,
  'i',
);
/** Secrets and variables, which builders may set as gh secret|variable set does (repository, environment, org, user). */
const API_SECRETS_OR_VARIABLES = new RegExp(
  String.raw`^(?:repos/[^/]+/[^/]+|repositories/[^/]+|orgs/[^/]+|user)/(?:(?:actions|dependabot|codespaces)/(?:secrets|variables)`
  + String.raw`|environments/[^/]+/(?:secrets|variables))(?:/|$)`,
  'i',
);
const GRAPHQL_MERGE_OR_REVIEW = /mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch|addPullRequestReview|submitPullRequestReview|dismissPullRequestReview|updateRef|createRef|createCommitOnBranch|deleteRef|approveDeployments/i;
/** Mutations that change what API_SETTINGS guards: repositories, and organization, enterprise and account settings. */
const GRAPHQL_SETTINGS = new RegExp(
  String.raw`(?:create|update|archive|unarchive|cloneTemplate)Repository|(?:create|update|delete)(?:BranchProtectionRule|RepositoryRuleset|Environment)`
  + String.raw`|updateTeamsRepository|setRepositoryInteractionLimit|(?:set|update)(?:Organization|Enterprise|User)\w*`
  + String.raw`|(?:create|update|delete)IpAllowList\w*|addEnterprise\w*`,
  'i',
);

/**
 * The GraphQL documents an api call sends (its `query` fields; other fields are variables, which name no operation),
 * without strings and comments, so `search(query: "createRef")` names no mutation. One left-to-right pass, so a quote
 * in a comment or a # in a string can't hide what follows.
 */
function graphqlCode(api: ApiCall): string[] {
  return api.fields
    .map((field) => field.value ?? '')
    .filter((value) => value.split('=')[0] === 'query')
    .map((value) => value.slice('query='.length).replace(/"""(?:[^"\\]|\\"""|\\(?!""")|"(?!""))*(?:"""|$)|"(?:[^"\\\n\r]|\\.)*"|#[^\n\r]*/g, ' '));
}

/** `gh pr merge` with a word computed: no later guard covers gh, so a computed group or pr action counts as a merge. */
function computedGh(gh: GhCall, rule: 'R5' | 'R6', groups: ReadonlySet<string>): Denial | null {
  if (!gh.groupDynamic && !(gh.actionDynamic && gh.group !== null && groups.has(gh.group))) return null;
  const words = ['gh', gh.group, gh.action].filter((word) => word !== null).join(' ');
  return denial(rule, `computed gh commands are refused (${words}). Write the gh command out instead, with any computed option after the subcommand.`);
}

/** A GraphQL query field that is computed (`-f query="$(cat q.graphql)"`, `-F query={owner}...`): like a query from @file. */
function computedQuery(field: Option): boolean {
  const key = (field.value ?? '').split('=')[0];
  return field.dynamic && (key === 'query' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key));
}

function mergeOrReview(gh: GhCall | null): Denial | null {
  if (!gh) return null;
  if (gh.group === 'pr' && (gh.action === 'merge' || gh.action === 'review')) {
    return denial('R5', `agents don't merge or review pull requests (gh pr ${gh.action}). Push your branch and leave merging and reviews to the office.`);
  }
  const computed = computedGh(gh, 'R5', new Set(['pr']));
  if (computed) return computed;
  const api = parseApi(gh);
  if (!api) return null;
  if (api.graphql) {
    const named = graphqlCode(api).map((code) => GRAPHQL_MERGE_OR_REVIEW.exec(code)?.[0]).find(Boolean);
    if (named) return denial('R5', `agents don't run ${named} through the GraphQL API. Push your branch and leave merging and reviews to the office.`);
    if (api.fromFile || api.fields.some(computedQuery)) {
      return denial('R5', 'GraphQL queries from a file, a substitution or a gh placeholder ({owner}, {repo}, {branch}) are refused. Write the query inline with -f query=... instead.');
    }
    return null;
  }
  if (api.method !== 'GET' && (api.endpointDynamic || api.path === null)) {
    return denial('R5', `no ${api.method ?? 'computed-method'} request to a computed or malformed endpoint (${api.endpoint}). Write the endpoint out, with the owner and repository named, instead.`);
  }
  if (api.method !== 'GET' && API_MERGE_OR_REVIEW.test(api.path ?? '')) {
    return denial('R5', `no ${api.method ?? 'computed-method'} request to ${api.endpoint} (merges, reviews, deployment approvals, commit statuses, refs and file contents). Use git push on your own branch and leave merging and reviews to the office.`);
  }
  return null;
}

const GH_SETTINGS: Record<string, ReadonlySet<string>> = {
  release: new Set(['create', 'new', 'edit', 'delete', 'delete-asset', 'upload']),
  workflow: new Set(['run', 'enable', 'disable']),
  repo: new Set(['sync', 'delete', 'rename', 'archive', 'unarchive', 'edit']),
  'ssh-key': new Set(['add', 'delete']),
  'gpg-key': new Set(['add', 'delete']),
};
/** gh repo's own groups whose next word writes (gh repo deploy-key add). */
const GH_REPO_SETTINGS: Record<string, ReadonlySet<string>> = {
  'deploy-key': new Set(['add', 'delete']),
  autolink: new Set(['create', 'new', 'delete']),
};

function releaseOrSettings(gh: GhCall | null): Denial | null {
  if (!gh) return null;
  const computed = computedGh(gh, 'R6', new Set(Object.keys(GH_SETTINGS)));
  if (computed) return computed;
  const actions = own(GH_SETTINGS, gh.group);
  const subActions = gh.group === 'repo' ? own(GH_REPO_SETTINGS, gh.action) : undefined;
  const subAction = subActions ? gh.subAction : null;
  if ((actions && gh.action !== null && actions.has(gh.action)) || (subAction && (subAction.dynamic || subActions?.has(subAction.text)))) {
    const words = ['gh', gh.group, gh.action, subAction?.text].filter(Boolean).join(' ');
    return denial('R6', `agents don't change releases, workflows, keys or repository settings (${words}). Ask the manager instead.`);
  }
  const api = parseApi(gh);
  if (api?.graphql) {
    const named = graphqlCode(api).map((code) => GRAPHQL_SETTINGS.exec(code)?.[0]).find(Boolean);
    if (named) return denial('R6', `agents don't run ${named} through the GraphQL API: it changes repository, organization or account settings. Ask the manager instead.`);
  }
  if (api && !api.graphql && api.method !== 'GET' && API_RELEASE_OR_DISPATCH.test(api.path ?? '')) {
    return denial('R6', `agents don't create releases or start workflows (${api.endpoint}). Ask the manager instead.`);
  }
  if (api && !api.graphql && api.method !== 'GET' && API_SETTINGS.test(api.path ?? '') && !API_SECRETS_OR_VARIABLES.test(api.path ?? '')) {
    return denial('R6', `agents don't change repository, organization or account settings (${api.endpoint}). Ask the manager instead.`);
  }
  return null;
}

// ---------- hooks and credentials (R3) ----------

/**
 * Variables nobody sets or removes (D34): the office's hook and credentials live in them, and git and gh find their
 * global config (aliases, push refspecs) through HOME_VARIABLES (Git for Windows builds HOME from HOMEDRIVE and
 * HOMEPATH, or USERPROFILE, when it is unset). `*` ends a prefix. Names match in any case: a Windows program reads
 * them so, and a lowercase `xdg_config_home` exported from Git Bash reaches git.
 */
const GUARDED_VARIABLES: readonly string[] = [
  'GIT_CONFIG', 'GIT_CONFIG_*', 'GH_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN', 'GIT_ASKPASS', ...HOME_VARIABLES.split('|'),
];

function guardedVariable(name: string): boolean {
  if (name === '*') return true; // the whole environment, or a wildcard (shellCommands.ts)
  const upper = name.toUpperCase();
  return GUARDED_VARIABLES.some((entry) => (entry.endsWith('*') ? upper.startsWith(entry.slice(0, -1)) : upper === entry));
}

/**
 * core.hooksPath, hook.*, credential helpers, aliases (they rename a subcommand: `-c alias.p=push p` is a push),
 * includes (an included file can set core.hooksPath), and what a bare `git push` pushes: a remote's push refspecs and
 * mirror flag, push.default (matching pushes every same-named branch, upstream follows branch.*.merge) and
 * push.followTags (tags too); a computed key counts.
 */
function guardedConfigKey(key: string | null): boolean {
  return key === null || key === 'core.hookspath' || key.startsWith('hook.') || key.startsWith('alias.')
    || key === 'include.path' || /^includeif\..+\.path$/.test(key) || /^credential(\..+)?\.helper$/.test(key)
    || pushConfigKey(key);
}

function pushConfigKey(key: string): boolean {
  return /^remote\..+\.(push|mirror)$/.test(key) || key === 'push.default' || key === 'push.followtags';
}

/** What a guarded key changes, for its denial. */
function configKeyEffect(key: string | null): string {
  if (key === 'push.followtags') return 'makes git push send tags too';
  return key !== null && pushConfigKey(key) ? 'decides what a bare git push sends' : "changes the office's hooks, credentials or commands";
}

/** Sections guarded keys live in: renaming a section into one of them sets its keys there. */
const GUARDED_SECTION = /^(?:core|push|alias|include|includeif|hook|credential|remote)(?:\.|$)/;

/** `--mirror`, `--mirror=push` or an abbreviation git takes (`--mi=push`); a fetch mirror (`--mirror=fetch`) pushes nothing. */
function pushMirror(name: string, value: string | null): boolean {
  return name.length >= 4 && '--mirror'.startsWith(name) && value !== 'fetch';
}

const CLONE_VALUED = new Set([
  '-c', '--config', '-o', '--origin', '-b', '--branch', '-u', '--upload-pack', '--reference', '--reference-if-able',
  '--depth', '--shallow-since', '--shallow-exclude', '--separate-git-dir', '-j', '--jobs', '--template', '--filter',
  '--server-option', '--bundle-uri', '--revision', '--ref-format',
]);

/** gh actions that change what a gh command does or which login gh uses. */
const GH_CONFIG_CHANGES: Record<string, ReadonlySet<string>> = {
  alias: new Set(['set', 'import']),
  auth: new Set(['login', 'logout', 'refresh', 'setup-git', 'switch']),
};

const CONFIG_SUBCOMMANDS = new Set(['set', 'unset', 'get', 'list', 'rename-section', 'remove-section', 'edit']);

interface ConfigWrite {
  /** It opens the config in an editor (`edit`, `-e` in a cluster too, `--edit` or an abbreviation). */
  edit: boolean;
  /** rename-section or remove-section: names are section names. */
  sections: 'rename-section' | 'remove-section' | null;
  /** Lowercased, null when computed: the key, or the sections. */
  names: (string | null)[];
}

/**
 * What a `git config` call that writes changes; null for one that reads. An option git config takes that this
 * doesn't know could hide which word is the key, so then every written-out word counts as one.
 */
function configWrite(git: GitCall): ConfigWrite | null {
  if (git.subcommand !== 'config' || getsConfig(git.args)) return null;
  const { options, positionals } = readArguments(git.args, git.dynamic, CONFIG_VALUED);
  const named = positionals[0] && !positionals[0].dynamic && CONFIG_SUBCOMMANDS.has(positionals[0].text) ? positionals.shift() : undefined;
  const optionNamed = (full: string): boolean => options.some((option) => option.name === full || longOption(option.name, full));
  const name = (word: Positional): string | null => (word.dynamic ? null : word.text.toLowerCase());
  const edit = named?.text === 'edit' || options.some((option) => option.name === '-e') || optionNamed('--edit');
  let sections: ConfigWrite['sections'] = null;
  if (named?.text === 'rename-section' || optionNamed('--rename-section')) sections = 'rename-section';
  else if (named?.text === 'remove-section' || optionNamed('--remove-section')) sections = 'remove-section';
  if (sections) return { edit, sections, names: positionals.slice(0, sections === 'rename-section' ? 2 : 1).map(name) };
  const unknownOption = options.some((option) => !CONFIG_WRITE_FLAGS.has(option.name) && !CONFIG_VALUED.has(option.name));
  const words = unknownOption ? positionals.filter((word, order) => order === 0 || !word.dynamic) : positionals.slice(0, 1);
  return { edit, sections, names: words.map(name) };
}

/** `--no-verify` or an abbreviation git accepts (`--no-verif`). */
function noVerify(arg: string): boolean {
  const name = arg.split('=')[0];
  return name.startsWith('--no-v') && '--no-verify'.startsWith(name);
}

function bypass(command: ShellCommand, git: GitCall | null, gh: GhCall | null): Denial | null {
  const variable = [...command.assigns, ...command.unsets].find(guardedVariable);
  if (variable === '*') {
    return denial('R3', "don't clear the environment or change it by wildcard (env -i, exec -c, sudo without -E, Env:*): the office sets git's and gh's hooks and credentials there. Run the command without it (sudo -E keeps it).");
  }
  if (variable !== undefined) {
    return denial('R3', `don't set or remove ${variable}: git and gh find the office's hooks, credentials and settings through it. Run the command without changing it.`);
  }
  if (git) {
    if (git.subcommand === 'send-pack' || git.subcommand === 'http-push') {
      return denial('R3', `git ${git.subcommand} pushes without the hooks. Push your own branch with git push instead.`);
    }
    const key = git.configKeys.find(guardedConfigKey);
    if (key !== undefined) {
      return denial('R3', `git -c ${key ?? '(computed)'} ${configKeyEffect(key)}. Run git without it.`);
    }
    const written = configWrite(git);
    if (written?.edit) {
      return denial('R3', 'git config --edit can change any setting, the office\'s hooks and credentials too. Set the one key you need with git config <key> <value>.');
    }
    const section = written?.sections ? written.names.find((name) => name === null || GUARDED_SECTION.test(name)) : undefined;
    if (section !== undefined) {
      return denial('R3', `git config ${written?.sections} ${section ?? '(computed)'} moves or removes settings in a section the office guards. Leave that section alone.`);
    }
    const writtenKey = written?.sections ? undefined : written?.names.find(guardedConfigKey);
    if (writtenKey !== undefined) {
      return denial('R3', `git config ${writtenKey ?? '(computed)'} ${configKeyEffect(writtenKey)}. Leave that setting alone.`);
    }
    const remoteAdd = git.subcommand === 'remote' && git.args.find((arg) => !arg.startsWith('-')) === 'add';
    if (remoteAdd && git.args.some((arg) => arg.startsWith('--') && pushMirror(arg.split('=')[0], arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : null))) {
      return denial('R3', 'git remote add --mirror makes every push a mirror push. Add the remote without it (--mirror=fetch is fine).');
    }
    if (git.subcommand === 'clone') {
      // git takes an abbreviation of a long option: --conf is --config.
      const args = git.args.map((arg) => (longOption(arg, '--config') ? `--config${arg.slice(arg.split('=')[0].length)}` : arg));
      const { options } = readArguments(args, git.dynamic, CLONE_VALUED);
      const cloneKey = options
        .filter((option) => option.name === '-c' || option.name === '--config')
        .map((option) => (option.dynamic || option.value === null ? null : option.value.split('=')[0].toLowerCase()))
        .find(guardedConfigKey);
      if (cloneKey !== undefined) {
        return denial('R3', `git clone -c ${cloneKey ?? '(computed)'} ${configKeyEffect(cloneKey)}. Clone without it.`);
      }
      if (options.some((option) => pushMirror(option.name, null))) {
        return denial('R3', 'git clone --mirror makes every push from the clone a mirror push. Clone without it.');
      }
    }
    // Options only: a value (`commit -m '--no-verify'`) or a path after `--` isn't one.
    const commit = git.subcommand === 'commit';
    const valued = own(GIT_VALUED, git.subcommand) ?? new Set<string>();
    const { options } = readArguments(git.args, git.dynamic, valued, commit ? COMMIT_ATTACHED : new Set());
    if (options.some((option) => noVerify(option.name) || (commit && option.name === '-n'))) {
      return denial('R3', '--no-verify skips the hooks. Run the command without it and fix what the hook reports.');
    }
    const first = git.args[0];
    if ((git.subcommand === 'credential' && first === 'fill') || (/^credential-manager(-core)?$/.test(git.subcommand ?? '') && first === 'get')) {
      return denial('R3', "agents don't read stored credentials. Use git and gh as they are set up for you.");
    }
  }
  if (/^git-credential-manager(-core)?$/.test(command.argv[0] ?? '') && command.argv[1] === 'get') {
    return denial('R3', "agents don't read stored credentials. Use git and gh as they are set up for you.");
  }
  if (gh) {
    if (gh.rest.includes('--no-verify')) {
      return denial('R3', '--no-verify skips the hooks. Run the command without it and fix what the hook reports.');
    }
    const changes = own(GH_CONFIG_CHANGES, gh.group);
    if (changes && gh.action !== null && (gh.actionDynamic || changes.has(gh.action))) {
      return denial('R3', gh.group === 'alias'
        ? `agents don't set gh aliases (gh alias ${gh.action}): an alias renames a command, like git's alias.*. Run the gh command itself.`
        : `agents don't change gh's login (gh auth ${gh.action}). Use gh as it is set up for you.`);
    }
    const showsToken = gh.action === 'status' && readArguments(gh.rest, gh.restDynamic, AUTH_STATUS_VALUED).options.some((option) => option.name === '-t' || option.name === '--show-token');
    // gh auth git-credential get prints the token too, like git credential fill.
    if (gh.group === 'auth' && (gh.action === 'token' || gh.action === 'git-credential' || showsToken)) {
      return denial('R3', "agents don't print GitHub tokens. Use gh as it is set up for you (gh auth status shows the login).");
    }
  }
  return null;
}

const COMMIT_VALUED = new Set([
  '-m', '--message', '-F', '--file', '-C', '--reuse-message', '-c', '--reedit-message', '--fixup', '--squash',
  '--author', '--date', '-t', '--template', '--cleanup', '--trailer',
]);
/** -S[<keyid>] and -u[<mode>]: an optional value, only ever attached (--gpg-sign and --untracked-files take =). */
const COMMIT_ATTACHED = new Set(['-S', '-u']);
/**
 * The options taking a value, for the subcommands --no-verify skips hooks in. Other subcommands read none, so a value
 * can't hide the flag (rebase -m and am -m take none).
 */
const GIT_VALUED: Record<string, ReadonlySet<string>> = {
  commit: COMMIT_VALUED,
  push: PUSH_VALUED,
  merge: new Set(['-m', '--message', '-F', '--file', '-s', '--strategy', '-X', '--strategy-option', '--into-name']),
};
const AUTH_STATUS_VALUED = new Set(['-h', '--hostname']);

// ---------- tester ----------

const TESTER_GH_WRITES: Record<string, ReadonlySet<string> | 'all'> = {
  pr: new Set(['create', 'new', 'comment', 'edit', 'close', 'reopen', 'ready', 'lock', 'unlock']),
  issue: new Set(['create', 'new', 'comment', 'edit', 'close', 'reopen', 'delete', 'transfer', 'lock', 'unlock', 'pin', 'unpin']),
  label: 'all',
  run: new Set(['rerun', 'cancel', 'delete']),
  gist: new Set(['create', 'new']),
  secret: new Set(['set', 'delete', 'remove']),
  variable: new Set(['set', 'delete', 'remove']),
};

function testerRules(git: GitCall | null, gh: GhCall | null): Denial | null {
  if (git && (git.subcommandDynamic || git.subcommand === 'push' || git.subcommand === 'commit')) {
    return denial('tester', `testers don't ${git.subcommandDynamic ? 'run computed git commands' : git.subcommand}. Leave changes to the builder and put what you found in your QA verdict instead.`);
  }
  if (!gh) return null;
  const writes = own(TESTER_GH_WRITES, gh.group);
  if (writes === 'all' || (writes && gh.action !== null && (gh.actionDynamic || writes.has(gh.action)))) {
    const words = ['gh', gh.group, gh.action].filter(Boolean).join(' ');
    return denial('tester', `testers leave GitHub alone (${words}). Put what you found in your QA verdict instead.`);
  }
  const api = parseApi(gh);
  if (!api) return null;
  if (api.graphql) {
    const unknown = api.fromFile || api.fields.some((field) => field.dynamic);
    if (unknown || graphqlCode(api).some((code) => /\bmutation\b/i.test(code))) {
      return denial('tester', 'testers run no GraphQL mutations. Read with a plain query and put what you found in your QA verdict instead.');
    }
    return null;
  }
  if (api.method !== 'GET') {
    return denial('tester', `testers only read through the API (${api.method ?? 'computed method'} ${api.endpoint}). Put what you found in your QA verdict instead.`);
  }
  return null;
}

// ---------- read-only ----------

const NULL_DEVICES = new Set(['/dev/null', 'nul', '$null']);

/** The command's leading words as READ_ONLY_COMMANDS names them, lowercased. */
function commandHead(command: ShellCommand, git: GitCall | null, gh: GhCall | null): string[] {
  if (git) return ['git', git.subcommand ?? ''];
  if (gh) return gh.group === 'api' ? ['gh', 'api'] : ['gh', gh.group ?? '', gh.action ?? ''];
  return [command.argv[0]];
}

function onReadOnlyList(head: string[]): boolean {
  return READ_ONLY_COMMANDS.some((entry) => {
    const words = entry.toLowerCase().split(' ');
    return words.length <= head.length && words.every((word, index) => word === head[index]);
  });
}

function readOnlyDenial(reason: string, instead = 'Describe the change in your reply instead.'): Denial {
  return denial('read-only', `${reason} ${instead}`);
}

function readOnlyRules(command: ShellCommand, git: GitCall | null, gh: GhCall | null): Denial | null {
  if (command.assigns.length > 0 || command.unsets.length > 0) {
    return readOnlyDenial('read-only sessions set no environment variables.');
  }
  const target = command.redirects.find((file) => !NULL_DEVICES.has(file.toLowerCase()));
  if (target !== undefined) return readOnlyDenial(`read-only sessions write no files (> ${target}).`);
  if (command.argv.length === 0) return null;
  const head = commandHead(command, git, gh);
  if (!onReadOnlyList(head)) {
    return readOnlyDenial(`${head.filter(Boolean).join(' ')} isn't on the read-only list.`, 'Use a read-only command (git status, git diff, gh pr view, rg, ls, ...) instead.');
  }
  const name = head[0];
  if ((name === 'git' || name === 'gh' || name === 'rg' || name === 'tree') && command.dynamic.some(Boolean)) {
    return readOnlyDenial(`read-only sessions pass no computed arguments to ${name}.`, 'Write the values out instead.');
  }
  if (git) return readOnlyGit(git);
  if (gh) return readOnlyGh(gh);
  const args = command.argv.slice(1);
  if (name === 'rg' && args.some((arg) => /^--pre(-glob)?(=|$)/.test(arg))) {
    return readOnlyDenial('rg --pre runs other programs.');
  }
  if (name === 'tree' && args.some((arg) => flagNames(arg).includes('-o'))) return readOnlyDenial('tree -o writes a file.');
  return null;
}

const GIT_EXCLUDED_GLOBALS = new Set(['-c', '--config-env', '--exec-path']);

function readOnlyGit(git: GitCall): Denial | null {
  const global = git.globals.find((name) => GIT_EXCLUDED_GLOBALS.has(name));
  if (global !== undefined) return readOnlyDenial(`read-only sessions don't run git ${global}.`);
  const pagerShort = git.subcommand === 'grep' ? /^-[a-zA-Z]*O/ : /^-O/;
  const excluded = git.args.find((arg) => ['--output', '--ext-diff', '--open-files-in-pager'].some((full) => longOption(arg, full)) || pagerShort.test(arg));
  if (excluded !== undefined) return readOnlyDenial(`git ${git.subcommand} ${excluded} writes files or runs other programs.`);
  const listing = git.subcommand === 'branch' ? listsRefs(git.args, BRANCH_FLAGS, BRANCH_LIST_MODE)
    : git.subcommand === 'tag' ? listsRefs(git.args, TAG_FLAGS, TAG_LIST_MODE)
      : git.subcommand === 'remote' ? listsRemotes(git.args)
        : git.subcommand === 'config' ? getsConfig(git.args)
          : true;
  if (!listing) return readOnlyDenial(`git ${git.subcommand} may only list or get in a read-only session.`);
  return null;
}

/** Whether a word is the long option full or an abbreviation of it (git takes any unambiguous prefix), with or without =value. */
function longOption(word: string, full: string): boolean {
  const name = word.split('=')[0];
  return name.length > 2 && name.startsWith('--') && full.startsWith(name);
}

/** Each flag in a word: `--name` (no value), or each letter of a short cluster up to a digit (`-n5` is -n). */
function flagNames(word: string): string[] {
  if (word.startsWith('--')) return [word.split('=')[0]];
  return [...(/^-[a-zA-Z]*/.exec(word)?.[0].slice(1) ?? '')].map((letter) => `-${letter}`);
}

const BRANCH_FLAGS = new Set([
  '-a', '--all', '-r', '--remotes', '-v', '--verbose', '-l', '--list', '--show-current', '--merged', '--no-merged',
  '--contains', '--no-contains', '--points-at', '--sort', '--format', '--column', '--no-column', '--color',
  '--no-color', '-i', '--ignore-case', '--abbrev', '--no-abbrev', '--omit-empty',
]);
const BRANCH_LIST_MODE = new Set([
  '-l', '--list', '-v', '--verbose', '--merged', '--no-merged', '--contains', '--no-contains', '--points-at',
]);
const TAG_FLAGS = new Set([
  '-l', '--list', '-n', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format',
  '--column', '--no-column', '-i', '--ignore-case', '--color', '--omit-empty',
]);
const TAG_LIST_MODE = new Set(['-l', '--list', '-n', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at']);

/** git branch or tag that only lists: known flags only, and names only as patterns in list mode. */
function listsRefs(args: string[], flags: ReadonlySet<string>, listMode: ReadonlySet<string>): boolean {
  const given = args.filter((arg) => arg.startsWith('-')).flatMap(flagNames);
  if (!given.every((flag) => flags.has(flag))) return false;
  const named = args.some((arg) => !arg.startsWith('-'));
  return !named || given.some((flag) => listMode.has(flag));
}

function listsRemotes(args: string[]): boolean {
  const first = args.find((arg) => !arg.startsWith('-'));
  if (first === undefined) return args.every((arg) => arg === '-v' || arg === '--verbose');
  return first === 'get-url' || first === 'show';
}

const CONFIG_FLAGS = new Set([
  '--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l', '--show-origin', '--show-scope',
  '--name-only', '-z', '--null', '--global', '--system', '--local', '--worktree', '--includes', '--no-includes',
  '--bool', '--int', '--path', '--bool-or-int', '--expiry-date', '--all', '--regexp', '--fixed-value', '--no-type',
  '--type', '--default', '--file', '-f', '--blob', '--url',
]);
const CONFIG_VALUED = new Set(['--type', '--default', '--file', '-f', '--blob', '--url', '--comment', '--value']);
const CONFIG_GET_MODE = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l']);
/** git config's options that take no value, written in full; an abbreviation or any other option counts as unknown. */
const CONFIG_WRITE_FLAGS = new Set([
  ...[...CONFIG_FLAGS].filter((flag) => !CONFIG_VALUED.has(flag)),
  '--add', '--replace-all', '--unset', '--unset-all', '--rename-section', '--remove-section', '--edit', '-e', '--append',
]);

/** git config that only reads: `get` or `list`, a --get or --list mode, or one key name. */
function getsConfig(args: string[]): boolean {
  const positionals: string[] = [];
  const given: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }
    const name = arg.split('=')[0];
    given.push(name);
    if (!arg.includes('=') && CONFIG_VALUED.has(name)) index += 1;
  }
  if (!given.every((flag) => CONFIG_FLAGS.has(flag))) return false;
  if (positionals[0] === 'get' || positionals[0] === 'list') return true;
  if (given.some((flag) => CONFIG_GET_MODE.has(flag))) return true;
  return positionals.length <= 1 && (positionals[0] ?? '.').includes('.');
}

function readOnlyGh(gh: GhCall): Denial | null {
  const api = parseApi(gh);
  if (!api) return null;
  if (api.graphql) return readOnlyDenial('read-only sessions run no GraphQL; use gh api GET on a REST endpoint.');
  if (api.fields.length > 0 || api.fromFile || api.method !== 'GET') {
    return readOnlyDenial(`gh api may only GET without fields in a read-only session (${api.endpoint}).`);
  }
  return null;
}
