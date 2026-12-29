import fs from 'node:fs';
import path from 'node:path';
import { query, type Options, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentCli, AgentRole, AgentTask, EffortLevel, LogKind } from '../shared/types.ts';
import type { BoxTarget } from '#cloud/boxCli.ts';
import type { OfficeTools } from './ceo.ts';
import type { UsageWarning } from '#pipeline/pacing.ts';
import type { AgentTerminal } from '#terminal/terminal.ts';
import { browserProblem, playwrightMcp } from './browser.ts';
import { CLAUDE_CEO_DENIED_TOOLS, claudeAddDirs, claudeCanUseTool, claudeSdkOptions, sessionRulesOf } from './cliRules.ts';
import { CROSS_TURN_TOOLS } from './clis.ts';
import { VERSION } from '#core/config.ts';
import { gitGuardProblem, localGitGuardEnv, prepareGitGuard } from '#rules/gitGuard.ts';
import { debugLog } from '#core/log.ts';
import { denialLine, type OfficeRules } from '#rules/officeRules.ts';

// One Claude Code instance (via the Claude Agent SDK) on one task (building an issue, testing or fixing a PR) in its own git worktree.
// The CEO runs through here too, with the office tools instead of a shell.

export interface SessionOptions {
  cwd: string;
  prompt: string;
  systemAppend: string;
  model: string; // e.g. 'claude-opus-5-5'
  effort: EffortLevel;
  browserTesting: boolean;
  additionalDirectories: string[]; // read-only reference clones of linked repos
  role: AgentRole;
  /** The task the session is for (an agent's: building an issue, testing a PR or fixing one); null or absent for the CEO. */
  task?: AgentTask | null;
  /** The agent's machine's environment (its temp folder), on top of the office's. */
  env?: Record<string, string>;
  /** JSON schema for a structured final answer (QA reports). */
  outputSchema?: Record<string, unknown>;
  resumeSessionId?: string;
  /** The CEO's in-process MCP server (mcp__office__*). */
  office?: OfficeTools;
  /** The terminal runtime: the agent's terminal and the CLI to run in it. Without one: an Agent SDK session. */
  terminal?: AgentTerminal;
  cli?: AgentCli;
  /** Who and on what, for the CLI's session name and status line, e.g. "Ada · #12 Add dark mode". */
  label?: string;
  /** Leave the CLI waiting at its prompt when the task is done, for the manager and for follow-ups. */
  keepAlive?: boolean;
  /** The prompt was typed at the CLI's prompt by the manager: it's already running, so it isn't sent again. */
  typed?: boolean;
  /** Whose terminal it is (the terminal keeper holds this, for the office that picks the CLI up after a restart). */
  agentId?: string;
  /** Follow the session of the CLI still running in the terminal after the office restarted; start nothing. */
  reattach?: boolean;
  /** A cloud agent's: the CLI runs in their Upstash Box (docs/cloud.md), always in the terminal runtime. */
  box?: BoxTarget;
  /** What the session may not do (officeRules.ts); see sessionRulesOf for one without. */
  rules?: OfficeRules;
}

export interface LogEntry {
  kind: LogKind;
  text: string;
  tool?: string;
}

export interface SessionResult {
  ok: boolean;
  text: string;
  costUsd: number;
  turns: number;
  errors: string[];
  structured?: unknown;
  /** The manager interrupted the turn in the agent's terminal (Esc). */
  interrupted?: boolean;
  /** A cloud agent's CLI isn't signed in, or its login expired: the task waits for the manager to sign it in again. */
  signedOut?: boolean;
  /** signedOut before the CLI took its prompt: no conversation has that. */
  unheard?: boolean;
  /** The OpenCode on this computer is one the office doesn't run (too old, or its version can't be read): nothing started, so the task has no strike coming. */
  cliRefused?: boolean;
}

export interface SessionCallbacks {
  log(entries: LogEntry[]): void;
  tool(name: string | null): void;
  /** The session to resume next time; null: there's none to resume (the next session starts a new one). */
  /** The conversation that has the prompt; null: the one to resume is gone. Told once the prompt was taken, or a turn ended. */
  sessionId(id: string | null): void;
  browserUrl(url: string): void;
  screenshot(data: Buffer, mime: string): void;
  /** The final text of each turn: the reply to the prompt and to every message sent while it ran. */
  turn?(text: string): void;
  /** Claude turned the session away for the subscription's usage limit (epoch ms when it resets, if known). */
  limited?(resetsAt: number | null): void;
  /** Claude warned that the subscription's usage is getting high (not while on overage). */
  usageWarning?(info: UsageWarning): void;
  finished(result: SessionResult): void;
}

