import fs from 'node:fs';
import path from 'node:path';
import type { CanUseTool, HookCallbackMatcher, Options, Settings, SyncHookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { AgentCli } from '../shared/types.ts';
import type { LogEntry, SessionOptions } from './agentRunner.ts';
import { debugLog } from './log.ts';
import { checkToolCalls, contains, normalizePath, outsideShape, sessionRules, type Denial, type OfficeRules, type RulesKind, type ToolCall, type Verdict } from './officeRules.ts';
import { versionAtLeast } from './versions.ts';

// The office rules (officeRules.ts) in a CLI's own terms: its tool calls as ToolCalls, the verdict as its hook's answer,
// and static rules in its settings as a backstop. Claude Code and Codex so far: OpenCode still gets every call approved.

/** The office's MCP server in OpenCode, whose tools are `<server>_<tool>`: a name that none of the manager's own servers has. */
export const OPENCODE_OFFICE = 'cubefarm';

/** What a CLI calls one of the CEO's office tools. */
export const officeToolName = (cli: AgentCli, tool: string): string => (cli === 'opencode' ? `${OPENCODE_OFFICE}_${tool}` : `mcp__office__${tool}`);

/** OpenCode's: the last rule that fits a call decides. */
interface OpenCodePermission {
  action: string;
  resource: string;
  effect: 'allow' | 'deny';
}

/**
 * OpenCode's permission rules for the agents. `--auto` approves what isn't denied; a question would wait for somebody
 * to answer it. The office's own rules don't reach OpenCode yet.
 */
export const opencodePermissions = (): OpenCodePermission[] => [{ action: 'question', resource: '*', effect: 'deny' }];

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

/** One Claude Code tool call for checkToolCalls. A missing command or path becomes '', which the policy refuses. */
export function claudeToolCalls(toolName: string, input: Record<string, unknown>): ToolCall[] {
  const text = (key: string): string => {
    const value = input[key];
    return typeof value === 'string' ? value : '';
  };
  if (toolName === 'Bash') return [{ kind: 'shell', shell: 'bash', command: text('command') }];
  if (toolName === 'PowerShell') return [{ kind: 'shell', shell: 'powershell', command: text('command') }];
  const pathInput = WRITE_TOOLS.get(toolName);
  if (pathInput) return [{ kind: 'write', path: text(pathInput) }];
  return serverToolCalls(toolName);
}

/** An MCP server's tool, or one the rules don't know. A server's name can hold `__` itself: every reading of the name is checked. */
function serverToolCalls(toolName: string): ToolCall[] {
  const names = toolName.startsWith('mcp__') ? toolName.slice('mcp__'.length).split('__') : [];
  if (names.length > 1) return names.slice(1).map((_name, index) => ({ kind: 'mcp', server: names.slice(0, index + 1).join('__'), tool: names.slice(index + 1).join('__') }));
  return [{ kind: 'other', name: toolName }];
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

/**
 * One Codex tool call for checkToolCalls. Its command tool is `Bash` to a hook, whatever shell runs the line, and a patch
 * may come as a tool of its own or as a shell line's only heredoc, where only its files are judged: its text is no
 * command. With anything else in the line (a `cd`, for one) nobody can tell which files it changes, so it is refused.
 */
export function codexToolCalls(toolName: string, input: Record<string, unknown>, cwd: string, platform: NodeJS.Platform): ToolCall[] {
  const text = typeof input.command === 'string' ? input.command : '';
  // Off Windows `..` stays, for `written` to judge.
  const inFolder = (folder: string, name: string) => (platform === 'win32' ? path.win32.resolve(folder, name) : path.posix.isAbsolute(name) ? name : `${folder}/${name}`);
  const writes = (patch: string, folder: string): ToolCall[] => {
    const files = patchFiles(patch).map((file) => inFolder(folder, file));
    return (files.length ? files : ['']).map((file) => ({ kind: 'write', path: file }));
  };
  if (toolName === 'apply_patch') return writes(text, cwd);
  if (toolName !== 'Bash') return serverToolCalls(toolName);
  const alone = PATCH_LINE.exec(text);
  // Only with one heredoc: what follows an earlier end of it is a command again.
  if (alone && !alone[6].split('\n').some((line) => line.trim() === alone[5])) {
    const folder = alone[1] ?? alone[2] ?? alone[3];
    return writes(alone[6], folder ? inFolder(cwd, folder) : cwd);
  }
  return [{ kind: 'shell', shell: platform === 'win32' ? 'windows' : 'bash', command: text }, ...(/\bapply_?patch\b/i.test(text) && patchFiles(text).length ? writes('', cwd) : [])];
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

function judge(rules: OfficeRules, calls: ToolCall[], platform: NodeJS.Platform): Verdict {
  const follows = platform === process.platform; // the tests judge the other platforms' paths too
  return checkToolCalls(rules, calls.flatMap((call): ToolCall[] => (follows && call.kind === 'write' ? written(call.path, rules, platform).map((file) => ({ ...call, path: file })) : [call])), platform);
}

// ---------- static rules ----------

const SHELL_DENIALS = [
  'gh pr merge *', 'gh pr review *',
  'gh release create *', 'gh release delete *', 'gh release edit *', 'gh release upload *',
  'gh workflow run *', 'gh workflow enable *', 'gh workflow disable *',
  'gh repo delete *', 'gh repo edit *', 'gh repo rename *', 'gh repo archive *', 'gh repo sync *',
  'gh auth token *', 'git credential fill *',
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

/**
 * Whether the office checks a session's every tool call: Claude Code and Codex on this computer so far. OpenCode doesn't
 * ask, and a Box's hook approves every call by itself.
 */
export const isEnforced = (cli: AgentCli, inBox: boolean): boolean => cli !== 'opencode' && !inBox;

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
});

/** The answer to a guard event's hook, and the denial to show when the rules refuse the call. */
export function toolGuard(cli: AgentCli, rules: OfficeRules, body: unknown, platform: NodeJS.Platform = process.platform): { answer: GuardAnswer; denied: Denial | null } {
  const event = (body as { hook_event_name?: unknown } | null)?.hook_event_name === 'PreSkillShellCommand' ? 'PreSkillShellCommand' : 'PreToolUse';
  const call = guardBody.safeParse(body);
  if (!call.success) {
    const denied: Denial = { allow: false, rule: 'unreadable', reason: "Office rule: the office couldn't read this tool call. Try it again, or do the step another way." };
    return { answer: denyAnswer(event, denied.reason), denied };
  }
  const { tool_name: tool, tool_input: input, cwd } = call.data;
  const verdict = judge(rules, cli === 'codex' ? codexToolCalls(tool, input, cwd ?? rules.workDir, platform) : claudeToolCalls(tool, input), platform);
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
    const verdict = judge(rules, claudeToolCalls(toolName, input), platform);
    return verdict.allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: verdict.reason };
  };
}

/** A session's rules; one started without any gets its kind's, with both main and master protected. */
export function sessionRulesOf(opts: Pick<SessionOptions, 'rules' | 'role' | 'task' | 'cwd' | 'env' | 'additionalDirectories'>): OfficeRules {
  if (opts.rules) return opts.rules;
  debugLog('rules', 'no rules, using defaults', { cwd: opts.cwd });
  return sessionRules({ role: opts.role, task: opts.task, defaultBranch: '', workDir: opts.cwd, temp: opts.env?.TMP ?? null, readOnlyDirs: opts.additionalDirectories });
}
