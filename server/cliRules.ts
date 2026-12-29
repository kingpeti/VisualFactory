import fs from 'node:fs';
import path from 'node:path';
import type { CanUseTool, HookCallbackMatcher, Options, Settings, SyncHookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { AgentCli, AgentRole, AgentTask, LogEntry } from '../shared/types.ts';
import { debugLog } from '#core/log.ts';
import { type OfficeAddress, officeAddress } from '#rules/officeAddress.ts';
import { checkToolCalls, contains, GH_PROJECT_WRITES, normalizePath, outsideShape, sessionRules, type Denial, type OfficeRules, type RulesKind, type ToolCall, type Verdict } from '#rules/officeRules.ts';
import { versionAtLeast } from '#core/versions.ts';

// The office rules (officeRules.ts) in a CLI's own terms: its tool calls as ToolCalls, the verdict as its hook's answer,
// and static rules in its settings as a backstop.

/** The office's MCP server in OpenCode, whose tools are `<server>_<tool>`: a name that none of the manager's own servers has. */
export const OPENCODE_OFFICE = 'cubefarm';
/** The one kind of subagent an OpenCode session has: the plugin's, as the agent of the session itself. */
export const OPENCODE_HELPER = 'cubefarm-helper';

/** What a CLI calls one of the CEO's office tools. */
export const officeToolName = (cli: AgentCli, tool: string): string => (cli === 'opencode' ? `${OPENCODE_OFFICE}_${tool}` : `mcp__office__${tool}`);

/** OpenCode's: the last rule that fits a call decides. */
interface OpenCodePermission {
  action: string;
  resource: string;
  effect: 'allow' | 'deny';
}

/**
 * OpenCode's tools that read or act on other sessions (the manager's own are in the same list) or take one to another folder.
 * They ask nobody.
 */
const OPENCODE_AWAY = ['session_search', 'session_read', 'session_create', 'session_prompt', 'session_move', 'session_rename', 'session_interrupt', 'worktree_create', 'worktree_remove'].map((name) => `opencode_${name}`);

/**
 * OpenCode's permission rules for the agents: what is denied here isn't offered to the model. `--auto` approves the
 * rest, a question would wait for somebody to answer it, and the plugin asks the office about every call (toolGuard).
 * None for the shell: with one, OpenCode refuses each line its scanner can't read, in PowerShell every one with an em
 * dash in it. Code Mode's scripts can send and write by themselves, which no hook sees; agents have a shell for that.
 * No subagent that others have too: the manager's own OpenCode goes on with one it knows when it starts (its database is
 * the same), and so does this one without the plugin. Neither asks the office.
 */
export const opencodePermissions = (kind: RulesKind): OpenCodePermission[] => [
  ...['question', 'subagent', ...OPENCODE_AWAY, ...(kind === 'read-only' ? ['edit', 'execute', 'generate_image', 'generate_video'] : [])].map((action): OpenCodePermission => ({ action, resource: '*', effect: 'deny' })),
  { action: 'subagent', resource: OPENCODE_HELPER, effect: 'allow' },
];

/**
 * And for the CEO: the office's tools. All else is denied unnamed, for OpenCode has many ways to act (edits,
 * shells, subagents, other sessions, publishing), more with each version, and the manager's own MCP servers come on top.
 * Its webfetch too: it asks any address from this computer, the office's own and the local network's included. Its
 * websearch: until the manager has chosen a provider in OpenCode, it asks for one and waits for the answer. And its
 * reading: those tools take a git repository around the office's home for the CEO's folder, and touch a network
 * path (\\server\share, where Windows signs in) before they ask. The office's tools are named one by one: `cubefarm_*`
 * would take in a server that the manager calls cubefarm_mail.
 */
export const opencodeCeoPermissions = (officeTools: string[]): OpenCodePermission[] => [
  { action: '*', resource: '*', effect: 'deny' },
  ...officeTools.map((tool) => ({ action: officeToolName('opencode', tool), resource: '*', effect: 'allow' as const })),
];

/** Claude Code's file tools, with the input that names the file. */
const WRITE_TOOLS = new Map([
  ['Write', 'file_path'],
  ['Edit', 'file_path'],
  ['MultiEdit', 'file_path'],
  ['NotebookEdit', 'notebook_path'],
]);

/** A tool's input as text. A missing command or path becomes '', which the policy refuses. */
function textInput(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === 'string' ? value : '';
}

/** A file as a tool names it from `folder`. Off Windows `..` stays, for `written` to judge. */
function fromFolder(folder: string, file: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') return path.win32.resolve(folder, file);
  return path.posix.isAbsolute(file) ? file : `${folder}/${file}`;
}

/** One Claude Code tool call for checkToolCalls. */
export function claudeToolCalls(toolName: string, input: Record<string, unknown>): ToolCall[] {
  if (toolName === 'Bash') return [{ kind: 'shell', shell: 'bash', command: textInput(input, 'command') }];
  if (toolName === 'PowerShell') return [{ kind: 'shell', shell: 'powershell', command: textInput(input, 'command') }];
  const pathInput = WRITE_TOOLS.get(toolName);
  if (pathInput) return [{ kind: 'write', path: textInput(input, pathInput) }];
  return serverToolCalls(toolName, input);
}

/** An MCP server's tool, or one the rules don't know. A server's name can hold `__` itself: every reading of the name is checked. */
function serverToolCalls(toolName: string, input: Record<string, unknown>): ToolCall[] {
  const calls = toolName.startsWith('mcp__') ? readings(toolName.slice('mcp__'.length), '__') : [];
  return [...(calls.length ? calls : [{ kind: 'other', name: toolName } as const]), ...serverShellLines(input)];
}

const SHELL_LANGUAGE = /^(?:shell|bash|sh|zsh|powershell|pwsh)$/i;
const POWERSHELL = /(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i;

/** Words as one bash line, in quotes; those that join commands stay as they are, since a server may read them so. */
const lineOf = (words: readonly unknown[]) => words.map((word) => (/^(?:&&|\|\|?|;)$/.test(String(word)) ? word : `'${String(word).replaceAll("'", String.raw`'\''`)}'`)).join(' ');

/** A command as a line: its text, with its arguments, or a list of words. */
function asLine({ command, args }: { command?: unknown; args?: unknown }): unknown {
  if (Array.isArray(command)) return lineOf(command);
  return typeof command === 'string' && Array.isArray(args) ? `${command} ${lineOf(args)}` : command;
}

const commandOf = (item: unknown): { command?: unknown; args?: unknown } => (typeof item === 'object' && item !== null && 'command' in item ? item : { command: item });
const isLine = (line: unknown): line is string => typeof line === 'string' && line.trim() !== '';

/**
 * The shell lines a server's tool is to run: a `command` (with its `args`, or as a list of words), a list of `commands`
 * (or of objects with one), or `code` in a shell's language. Read as bash's unless the input names PowerShell.
 */
function serverShellLines({ language, shell, code, command, args, commands }: Record<string, unknown>): ToolCall[] {
  const read = [language, shell].some((name) => POWERSHELL.test(String(name))) ? 'powershell' : 'bash';
  const listed = Array.isArray(commands) ? commands.map((item) => asLine(commandOf(item))) : [];
  const lines = [SHELL_LANGUAGE.test(String(language)) ? code : undefined, asLine({ command, args }), ...listed];
  return lines.filter(isLine).map((line) => ({ kind: 'shell', shell: read, command: line }));
}

/** Inputs that name an address to open, and code to run in a page, in the web fetches and browser tools of all CLIs. */
const ADDRESS_INPUT = /^(?:urls?|uri|href|link|endpoint)$/i;
const CODE_INPUT = /^(?:code|function|script|expression)$/i;

function inputKind(key: string, inPage: boolean): 'address' | 'code' | undefined {
  if (ADDRESS_INPUT.test(key)) return 'address';
  return CODE_INPUT.test(key) || (inPage && key === 'text') ? 'code' : undefined;
}

/** What a tool's input would open or run, however deep it is. Bodies, prompts and file contents only talk about an address. */
export function webCalls(input: unknown, kind?: 'address' | 'code'): ToolCall[] {
  if (typeof input === 'string') return kind ? [{ kind: 'web', text: input, code: kind === 'code' }] : [];
  if (typeof input !== 'object' || input === null) return [];
  if (Array.isArray(input)) return input.flatMap((item) => webCalls(item, kind));
  const inPage = 'action' in input && input.action === 'javascript_exec'; // Claude in Chrome's, with its code in `text`
  return Object.entries(input).flatMap(([key, value]) => webCalls(value, inputKind(key, inPage)));
}

function readings(name: string, separator: string): ToolCall[] {
  const parts = name.split(separator);
  return parts.slice(1).map((_part, index) => ({ kind: 'mcp', server: parts.slice(0, index + 1).join(separator), tool: parts.slice(index + 1).join(separator) }));
}

/**
 * The files OpenCode's patch may name. It is less strict about blanks than Codex, so a line of a file that looks like one
 * counts. A name goes on to the \n, over what else JavaScript takes for the end of a line.
 */
const OPENCODE_PATCH_FILE = /^[^\S\r\n\u2028\u2029]*\*\*\* (?:(?:Add|Update|Delete) File|Move to):([^\n]*)/gm;

/** What OpenCode's plugin says about a call besides its name and input. */
interface OpenCodeCall {
  /** The folder a relative path is from. */
  cwd: string;
  /** The program that runs a command, where Windows leaves a choice. */
  shell?: string;
  /** An MCP server's tool: OpenCode's name for it, `<server>_<tool>`, doesn't say where one ends. */
  mcp?: { server: string; tool: string };
  /** OpenCode didn't say what this tool is. */
  unknown?: boolean;
}

function openCodeShell(program: string | undefined, platform: NodeJS.Platform): 'bash' | 'powershell' | 'windows' {
  if (platform !== 'win32' || /^(?:ba|z|da|k)?sh$/i.test(program ?? '')) return 'bash';
  return /^(?:pwsh|powershell)$/i.test(program ?? '') ? 'powershell' : 'windows';
}

const pathsOf = (platform: NodeJS.Platform) => (platform === 'win32' ? path.win32 : path.posix);

/** A file OpenCode writes. It reads `~` as the home folder, which the rules refuse as it is. */
function openCodeWrite(file: string, { cwd }: OpenCodeCall, platform: NodeJS.Platform): Extract<ToolCall, { kind: 'write' }> {
  const asNamed = !file || file.startsWith('~') || pathsOf(platform).isAbsolute(file);
  return { kind: 'write', path: asNamed ? file : fromFolder(cwd, file, platform) };
}

/** A picture or video: its files get an extension or a number of their own, so those of `.` land beside the folder. */
function openCodeMedia(tool: string, input: Record<string, unknown>, call: OpenCodeCall, platform: NodeJS.Platform): ToolCall[] {
  if (input.path === undefined || input.path === '') return [{ kind: 'other', name: tool }]; // into its own temp folder
  const named = openCodeWrite(textInput(input, 'path'), call, platform);
  const { dir, name } = pathsOf(platform).parse(normalizePath(named.path, platform));
  return [named, openCodeWrite(pathsOf(platform).join(dir, `${name}.png`), call, platform)];
}

function openCodePatch(patch: string, call: OpenCodeCall, platform: NodeJS.Platform): ToolCall[] {
  const files = [...patch.matchAll(OPENCODE_PATCH_FILE)].map(([, file]) => file.trim());
  return (files.length ? files : ['']).map((file) => openCodeWrite(file, call, platform));
}

/** A tool of an MCP server, or one the rules don't know. */
function openCodeOther(tool: string, input: Record<string, unknown>, { mcp, unknown }: OpenCodeCall): ToolCall[] {
  if (!mcp) return [{ kind: 'other', name: tool }, ...(unknown ? [...readings(tool, '_'), ...serverShellLines(input)] : [])];
  const server = mcp.server === 'office' ? 'your office' : mcp.server; // the manager's own, by the name the rules know the office's by
  return [{ kind: 'mcp', server: server === OPENCODE_OFFICE ? 'office' : server, tool: mcp.tool }, ...serverShellLines(input)];
}

/** One OpenCode tool call for checkToolCalls. */
export function openCodeToolCalls(tool: string, input: Record<string, unknown>, call: OpenCodeCall, platform: NodeJS.Platform): ToolCall[] {
  if (OPENCODE_AWAY.includes(tool)) return [{ kind: 'away', name: tool }];
  switch (tool) {
    case 'shell':
      return [{ kind: 'shell', shell: openCodeShell(call.shell, platform), command: textInput(input, 'command') }];
    case 'edit':
    case 'write':
      return [openCodeWrite(textInput(input, 'path'), call, platform)];
    case 'generate_image':
    case 'generate_video':
      return openCodeMedia(tool, input, call, platform);
    case 'patch':
      return openCodePatch(textInput(input, 'patchText'), call, platform);
  }
  return openCodeOther(tool, input, call);
}

/** A line of a Codex patch that names a file to add, change, delete or move to. */
const PATCH_FILE = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/s;
/** The files a patch names, as Codex reads it: blanks may stand before such a line, but in an update one begins a line that stays. */
function patchFiles(patch: string): string[] {
  const files: string[] = [];
  let updating = false;
  for (const line of patch.split('\n')) {
    const header = PATCH_FILE.exec(updating ? line.trimEnd() : line.trim());
    if (!header) continue;
    updating = header[1] === 'Update File' || header[1] === 'Move to';
    files.push(header[2]);
  }
  return files;
}
/**
 * A shell line that is one patch and nothing else, which Codex applies itself: no shell expands a quoted heredoc. The
 * folder before it must be one that every shell reads as it is (no `~`, `-`, `#`, pattern or bare backslash).
 */
const PATCH_LINE = /^\s*(?:cd[ \t]+(?!["']?[~-])(?:"([^"$`\n]+)"|'([^'\n]+)'|([\w./][\w./:~-]*))[ \t]*&&\s*)?apply_?patch[ \t]+<<[ \t]*(['"])(\w+)\4[^\S\n]*\n([\s\S]*?)\n\5\s*$/;

/** What a patch writes, named from `folder`. One that names no file becomes '', which the policy refuses. */
function codexWrites(patch: string, folder: string, platform: NodeJS.Platform): ToolCall[] {
  const files = patchFiles(patch).map((file) => fromFolder(folder, file, platform));
  return (files.length ? files : ['']).map((file) => ({ kind: 'write', path: file }));
}

/** The patch of a shell line that is nothing else, and the folder it runs in. */
function lonePatch(line: string, cwd: string, platform: NodeJS.Platform): { patch: string; folder: string } | null {
  const alone = PATCH_LINE.exec(line);
  // Only with one heredoc: what follows an earlier end of it is a command again.
  if (!alone || alone[6].split('\n').some((text) => text.trim() === alone[5])) return null;
  const folder = alone[1] ?? alone[2] ?? alone[3];
  return { patch: alone[6], folder: folder ? fromFolder(cwd, folder, platform) : cwd };
}

/**
 * One Codex tool call for checkToolCalls. Its command tool is `Bash` to a hook, whatever shell runs the line, and a patch
 * may come as a tool of its own or as a shell line's only heredoc, where only its files are judged: its text is no
 * command. With anything else in the line (a `cd`, for one) nobody can tell which files it changes, so it is refused.
 */
export function codexToolCalls(toolName: string, input: Record<string, unknown>, cwd: string, platform: NodeJS.Platform): ToolCall[] {
  const text = textInput(input, 'command');
  if (toolName === 'apply_patch') return codexWrites(text, cwd, platform);
  if (toolName !== 'Bash') return serverToolCalls(toolName, input);
  const alone = lonePatch(text, cwd, platform);
  if (alone) return codexWrites(alone.patch, alone.folder, platform);
  const hidesPatch = /\bapply_?patch\b/i.test(text) && patchFiles(text).length > 0;
  return [{ kind: 'shell', shell: platform === 'win32' ? 'windows' : 'bash', command: text }, ...(hidesPatch ? codexWrites('', cwd, platform) : [])];
}

/**
 * Where a write lands. Off Windows, `..` behind a link is the folder above the one it leads to, unless the program that
 * writes drops both names first: then it is judged both ways.
 */
function written(target: string, rules: OfficeRules, platform: NodeJS.Platform): string[] {
  if (!target.trim() || outsideShape(target, platform)) return [target]; // refused as it is
  const named = [path.resolve(rules.workDir, normalizePath(target, platform))];
  if (platform !== 'win32' && target.includes('..')) named.push(path.isAbsolute(target) ? target : `${rules.workDir}/${target}`);
  return named.map((file) => asRulesSpell(landing(file), rules, platform));
}

/**
 * A real path as the rules spell its folder. The office's own folders may be reached through a link too (a home on
 * another drive, macOS's /tmp), and Claude Code may name a file there by its real path.
 */
function asRulesSpell(full: string, rules: OfficeRules, platform: NodeJS.Platform): string {
  if (!full) return '';
  for (const root of [...rules.readOnlyDirs, rules.workDir, ...rules.writable]) {
    const real = landing(root);
    if (real && contains(real, full, platform)) return path.join(root, path.relative(real, full));
  }
  return full;
}

/**
 * The real path of a file, with the links on its way followed one by one: a repository can hold them, also to something
 * that isn't there yet. '' when they lead in a circle. Nothing behind a link to a network folder is looked at: that alone
 * would sign in there, and hold up the office while nobody answers. A relative link is read from where it is, though
 * Windows, behind a junction, reads it from where the junction is.
 */
function landing(target: string): string {
  const split = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  let folder = path.parse(target).root;
  let names = target.slice(folder.length).split(split);
  for (let links = 0; names.length; ) {
    const [name, ...rest] = names;
    const next = path.join(folder, name);
    const link = linkAt(next);
    names = rest;
    if (link === null) {
      folder = next;
      continue;
    }
    links += 1;
    if (links > 40) return '';
    if (outsideShape(link, process.platform) && !link.startsWith('~')) return [link, ...rest].join(path.sep);
    const { root } = path.parse(link);
    folder = path.resolve(folder, root);
    names = [...link.slice(root.length).split(split), ...rest];
  }
  return realPath(folder);
}

function linkAt(file: string): string | null {
  try {
    return fs.readlinkSync(file);
  } catch {
    return null; // nothing there, or no link
  }
}

/** Without Windows' short names (`RUNNER~1`), as far as it exists. */
function realPath(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    const folder = path.dirname(file);
    return folder === file ? file : path.join(realPath(folder), path.basename(file));
  }
}

function judge(rules: OfficeRules, calls: ToolCall[], platform: NodeJS.Platform, office: OfficeAddress): Verdict {
  const follows = platform === process.platform; // the tests judge the other platforms' paths too
  return checkToolCalls(rules, calls.flatMap((call): ToolCall[] => (follows && call.kind === 'write' ? written(call.path, rules, platform).map((file) => ({ ...call, path: file })) : [call])), platform, office);
}

// ---------- static rules ----------

const SHELL_DENIALS = [
  'gh pr merge *', 'gh pr review *',
  'gh release create *', 'gh release delete *', 'gh release edit *', 'gh release upload *',
  'gh workflow run *', 'gh workflow enable *', 'gh workflow disable *',
  'gh repo delete *', 'gh repo edit *', 'gh repo rename *', 'gh repo archive *', 'gh repo sync *',
  'gh auth token *', 'git credential fill *',
  ...[...GH_PROJECT_WRITES].map((action) => `gh project ${action} *`),
  'git push --force *', 'git push -f *', 'git push --mirror *', 'git push --tags *', 'git push --no-verify *', 'git push --delete *',
];

const READER_DENIALS = [
  'git push *', 'git commit *',
  'gh pr create *', 'gh pr comment *', 'gh pr edit *', 'gh pr close *',
  'gh issue create *', 'gh issue comment *',
];

/**
 * Shell lines no session of this kind may run, as globs: the plain forms only, which hold even where the policy isn't
 * asked. None refuses what checkToolCalls allows. The space before `*` ends the word (`ls*` would match lsof too).
 */
export function staticShellDenials(rules: OfficeRules): string[] {
  if (rules.kind === 'ceo') return []; // its shell tools are off
  const branches = rules.defaultBranch ? [rules.defaultBranch] : ['main', 'master'];
  return [
    ...SHELL_DENIALS,
    ...branches.flatMap((branch) => [
      `git push origin ${branch} *`,
      `git push -u origin ${branch} *`,
      `git push origin HEAD:${branch} *`,
      `git push origin HEAD:refs/heads/${branch} *`,
    ]),
    ...(rules.kind === 'builder' ? [] : READER_DENIALS),
  ];
}

/** A Claude Code permission rule; a backslash or parenthesis in its content is escaped. */
function permissionRule(tool: string, content: string): string {
  return `${tool}(${content.replace(/[\\()]/g, '\\$&')})`;
}

/** A folder and all below it as an Edit rule names it: absolute (`//`), a drive as `/c`, gitignore's wildcards escaped. */
function editGlob(dir: string, platform: NodeJS.Platform): string {
  const full = normalizePath(dir, platform);
  const posix = platform === 'win32' ? full.replaceAll('\\', '/').replace(/^([a-z]):/i, (_drive, letter: string) => `/${letter.toLowerCase()}`) : full;
  return `/${posix.replace(/\/+$/, '').replace(/[\\*?[\]]/g, '\\$&')}/**`;
}

/** The static backstop in Claude Code's own rules: a deny there holds even when a hook allows the call. */
export function claudeDenyRules(rules: OfficeRules, platform: NodeJS.Platform): string[] {
  const shells = platform === 'win32' ? ['Bash', 'PowerShell'] : ['Bash'];
  return [
    ...shells.flatMap((tool) => staticShellDenials(rules).map((glob) => permissionRule(tool, glob))),
    ...rules.readOnlyDirs.map((dir) => permissionRule('Edit', editGlob(dir, platform))),
  ];
}

// ---------- the CEO and Codex's flags ----------

/** Claude Code's tools the CEO goes without: the shells, and every one that writes a file. */
export const CLAUDE_CEO_DENIED_TOOLS = ['Bash', 'PowerShell', ...WRITE_TOOLS.keys()];

/**
 * What Codex does away from a session's folder: its own tools make worktrees, whatever the sandbox says, and (from
 * 0.180) start other sessions (the server that has them was renamed), and a thread of its own writes its memories, whose
 * calls would pass for the agent's.
 */
const CODEX_OWN_WORK_OFF = ['-c', 'features.memories=false', ...['codex_worktrees', 'codex_tui'].flatMap((server) => ['-c', `mcp_servers.${server}={command="none",enabled=false}`])];

/** What a Codex CEO goes without: subagents (by older names), ChatGPT's connectors, plugins, and its tools for files. */
const CODEX_CEO_FEATURES_OFF = ['shell_tool', 'multi_agent', 'multi_agent_v2', 'apps', 'plugins', 'image_generation', 'view_image'];

/**
 * A Codex CEO's flags. The sandbox refuses the patches its edit tool would still apply. The manager's own MCP servers
 * are codexServersOff's (clis.ts).
 */
export function codexCeoArgs(win: boolean): string[] {
  return [
    ...CODEX_CEO_FEATURES_OFF.flatMap((feature) => ['-c', `features.${feature}=false`]),
    '-c', 'agents.enabled=false',
    '-c', 'tool_output_token_limit=25000', // as much as Claude Code takes: it cuts the middle out of a longer answer
    ...CODEX_OWN_WORK_OFF,
    ...codexReadOnlyArgs(win),
  ];
}

/**
 * Codex where nothing may be written, which can't stop to ask. On Windows the sandbox is the one that needs no
 * administrator to set it up.
 */
function codexReadOnlyArgs(win: boolean): string[] {
  return [...(win ? ['-c', 'windows.sandbox="unelevated"'] : []), '--sandbox', 'read-only', '--ask-for-approval', 'never'];
}

/**
 * An agent's flags for a Codex whose calls the office checks. Without a terminal of its own a command takes no input:
 * what an agent types into a running shell reaches no hook. Builders and testers have no sandbox, since git and gh
 * can't reach the credential store in it.
 */
export function codexAgentArgs(kind: RulesKind, win: boolean): string[] {
  return ['-c', 'features.unified_exec_tty=false', ...CODEX_OWN_WORK_OFF, ...(kind === 'read-only' ? codexReadOnlyArgs(win) : ['--dangerously-bypass-approvals-and-sandbox'])];
}

/** The first Codex that refuses a call whose hook failed. */
const CODEX_BLOCKS = '0.173.0';

/** The line that says how the office checks a Codex session, or that its Codex is too old to be sure of it. */
export function codexRulesLine(kind: RulesKind, version: string | null): LogEntry {
  if (!versionAtLeast(version, CODEX_BLOCKS)) {
    return { kind: 'error', text: `⚠ Office rules: this Codex (${version ?? 'its version is unknown'}) runs a tool call unchecked when the office's check of it fails. Update it: npm install -g @openai/codex@latest` };
  }
  const sandbox = kind === 'ceo' || kind === 'read-only' ? ' It has no way to write files: a read-only sandbox.' : '';
  return { kind: 'system', text: `🛡 Office rules (Codex ${version}): every tool call is checked, and refused when the check fails.${sandbox}` };
}

/** The line that says how the office checks an OpenCode session, and what that costs a repository with a setup of its own. */
export function openCodeRulesLine(kind: RulesKind): LogEntry {
  const rest = kind === 'ceo' ? "It has the office's tools and no others." : "The repository's own OpenCode setup (plugins, agents, commands, MCP servers, permission rules, `instructions`) stays off. Its AGENTS.md or CLAUDE.md and its skills are read.";
  return { kind: 'system', text: `🛡 Office rules (OpenCode): every tool call is checked, and refused when the check fails. ${rest}` };
}

// ---------- settings and hooks ----------

/**
 * The rules in Claude Code's settings (--settings, or the SDK's `settings`). blockWrites is a
 * second lock on writes outside the working folders, also through a link. Not denyInsteadOfPrompting: it would turn the manager's own
 * `ask` rules (say, on git push) into refusals.
 */
export function claudeRuleSettings(rules: OfficeRules, platform: NodeJS.Platform): Pick<Settings, 'permissions' | 'disableAllHooks' | 'autoMemoryEnabled'> {
  return {
    permissions: { deny: claudeDenyRules(rules, platform), blockWritesOutsideWorkingDirectories: true },
    disableAllHooks: false, // a repository's settings can't switch the office's hook off
    autoMemoryEnabled: false, // its notes live in the home folder, where the rules let nobody write
  };
}

/**
 * The hook events that ask before something runs: a tool call, and a command written into a skill (`!`cmd``), which runs
 * without a tool call of its own. Claude Code has the second from 2.1.332 on.
 */
export const GUARD_EVENTS = ['PreToolUse', 'PreSkillShellCommand'] as const;
const isGuardEvent = (event: unknown): event is (typeof GUARD_EVENTS)[number] => GUARD_EVENTS.some((guard) => guard === event);

/** The hooks setting: one handler for every event. A guard event that gets no answer blocks what it asks about. */
export function claudeHooks<Handler extends object>(events: readonly string[], handler: Handler): Record<string, { hooks: (Handler & { onFailure?: 'block' })[] }[]> {
  return Object.fromEntries(events.map((event) => [event, [{ hooks: [isGuardEvent(event) ? { ...handler, onFailure: 'block' as const } : handler] }]]));
}

/** The folders a Claude Code session may work in besides its own: the reference clones, and where its rules let it write. */
export function claudeAddDirs(additionalDirectories: readonly string[], rules: OfficeRules): string[] {
  return [...additionalDirectories, ...rules.writable];
}

// ---------- answering a call ----------

/** PreToolUse's answer to a call the rules allow: nobody may be watching to answer a permission question. Codex's hook program makes it the {} Codex wants. */
export const CLAUDE_ALLOW = Object.freeze({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Approved by cubefarm' },
} as const);

type GuardAnswer = SyncHookJSONOutput & Record<string, unknown>;

function denyAnswer(event: (typeof GUARD_EVENTS)[number], reason: string): GuardAnswer {
  return { hookSpecificOutput: { hookEventName: event, permissionDecision: 'deny', permissionDecisionReason: reason } };
}

const guardBody = z.object({
  hook_event_name: z.enum(GUARD_EVENTS),
  tool_name: z.string().min(1),
  tool_input: z.record(z.string(), z.unknown()),
  cwd: z.string().min(1).optional(),
  // OpenCode's plugin
  shell: z.string().optional(),
  mcp: z.object({ server: z.string(), tool: z.string() }).optional(),
  unknown: z.boolean().optional(),
});

function toolCalls(cli: AgentCli, rules: OfficeRules, { tool_name: tool, tool_input: input, cwd = rules.workDir, ...said }: z.infer<typeof guardBody>, platform: NodeJS.Platform): ToolCall[] {
  if (cli === 'claude') return claudeCalls(tool, input);
  return withWebCalls(cli === 'codex' ? codexToolCalls(tool, input, cwd, platform) : openCodeToolCalls(tool, input, { cwd, ...said }, platform), input);
}

const claudeCalls = (tool: string, input: Record<string, unknown>): ToolCall[] => withWebCalls(claudeToolCalls(tool, input), input);

/** Those, and what the input would open or run in a page. `code` that is a shell line already is no page's: a grep or a commit message in it calls nothing. */
function withWebCalls(calls: ToolCall[], input: Record<string, unknown>): ToolCall[] {
  const judged = calls.some((call) => call.kind === 'shell' && call.command === input.code);
  return [...calls, ...webCalls(judged ? { ...input, code: undefined } : input)];
}

/** The answer to a guard event's hook, and the denial to show when the rules refuse the call. */
export function toolGuard(cli: AgentCli, rules: OfficeRules, body: unknown, platform: NodeJS.Platform = process.platform): { answer: GuardAnswer; denied: Denial | null } {
  const event = (body as { hook_event_name?: unknown } | null)?.hook_event_name === 'PreSkillShellCommand' ? 'PreSkillShellCommand' : 'PreToolUse';
  const call = guardBody.safeParse(body);
  if (!call.success) {
    const denied: Denial = { allow: false, rule: 'unreadable', reason: "Office rule: the office couldn't read this tool call. Try it again, or do the step another way." };
    return { answer: denyAnswer(event, denied.reason), denied };
  }
  const verdict = judge(rules, toolCalls(cli, rules, call.data, platform), platform, officeAddress());
  if (!verdict.allow) return { answer: denyAnswer(event, verdict.reason), denied: verdict };
  return { answer: event === 'PreToolUse' ? CLAUDE_ALLOW : {}, denied: null };
}

/** A hook the office can't decide: a guard event is refused, any other goes on. */
export function noDecisionAnswer(body: unknown, reason: string): Record<string, unknown> {
  const event = (body as { hook_event_name?: unknown } | null)?.hook_event_name;
  return isGuardEvent(event) ? denyAnswer(event, reason) : {};
}

/** What the Agent SDK runtime adds to its options: the same hook in process, and the static rules. */
export function claudeSdkOptions(rules: OfficeRules, platform: NodeJS.Platform, onDeny: (denied: Denial, call: { tool: string; toolUseId: string; subagent: boolean }) => void): Pick<Options, 'hooks' | 'settings'> {
  const guard: HookCallbackMatcher = {
    hooks: [async (input, toolUseId) => {
      const { answer, denied } = toolGuard('claude', rules, input, platform);
      if (denied) onDeny(denied, { tool: 'tool_name' in input ? String(input.tool_name) : '', toolUseId: toolUseId ?? '', subagent: !!input.agent_id });
      return answer;
    }],
    timeout: 30,
    onFailure: 'block',
  };
  return { hooks: Object.fromEntries(GUARD_EVENTS.map((event) => [event, [guard]])), settings: claudeRuleSettings(rules, platform) };
}

/** The Agent SDK's permission questions, asked only where Claude Code's own checks overrule the hook: the same rules. */
export function claudeCanUseTool(rules: OfficeRules, platform: NodeJS.Platform = process.platform): CanUseTool {
  return async (toolName, input) => {
    const verdict = judge(rules, claudeCalls(toolName, input), platform, officeAddress());
    return verdict.allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: verdict.reason };
  };
}

/** A session's rules; one started without any gets its kind's, with both main and master protected. */
export function sessionRulesOf(opts: {
  rules?: OfficeRules;
  role: AgentRole;
  task?: AgentTask | null;
  cwd: string;
  env?: Record<string, string>;
  additionalDirectories: string[];
}): OfficeRules {
  if (opts.rules) return opts.rules;
  debugLog('rules', 'no rules, using defaults', { cwd: opts.cwd });
  return sessionRules({ role: opts.role, task: opts.task, defaultBranch: '', workDir: opts.cwd, temp: opts.env?.TMP ?? null, readOnlyDirs: opts.additionalDirectories });
}