export interface SessionHandle {
  /** Throws an HttpError in a CLI at work without the git guard, which takes no new message (cliRunner.ts). */
  send(text: string): void;
  stop(): void;
}

/** Async queue used as the streaming-input prompt so the manager can message a running agent. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiters: ((r: IteratorResult<SDKUserMessage>) => void)[] = [];
  private closed = false;

  push(text: string) {
    if (this.closed) return;
    const msg: SDKUserMessage = { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: msg, done: false });
    else this.items.push(msg);
  }

  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

// ---------- screenshots ----------

/**
 * A Playwright screenshot saved to a file (browser_take_screenshot with a filename) comes back as a link, not an
 * image: the file, read from the agent's worktree, so it still counts as QA evidence.
 */
export function screenshotFile(cwd: string, text: string): { data: Buffer; mime: string } | null {
  const file = text.match(/\]\(([^)\s]+\.(png|jpe?g))\)/i);
  if (!file) return null;
  try {
    return { data: fs.readFileSync(path.resolve(cwd, file[1])), mime: /png$/i.test(file[2]) ? 'image/png' : 'image/jpeg' };
  } catch {
    return null;
  }
}

const IMAGE_MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

/**
 * Screenshots in a browser's output folder that aren't in `seen` yet, oldest first (Playwright names them
 * page-<timestamp>). Files changed in the last second may still be being written, so they wait for the next look.
 */
export function newScreenshots(dir: string, seen: Set<string>, now = Date.now()): { name: string; file: string; mime: string }[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const found: { name: string; file: string; mime: string }[] = [];
  for (const name of names.sort()) {
    const mime = IMAGE_MIME[path.extname(name).toLowerCase()];
    const file = path.join(dir, name);
    if (!mime || seen.has(name)) continue;
    try {
      if (now - fs.statSync(file).mtimeMs < 1000) continue;
    } catch {
      continue;
    }
    found.push({ name, file, mime });
  }
  return found;
}

// ---------- formatting the stream into terminal lines ----------

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function rel(cwd: string, p: unknown) {
  const s = String(p ?? '');
  if (!s) return '';
  const r = path.relative(cwd, path.resolve(cwd, s)); // a relative path (Codex's patches) is the agent's, not ours
  return r && !r.startsWith('..') ? r.replaceAll('\\', '/') : s;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Agents often prefix commands with `cd "<worktree>" &&` and print absolute paths; show them relative instead. */
export function tidyPaths(cwd: string, text: string): string {
  let out = text;
  for (const v of new Set([cwd, cwd.replaceAll('\\', '/')])) {
    out = out.replace(new RegExp(`^cd\\s+"?${escapeRe(v)}"?\\s*(&&|;)\\s*`, 'i'), '');
    out = out.replace(new RegExp(`${escapeRe(v)}[\\\\/]?`, 'gi'), './');
  }
  return out;
}

type ToolInput = Record<string, unknown>;

const shellLine = (cwd: string, input: ToolInput) => `$ ${clip(tidyPaths(cwd, String(input.command ?? '')).split('\n')[0], 220)}`;

/** Codex's file edits: "*** Add File: a.ts", "*** Update File: b.ts", "*** Delete File: c.ts" */
function patchLine(cwd: string, input: ToolInput): string {
  const files = [...String(input.command ?? '').matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)].map((m) => `${m[1] === 'Update' ? '' : `${m[1].toLowerCase()} `}${rel(cwd, m[2].trim())}`);
  return `Edit ${clip(files.join(', ') || 'files', 200)}`;
}

