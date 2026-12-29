import fs from 'node:fs';
import { clip, describeTool, summariseResult, tidyPaths, todoLines, type LogEntry, type SessionCallbacks, type SessionHandle, type SessionOptions, type SessionResult } from './agentRunner.ts';
import type { BoxTarget } from '#cloud/boxCli.ts';
import { CLAUDE_ALLOW, sessionRulesOf, toolGuard } from './cliRules.ts';
import { asksOffice, endLive, hasGuards, launchMark, lives, lostConversation, quietly, remember, resumableSession, toolInput, toolOutput, waitAtPrompt, type LiveCli } from './cliRunner.ts';
import { cliLabel, interruptions, signedOutScreen } from './clis.ts';
import { SessionShots, type ToolResult } from './cliShots.ts';
import { CliStart } from './cliStart.ts';
import { HttpError } from '#core/httpError.ts';
import { debugLog } from '#core/log.ts';
import { denialLine, type OfficeRules } from '#rules/officeRules.ts';
import type { Pty } from '#terminal/ptyClient.ts';
import type { AgentTerminal } from '#terminal/terminal.ts';
import type { AgentCli } from '../shared/types.ts';

// One office session in a CLI (cliRunner.ts): all the office knows of it, what the CLI reports, and how it ends. The fork
// split it from upstream's startCliSession (docs/fork.md).

/** After a turn ends the CLI may still pick up a queued message: only an idle prompt this long means it's done. */
const FINISH_GRACE_MS = 3000;
/** Claude's usage warning, the way the SDK's allowed_warning is used: pace new work from here. */
const USAGE_WARN_PCT = 90;

/** How a session ended, before its cost and turns are added. */
type Ending = Omit<SessionResult, 'costUsd' | 'turns'>;
/** What a CLI reports to the office, or the office's answer to it. */
type HookBody = Record<string, unknown>;

/** A hook's call: what a CLI reports at one of its events. */
interface Hook {
  event: string;
  body: HookBody;
  /** The tool it is about, if any. */
  tool: string;
  /** A subagent made it: those are kept off the log, unless they are refused. */
  subagent: boolean;
}

const readHook = (body: HookBody): Hook => ({
  event: String(body.hook_event_name ?? ''),
  body,
  tool: String(body.tool_name ?? ''),
  subagent: typeof body.agent_id === 'string' && body.agent_id !== '',
});

/** One of Claude's usage limits: how much of it is used, in percent, and when it resets (epoch ms; null: not told). */
interface UsageLimit {
  type: string;
  used: number;
  resetsAt: number | null;
}

/** The usage limits in what Claude Code gives its status line. */
function usageLimits(body: HookBody): UsageLimit[] {
  const limits = (body.rate_limits ?? {}) as Record<string, { used_percentage?: unknown; resets_at?: unknown } | null>;
  return Object.entries(limits).map(([type, limit]) => {
    const resets = Number(limit?.resets_at);
    return { type, used: Number(limit?.used_percentage), resetsAt: resets > 0 ? resets * 1000 : null };
  });
}

/** Whether a session was ended from outside, or its lost sign-in is known already. */
const wasCut = ({ errors, interrupted, signedOut }: Ending) => interrupted || signedOut || errors[0] === 'Stopped by manager';

const hostOf = (box: { boxId: string } | undefined): string | null => box?.boxId ?? null;

/** Whether the CLI is in the conversation this session is to go on with. */
const inSameConversation = (live: LiveCli, opts: SessionOptions): boolean => live.cli === (opts.cli ?? 'claude') && !!opts.resumeSessionId && live.resumeId === opts.resumeSessionId;

/**
 * A follow-up to the session a CLI is still waiting in picks that CLI up again, and so does an office that restarted
 * while it worked (reattach); anything else replaces it.
 */
function picksUp(live: LiveCli, opts: SessionOptions, rules: OfficeRules): boolean {
  if (!live.proc || live.session) return false;
  if (opts.reattach) return true;
  // One the manager just typed at is already working: that isn't the moment to replace it.
  const sameGuard = opts.typed || live.guard === launchMark(live.cli, !!live.box, rules);
  // A CLI is only picked up where the session is to run: on this computer, or in that same Box.
  return hostOf(live.box) === hostOf(opts.box) && sameGuard && inSameConversation(live, opts);
}

