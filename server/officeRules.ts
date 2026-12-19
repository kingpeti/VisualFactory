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

const ALLOW: Verdict = { allow: true };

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

/**
 * Words that make an unreadable shell line worth refusing (match it with the `i` flag). Shared with the Codex hook
 * script (PR 15) and the OpenCode plugin (PR 18), which embed this source.
 */
export const GUARDED_COMMAND_SOURCE = String.raw`\b(?:push|merge|review|release|workflow|commit|credential|hooksPath|GH_TOKEN|GITHUB_TOKEN|GH_CONFIG_DIR|GIT_ASKPASS|graphql)\b|GIT_CONFIG|\bgh(?:\.exe)?\s+(?:api|auth)\b`;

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
  const base = resolveTarget(root, root, platform);
  const full = resolveTarget(target, root, platform);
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
  const locked = rules.readOnlyDirs.find((dir) => isInside(resolved, dir, platform));
  if (locked !== undefined) {
    return denial('write', `${target} is in a read-only folder (${locked}). Change files in your checkout (${rules.workDir}) instead.`);
  }
  if ([rules.workDir, ...rules.writable].some((root) => isInside(resolved, root, platform))) return ALLOW;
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
    return denial('R5', `agents don't merge, review or write files through ${server}'s ${tool}. Push your branch with git and leave merging and reviews to the office.`);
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
 * all write main; null for HEAD. A pattern (`*:*`) stays a pattern.
 */
