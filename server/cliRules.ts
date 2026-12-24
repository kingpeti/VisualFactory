import fs from 'node:fs';
import path from 'node:path';
import type { CanUseTool, HookCallbackMatcher, Options, Settings, SyncHookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { AgentCli } from '../shared/types.ts';
import type { SessionOptions } from './agentRunner.ts';
import { debugLog } from './log.ts';
import { checkToolCalls, isInside, normalizePath, sessionRules, type Denial, type OfficeRules, type ToolCall, type Verdict } from './officeRules.ts';

// The office rules (officeRules.ts) in a CLI's own terms: its tool calls as ToolCalls, the verdict as its hook's answer,
// and static rules in its settings as a backstop. Claude Code only so far: Codex and OpenCode still get every call approved.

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
  // A server's name can hold `__` itself: every reading of the name is checked.
  const names = toolName.startsWith('mcp__') ? toolName.slice('mcp__'.length).split('__') : [];
  if (names.length > 1) return names.slice(1).map((_name, index) => ({ kind: 'mcp', server: names.slice(0, index + 1).join('__'), tool: names.slice(index + 1).join('__') }));
  return [{ kind: 'other', name: toolName }];
}

/**
 * A path as the rules spell its folder. Claude Code may name a file by its real path where the office's folder is
 * reached through a link (a home on another drive, macOS's /tmp).
 */
function asRulesSpell(target: string, rules: OfficeRules, platform: NodeJS.Platform): string {
  for (const root of [...rules.readOnlyDirs, rules.workDir, ...rules.writable]) {
    try {
      const real = fs.realpathSync.native(root);
      if (path.isAbsolute(target) && !isInside(target, root, platform) && isInside(target, real, platform)) return path.join(root, path.relative(real, normalizePath(target, platform)));
    } catch {
      // not there (yet)
    }
  }
  return target;
}

function judge(rules: OfficeRules, toolName: string, input: Record<string, unknown>, platform: NodeJS.Platform): Verdict {
  const calls = claudeToolCalls(toolName, input).map((call) => (call.kind === 'write' ? { ...call, path: asRulesSpell(call.path, rules, platform) } : call));
  return checkToolCalls(rules, calls, platform);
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

// ---------- the CEO, read-only ----------

/** Claude Code's tools the CEO goes without: the shells, and every one that writes a file. */
export const CLAUDE_CEO_DENIED_TOOLS = ['Bash', 'PowerShell', ...WRITE_TOOLS.keys()];

/** What a Codex CEO goes without: subagents (by an older name), ChatGPT's connectors, plugins, and its tools for files. */
const CODEX_CEO_FEATURES_OFF = ['shell_tool', 'multi_agent', 'apps', 'plugins', 'image_generation', 'view_image'];

/**
 * A Codex CEO's flags. It also gets none of Codex's own worktrees, which it makes whatever the sandbox says. The sandbox
 * refuses the patches its edit tool would still apply, and it can't stop to ask. On Windows the sandbox is the one that
 * needs no administrator to set it up. The manager's own MCP servers are codexServersOff's (clis.ts).
 */
export function codexCeoArgs(win: boolean): string[] {
  return [
    ...CODEX_CEO_FEATURES_OFF.flatMap((feature) => ['-c', `features.${feature}=false`]),
    '-c', 'agents.enabled=false',
    '-c', 'mcp_servers.codex_worktrees={command="none",enabled=false}',
    '-c', 'tool_output_token_limit=25000', // as much as Claude Code takes: it cuts the middle out of a longer answer
    ...(win ? ['-c', 'windows.sandbox="unelevated"'] : []),
    '--sandbox', 'read-only',
    '--ask-for-approval', 'never',
  ];
}

// ---------- settings and hooks ----------

/**
 * The rules in Claude Code's settings (--settings, or the SDK's `settings`). blockWrites also refuses what a link leads
 * out of the working folders, which the policy can't see. Not denyInsteadOfPrompting: it would turn the manager's own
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
 * Whether the office checks a session's every tool call: Claude Code on this computer so far. Codex's hook program drops
 * the answer, and a Box's hook approves every call by itself.
 */
export const isEnforced = (cli: AgentCli, inBox: boolean): boolean => cli === 'claude' && !inBox;

/** PreToolUse's answer to a call the rules allow: nobody may be watching to answer a permission question. */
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
});

/** The answer to a guard event's hook, and the denial to show when the rules refuse the call. */
export function claudeGuard(rules: OfficeRules, body: unknown, platform: NodeJS.Platform = process.platform): { answer: GuardAnswer; denied: Denial | null } {
  const event = (body as { hook_event_name?: unknown } | null)?.hook_event_name === 'PreSkillShellCommand' ? 'PreSkillShellCommand' : 'PreToolUse';
  const call = guardBody.safeParse(body);
  if (!call.success) {
    const denied: Denial = { allow: false, rule: 'unreadable', reason: "Office rule: the office couldn't read this tool call. Try it again, or do the step another way." };
    return { answer: denyAnswer(event, denied.reason), denied };
  }
  const verdict = judge(rules, call.data.tool_name, call.data.tool_input, platform);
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
      const { answer, denied } = claudeGuard(rules, input, platform);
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
    const verdict = judge(rules, toolName, input, platform);
    return verdict.allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: verdict.reason };
  };
}

/** A session's rules; one started without any gets its kind's, with both main and master protected. */
export function sessionRulesOf(opts: Pick<SessionOptions, 'rules' | 'role' | 'task' | 'cwd' | 'env' | 'additionalDirectories'>): OfficeRules {
  if (opts.rules) return opts.rules;
  debugLog('rules', 'no rules, using defaults', { cwd: opts.cwd });
  return sessionRules({ role: opts.role, task: opts.task, defaultBranch: '', workDir: opts.cwd, temp: opts.env?.TMP ?? null, readOnlyDirs: opts.additionalDirectories });
}