/** The CLI that waits in the session's terminal, if the session goes on in it. Any other one there is closed. */
function takeWaiting(opts: SessionOptions, rules: OfficeRules): LiveCli | null {
  const live = opts.terminal && lives.get(opts.terminal);
  if (!live) return null;
  if (picksUp(live, opts, rules)) return live;
  endLive(live);
  return null;
}

function assistantLines(text: string): LogEntry[] {
  const lines = text.split('\n');
  const shown: LogEntry[] = lines.slice(0, 30).map((line, index) => ({ kind: 'text', text: `${index === 0 ? '● ' : '  '}${line}` }));
  if (lines.length > 30) shown.push({ kind: 'text', text: `  … (${lines.length - 30} more lines)` });
  return shown;
}

/**
 * One office session in a CLI: all the office knows of it, what the CLI reports, and how it ends. Its CLI is one that was
 * waiting (resume) or a new one (CliStart).
 */
export class CliSession implements SessionHandle {
  readonly term: AgentTerminal;
  readonly cli: AgentCli;
  readonly label: string;
  /** The Box a new CLI is to run in. */
  readonly box: BoxTarget | null;
  readonly inBox: boolean;
  readonly enforced: boolean;
  readonly statusLine: string;
  /** The office's note above what this session draws. */
  readonly header: string;
  readonly started = Date.now();
  live: LiveCli | null;
  done = false;
  begun = false; // the CLI took its first prompt
  plugged = false; // OpenCode has the office's plugin
  lastText = '';
  ceoTask: string | null = null; // their long prompt's file (promptFile)
  readonly officePrompts: string[] = []; // prompts the office typed, so the ones the manager typed are told apart
  readonly launched: string[] = []; // every prompt the CLI was given, as given (Codex: finds its main thread)
  readonly watches: NodeJS.Timeout[] = []; // timers that end with the session
  readonly shots: SessionShots;
  private readonly cb: SessionCallbacks;
  private readonly toolNames = new Map<string, string>();
  private mainThread: string | null;
  private kept: string | null = null; // the session that has the prompt, as a hook told the office
  private readonly usageResets = new Map<string, number | null>();
  private readonly warned = new Set<string>();
  private costUsd = 0;
  private turns = 0;
  private turnError: string | null = null; // the last turn failed (OpenCode)
  private turnOver = false; // no other one began since
  private finishTimer: NodeJS.Timeout | undefined;

  constructor(readonly opts: SessionOptions, callbacks: SessionCallbacks, readonly rules: OfficeRules, waiting: LiveCli | null) {
    this.term = opts.terminal!;
    this.live = waiting;
    this.cli = waiting?.cli ?? opts.cli ?? 'claude';
    this.label = cliLabel(this.cli);
    this.box = waiting ? null : (opts.box ?? null);
    this.inBox = !!(this.box ?? waiting?.box);
    this.enforced = waiting ? asksOffice(waiting) : !this.inBox;
    const topic = opts.label ? ` · ${opts.label}` : '';
    this.statusLine = `🏢 cubefarm${topic}`;
    this.header = `── ${this.label}${topic}${this.box ? ' · ☁ cloud machine' : ''} ──`;
    this.cb = { ...callbacks };
    this.shots = new SessionShots(this, this.cb);
    this.mainThread = opts.resumeSessionId ?? null;
    this.term.onInput = this.watchKeys;
  }

  log(entries: LogEntry[]) {
    if (entries.length) this.cb.log(entries);
  }

  /** Back in the CLI that was waiting at its prompt: same conversation, same terminal. */
  resume(live: LiveCli) {
    const { opts, statusLine, rules } = this;
    clearTimeout(live.idleTimer);
    this.term.releaseIdle = null;
    live.session = this;
    Object.assign(live, { statusLine, rules, unfollowed: false });
    remember(live);
    if (!hasGuards(live)) this.log([{ kind: 'system', text: 'Started before the office was updated: they finish this turn, and take no message or typing until it is over.' }]);
    if (opts.typed || opts.reattach) {
      this.busy(); // typed at the prompt, or still at it after a restart: already running
      if (opts.typed) this.launched.push(opts.prompt.trim());
      else if (!live.resumeId && live.opening) this.launched.push(live.opening);
    } else this.send(opts.prompt);
    this.shots.watch();
  }