/** The log line of each tool a CLI has of its own. */
const TOOL_LINES = new Map<string, (cwd: string, input: ToolInput) => string>([
  ['Bash', shellLine],
  ['PowerShell', shellLine],
  ['shell', shellLine], // OpenCode's, as are write and edit
  ['Read', (cwd, input) => `Read ${rel(cwd, input.file_path)}`],
  ['Write', (cwd, input) => `Write ${rel(cwd, input.file_path)}`],
  ['write', (cwd, input) => `Write ${rel(cwd, input.path)}`],
  ['Edit', (cwd, input) => `Edit ${rel(cwd, input.file_path)}`],
  ['MultiEdit', (cwd, input) => `Edit ${rel(cwd, input.file_path)}`],
  ['edit', (cwd, input) => `Edit ${rel(cwd, input.path)}`],
  ['Glob', (_cwd, input) => `Glob ${input.pattern}`],
  ['Grep', (_cwd, input) => `Grep "${clip(String(input.pattern ?? ''), 80)}"`],
  ['WebFetch', (_cwd, input) => `Fetch ${input.url}`],
  ['WebSearch', (_cwd, input) => `Search "${input.query}"`],
  ['Task', (_cwd, input) => `Subagent: ${input.description ?? ''}`],
  ['Agent', (_cwd, input) => `Subagent: ${input.description ?? ''}`],
  ['TodoWrite', () => 'Update todo list'],
  ['ToolSearch', (_cwd, input) => `Load tools ${String(input.query ?? '').replace(/^select:/, '')}`],
  ['apply_patch', patchLine],
]);

export function describeTool(cwd: string, name: string, input: ToolInput): string {
  const line = TOOL_LINES.get(name);
  if (line) return line(cwd, input);
  if (name.startsWith('mcp__playwright__')) {
    const action = name.replace('mcp__playwright__browser_', '').replace('mcp__playwright__', '');
    const detail = input.url ?? input.element ?? input.text ?? '';
    return `🌐 ${action}${detail ? ` ${clip(String(detail), 120)}` : ''}`;
  }
  if (name.startsWith('mcp__office__')) return describeOfficeTool(name.slice('mcp__office__'.length), input);
  return `${name}(${clip(JSON.stringify(input), 140)})`;
}

export function describeOfficeTool(action: string, input: Record<string, unknown>): string {
  const floor = input.floor != null ? ` → floor ${input.floor}` : '';
  switch (action) {
    case 'company_status':
      return '🏢 company_status';
    case 'agent_detail':
      return `🔎 agent_detail ${String(input.agent_id ?? '')}`;
    case 'set_floor_profile':
      return `🗂️ set_floor_profile${floor}${input.summary ? `: ${clip(String(input.summary), 90)}` : ''}`;
    case 'scale_team':
      return `📈 scale_team floor ${String(input.floor ?? '?')} → ${String(input.size ?? '?')}${input.reason ? `: ${clip(String(input.reason), 90)}` : ''}`;
    case 'configure_agent': {
      const set = [input.cli, input.model, input.effort].filter((x) => typeof x === 'string' && x !== '');
      return `⚙️ configure_agent ${String(input.agent_id ?? '')}${set.length ? `: ${set.join(' · ')}` : ''}`;
    }
    case 'file_issue':
      return `📝 file_issue "${clip(String(input.title ?? ''), 70)}"${floor}`;
    case 'set_dependencies':
      return `🔗 set_dependencies #${String(input.number ?? '?')}${floor}${Array.isArray(input.depends_on) ? ` · depends on ${input.depends_on.map((n) => `#${n}`).join(', ') || 'nothing'}` : ''}`;
    case 'close_issue':
      return `🗂️ close_issue #${String(input.number ?? '?')}${floor}`;
    case 'retry_qa':
      return `🔁 retry_qa PR #${String(input.pr ?? '?')}${floor}`;
    case 'send_back':
      return `↩️ send_back PR #${String(input.pr ?? '?')}${floor}`;
    case 'rerun_checks':
      return `🔄 rerun_checks PR #${String(input.pr ?? '?')}${floor}`;
    case 'close_pull':
      return `🗂️ close_pull PR #${String(input.pr ?? '?')}${floor}`;
    case 'list_directory':
      return `📂 list_directory ${String(input.path ?? '')}`;
    case 'read_file':
      return `📄 read_file ${String(input.path ?? '')}${input.offset ? ` from ${String(input.offset)}` : ''}`;
    case 'save_notes':
      return `🗒️ save_notes (${String(input.content ?? '').length} characters)`;
    case 'escalate':
      return `📣 escalate PR #${String(input.pr ?? '?')}${floor}${input.reason ? `: ${clip(String(input.reason), 90)}` : ''}`;
  }
  return `🏢 ${action}(${clip(JSON.stringify(input), 120)})`;
}

export function todoLines(input: Record<string, unknown>): LogEntry[] {
  const todos = Array.isArray(input.todos) ? (input.todos as { content?: string; status?: string }[]) : [];
  return todos.slice(0, 12).map((t) => ({
    kind: 'result' as const,
    text: `  ${t.status === 'completed' ? '☒' : t.status === 'in_progress' ? '◐' : '☐'} ${clip(t.content ?? '', 150)}`,
  }));
}