function pushTarget(refspec: string): string | null {
  const unforced = refspec.startsWith('+') ? refspec.slice(1) : refspec;
  const colon = unforced.indexOf(':');
  const target = colon < 0 ? unforced : unforced.slice(colon + 1);
  if (target === 'HEAD' || target === '') return null;
  return target.replace(/^(refs\/)?heads\//, '');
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
  return branches.some((branch) => [branch, `heads/${branch}`, `refs/heads/${branch}`].some((ref) => (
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
  /** The words after the group (`gh api`'s options and endpoint). */
  rest: string[];
  restDynamic: boolean[];
}

const GH_REPO = new Set(['-R', '--repo']);

function parseGh(command: ShellCommand): GhCall | null {
  const { argv, dynamic } = command;
  if (argv[0] !== 'gh') return null;
  const words = argv.slice(1);
  const wordsDynamic = dynamic.slice(1);
  const positionals: number[] = [];
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    if (!word.startsWith('-') || word === '-') {
      positionals.push(index);
      index += 1;
      continue;
    }
    index = readOption(words, wordsDynamic, index, GH_REPO).next; // -R/--repo may come before the action
  }
  const groupIndex = positionals[0];
  return {
    group: groupIndex === undefined ? null : words[groupIndex],
    action: positionals[1] === undefined ? null : words[positionals[1]],
    groupDynamic: groupIndex === undefined ? false : wordsDynamic[groupIndex],
    actionDynamic: positionals[1] === undefined ? false : wordsDynamic[positionals[1]],
    rest: groupIndex === undefined ? [] : words.slice(groupIndex + 1),
    restDynamic: groupIndex === undefined ? [] : wordsDynamic.slice(groupIndex + 1),
  };
}

interface ApiCall {
  endpoint: string;
  endpointDynamic: boolean;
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

function parseApi(gh: GhCall | null): ApiCall | null {
  if (gh?.group !== 'api') return null;
  const { options, positionals } = readArguments(gh.rest, gh.restDynamic, API_VALUED);
  const endpoint = (positionals[0]?.text ?? '').replace(/^https:\/\/api\.github\.com\//i, '').replace(/^\//, '');
  const fields = options.filter((option) => API_FIELDS.has(option.name));
  const input = options.some((option) => option.name === '--input');
  const methodOption = options.findLast((option) => option.name === '-X' || option.name === '--method');
  let method: string | null = fields.length > 0 || input ? 'POST' : 'GET';
  if (methodOption) method = methodOption.dynamic || methodOption.value === null ? null : methodOption.value.toUpperCase();
  const fileField = fields.some((field) => (field.name === '-F' || field.name === '--field') && /^[^=]*=@/.test(field.value ?? ''));
  return {
    endpoint,
    endpointDynamic: positionals[0]?.dynamic ?? false,
    graphql: /(^|\/)graphql$/i.test(endpoint),
    method,
    fields,
    fromFile: input || fileField,
  };
}

const API_MERGE_OR_REVIEW = /(^|\/)(pulls\/[^/]+\/merge|merges|pulls\/[^/]+\/reviews|git\/refs|contents)(\/|\?|$)/i;
const API_RELEASE_OR_DISPATCH = /(^|\/)(dispatches|releases)(\/|\?|$)/i;
const GRAPHQL_MERGE_OR_REVIEW = /mergePullRequest|enablePullRequestAutoMerge|mergeBranch|addPullRequestReview|submitPullRequestReview|updateRef|createCommitOnBranch|deleteRef/i;

/** `gh pr merge` with a word computed: no later guard covers gh, so a computed group or pr action counts as a merge. */
function computedGh(gh: GhCall, rule: 'R5' | 'R6', groups: ReadonlySet<string>): Denial | null {
  if (!gh.groupDynamic && !(gh.actionDynamic && gh.group !== null && groups.has(gh.group))) return null;
  const words = ['gh', gh.group, gh.action].filter((word) => word !== null).join(' ');
  return denial(rule, `computed gh commands are refused (${words}). Write the gh command out instead.`);
}

/** A GraphQL query field that is computed (`-f query="$(cat q.graphql)"`): like a query from @file. */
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
    const named = api.fields.map((field) => GRAPHQL_MERGE_OR_REVIEW.exec(field.value ?? '')?.[0]).find(Boolean);
    if (named) return denial('R5', `agents don't run ${named} through the GraphQL API. Push your branch and leave merging and reviews to the office.`);
    if (api.fromFile || api.fields.some(computedQuery)) {
      return denial('R5', 'GraphQL queries from a file or a substitution are refused. Write the query inline with -f query=... instead.');
    }
    return null;
  }
  if (api.method !== 'GET' && api.endpointDynamic) {
    return denial('R5', `no ${api.method ?? 'computed-method'} request to a computed endpoint (${api.endpoint}). Write the endpoint out instead.`);
  }
  if (api.method !== 'GET' && API_MERGE_OR_REVIEW.test(api.endpoint)) {
    return denial('R5', `no ${api.method ?? 'computed-method'} request to ${api.endpoint} (merges, reviews, refs and file contents). Use git push on your own branch and leave merging and reviews to the office.`);
  }
  return null;
}

const GH_SETTINGS: Record<string, ReadonlySet<string>> = {
  release: new Set(['create', 'new', 'edit', 'delete', 'delete-asset', 'upload']),
  workflow: new Set(['run', 'enable', 'disable']),
  repo: new Set(['sync', 'delete', 'rename', 'archive', 'unarchive', 'edit']),
};

function releaseOrSettings(gh: GhCall | null): Denial | null {
  if (!gh) return null;
  const computed = computedGh(gh, 'R6', new Set(Object.keys(GH_SETTINGS)));
  if (computed) return computed;
  const actions = gh.group === null ? undefined : GH_SETTINGS[gh.group];
  if (actions && gh.action !== null && actions.has(gh.action)) {
    return denial('R6', `agents don't change releases, workflows or the repository (gh ${gh.group} ${gh.action}). Ask the manager instead.`);
  }
  const api = parseApi(gh);
  if (api && !api.graphql && api.method !== 'GET' && API_RELEASE_OR_DISPATCH.test(api.endpoint)) {
    return denial('R6', `agents don't create releases or start workflows (${api.endpoint}). Ask the manager instead.`);
  }
  return null;
}

// ---------- hooks and credentials (R3) ----------

/** Variables nobody sets or removes (D34): the office's hook and credentials live in them. `*` ends a prefix. */
const GUARDED_VARIABLES: readonly string[] = ['GIT_CONFIG', 'GIT_CONFIG_*', 'GH_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN', 'GIT_ASKPASS'];

function guardedVariable(name: string): boolean {
  if (name === '*') return true; // the whole environment, or a wildcard (shellCommands.ts)
  const upper = name.toUpperCase();
  return GUARDED_VARIABLES.some((entry) => (entry.endsWith('*') ? upper.startsWith(entry.slice(0, -1)) : upper === entry));
}

/**
 * core.hooksPath, hook.*, credential helpers, aliases (they rename a subcommand: `-c alias.p=push p` is a push) and
 * includes (an included file can set core.hooksPath); a computed key counts.
 */
function guardedConfigKey(key: string | null): boolean {
  return key === null || key === 'core.hookspath' || key.startsWith('hook.') || key.startsWith('alias.')
    || key === 'include.path' || /^includeif\..+\.path$/.test(key) || /^credential(\..+)?\.helper$/.test(key);
}

const CONFIG_SUBCOMMANDS = new Set(['set', 'unset', 'get', 'list', 'rename-section', 'remove-section', 'edit']);

/** The key a `git config` call writes, lowercased (null when computed); undefined when it only reads or names none. */
function configWriteKey(git: GitCall): string | null | undefined {
  if (git.subcommand !== 'config' || getsConfig(git.args)) return undefined;
  const positionals: number[] = [];
  for (let index = 0; index < git.args.length; index += 1) {
    const arg = git.args[index];
    if (!arg.startsWith('-')) positionals.push(index);
    else if (!arg.includes('=') && CONFIG_VALUED.has(arg)) index += 1;
  }
  const keyIndex = CONFIG_SUBCOMMANDS.has(git.args[positionals[0]] ?? '') ? positionals[1] : positionals[0];
  if (keyIndex === undefined) return undefined;
  return git.dynamic[keyIndex] ? null : git.args[keyIndex].toLowerCase();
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
    return denial('R3', `don't set or remove ${variable}: the office sets git's and gh's hooks and credentials. Run the command without changing it.`);
  }
  if (git) {
    if (git.subcommand === 'send-pack' || git.subcommand === 'http-push') {
      return denial('R3', `git ${git.subcommand} pushes without the hooks. Push your own branch with git push instead.`);
    }
    const key = git.configKeys.find(guardedConfigKey);
    if (key !== undefined) {
      return denial('R3', `git -c ${key ?? '(computed)'} changes the office's hooks, credentials or commands. Run git without it.`);
    }
    const written = configWriteKey(git);
    if (written !== undefined && guardedConfigKey(written)) {
      return denial('R3', `git config ${written ?? '(computed)'} changes the office's hooks, credentials or commands. Leave that setting alone.`);
    }
    const commitNoVerify = git.subcommand === 'commit' && readArguments(git.args, git.dynamic, COMMIT_VALUED, COMMIT_ATTACHED).options.some((option) => option.name === '-n');
    if (git.args.some(noVerify) || commitNoVerify) {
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
  const writes = gh.group === null ? undefined : TESTER_GH_WRITES[gh.group];
  if (writes === 'all' || (writes && gh.action !== null && (gh.actionDynamic || writes.has(gh.action)))) {
    const words = ['gh', gh.group, gh.action].filter(Boolean).join(' ');
    return denial('tester', `testers leave GitHub alone (${words}). Put what you found in your QA verdict instead.`);
  }
  const api = parseApi(gh);
  if (!api) return null;
  if (api.graphql) {
    const unknown = api.fromFile || api.fields.some((field) => field.dynamic);
    if (unknown || api.fields.some((field) => /\bmutation\b/i.test(field.value ?? ''))) {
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
const CONFIG_VALUED = new Set(['--type', '--default', '--file', '-f', '--blob', '--url']);
const CONFIG_GET_MODE = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l']);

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