  // ---------- how a turn and the session end ----------

  /** A cloud agent's CLI that failed (or said nothing) because its login expired: the task waits for a new sign-in. */
  private lostSignIn(ending: Ending): boolean {
    const { ok, text, errors } = ending;
    if (!this.inBox || wasCut(ending)) return false;
    if (ok && text) return false;
    return signedOutScreen(this.term.screen()) || errors.some((error) => /authentication failed/i.test(error));
  }

  /** Stop what goes on for the session, and drop the CEO's task file. */
  private cleanUp() {
    for (const timer of [this.finishTimer, ...this.watches]) clearTimeout(timer);
    if (this.term.onInput === this.watchKeys) this.term.onInput = null;
    if (this.ceoTask) fs.rm(this.ceoTask, { force: true, maxRetries: 3 }, () => undefined);
  }

  /** The session is over. A CLI kept alive (keepAlive) that ended its turn normally stays at its prompt (keep); others close. */
  finish(result: Ending, keep = false) {
    if (this.done) return;
    this.done = true;
    const signedOut = this.lostSignIn(result);
    const ending: Ending = signedOut ? { ...result, ok: false, signedOut, errors: [`${this.label}'s sign-in in their cloud machine expired or was turned away.`] } : result;
    this.shots.collect(true);
    this.cleanUp();
    const { live } = this;
    const close = () => {
      this.letGo(live, keep && !signedOut);
      this.cb.tool(null);
      this.cb.finished({ ...ending, costUsd: this.costUsd, turns: this.turns });
    };
    // A Box's screenshots are fetched before its CLI (and its session folder) can go.
    if (live?.box && this.shots.inFiles) void this.shots.collectInBox(live).catch(() => undefined).finally(close);
    else close();
  }

  private letGo(live: LiveCli | null, keep: boolean) {
    if (!live || lives.get(this.term) !== live) return;
    live.session = null;
    const stays = keep && this.opts.keepAlive && live.proc && hasGuards(live);
    if (stays) waitAtPrompt(live);
    else endLive(live);
  }

  /** It can't start. Told a moment later, when the caller has the session's handle. */
  failSoon(error: string) {
    setTimeout(() => this.finish({ ok: false, text: '', errors: [error] }), 0);
  }

  /**
   * A turn ended: finished, unless the CLI picks up another prompt within the grace period. One without a guard is
   * closed then, not at once: that would lose a prompt it already had, and after a restart this may be an earlier
   * turn's end, held by the keeper or read again in a Box (readFrom). It gets no new one (wire's takesKeys, send).
   */
  private turnEnded(text: string) {
    this.lastText = text;
    this.turnOver = true;
    this.cb.tool(null);
    clearTimeout(this.finishTimer);
    this.finishTimer = setTimeout(() => {
      const { lastText, turnError } = this;
      this.finish({ ok: !turnError, text: lastText, errors: turnError ? [turnError] : [] }, !turnError); // OpenCode's screen takes no prompt while its model is gone: a new one does
    }, FINISH_GRACE_MS);
  }

  private busy() {
    this.begun = true;
    this.turnError = null;
    this.turnOver = false;
    clearTimeout(this.finishTimer);
  }

  /** The turn was interrupted from the terminal: the office treats it like Stop, and the CLI waits for the manager. */
  interrupted() {
    this.finish({ ok: false, text: this.lastText, errors: ['Interrupted in the terminal'], interrupted: true }, true);
  }

  /** Esc typed in the terminal while the agent works: if the CLI then says it interrupted the turn, it's over. */
  private readonly watchKeys = (data: string) => {
    const working = this.begun && !this.done;
    if (data !== '\x1b' || !working) return;
    if (this.cli === 'opencode') return; // its plugin says it, and one Esc stops nothing there
    this.awaitInterrupt();
  };

  private awaitInterrupt() {
    const before = interruptions(this.term.screen());
    let looks = 0;
    const look = () => {
      if (this.done) return;
      if (interruptions(this.term.screen()) > before) this.interrupted();
      else if (++looks < 4) setTimeout(look, 1000);
    };
    setTimeout(look, 800);
  }