export function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b): b is { type: 'text'; text: string } => b?.type === 'text')
      .map((b) => b.text)
      .join('\n');
  }
  return '';
}

const lineCount = (text: string) => text.replace(/\r/g, '').split('\n').filter((l) => l.trim() !== '').length;

export function summariseResult(cwd: string, tool: string, text: string): LogEntry[] {
  // Claude Code-style one-liners for the chatty file tools
  if (tool === 'Edit' || tool === 'MultiEdit' || tool === 'NotebookEdit') return [{ kind: 'result', text: '  ⎿ Updated' }];
  if (tool === 'apply_patch' && /Success\. Updated the following files/.test(text)) return [{ kind: 'result', text: '  ⎿ Updated' }];
  if (tool === 'Write') return [{ kind: 'result', text: '  ⎿ Saved' }];
  if (tool === 'Read') return [{ kind: 'result', text: `  ⎿ Read ${lineCount(text)} lines` }];
  if (tool === 'Glob') return [{ kind: 'result', text: `  ⎿ Found ${lineCount(text)} files` }];
  const lines = tidyPaths(cwd, text).replace(/\r/g, '').split('\n').filter((l) => l.trim() !== '');
  if (lines.length === 0) return [{ kind: 'result', text: '  ⎿ (no output)' }];
  const shown = lines.slice(0, 3).map((l, i) => ({ kind: 'result' as const, text: `${i === 0 ? '  ⎿ ' : '    '}${clip(l, 170)}` }));
  if (lines.length > 3) shown.push({ kind: 'result', text: `    … +${lines.length - 3} lines` });
  return shown;
}

// ---------- the session ----------