  private conversationLost() {
    this.cb.sessionId(null);
    this.finish({ ok: false, text: '', errors: [`${this.label} couldn't find the conversation it was resuming, so the next session starts a new one.`] });
  }

  /** Whether a CLI that quit had done its task: its last turn ended with an answer, or it is a Codex that ran for a while. */
  private quitDone(exitCode: number): boolean {
    if (exitCode !== 0 || this.turnError) return false;
    if (this.turnOver && this.lastText !== '') return true;
    return this.cli === 'codex' && Date.now() - this.started > 20_000;
  }

  /** The CLI quit on its own: /exit typed in the terminal, a crash, or it couldn't start (not signed in, bad flag…). */
  exited(exitCode: number) {
    const lost = this.cli === 'claude' && this.opts.resumeSessionId && !this.begun && lostConversation(this.term.screen());
    if (lost) return this.conversationLost();
    const ok = this.quitDone(exitCode);
    this.finish({ ok, text: this.lastText, errors: ok ? [] : [this.turnError ?? `${this.label} exited${exitCode ? ` with code ${exitCode}` : ''} before finishing.`] });
  }

  unplugged() {
    this.finish({ ok: false, text: this.lastText, errors: [`${this.label} was left without the office's plugin, so it could do nothing more and was stopped. A change in your OpenCode config, or your organization's, may have done that.`] });
  }

  // ---------- what the CLI reports ----------

  /** What the session does at each event; one it doesn't know, or that needs no answer, gets {}. */
  private readonly events = new Map<string, (hook: Hook) => HookBody | void>([
    ['PreToolUse', (hook) => this.toolCall(hook)],
    ['PreSkillShellCommand', (hook) => this.guard(hook)], // a command written into a skill, run as the skill loads: no tool call of its own
    ['PostToolUse', (hook) => this.toolDone(hook)],
    ['PostToolUseFailure', (hook) => this.toolDone(hook)],
    ['UserPromptSubmit', (hook) => this.promptTaken(hook)],
    ['Stop', ({ body }) => this.answered(body)],
    ['StopFailure', ({ body }) => this.turnedAway(body)],
    ['Notification', ({ body }) => this.notified(body)],
    ['StatusLine', ({ body }) => this.statusSeen(body)],
    ['Interrupt', ({ subagent }) => (subagent ? undefined : this.interrupted())], // Codex and OpenCode: Esc in their terminal
    // Codex's notify program and the OpenCode plugin
    ['TurnComplete', ({ body }) => this.turnComplete(body)],
    ['TurnError', ({ body }) => this.turnFailed(body)],
    ['SessionLost', () => this.conversationLost()],
    ['Ready', () => void (this.plugged = true)], // OpenCode's plugin is set up
  ]);

  hook(body: HookBody): HookBody {
    const hook = readHook(body);
    if (!hook.subagent) this.keepSession(hook);
    return this.events.get(hook.event)?.(hook) ?? {};
  }

  /** The session a hook reports, once there is a conversation to go on with. */
  private reportedSession({ event, body }: Hook): string | null {
    // OpenCode's plugin has no file to show: the session is there once it takes a prompt. In a Box, its hook script
    // looked for the transcript there.
    if (this.cli !== 'opencode') return resumableSession(body, this.inBox ? () => body.transcript_exists === true : fs.existsSync);
    return event === 'UserPromptSubmit' && typeof body.session_id === 'string' ? body.session_id : null;
  }

  private keepSession(hook: Hook) {
    const { event, body } = hook;
    // Not yet for a notification, which can come from a question asked before the prompt is taken, or Codex's start.
    if (event === 'Notification' || event === 'SessionStart') return;
    if (body.session_id === this.kept) return;
    const id = this.reportedSession(hook);
    if (!id) return;
    this.kept = this.mainThread = id;
    if (this.live) {
      this.live.resumeId = id; // /clear and /resume change it
      remember(this.live);
    }
    this.cb.sessionId(id);
  }

  /** A guard event's answer by the session's rules; a refusal is logged with its reason. */
  private guard({ body, tool, subagent }: Hook): HookBody {
    const { cli, opts, rules } = this;
    if (!this.enforced) return CLAUDE_ALLOW;
    const { answer, denied } = toolGuard(cli, rules, body);
    if (denied) {
      // Of OpenCode's steps only a refused one is shown (#112).
      if (cli === 'opencode') this.log([{ kind: 'tool', tool, text: `⏺ ${describeTool(opts.cwd, tool, toolInput(body))}` }]);
      this.log([{ kind: 'error', text: denialLine(denied.reason) }]);
      debugLog('rules', 'denied', { agentId: opts.agentId, cli, kind: rules.kind, tool: body.tool_name, rule: denied.rule, subagent });
    }
    return answer;
  }

  private toolCall(hook: Hook): HookBody {
    if (this.cli === 'opencode' || hook.subagent) return this.guard(hook);
    this.toolStarted(hook);
    const answer = this.guard(hook);
    if (answer !== CLAUDE_ALLOW) this.cb.tool(null);
    return answer;
  }

  private toolStarted({ tool, body }: Hook) {
    const input = toolInput(body);
    this.busy();
    this.turns += 1;
    this.toolNames.set(String(body.tool_use_id ?? ''), tool);
    this.log([{ kind: 'tool', tool, text: `⏺ ${describeTool(this.opts.cwd, tool, input)}` }, ...(tool === 'TodoWrite' ? todoLines(input) : [])]);
    this.cb.tool(tool);
    if (tool === 'mcp__playwright__browser_navigate' && typeof input.url === 'string') this.cb.browserUrl(input.url);
  }

  private toolDone({ event, body, tool, subagent }: Hook) {
    if (subagent) return;
    const { cwd } = this.opts;
    const name = this.toolNames.get(String(body.tool_use_id ?? '')) ?? tool;
    const result: ToolResult = { name, ...toolOutput(body.tool_response) };
    this.shots.ofTool(result);
    this.followBrowser(result);
    if (event === 'PostToolUseFailure') this.log([{ kind: 'error', text: `  ⎿ ${clip(tidyPaths(cwd, String(body.error ?? result.text ?? 'Error')).split('\n')[0] || 'Error', 200)}` }]);
    else if (name !== 'TodoWrite') this.log(summariseResult(cwd, name, result.text));
    this.cb.tool(null);
  }

  /** The page the session's browser says it is on now. */
  private followBrowser({ name, text }: ToolResult) {
    const url = name.startsWith('mcp__playwright__') ? text.match(/Page URL:\s*(\S+)/) : null;
    if (url) this.cb.browserUrl(url[1]);
  }

  private promptTaken({ body, subagent }: Hook) {
    if (subagent) return;
    this.busy();
    const prompt = String(body.prompt ?? '').trim();
    const known = this.officePrompts.findIndex((typed) => typed.slice(0, 60) === prompt.slice(0, 60));
    if (known >= 0) this.officePrompts.splice(known, 1);
    else if (prompt) this.log([{ kind: 'manager', text: `▶ Typed in the terminal: ${clip(prompt.split('\n')[0], 200)}` }]);
  }

  /** A turn ended with the agent's final text. */
  private answered(body: HookBody) {
    const text = String(body.last_assistant_message ?? '').trim();
    this.turns += 1;
    if (text) {
      this.log(assistantLines(text));
      this.cb.turn?.(text);
    }
    this.turnEnded(text);
  }

  private turnedAway(body: HookBody) {
    const error = String(body.error ?? 'unknown');
    const details = String(body.error_details ?? '').trim();
    if (error === 'rate_limit') this.cb.limited?.([...this.usageResets.values()].find((resetsAt) => resetsAt !== null) ?? null);
    this.finish({ ok: false, text: this.lastText, errors: [`${this.label} stopped: ${error.replace(/_/g, ' ')}${details ? ` (${clip(details, 160)})` : ''}`] }, true);
  }

  private notified(body: HookBody) {
    if (body.notification_type === 'permission_prompt') this.log([{ kind: 'error', text: `⚠ ${this.label} is waiting for a permission answer: open the terminal to answer it.` }]);
  }

  private statusSeen(body: HookBody): HookBody {
    const cost = Number((body.cost as { total_cost_usd?: unknown } | undefined)?.total_cost_usd);
    if (Number.isFinite(cost)) this.costUsd = cost;
    for (const limit of usageLimits(body)) this.usageSeen(limit);
    return { statusLine: this.statusLine };
  }