export function startSession(opts: SessionOptions, callbacks: SessionCallbacks): SessionHandle {
  let done = false;
  const cb: SessionCallbacks = {
    ...callbacks,
    finished: (r) => {
      if (done) return;
      done = true;
      callbacks.finished(r);
    },
  };
  const input = new InputQueue();
  const abort = new AbortController();
  let pendingTurns = 1;
  let stopped = false;
  let lastCost = 0;
  let lastTurns = 0;
  const toolNames = new Map<string, string>();

  input.push(opts.prompt);

  // Each agent must be a clean Claude Code instance on the subscription Claude Code is logged into.
  // Drop API keys (they would switch billing to the API) and any CLAUDE_* / ANTHROPIC_* variables
  // inherited from a parent Claude Code session (base URL proxies, session sockets, effort overrides…).
  const baseEnv: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(ANTHROPIC_|CLAUDE)/i.test(name) && name !== 'CLAUDE_CONFIG_DIR') continue;
    baseEnv[name] = value;
  }
  Object.assign(baseEnv, opts.env);
  baseEnv.CLAUDE_AGENT_SDK_CLIENT_APP = `cubefarm/${VERSION}`;

  const mcpServers: Options['mcpServers'] = {};
  if (opts.browserTesting) {
    const browser = playwrightMcp();
    if (browser) mcpServers.playwright = browser;
    const problem = browserProblem(browser);
    if (problem) cb.log([{ kind: 'error', text: problem }]);
  }
  if (opts.office) mcpServers.office = opts.office.server;
  // The CEO reads repositories and acts through the office tools; it never runs commands or writes files.
  const disallowedTools = ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'ExitWorktree', ...CROSS_TURN_TOOLS];
  if (opts.role === 'ceo') disallowedTools.push(...CLAUDE_CEO_DENIED_TOOLS);

  // Agents work like the manager's own CLI, but nobody may be watching to answer a permission question: the hook allows
  // every tool call an office rule doesn't refuse. canUseTool answers only where Claude Code would still ask.
  const rules = sessionRulesOf(opts);
  const guardIssue = gitGuardProblem(prepareGitGuard(), rules.kind);
  if (guardIssue) cb.log([{ kind: 'error', text: guardIssue }]);
  const env = localGitGuardEnv(baseEnv, rules, opts.role === 'ceo' ? [opts.cwd] : [opts.cwd, ...opts.additionalDirectories]); // git's own guard
  debugLog('gitguard', 'session env', { agentId: opts.agentId, cli: 'claude', kind: rules.kind, defaultBranch: rules.defaultBranch, box: false });
  const refused = new Set<string>(); // tool calls the rules refused: said once, not again as the tool's error

  const options: Options = {
    cwd: opts.cwd,
    additionalDirectories: claudeAddDirs(opts.additionalDirectories, rules),
    abortController: abort,
    env,
    model: opts.model || undefined,
    effort: opts.effort,
    // The manager's own setup (settings, skills, plugins, MCP servers, connectors), plus the office's servers below.
    settingSources: ['user', 'project', 'local'],
    systemPrompt: { type: 'preset', preset: 'claude_code', append: opts.systemAppend },
    mcpServers,
    disallowedTools,
    ...(opts.role === 'ceo' ? { strictMcpConfig: true, allowedTools: ['Glob', 'Grep'] } : {}), // as in launchArgs (clis.ts)
    resume: opts.resumeSessionId,
    stderr: (data) => {
      const line = data.trim();
      if (line && /error|fail/i.test(line)) cb.log([{ kind: 'error', text: clip(line, 200) }]);
    },
    permissionMode: 'acceptEdits',
    canUseTool: claudeCanUseTool(rules),
    ...claudeSdkOptions(rules, process.platform, (denied, call) => {
      if (!call.subagent) refused.add(call.toolUseId);
      cb.log([{ kind: 'error', text: denialLine(denied.reason) }]);
      debugLog('rules', 'denied', { agentId: opts.agentId, cli: 'claude', kind: rules.kind, tool: call.tool, rule: denied.rule, subagent: call.subagent });
    }),
    ...(opts.outputSchema ? { outputFormat: { type: 'json_schema' as const, schema: opts.outputSchema } } : {}),
  };

  // The office's prompts are answered one result each. See the 'result' case for results that answer none of them.
  let emptyTurn: NodeJS.Timeout | undefined;
  const answered = (msg: Extract<SDKMessage, { type: 'result' }>) => {
    pendingTurns -= 1;
    if (pendingTurns > 0) return;
    input.close();
    const ok = msg.subtype === 'success' && !msg.is_error;
    cb.finished({
      ok,
      text: msg.subtype === 'success' ? msg.result : '',
      costUsd: lastCost,
      turns: lastTurns,
      errors: msg.subtype === 'success' ? [] : msg.errors,
      structured: msg.subtype === 'success' ? msg.structured_output : undefined,
    });
  };

  const handle = (msg: SDKMessage) => {
    clearTimeout(emptyTurn);
    if (done && msg.type === 'assistant' && !stopped) {
      // The office already treated this session as finished and no longer follows it.
      stopped = true;
      cb.log([{ kind: 'system', text: '■ This session kept working after it had finished, so it was stopped.' }]);
      abort.abort();
      return;
    }
    switch (msg.type) {
      case 'system': {
        if (msg.subtype === 'init') {
          cb.sessionId(msg.session_id);
          const mcp = msg.mcp_servers.map((s) => `${s.name}:${s.status}`).join(', ');
          cb.log([
            { kind: 'system', text: `✻ Claude Code ${msg.claude_code_version} · ${msg.model} · ${msg.effort ?? opts.effort} effort` },
            { kind: 'system', text: `  cwd ${msg.cwd}${mcp ? ` · mcp ${mcp}` : ''}` },
          ]);
        } else if (msg.subtype === 'api_retry') {
          cb.log([{ kind: 'system', text: `… API retry ${msg.attempt}/${msg.max_retries} in ${Math.round(msg.retry_delay_ms / 1000)}s` }]);
        } else if (msg.subtype === 'compact_boundary') {
          cb.log([{ kind: 'system', text: '✻ Conversation compacted' }]);
        }
        break;
      }
      case 'rate_limit_event': {
        const info = msg.rate_limit_info;
        if (info.status !== 'allowed') {
          const when = info.resetsAt ? new Date(info.resetsAt * 1000).toLocaleTimeString() : 'later';
          cb.log([{ kind: 'error', text: `⚠ Subscription usage ${info.status === 'rejected' ? 'limit reached' : 'warning'} (${info.rateLimitType ?? 'limit'}) · resets ${when}` }]);
          const overage = info.isUsingOverage || info.overageStatus === 'allowed' || info.overageStatus === 'allowed_warning';
          if (info.status === 'rejected' && !overage) cb.limited?.(info.resetsAt ? info.resetsAt * 1000 : null);
          if (info.status === 'allowed_warning' && !overage) {
            cb.usageWarning?.({ resetsAt: info.resetsAt ? info.resetsAt * 1000 : null, rateLimitType: info.rateLimitType ?? null, utilization: info.utilization ?? null });
          }
        }
        break;
      }
      case 'assistant': {
        if (msg.parent_tool_use_id) break; // subagent chatter stays off the main screen
        const out: LogEntry[] = [];
        for (const block of msg.message.content) {
          if (block.type === 'text' && block.text.trim()) {
            const lines = block.text.trim().split('\n');
            lines.slice(0, 30).forEach((l, i) => out.push({ kind: 'text', text: `${i === 0 ? '● ' : '  '}${l}` }));
            if (lines.length > 30) out.push({ kind: 'text', text: `  … (${lines.length - 30} more lines)` });
          } else if (block.type === 'thinking') {
            out.push({ kind: 'thinking', text: '✻ Thinking…' });
          } else if (block.type === 'tool_use') {
            const toolInput = (block.input ?? {}) as Record<string, unknown>;
            toolNames.set(block.id, block.name);
            out.push({ kind: 'tool', tool: block.name, text: `⏺ ${describeTool(opts.cwd, block.name, toolInput)}` });
            if (block.name === 'TodoWrite') out.push(...todoLines(toolInput));
            cb.tool(block.name);
            if (block.name === 'mcp__playwright__browser_navigate' && typeof toolInput.url === 'string') cb.browserUrl(toolInput.url);
          }
        }
        if (out.length) cb.log(out);
        break;
      }
      case 'user': {
        if (msg.parent_tool_use_id) break;
        const content = msg.message.content;
        if (!Array.isArray(content)) break;
        const out: LogEntry[] = [];
        for (const block of content) {
          if (block.type !== 'tool_result') continue;
          const name = toolNames.get(block.tool_use_id) ?? '';
          const text = resultText(block.content);
          let images = 0;
          if (Array.isArray(block.content)) {
            for (const part of block.content) {
              if (part.type === 'image' && part.source.type === 'base64') {
                images += 1;
                cb.screenshot(Buffer.from(part.source.data, 'base64'), part.source.media_type);
              }
            }
          }
          const saved = name === 'mcp__playwright__browser_take_screenshot' && !images ? screenshotFile(opts.cwd, text) : null;
          if (saved) cb.screenshot(saved.data, saved.mime);
          if (name.startsWith('mcp__playwright__')) {
            const url = text.match(/Page URL:\s*(\S+)/);
            if (url) cb.browserUrl(url[1]);
          }
          if (name === 'TodoWrite' || refused.delete(block.tool_use_id)) continue;
          if (block.is_error) out.push({ kind: 'error', text: `  ⎿ ${clip(tidyPaths(opts.cwd, text).split('\n')[0] || 'Error', 200)}` });
          else out.push(...summariseResult(opts.cwd, name, text));
        }
        cb.tool(null);
        if (out.length) cb.log(out);
        break;
      }
      case 'result': {
        lastCost = msg.total_cost_usd;
        lastTurns = msg.num_turns;
        if (msg.subtype === 'success' && !msg.is_error && msg.num_turns === 0) {
          // A resumed session can first replay a turn left over from before an office restart: an empty "success"
          // that answers none of our prompts, with the real turn right behind it. Counting it ended the session
          // while the real turn ran on without its permission channel. If nothing follows, it was the answer.
          emptyTurn = setTimeout(() => answered(msg), 30_000);
          break;
        }
        if (msg.subtype === 'success' && !msg.is_error && msg.result.trim()) cb.turn?.(msg.result.trim());
        answered(msg);
        break;
      }
    }
  };

  (async () => {
    try {
      for await (const msg of query({ prompt: input, options })) handle(msg);
      if (pendingTurns > 0) {
        cb.finished({ ok: false, text: '', costUsd: lastCost, turns: lastTurns, errors: [stopped ? 'Stopped by manager' : 'Session ended unexpectedly'] });
      }
    } catch (err) {
      input.close();
      const message = stopped ? 'Stopped by manager' : err instanceof Error ? err.message : String(err);
      cb.finished({ ok: false, text: '', costUsd: lastCost, turns: lastTurns, errors: [message] });
    }
  })();

  return {
    send(text) {
      pendingTurns += 1;
      input.push(text);
    },
    stop() {
      stopped = true;
      clearTimeout(emptyTurn);
      input.close();
      abort.abort();
    },
  };
}