  private usageSeen({ type, used, resetsAt }: UsageLimit) {
    if (!Number.isFinite(used)) return;
    this.usageResets.set(type, used >= 100 ? resetsAt : null);
    const near = used >= USAGE_WARN_PCT && used < 100;
    if (!near || this.warned.has(type)) return;
    this.warned.add(type);
    this.cb.usageWarning?.({ resetsAt, rateLimitType: type, utilization: used / 100 });
  }

  /**
   * Codex also runs side threads (it titles each task in one): the main thread is the one a hook named, or, as long as
   * none did, the one given our prompt (another than before, when that was typed after a /new).
   */
  private onSideThread(thread: string, body: HookBody): boolean {
    if (this.cli !== 'codex' || thread === this.mainThread) return false;
    const input = String(body.input ?? '').trim();
    return !!this.kept || !this.launched.some((prompt) => input.startsWith(prompt.slice(0, 40)));
  }

  private turnComplete(body: HookBody) {
    const thread = typeof body.session_id === 'string' ? body.session_id : '';
    if (this.onSideThread(thread, body)) return;
    if (this.cli === 'codex') this.mainThread = thread;
    if (thread) this.threadSeen(thread);
    this.answered(body);
  }

  private threadSeen(thread: string) {
    this.cb.sessionId(thread);
    if (!this.live || this.live.resumeId === thread) return;
    this.live.resumeId = thread;
    remember(this.live);
  }

  /** The OpenCode plugin: the turn is over. */
  private turnFailed(body: HookBody) {
    this.turnError = `${this.label}: ${clip(String(body.error ?? 'error'), 200)}`;
    this.log([{ kind: 'error', text: `✗ ${this.turnError}` }]);
    this.turnEnded(this.lastText);
  }

  // ---------- messages to the CLI ----------

  /** A CEO whose OpenCode may still be waiting for a model: what is typed there is lost when it never takes the task. */
  untaken(): boolean {
    return this.cli === 'opencode' && this.opts.role === 'ceo' && !this.kept;
  }

  /** Why the CLI takes no message right now, if it doesn't. */
  private holdsMessages(): string | null {
    const { live, label } = this;
    if (!live) return `${label} is still starting; send it again in a moment.`;
    if (!hasGuards(live)) return 'This agent is finishing a turn from before the office was updated and takes no new message. Send it again when the turn is over.';
    if (this.untaken()) return `${label} hasn't taken the task yet; send it again in a moment.`;
    return this.turnError ? `${label}'s last turn failed, and this session is about to end; send it again in a moment.` : null;
  }

  send(text: string) {
    if (this.done) return;
    const problem = this.holdsMessages();
    if (problem) throw new HttpError(409, problem);
    const proc = this.live?.proc;
    if (!proc) return;
    this.busy();
    this.officePrompts.push(text.trim());
    const clean = text.replace(/\x1b\[20[01]~/g, '').replace(/\r\n?/g, '\n');
    this.launched.push(clean.trim());
    this.clearRefused(proc);
    this.paste(proc, clean);
  }

  /** Pasted, so newlines stay in the message instead of sending it early; then Enter. */
  private paste(proc: Pty, message: string) {
    quietly(() => proc.write(`\x1b[200~${message}\x1b[201~`));
    setTimeout(() => quietly(() => this.live?.proc?.write('\r')), 150);
  }

  /** OpenCode put a prompt the office refused back into its input. */
  private clearRefused(proc: Pty) {
    if (!this.live?.refused) return;
    quietly(() => proc.write('\x1b[1;2H\x7f\x1b[1;2F\x7f')); // Shift+Home, Backspace, Shift+End, Backspace: wherever the cursor is
    this.live.refused = false;
    remember(this.live);
  }

  stop() {
    this.finish({ ok: false, text: '', errors: ['Stopped by manager'] });
  }
}

export function startCliSession(opts: SessionOptions, callbacks: SessionCallbacks): SessionHandle {
  const rules = sessionRulesOf(opts);
  const waiting = takeWaiting(opts, rules);
  const session = new CliSession(opts, callbacks, rules, waiting);
  if (waiting) session.resume(waiting);
  else if (opts.reattach) session.failSoon(`${session.label} stopped while the office restarted.`); // its CLI didn't make it through the restart after all
  else new CliStart(session).start();
  return session;
}
