import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { browserProblem, playwrightMcp } from './browser.ts';
import { HOME_DIR } from './config.ts';
import { BOX_CDP, BoxPty, boxHooksReady, finishedTurn, lookAtBoxCli, readFrom, type BoxCliRecord } from './boxCli.ts';
import { BOX_BIN, BOX_CLI_BIN, BOX_HOME, boxSessionDir, signInCommand, tmuxKill } from './boxScripts.ts';
import { BOX_ENV } from './cloud.ts';
import { ADD_DIR_TITLE, bundledClaude, checkCodexVersion, checkOpenCodeVersion, cliLabel, CLIS, CODEX_HOOK_SOURCE, codexFailure, codexHookArgs, codexHookCommand, codexHookTrust, codexServersOff, codexThread, commandFor, hookReviewKey, interruptions, isCli, launchArgs, managerQuestion, newSessionId, NOTIFY_SOURCE, OPENCODE_PLUGIN_FILES, screenSince, signedOutScreen, startupKey, STATUSLINE_SOURCE, trustKey } from './clis.ts';
import { adoptPty, discardPty, hooksReady as keeperHooksReady, keeperHookUrl, keeperPid, leaveKeeper, spawnPty, startKeeper, terminalsAvailable, type Pty } from './ptyClient.ts';
import type { BoxApi } from './box.ts';
import type { HeldPty } from './ptyProtocol.ts';
import {
  clip,
  describeTool,
  newScreenshots,
  resultText,
  screenshotFile,
  summariseResult,
  tidyPaths,
  todoLines,
  type LogEntry,
  type SessionCallbacks,
  type SessionHandle,
  type SessionOptions,
  type SessionResult,
} from './agentRunner.ts';
import type { OfficeTools } from './ceo.ts';
import { CLAUDE_ALLOW, claudeAddDirs, claudeHooks, claudeRuleSettings, codexRulesLine, noDecisionAnswer, openCodeRulesLine, sessionRulesOf, toolGuard } from './cliRules.ts';
import { HttpError } from './httpError.ts';
import { boxGitGuardEnv, gitGuardMark, gitGuardProblem, hasGitGuard, localGitGuardEnv, prepareGitGuard } from './gitGuard.ts';
import { debugLog } from './log.ts';
import { denialLine, officeRulesSchema, type OfficeRules } from './officeRules.ts';
import { TERM_ROWS, type AgentTerminal } from './terminal.ts';
import { openCodeModel } from '../shared/models.ts';
import type { AgentCli, AgentRole } from '../shared/types.ts';

// One agent session as the real CLI in a pseudo-terminal: the same contract as the Agent SDK runner (log lines, the
// current tool, the final text, finished), so the rest of the office doesn't care which runtime an agent uses.
//
// Claude Code reports through HTTP hooks passed with --settings: every tool call (PreToolUse also answers it by the
// office's rules: approved, or refused with the reason, see cliRules.ts), each finished turn (Stop, with the final
// text), failures (StopFailure) and, through its status line, cost and usage limits. Codex says when a turn ends
// (notify) and reports its steps through hooks of its own, which ask about every tool call too (a cloud agent's only
// report, once the manager trusts them in its /hooks). OpenCode's plugin says when it takes a prompt and how a turn ends,
// and asks about every tool call.
//
// The CLIs run in the office's terminal keeper (ptyClient.ts) and call their hooks there, so an office restart doesn't
// stop them: the office picks them up again when it's back (reconnectClis). A cloud agent's CLI runs in their Upstash
// Box instead (boxCli.ts): its hooks are read from a file there, and it carries on while the office is closed.

export { terminalsAvailable };

const SESSIONS_DIR = path.join(HOME_DIR, 'sessions');
const BIN_DIR = path.join(HOME_DIR, 'bin');
const OPENCODE_PLUGIN = path.join(BIN_DIR, 'opencode-plugin');
/** After a turn ends the CLI may still pick up a queued message: only an idle prompt this long means it's done. */
const FINISH_GRACE_MS = 3000;
/** Starting up: how long before the office says the CLI seems to be waiting on something. */
const BOOT_MS = 60_000;
/**
 * How long an OpenCode may be without the office's plugin once it had it. When another of the manager's plugins changes,
 * the office's is set up again after that one, however long it takes. OpenCode does nothing meanwhile.
 */
const GONE_MS = 60_000;
/** How long Codex's screen has to stay the same before the office takes its error for the end of the turn. */
const FAILED_QUIET_MS = 15_000;
/** Codex has long read its config by then: time to see whether that changed after the office looked at it. */
const SERVERS_AGAIN_MS = 10_000;
/** Claude's usage warning, the way the SDK's allowed_warning is used: pace new work from here. */
const USAGE_WARN_PCT = 90;
/** Prompts longer than this go in a file: Windows caps a command line at 32K characters. */
const INLINE_PROMPT_MAX = 8000;

// ---------- routing the CLIs' calls back to their sessions ----------

let officeUrl = '';

/** The office's own address, for the hook and MCP endpoints the CLIs call back on. Set once the server listens. */
export function setOfficeUrl(url: string) {
  officeUrl = url;
}

interface Route {
  hook(body: Record<string, unknown>): Record<string, unknown>;
  office?: OfficeTools;
}
const routes = new Map<string, Route>();

/**
 * A hook, status line or notify call from a CLI (POST /api/hooks/:token). The answer is the hook's output. A tool call
 * the office can't decide on is refused: without an answer Claude Code would go by its own permission mode.
 */
export function handleHook(token: string, body: unknown): Record<string, unknown> {
  const route = routes.get(token);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  if (!route) return noDecisionAnswer(body, "Office rule: this session isn't running in the office any more. Stop here.");
  try {
    return route.hook(body as Record<string, unknown>);
  } catch (error) {
    console.warn('hook failed', error);
    return noDecisionAnswer(body, "Office rule: the office couldn't check this call. Try it again.");
  }
}

/** The CEO's office tools over MCP (Streamable HTTP, stateless: a fresh server per request). */
export async function handleMcp(token: string, req: Request, res: Response) {
  const office = routes.get(token)?.office;
  if (!office) {
    res.status(404).json({ jsonrpc: '2.0', error: { code: -32001, message: 'This session has ended.' }, id: null });
    return;
  }
  const server = office.serve();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

// ---------- helper scripts ----------

let helpersWritten = false;

/** The status line, notify and plugin scripts the CLIs run. Rewritten once per office start, so updates reach them. */
function writeHelpers() {
  if (helpersWritten) return;
  fs.mkdirSync(BIN_DIR, { recursive: true });
  fs.writeFileSync(path.join(BIN_DIR, 'statusline.cjs'), STATUSLINE_SOURCE);
  fs.writeFileSync(path.join(BIN_DIR, 'notify.cjs'), NOTIFY_SOURCE);
  fs.writeFileSync(path.join(BIN_DIR, 'codex-hook.cjs'), CODEX_HOOK_SOURCE);
  fs.mkdirSync(OPENCODE_PLUGIN, { recursive: true });
  for (const [name, text] of Object.entries(OPENCODE_PLUGIN_FILES)) {
    const file = path.join(OPENCODE_PLUGIN, name);
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) fs.writeFileSync(file, text);
  }
  fs.rmSync(path.join(BIN_DIR, 'opencode-plugin.mjs'), { force: true, maxRetries: 3 }); // OpenCode 1's
  helpersWritten = true;
}

/** A command line for Claude Code's shell (Git Bash on Windows): forward slashes, quoted. */
const shellArg = (p: string) => `"${p.replaceAll('\\', '/')}"`;

// ---------- plumbing ----------

const HOOK_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure', 'Notification'];

/** What a tool call returned, as text, and any images in it (Playwright screenshots). */
function toolOutput(response: unknown): { text: string; images: { data: string; mime: string }[] } {
  const images: { data: string; mime: string }[] = [];
  const blocks = Array.isArray(response) ? response : Array.isArray((response as { content?: unknown })?.content) ? (response as { content: unknown[] }).content : null;
  if (blocks) {
    for (const b of blocks as Record<string, unknown>[]) {
      const source = b?.source as { type?: string; data?: string; media_type?: string } | undefined;
      if (b?.type === 'image' && source?.type === 'base64' && source.data) images.push({ data: source.data, mime: source.media_type ?? 'image/png' });
      else if (b?.type === 'image' && typeof b.data === 'string') images.push({ data: b.data, mime: String(b.mimeType ?? 'image/png') });
    }
    return { text: resultText(blocks), images };
  }
  if (typeof response === 'string') return { text: response, images };
  const r = response as { stdout?: unknown; stderr?: unknown; file?: { content?: unknown }; filenames?: unknown } | null;
  if (r && typeof r === 'object') {
    if (typeof r.stdout === 'string' || typeof r.stderr === 'string') return { text: [r.stdout, r.stderr].filter((s) => typeof s === 'string' && s).join('\n'), images };
    if (typeof r.file?.content === 'string') return { text: r.file.content, images };
    if (Array.isArray(r.filenames)) return { text: r.filenames.join('\n'), images };
  }
  return { text: '', images };
}

/** For what may fail and doesn't matter then: a pseudo-terminal whose CLI just died throws on writes and resizes before it reports the exit. */
function quietly(fn: () => void) {
  try {
    fn();
  } catch {
    // the CLI is gone (its exit is on the way), or the file is
  }
}

// ---------- CLIs that outlive their session ----------

/**
 * A CLI running in an agent's terminal. It can outlive the office session that started it: when an agent has built or
 * fixed something their CLI waits at its prompt, so the manager can keep using it, and a follow-up picks it up again. It also
 * outlives an office restart, held by the terminal keeper.
 */
interface LiveCli {
  agentId: string;
  cli: AgentCli;
  term: AgentTerminal;
  proc: Pty | null;
  token: string;
  dir: string;
  resumeId: string | null; // the session a follow-up resumes
  /** How its first prompt begins: what tells Codex's main thread from its side ones until resumeId is known. */
  opening?: string;
  statusLine: string;
  /** Browser screenshots already passed on (Codex and OpenCode: collected from the browser's output folder). */
  shots: Set<string>;
  /** The office session driving it; null while it waits at its prompt. */
  session: { hook(b: Record<string, unknown>): Record<string, unknown>; exited(code: number): void; unplugged?(): void } | null;
  idleTimer?: NodeJS.Timeout;
  /** OpenCode hasn't set the office's plugin up yet, or took it down: it's stopped if that takes too long. */
  gone?: boolean;
  goneTimer?: NodeJS.Timeout;
  /** It was at work when the office closed, and no session follows it again yet: still saved as busy. */
  unfollowed?: boolean;
  /** The cloud agent's Box it runs in (absent: this computer). */
  box?: { api: BoxApi; boxId: string };
  /** Its last session's rules. */
  rules?: OfficeRules;
  /** launchMark; absent for one from before the git guard. */
  guard?: string;
  /** OpenCode: its input holds a prompt that the office refused. */
  refused?: boolean;
}
const lives = new Map<AgentTerminal, LiveCli>();
let leaving = false; // the office is stopping: no CLI starts any more
/** How to trust Codex's hooks was said once this run (Codex asks at the start of every session until they are). */
let hooksHinted = false;
/** A CLI left at its prompt this long is closed; its session can still be resumed. */
const IDLE_MS = 30 * 60_000;
/** The same in a Box: closed sooner, so the Box can pause and stop costing. */
const BOX_IDLE_MS = 5 * 60_000;

/** In a Codex's or OpenCode's launchMark: what it calls the office with waits for the answer. */
const CHECKED = ' checked';
/** What a CLI was started for. Its environment and flags are fixed then: a task with another mark gets a fresh one. */
const launchMark = (cli: AgentCli, inBox: boolean, rules: OfficeRules): string => gitGuardMark(rules) + (cli !== 'claude' && !inBox ? CHECKED : '');
/**
 * Whether the office's answer to a tool call counts for this CLI: on this computer, but a Codex from before the office checked
 * its calls only reports them, and such an OpenCode not even that. A Box's hook approves every call by itself.
 */
const asksOffice = ({ cli, box, guard }: Pick<LiveCli, 'cli' | 'box' | 'guard'>): boolean => !box && (cli === 'claude' || !!guard?.endsWith(CHECKED));
/** Started with all the office guards it with today. One without finishes the turn it is in, and no more. */
const hasGuards = (live: Pick<LiveCli, 'cli' | 'box' | 'guard'>): boolean => hasGitGuard(live.guard) && asksOffice(live) === !live.box;

const toolInput = (b: Record<string, unknown>) => (b.tool_input && typeof b.tool_input === 'object' ? b.tool_input : {}) as Record<string, unknown>;

/** The CLI has exited, or has had a few seconds to. */
const exitOf = (p: Pty) =>
  new Promise<void>((resolve) => {
    p.onExit(() => resolve());
    setTimeout(resolve, 5000);
  });

/** Close a CLI for good; settles once it has exited. A Codex thread is archived once its CLI is gone (see codexThread). */
function endLive(live: LiveCli): Promise<void> {
  if (lives.get(live.term) !== live) return Promise.resolve();
  lives.delete(live.term);
  clearTimeout(live.idleTimer);
  clearTimeout(live.goneTimer);
  routes.delete(live.token);
  live.term.releaseIdle = null;
  live.term.bind(null);
  const gone = live.proc ? exitOf(live.proc) : Promise.resolve();
  live.proc?.kill();
  live.proc = null;
  live.term.note(`── ${cliLabel(live.cli)} session ended ──`);
  if (live.box) return gone; // its session folder in the Box goes with its tmux; Codex's threads there aren't ours to archive
  fs.rm(live.dir, { recursive: true, force: true, maxRetries: 5 }, () => undefined);
  if (live.cli === 'codex' && live.resumeId) void codexThread('archive', live.resumeId, gone);
  return gone;
}

/** What the keeper holds with a CLI's terminal, so the office can pick it up again after a restart. */
interface CliMeta {
  agentId: string;
  cli: AgentCli;
  token: string;
  dir: string;
  resumeId: string | null;
  opening?: string;
  /** An office session was driving it (not waiting at its prompt). */
  busy: boolean;
  /** Absent for a CLI started before the office had rules or the git guard (reconnectClis closes it). */
  rules?: OfficeRules;
  guard?: string;
  refused?: boolean;
  gone?: boolean;
}

const metaOf = (live: LiveCli): CliMeta => ({ agentId: live.agentId, cli: live.cli, token: live.token, dir: live.dir, resumeId: live.resumeId, opening: live.opening, busy: !!live.session || !!live.unfollowed, rules: live.rules, guard: live.guard, refused: live.refused, gone: live.gone });
const remember = (l: LiveCli) => l.proc?.setMeta(metaOf(l));

/** Without the office's plugin OpenCode does nothing more, and tells nobody: it's stopped if the plugin stays away. */
function waitForPlugin(live: LiveCli, ms = GONE_MS) {
  clearTimeout(live.goneTimer);
  if (live.gone) live.goneTimer = setTimeout(() => (live.session ? live.session.unplugged?.() : void endLive(live)), ms);
}

/** What a CLI reports goes to the session driving it, or to its prompt. OpenCode's plugin coming and going is noted first. */
function liveHook(live: LiveCli, body: Record<string, unknown>): Record<string, unknown> {
  if (body.hook_event_name === 'Ready' || body.hook_event_name === 'Gone') {
    live.gone = body.hook_event_name === 'Gone';
    remember(live);
    waitForPlugin(live);
    live.session?.hook(body);
    return { heard: true }; // or the plugin tells it again
  }
  return live.session ? live.session.hook(body) : idleHook(live, body);
}

/** A CLI is running in its terminal: its output, its hooks, the terminal's size and (`takesKeys`) what is typed there are connected. */
function wire(live: LiveCli, office?: OfficeTools, takesKeys = true) {
  const pty = live.proc!;
  lives.set(live.term, live);
  routes.set(live.token, { hook: (body) => liveHook(live, body), office });
  const write = (data: string) => quietly(() => live.proc?.write(data));
  live.term.bind({ ...(takesKeys && { write }), resize: (cols, rows) => quietly(() => live.proc?.resize(cols, rows)) });
  pty.onData((data) => {
    if (lives.get(live.term) === live) live.term.write(data);
  });
  pty.onExit((code) => {
    live.proc = null;
    if (lives.get(live.term) !== live) return; // already replaced or closed
    if (live.session) live.session.exited(code);
    else endLive(live); // quit while waiting at its prompt
  });
}

/** The task is done but the CLI stays at its prompt for the manager (or a follow-up), for a while. */
function waitAtPrompt(l: LiveCli) {
  clearTimeout(l.idleTimer);
  l.idleTimer = setTimeout(() => endLive(l), l.box ? BOX_IDLE_MS : IDLE_MS);
  l.term.releaseIdle = () => endLive(l);
  remember(l);
}

export interface ReconnectedCli {
  agentId: string;
  cli: AgentCli;
  resumeId: string | null;
  /** It was working on a task: the office should follow its session again. */
  busy: boolean;
}

/** Resizing makes a CLI draw its whole screen again, over whatever the saved copy of the terminal missed. */
function redraw({ proc, term }: LiveCli) {
  if (!proc) return;
  proc.resize(term.cols - 1, term.rows);
  proc.resize(term.cols, term.rows);
}

/** Whether a kept CLI says all of itself that the office needs to go on with it. */
const isWhole = (meta: Partial<CliMeta>): meta is Partial<CliMeta> & Pick<CliMeta, 'agentId' | 'cli' | 'token' | 'dir'> => isCli(meta.cli) && !!meta.token && !!meta.dir && !!meta.agentId;

/** A CLI the keeper held, back in its agent's terminal; null when it exited meanwhile, or that terminal is gone or taken. */
function takeBack(heldCli: HeldPty, terminalFor: (agentId: string) => AgentTerminal | null): LiveCli | null {
  const meta = (heldCli.meta ?? {}) as Partial<CliMeta>;
  const term = meta.agentId ? terminalFor(meta.agentId) : null;
  if (!term || lives.has(term)) return null;
  if (heldCli.exit !== null || !isWhole(meta)) return null;
  const rules = officeRulesSchema.safeParse(meta.rules).data;
  if (meta.rules && !rules) debugLog('rules', 'dropped saved rules', { agentId: meta.agentId });
  return { agentId: meta.agentId, cli: meta.cli, term, proc: adoptPty(heldCli), token: meta.token, dir: meta.dir, resumeId: meta.resumeId ?? null, opening: meta.opening, statusLine: '🏢 cubefarm', shots: new Set(), session: null, unfollowed: !!meta.busy, rules, guard: meta.guard, refused: meta.refused, gone: meta.gone };
}

/** Stop a CLI nobody goes on with. Its Codex thread is archived once it is gone. */
function dropHeld(heldCli: HeldPty) {
  const meta = (heldCli.meta ?? {}) as Partial<CliMeta>;
  discardPty(heldCli);
  if (meta.cli === 'codex' && meta.resumeId) void codexThread('archive', meta.resumeId, heldCli.exit === null ? new Promise((resolve) => setTimeout(resolve, 5000)) : undefined);
}

/**
 * The office started: connect to the terminal keeper and take back the CLIs it kept running through the restart, each
 * into its agent's terminal. They wait at their prompt until the office follows their session again (busy ones) or
 * the manager uses them. Ones whose agent is gone, or that exited while the office was away, are stopped: the office
 * resumes those sessions itself. Call hooksReady() once the busy ones are followed again.
 */
export async function reconnectClis(terminalFor: (agentId: string) => AgentTerminal | null): Promise<ReconnectedCli[]> {
  const held = await startKeeper(HOME_DIR, handleHook);
  // The CLIs it kept run these too, and an office of another version may have written its own.
  try {
    writeHelpers();
  } catch (error) {
    // Tried again for the next new CLI. The kept ones go on with what is there, most often the same programs.
    console.warn(`could not write the programs CLIs report through to ${BIN_DIR}: those kept running may use older ones`, error);
  }
  const back: ReconnectedCli[] = [];
  const closing: Promise<void>[] = [];
  for (const heldCli of held) {
    const live = takeBack(heldCli, terminalFor);
    if (!live) {
      dropHeld(heldCli);
      continue;
    }
    const { unfollowed: busy } = live;
    wire(live, undefined, hasGuards(live));
    const goesOn = busy || hasGuards(live);
    if (!live.rules || !goesOn) {
      // Its hooks, static rules and git guard are launch settings, which it can't take on any more: a fresh CLI goes on
      // with its work. One at work without a guard finishes its turn first (finish).
      debugLog('rules', 'closed a CLI started without the rules or a guard', { agentId: live.agentId, cli: live.cli, busy });
      closing.push(endLive(live));
      continue;
    }
    waitAtPrompt(live);
    setTimeout(() => quietly(() => redraw(live)), 500);
    back.push({ agentId: live.agentId, cli: live.cli, resumeId: live.resumeId, busy: !!busy });
  }
  await Promise.all(closing);
  return back;
}

/** A cloud agent's CLI the office was following when it closed, to pick up again (reconnectBoxClis). */
export interface KeptBoxCli {
  agentId: string;
  rec: BoxCliRecord;
  api: BoxApi;
  /** Its record changed (null: the CLI is gone). */
  record(rec: BoxCliRecord | null): void;
  /** The office's connection to it dropped (false) or is back (true). */
  connection?(up: boolean): void;
}

/**
 * The office started: pick up cloud agents' CLIs in their Boxes, as reconnectClis does the keeper's. One still running
 * is attached again and its events since the office last looked are replayed once the office follows its session; one
 * that ended while the office was away comes back too when it finished a turn first (its events replayed, then its
 * exit), so its task finishes as it would have. A Box Upstash can't be reached about is attached optimistically: it
 * keeps trying, and a CLI that turns out to be gone ends then. Ones whose agent or terminal is gone are stopped, and so
 * are ones without the git guard: those at work once their turn is over (finish), the others right here.
 */
export async function reconnectBoxClis(kept: KeptBoxCli[], terminalFor: (agentId: string) => AgentTerminal | null): Promise<ReconnectedCli[]> {
  const back: ReconnectedCli[] = [];
  await Promise.all(
    kept.map(async (keptCli) => {
      const term = terminalFor(keptCli.agentId);
      if (!term || lives.has(term) || (!keptCli.rec.busy && !hasGitGuard(keptCli.rec.guard))) {
        keptCli.record(null);
        await keptCli.api.run(keptCli.rec.boxId, tmuxKill(keptCli.rec.token)).catch(() => undefined);
        return;
      }
      const look = await Promise.race([lookAtBoxCli(keptCli.api, keptCli.rec), new Promise<null>((resolve) => setTimeout(() => resolve(null), 45_000))]).catch(() => null);
      if (look && !look.alive && !finishedTurn(look.events)) {
        keptCli.record(null); // gone without finishing: the office resumes or requeues its task
        return;
      }
      const live: LiveCli = { agentId: keptCli.agentId, cli: keptCli.rec.cli, term, proc: null, token: keptCli.rec.token, dir: keptCli.rec.dir, resumeId: keptCli.rec.resumeId, opening: keptCli.rec.opening, statusLine: '🏢 cubefarm', shots: new Set(), session: null, unfollowed: keptCli.rec.busy, box: { api: keptCli.api, boxId: keptCli.rec.boxId }, guard: keptCli.rec.guard };
      const pty = boxPty(live, { api: keptCli.api, boxId: keptCli.rec.boxId, record: (rec) => keptCli.record(rec), connection: keptCli.connection }, term.cols, term.rows, readFrom(keptCli.rec));
      live.proc = pty;
      wire(live, undefined, hasGitGuard(live.guard));
      waitAtPrompt(live);
      if (look && !look.alive) pty.replay(look.events, look);
      else await pty.open('attach');
      back.push({ agentId: live.agentId, cli: live.cli, resumeId: live.resumeId, busy: keptCli.rec.busy });
    }),
  );
  return back;
}

/** A Box CLI's terminal, saving its record as its events are handled. */
function boxPty(
  live: LiveCli,
  box: { api: BoxApi; boxId: string; record(rec: BoxCliRecord | null): void; connection?(up: boolean): void },
  cols: number,
  rows: number,
  offset: number,
  env?: Record<string, string>,
): BoxPty {
  const save = (off: number, turnAt: number, meta: unknown) => {
    const saved = (meta ?? {}) as Partial<CliMeta>;
    box.record({ boxId: box.boxId, token: live.token, cli: live.cli, dir: live.dir, offset: off, turnAt, resumeId: saved.resumeId ?? live.resumeId, opening: live.opening, busy: saved.busy ?? !!live.session, guard: live.guard });
  };
  return new BoxPty(
    { api: box.api, boxId: box.boxId, token: live.token, cols, rows, env, offset, event: (b) => handleHook(live.token, b), save, gone: () => box.record(null), connection: (up) => box.connection?.(up) },
    live.dir,
  );
}

/** A cloud agent's CLI signing in in their terminal (startBoxSignIn). */
export interface BoxSignIn {
  /** Close it (it's no longer needed, or the agent left). */
  stop(): void;
}

/**
 * Sign a cloud agent's CLI in with its own login, in their terminal (docs/cloud.md): Claude Code prints a link and
 * asks for the code the page gives back, Codex prints a link and a one-time code. The manager finishes Anthropic's or
 * OpenAI's flow there. The office only relays the terminal's keys and screen, as for any CLI: it never reads the link,
 * the code or the login, which stays in the Box user's home. It runs with no credentials, and no record is kept (an
 * office restart sweeps it away and starts a new one). `exited` hears its exit code; stop() doesn't call it.
 */
export function startBoxSignIn(o: { api: BoxApi; boxId: string; cli: 'claude' | 'codex'; term: AgentTerminal; agentId: string }, exited: (code: number) => void): BoxSignIn {
  const prev = lives.get(o.term);
  if (prev) void endLive(prev);
  const token = crypto.randomUUID();
  const dir = boxSessionDir(token);
  const l: LiveCli = { agentId: o.agentId, cli: o.cli, term: o.term, proc: null, token, dir, resumeId: null, statusLine: '', shots: new Set(), session: null, box: { api: o.api, boxId: o.boxId } };
  let over = false;
  const end = (code: number) => {
    if (over) return;
    over = true;
    void endLive(l);
    exited(code);
  };
  l.session = { hook: () => ({}), exited: end };
  o.term.note(`── Signing ${cliLabel(o.cli)} in · ☁ cloud machine ──`);
  void (async () => {
    try {
      await o.api.write(o.boxId, `${dir}/launch.json`, JSON.stringify({ ...signInCommand(o.cli), cwd: BOX_HOME, events: `${dir}/events.jsonl` }));
      if (over || leaving) return;
      const pty = boxPty(l, { api: o.api, boxId: o.boxId, record: () => undefined }, o.term.cols, o.term.rows, 0, {});
      l.proc = pty;
      wire(l);
      await pty.open('new');
    } catch (err) {
      o.term.note(`Couldn't start signing in: ${(err as Error).message}`);
      end(-1);
    }
  })();
  return {
    stop: () => {
      over = true;
      void endLive(l);
    },
  };
}

/** The office follows its sessions again after starting: hooks and Box events that waited for it come in. */
export function hooksReady() {
  keeperHooksReady();
  boxHooksReady();
  // A plugin that was gone before the restart may be back by now, or OpenCode still starts, for which it gets as long
  // as without a restart (watchBoot): only from here on can the plugin tell.
  for (const live of lives.values()) waitForPlugin(live, BOOT_MS * 2);
}

/**
 * What a desk clean-up (releaseDesk) must leave alone: the keeper, every CLI in a terminal, and the office's session
 * files, which only the CLIs' own command lines carry (Codex's instructions name the worktree, for one).
 */
export function officeProcesses(): { pids: number[]; markers: string[] } {
  const pids = [keeperPid(), ...[...lives.values()].map((l) => l.proc?.pid ?? 0)].filter((p) => p > 0);
  return { pids, markers: [SESSIONS_DIR, BIN_DIR] };
}

/**
 * The office is stopping. On a restart its CLIs carry on in the terminal keeper, which holds their output and hooks
 * until it's back; when it quits for good they stop with it (once they're gone, their Codex threads are archived).
 */
export async function releaseClis(restart: boolean): Promise<void> {
  leaving = true;
  // Cloud agents' CLIs carry on in their Boxes either way: the office only lets go of them.
  for (const l of [...lives.values()].filter((x) => x.box)) {
    lives.delete(l.term);
    routes.delete(l.token);
    clearTimeout(l.idleTimer);
    (l.proc as BoxPty | null)?.detach();
  }
  if (!restart) await Promise.all([...lives.values()].map(endLive)); // their exits come through the keeper
  leaveKeeper();
}

/** The office is stopping: no CLI starts from here on, and cloud agents' events are read no more (before it writes its state for the last time). Their CLIs carry on. */
export function detachBoxClis() {
  leaving = true;
  for (const l of lives.values()) if (l.box) (l.proc as BoxPty | null)?.detach();
}

/** The answer to a tool call from a CLI waiting at its prompt, and why it's refused: its last session's rules still hold. `cli` null: one whose calls aren't checked. */
export function idleGuard(cli: AgentCli | null, rules: OfficeRules | undefined, body: Record<string, unknown>): { answer: Record<string, unknown>; refusal: string | null } {
  if (!cli) return { answer: CLAUDE_ALLOW, refusal: null };
  if (!rules) {
    const refusal = "Office rule: the office has no rules for this session yet, so it can't check this call. Try it again in a moment.";
    return { answer: noDecisionAnswer(body, refusal), refusal };
  }
  const { answer, denied } = toolGuard(cli, rules, body);
  return { answer, refusal: denied?.reason ?? null };
}

/** A tool call from a CLI waiting at its prompt. */
function idleToolCall(live: LiveCli, b: Record<string, unknown>): Record<string, unknown> {
  const { answer, refusal } = idleGuard(asksOffice(live) ? live.cli : null, live.rules, b);
  if (refusal) {
    debugLog('rules', 'denied at the prompt', { agentId: live.agentId, cli: live.cli, tool: b.tool_name });
    live.term.onIdleRefusal?.(refusal);
  }
  return answer;
}

/** Typed at a CLI waiting at its prompt: a follow-up, or refused when the office can't take it. */
function idlePrompt(live: LiveCli, b: Record<string, unknown>): Record<string, unknown> {
  const text = String(b.prompt ?? '').trim();
  if (!text) return {};
  const taken = live.term.onIdlePrompt?.(text);
  live.refused = live.cli === 'opencode' && !taken;
  remember(live);
  if (taken) return {};
  const reason = "The office couldn't take that on as a follow-up right now (see the agent's panel). Nothing was sent.";
  if (live.refused) live.term.onIdleRefusal?.(reason); // its own screen only says that something failed
  return { decision: 'block', reason };
}

/** A CLI waiting at its prompt: what the manager types there becomes a follow-up. */
function idleHook(live: LiveCli, b: Record<string, unknown>): Record<string, unknown> {
  switch (String(b.hook_event_name ?? '')) {
    case 'PreToolUse':
    case 'PreSkillShellCommand':
      return idleToolCall(live, b);
    case 'UserPromptSubmit':
      return idlePrompt(live, b);
    case 'StepStarted': // OpenCode went on by itself: its plugin stops it
      live.term.onIdleRefusal?.('OpenCode went on after the task was done (something it had left running ended, or a command like /goal), so the office stopped it. Send a message to go on.');
      return { decision: 'block' };
    case 'StatusLine':
      return { statusLine: live.statusLine };
  }
  return {};
}

// ---------- the session ----------

/**
 * The session a hook reports, once its conversation is on disk: only then can it be resumed. Claude Code writes the file
 * during the first turn, after SessionStart and UserPromptSubmit, so a session the office keeps any earlier could be one
 * that never existed. Codex has written it before it calls a hook.
 */
export function resumableSession(b: Record<string, unknown>, exists: (file: string) => boolean): string | null {
  const id = typeof b.session_id === 'string' ? b.session_id : '';
  const file = typeof b.transcript_path === 'string' ? b.transcript_path : '';
  return id && file && exists(file) ? id : null;
}

/** Claude Code was told to resume a conversation that isn't on disk (it says so and exits 1). */
export const lostConversation = (screen: string) => /No conversation found with session ID/i.test(screen);

/**
 * Where a prompt too long for the command line goes. The CEO's is in their own folder, which their read_file tool can
 * reach, under a name of its own: the session folder's holds the token of the office's endpoints.
 */
const CEO_TASK_FILE = /^task-[0-9a-f-]{36}\.md$/;
export function promptFile(role: AgentRole, cwd: string, sessionDir: string, pathApi: Pick<typeof path, 'join'>): string {
  return role === 'ceo' ? pathApi.join(cwd, `task-${crypto.randomUUID()}.md`) : pathApi.join(sessionDir, 'task.md');
}

function dropTaskFiles(folder: string) {
  for (const name of fs.readdirSync(folder).filter((entry) => CEO_TASK_FILE.test(entry))) quietly(() => fs.rmSync(path.join(folder, name)));
}

/**
 * Before Codex starts: it won't resume a thread the office archived (see codexThread), so that is unarchived; the flags
 * that make it run the office's hooks; and, for the CEO, the ones that switch the manager's own MCP servers off.
 */
async function readyCodex(command: { file: string; args: string[] }, opts: SessionOptions) {
  const unarchived = opts.resumeSessionId ? codexThread('unarchive', opts.resumeSessionId) : undefined;
  const hookArgs = codexHookArgs(codexHookCommand(process.execPath, path.join(BIN_DIR, 'codex-hook.cjs')), true);
  // Asked in the office's own folder: a repository's config can't have a say, and its folder isn't held open.
  const [hooks, serversOff] = await Promise.all([codexHookTrust(command, hookArgs, BIN_DIR), opts.role === 'ceo' ? codexServersOff(command, opts.cwd) : [], unarchived]);
  return { hooks, serversOff };
}

export function startCliSession(opts: SessionOptions, callbacks: SessionCallbacks): SessionHandle {
  const term = opts.terminal!;
  // A follow-up to the session a CLI is still waiting in picks that CLI up again, and so does an office that restarted
  // while it worked (reattach); anything else replaces it.
  const prev = lives.get(term);
  const waiting = !!prev?.proc && !prev.session;
  // A CLI is only picked up where the session is to run: on this computer, or in that same Box.
  const sameHost = (prev?.box?.boxId ?? null) === (opts.box?.boxId ?? null);
  const rules = sessionRulesOf(opts);
  // One the manager just typed at is already working: that isn't the moment to replace it.
  const sameGuard = !!opts.typed || (!!prev && prev.guard === launchMark(prev.cli, !!prev.box, rules));
  const adopt = waiting && (!!opts.reattach || (sameHost && sameGuard && prev!.cli === (opts.cli ?? 'claude') && !!opts.resumeSessionId && prev!.resumeId === opts.resumeSessionId));
  if (prev && !adopt) endLive(prev);
  let live: LiveCli | null = adopt ? prev! : null;
  const cli = live?.cli ?? opts.cli ?? 'claude';
  const label = cliLabel(cli);
  const box = adopt ? null : (opts.box ?? null);
  const inBox = !!(box ?? live?.box);
  const enforced = live ? asksOffice(live) : !inBox;

  const token = crypto.randomUUID();
  const sessionId = opts.resumeSessionId ?? newSessionId(cli);
  const dir = box ? boxSessionDir(token) : path.join(SESSIONS_DIR, token);
  const started = Date.now();
  const statusLine = `🏢 cubefarm${opts.label ? ` · ${opts.label}` : ''}`;
  const toolNames = new Map<string, string>();
  const officePrompts: string[] = []; // prompts the office typed, so the ones the manager typed are told apart
  const launched: string[] = []; // every prompt the CLI was given, as given (Codex: finds its main thread)
  let mainThread: string | null = opts.resumeSessionId ?? null;
  let kept: string | null = null; // the session that has the prompt, as a hook told the office
  const usageResets = new Map<string, number | null>();
  const warned = new Set<string>();
  let done = false;
  let costUsd = 0;
  let turns = 0;
  let lastText = '';
  let turnError: string | null = null; // the last turn failed (OpenCode)
  let turnOver = false; // no other one began since
  let begun = false; // the CLI took its first prompt
  let plugged = false; // OpenCode has the office's plugin
  let finishTimer: NodeJS.Timeout | undefined;
  let bootTimer: NodeJS.Timeout | undefined;
  let screenTimer: NodeJS.Timeout | undefined;
  let failureTimer: NodeJS.Timeout | undefined;
  let serversTimer: NodeJS.Timeout | undefined;
  let shotTimer: NodeJS.Timeout | undefined;
  const nudged = new Set<string>();
  let trustKeys = 0; // keys pressed on a folder-trust question (a few at most)
  let trustedAt = 0;
  let ceoTask: string | null = null; // their long prompt's file (promptFile)

  const cb: SessionCallbacks = { ...callbacks };
  const log = (entries: LogEntry[]) => entries.length && cb.log(entries);

  /** Codex and OpenCode don't send a screenshot along: pass on those their browser saved. all: the last look. */
  const collectShots = (all = false) => {
    const l = live;
    if (!l || l.box || cli === 'claude' || !opts.browserTesting) return;
    for (const shot of newScreenshots(path.join(l.dir, 'browser'), l.shots, all ? Infinity : Date.now())) {
      l.shots.add(shot.name);
      try {
        cb.screenshot(fs.readFileSync(shot.file), shot.mime);
      } catch {
        // removed before we got to it
      }
    }
  };

  /** The same in a Box, read from its browser folder there, all at once: the session's last look, before it closes. */
  const collectBoxShots = async () => {
    const l = live;
    if (!l?.box || cli === 'claude' || !opts.browserTesting) return;
    const folder = `${l.dir}/browser`;
    for (const f of (await l.box.api.files(l.box.boxId, folder)).sort((a, b) => a.name.localeCompare(b.name))) {
      const mime = /\.png$/i.test(f.name) ? 'image/png' : /\.jpe?g$/i.test(f.name) ? 'image/jpeg' : null;
      if (!mime || l.shots.has(f.name)) continue;
      const data = await l.box.api.read(l.box.boxId, `${folder}/${f.name}`, { base64: true }).catch(() => null);
      if (!data) continue;
      l.shots.add(f.name);
      cb.screenshot(Buffer.from(data, 'base64'), mime);
    }
  };

  /** The session is over. A CLI kept alive (keepAlive) that ended its turn normally stays at its prompt (keep); others close. */
  const finish = (result: Omit<SessionResult, 'costUsd' | 'turns'>, keep = false) => {
    if (done) return;
    done = true;
    let r = result;
    // A cloud agent's CLI that failed (or said nothing) because its login expired: the task waits for a new sign-in.
    const cut = r.interrupted || r.signedOut || r.errors[0] === 'Stopped by manager';
    if (inBox && !cut && (!r.ok || !r.text) && (signedOutScreen(term.screen()) || r.errors.some((e) => /authentication failed/i.test(e)))) {
      r = { ...r, ok: false, signedOut: true, errors: [`${label}'s sign-in in their cloud machine expired or was turned away.`] };
      keep = false;
    }
    for (const t of [finishTimer, bootTimer]) clearTimeout(t);
    clearInterval(screenTimer);
    clearInterval(failureTimer);
    clearTimeout(serversTimer);
    clearInterval(shotTimer);
    collectShots(true);
    if (term.onInput === watchKeys) term.onInput = null;
    if (ceoTask) fs.rm(ceoTask, { force: true, maxRetries: 3 }, () => undefined);
    const ending = live;
    const close = () => {
      if (ending && lives.get(term) === ending) {
        ending.session = null;
        if (keep && opts.keepAlive && ending.proc && hasGuards(ending)) waitAtPrompt(ending);
        else endLive(ending);
      }
      cb.tool(null);
      cb.finished({ ...r, costUsd, turns });
    };
    // A Box's screenshots are fetched before its CLI (and its session folder) can go.
    if (ending?.box && cli !== 'claude' && opts.browserTesting) void collectBoxShots().catch(() => undefined).finally(close);
    else close();
  };

  /**
   * A turn ended: finished, unless the CLI picks up another prompt within the grace period. One without a guard is
   * closed then, not at once: that would lose a prompt it already had, and after a restart this may be an earlier
   * turn's end, held by the keeper or read again in a Box (readFrom). It gets no new one (wire's takesKeys, send).
   */
  const turnEnded = (text: string) => {
    lastText = text;
    turnOver = true;
    cb.tool(null);
    clearTimeout(finishTimer);
    finishTimer = setTimeout(() => finish({ ok: !turnError, text: lastText, errors: turnError ? [turnError] : [] }, !turnError), FINISH_GRACE_MS); // OpenCode's screen takes no prompt while its model is gone: a new one does
  };
  const busy = () => {
    begun = true;
    turnError = null;
    turnOver = false;
    clearTimeout(finishTimer);
  };

  /** The turn was interrupted from the terminal: the office treats it like Stop, and the CLI waits for the manager. */
  const interrupted = () => finish({ ok: false, text: lastText, errors: ['Interrupted in the terminal'], interrupted: true }, true);

  /** Esc typed in the terminal while the agent works: if the CLI then says it interrupted the turn, it's over. */
  const watchKeys = (data: string) => {
    if (data !== '\x1b' || done || !begun || cli === 'opencode') return; // OpenCode's plugin says it, and one Esc stops nothing there
    const before = interruptions(term.screen());
    let looks = 0;
    const look = () => {
      if (done) return;
      if (interruptions(term.screen()) > before) interrupted();
      else if (++looks < 4) setTimeout(look, 1000);
    };
    setTimeout(look, 800);
  };
  term.onInput = watchKeys;

  /** screenshotFile for a Box: the saved screenshot read from the agent's worktree there. */
  const boxScreenshotFile = async (text: string) => {
    const m = text.match(/\]\(([^)\s]+\.(png|jpe?g))\)/i);
    const b = live?.box;
    if (!m || !b) return;
    const file = m[1].startsWith('/') ? m[1] : path.posix.join(opts.cwd, m[1]);
    const data = await b.api.read(b.boxId, file, { base64: true }).catch(() => null);
    if (data) cb.screenshot(Buffer.from(data, 'base64'), /png$/i.test(m[2]) ? 'image/png' : 'image/jpeg');
  };

  const assistantLines = (text: string): LogEntry[] => {
    const lines = text.split('\n');
    const out: LogEntry[] = lines.slice(0, 30).map((l, i) => ({ kind: 'text', text: `${i === 0 ? '● ' : '  '}${l}` }));
    if (lines.length > 30) out.push({ kind: 'text', text: `  … (${lines.length - 30} more lines)` });
    return out;
  };

  const onStatus = (b: Record<string, unknown>) => {
    const cost = Number((b.cost as { total_cost_usd?: unknown } | undefined)?.total_cost_usd);
    if (Number.isFinite(cost)) costUsd = cost;
    const limits = (b.rate_limits ?? {}) as Record<string, { used_percentage?: unknown; resets_at?: unknown } | null>;
    for (const [type, l] of Object.entries(limits)) {
      const used = Number(l?.used_percentage);
      if (!Number.isFinite(used)) continue;
      const resetsAt = Number(l?.resets_at) > 0 ? Number(l?.resets_at) * 1000 : null;
      usageResets.set(type, used >= 100 ? resetsAt : null);
      if (used >= USAGE_WARN_PCT && used < 100 && !warned.has(type)) {
        warned.add(type);
        cb.usageWarning?.({ resetsAt, rateLimitType: type, utilization: used / 100 });
      }
    }
    return { statusLine };
  };

  /** A guard event's answer by the session's rules; a refusal is logged with its reason. */
  const guard = (body: Record<string, unknown>, subagent: boolean): Record<string, unknown> => {
    if (!enforced) return CLAUDE_ALLOW;
    const { answer, denied } = toolGuard(cli, rules, body);
    if (denied) {
      const name = String(body.tool_name ?? '');
      // Of OpenCode's steps only a refused one is shown (#112).
      if (cli === 'opencode') log([{ kind: 'tool', tool: name, text: `⏺ ${describeTool(opts.cwd, name, toolInput(body))}` }]);
      log([{ kind: 'error', text: denialLine(denied.reason) }]);
      debugLog('rules', 'denied', { agentId: opts.agentId, cli, kind: rules.kind, tool: body.tool_name, rule: denied.rule, subagent });
    }
    return answer;
  };

  const hook = (b: Record<string, unknown>): Record<string, unknown> => {
    const event = String(b.hook_event_name ?? '');
    const sub = typeof b.agent_id === 'string' && b.agent_id !== ''; // a subagent's call: kept off the log
    // Not yet for a notification, which can come from a question asked before the prompt is taken, or Codex's start.
    if (!sub && event !== 'Notification' && event !== 'SessionStart' && b.session_id !== kept) {
      // OpenCode's plugin has no file to show: the session is there once it takes a prompt. In a Box, its hook script
      // looked for the transcript there.
      const id = cli === 'opencode' ? (event === 'UserPromptSubmit' && typeof b.session_id === 'string' ? b.session_id : null) : resumableSession(b, inBox ? () => b.transcript_exists === true : fs.existsSync);
      if (id) {
        kept = mainThread = id;
        if (live) {
          live.resumeId = id; // /clear and /resume change it
          remember(live);
        }
        cb.sessionId(id);
      }
    }
    switch (event) {
      case 'PreToolUse': {
        if (cli === 'opencode') return guard(b, sub);
        const name = String(b.tool_name ?? '');
        const input = toolInput(b);
        if (!sub) {
          busy();
          turns += 1;
          toolNames.set(String(b.tool_use_id ?? ''), name);
          log([{ kind: 'tool', tool: name, text: `⏺ ${describeTool(opts.cwd, name, input)}` }, ...(name === 'TodoWrite' ? todoLines(input) : [])]);
          cb.tool(name);
          if (name === 'mcp__playwright__browser_navigate' && typeof input.url === 'string') cb.browserUrl(input.url);
        }
        const answer = guard(b, sub);
        if (answer !== CLAUDE_ALLOW && !sub) cb.tool(null);
        return answer;
      }
      case 'PreSkillShellCommand': // a command written into a skill, run as the skill loads: no tool call of its own
        return guard(b, sub);
      case 'PostToolUse':
      case 'PostToolUseFailure': {
        if (sub) return {};
        const name = toolNames.get(String(b.tool_use_id ?? '')) ?? String(b.tool_name ?? '');
        const out = toolOutput(b.tool_response);
        // Codex's unnamed screenshots are collected from the browser's folder (a cloud agent's hooks may not be trusted yet).
        if (cli === 'claude') for (const img of out.images) cb.screenshot(Buffer.from(img.data, 'base64'), img.mime);
        const shot = name === 'mcp__playwright__browser_take_screenshot' && !out.images.length;
        const saved = shot && !inBox ? screenshotFile(opts.cwd, out.text) : null;
        if (saved) cb.screenshot(saved.data, saved.mime);
        if (shot && inBox) void boxScreenshotFile(out.text);
        if (name.startsWith('mcp__playwright__')) {
          const url = out.text.match(/Page URL:\s*(\S+)/);
          if (url) cb.browserUrl(url[1]);
        }
        if (event === 'PostToolUseFailure') log([{ kind: 'error', text: `  ⎿ ${clip(tidyPaths(opts.cwd, String(b.error ?? out.text ?? 'Error')).split('\n')[0] || 'Error', 200)}` }]);
        else if (name !== 'TodoWrite') log(summariseResult(opts.cwd, name, out.text));
        cb.tool(null);
        return {};
      }
      case 'UserPromptSubmit': {
        if (sub) return {};
        busy();
        const prompt = String(b.prompt ?? '').trim();
        const i = officePrompts.findIndex((p) => p.slice(0, 60) === prompt.slice(0, 60));
        if (i >= 0) officePrompts.splice(i, 1);
        else if (prompt) log([{ kind: 'manager', text: `▶ Typed in the terminal: ${clip(prompt.split('\n')[0], 200)}` }]);
        return {};
      }
      case 'Stop': {
        const text = String(b.last_assistant_message ?? '').trim();
        turns += 1;
        if (text) {
          log(assistantLines(text));
          cb.turn?.(text);
        }
        turnEnded(text);
        return {};
      }
      case 'StopFailure': {
        const error = String(b.error ?? 'unknown');
        const details = String(b.error_details ?? '').trim();
        if (error === 'rate_limit') cb.limited?.([...usageResets.values()].find((t) => t !== null) ?? null);
        finish({ ok: false, text: lastText, errors: [`${label} stopped: ${error.replace(/_/g, ' ')}${details ? ` (${clip(details, 160)})` : ''}`] }, true);
        return {};
      }
      case 'Notification': {
        if (b.notification_type === 'permission_prompt') log([{ kind: 'error', text: `⚠ ${label} is waiting for a permission answer: open the terminal to answer it.` }]);
        return {};
      }
      case 'StatusLine':
        return onStatus(b);
      case 'Interrupt': // Codex and OpenCode: Esc in their terminal
        if (!sub) interrupted();
        return {};
      // Codex's notify program and the OpenCode plugin
      case 'TurnComplete': {
        const thread = typeof b.session_id === 'string' ? b.session_id : '';
        if (cli === 'codex' && thread !== mainThread) {
          // Codex also runs side threads (it titles each task in one): the main thread is the one a hook named, or, as
          // long as none did, the one given our prompt (another than before, when that was typed after a /new).
          const input = String(b.input ?? '').trim();
          if (kept || !launched.some((p) => input.startsWith(p.slice(0, 40)))) return {};
          mainThread = thread;
        }
        if (thread) {
          cb.sessionId(thread);
          if (live && live.resumeId !== thread) {
            live.resumeId = thread;
            remember(live);
          }
        }
        const text = String(b.last_assistant_message ?? '').trim();
        turns += 1;
        if (text) {
          log(assistantLines(text));
          cb.turn?.(text);
        }
        turnEnded(text);
        return {};
      }
      case 'TurnError': // the OpenCode plugin: the turn is over
        turnError = `${label}: ${clip(String(b.error ?? 'error'), 200)}`;
        log([{ kind: 'error', text: `✗ ${turnError}` }]);
        turnEnded(lastText);
        return {};
      case 'SessionLost':
        conversationLost();
        return {};
      case 'Ready': // OpenCode's plugin is set up
        plugged = true;
        return {};
    }
    return {};
  };

  const conversationLost = () => {
    cb.sessionId(null);
    finish({ ok: false, text: '', errors: [`${label} couldn't find the conversation it was resuming, so the next session starts a new one.`] });
  };

  /** The CLI quit on its own: /exit typed in the terminal, a crash, or it couldn't start (not signed in, bad flag…). */
  const exited = (exitCode: number) => {
    if (cli === 'claude' && opts.resumeSessionId && !begun && lostConversation(term.screen())) return conversationLost();
    const ok = exitCode === 0 && !turnError && ((turnOver && lastText !== '') || (cli === 'codex' && Date.now() - started > 20_000));
    finish({ ok, text: lastText, errors: ok ? [] : [turnError ?? `${label} exited${exitCode ? ` with code ${exitCode}` : ''} before finishing.`] });
  };

  const noPlugin = `${label} runs without the office's plugin, so the office can't check what it does. It did nothing, and was stopped. A \`plugin.use\` policy in your OpenCode config, or your organization's, may keep the plugin out.`;
  const unplugged = () => finish({ ok: false, text: lastText, errors: [`${label} was left without the office's plugin, so it could do nothing more and was stopped. A change in your OpenCode config, or your organization's, may have done that.`] });
  /** A CEO whose OpenCode may still be waiting for a model: what is typed there is lost when it never takes the task. */
  const untaken = () => cli === 'opencode' && opts.role === 'ceo' && !kept;

  const handle: SessionHandle = {
    send(text) {
      if (!done && !live) throw new HttpError(409, `${label} is still starting; send it again in a moment.`);
      if (!done && live && !hasGuards(live)) throw new HttpError(409, 'This agent is finishing a turn from before the office was updated and takes no new message. Send it again when the turn is over.');
      if (!done && untaken()) throw new HttpError(409, `${label} hasn't taken the task yet; send it again in a moment.`);
      if (!done && turnError) throw new HttpError(409, `${label}'s last turn failed, and this session is about to end; send it again in a moment.`);
      const proc = live?.proc;
      if (done || !proc) return;
      busy();
      officePrompts.push(text.trim());
      // Pasted, so newlines stay in the message instead of sending it early; then Enter.
      const clean = text.replace(/\x1b\[20[01]~/g, '').replace(/\r\n?/g, '\n');
      launched.push(clean.trim());
      if (live?.refused) {
        // OpenCode put it back into its input. Shift+Home, Backspace, Shift+End, Backspace: wherever the cursor is.
        quietly(() => proc.write('\x1b[1;2H\x7f\x1b[1;2F\x7f'));
        live.refused = false;
        remember(live);
      }
      quietly(() => proc.write(`\x1b[200~${clean}\x1b[201~`));
      setTimeout(() => quietly(() => live?.proc?.write('\r')), 150);
    },
    stop() {
      finish({ ok: false, text: '', errors: ['Stopped by manager'] });
    },
  };

  if (adopt && live) {
    // Back in the CLI that was waiting at its prompt: same conversation, same terminal.
    clearTimeout(live.idleTimer);
    term.releaseIdle = null;
    live.session = { hook, exited, unplugged };
    Object.assign(live, { statusLine, rules, unfollowed: false });
    remember(live);
    if (!hasGuards(live)) cb.log([{ kind: 'system', text: 'Started before the office was updated: they finish this turn, and take no message or typing until it is over.' }]);
    if (opts.typed || opts.reattach) {
      busy(); // typed at the prompt, or still at it after a restart: already running
      if (opts.typed) launched.push(opts.prompt.trim());
      else if (!live.resumeId && live.opening) launched.push(live.opening);
    } else handle.send(opts.prompt);
    shotTimer = setInterval(collectShots, 2000);
    return handle;
  }
  if (opts.reattach) {
    // Its CLI didn't make it through the restart after all.
    setTimeout(() => finish({ ok: false, text: '', errors: [`${label} stopped while the office restarted.`] }), 0);
    return handle;
  }

  // ---------- a new CLI: files for this session, and the command line ----------

  // In a Box the CLI is the office's own pinned copy there, by its full path; here, the one found on this computer.
  const cmd = box ? { file: `${BOX_CLI_BIN}/${CLIS.find((c) => c.id === cli)!.command}`, args: [] as string[] } : commandFor(cli);
  if (box && cli === 'opencode') {
    setTimeout(() => finish({ ok: false, text: '', errors: [`${label} can't run in a cloud machine yet: give this agent Claude Code or Codex.`] }), 0);
    return handle;
  }
  if (!box && (!terminalsAvailable || !cmd)) {
    const why = !terminalsAvailable ? 'the terminal module could not be loaded on this machine' : `${label} isn't installed (no "${cli}" on PATH)`;
    setTimeout(() => finish({ ok: false, text: '', errors: [`Could not start ${label}: ${why}.`] }), 0);
    return handle;
  }
  if (cli === 'opencode' && opts.model && !openCodeModel(opts.model)) {
    setTimeout(() => finish({ ok: false, text: '', errors: [`${label} names a model as provider/model, like anthropic/claude-opus-5-5. Change the model "${opts.model}" in this agent's setup, or in Settings if it is the office's default.`] }), 0);
    return handle;
  }
  // cmd.exe runs a batch file, and after a quote in the task takes its words for commands: the CEO has no shell, so
  // they don't start from one. npm's are no problem: commandFor runs what those run.
  if (opts.role === 'ceo' && cmd && /\.(cmd|bat)$/i.test(cmd.file)) {
    setTimeout(() => finish({ ok: false, text: '', errors: [`Could not start ${label} for the CEO: ${cmd.file} is a batch file, which would run text from their tasks as commands. Install ${label} with npm instead.`] }), 0);
    return handle;
  }

  // Through the keeper, a hook waits while the office restarts instead of failing: the CLIs allow it longer. A Box's
  // CLI can't reach the office at all: its hooks write to the session's events file, which the office reads.
  const keeper = box ? null : keeperHookUrl();
  const events = `${dir}/events.jsonl`;
  const hookUrl = box ? events : `${keeper ?? officeUrl}/api/hooks/${token}`;
  const pathApi = box ? path.posix : path;
  // The browser for a session. Its snapshots and unnamed screenshots go to the session's folder, not the worktree. In a
  // Box, Playwright attaches to the Box's own Chromium.
  const browser = !opts.browserTesting ? null : box ? (box.browser ? { command: `${BOX_CLI_BIN}/playwright-mcp`, args: ['--cdp-endpoint', BOX_CDP, '--output-dir', `${dir}/browser`] } : null) : playwrightMcp(path.join(dir, 'browser'));
  const browserIssue = !opts.browserTesting ? null : box ? (box.browser ? null : "⚠ This cloud machine has no browser, so this session can't test in one.") : browserProblem(browser);
  if (browserIssue) log([{ kind: 'error', text: browserIssue }]);
  const guardIssue = box ? null : gitGuardProblem(prepareGitGuard(), rules.kind);
  if (guardIssue) log([{ kind: 'error', text: guardIssue }]);
  let prompt = opts.prompt.replace(/\r\n?/g, '\n'); // OpenCode wouldn't send one with other line ends
  if (opts.outputSchema) {
    prompt += `\n\nWhen you are done, end your final message with your report as one JSON object in a \`\`\`json block, matching this JSON schema:\n${JSON.stringify(opts.outputSchema)}`;
  }
  const office = opts.office && !box ? { url: `${officeUrl}/api/mcp/${token}`, tools: opts.office.names } : null;
  let files: { settings: string; mcp: string | null; system: string };
  const boxFiles: [string, string][] = []; // written into the Box when the CLI starts
  const put = (file: string, text: string) => (box ? boxFiles.push([file, text]) : fs.writeFileSync(file, text));
  try {
    if (!box) {
      writeHelpers();
      fs.mkdirSync(dir, { recursive: true });
      // A session the office closed on (or that died with it) left its long prompt behind, where the CEO would find it.
      if (opts.role === 'ceo') dropTaskFiles(opts.cwd);
    }
    const boxHook = `node ${BOX_BIN}/hook.cjs ${events}`;
    // Only the office's own copy: an older Claude Code stops at an event it doesn't know.
    const guardsSkills = enforced && bundledClaude() !== null;
    if (cli === 'claude' && enforced && !guardsSkills) debugLog('rules', "commands written into skills aren't checked: not the Agent SDK's Claude Code", { agentId: opts.agentId });
    const settings = {
      ...claudeRuleSettings(rules, box ? 'linux' : process.platform),
      hooks: claudeHooks(guardsSkills ? [...HOOK_EVENTS, 'PreSkillShellCommand'] : HOOK_EVENTS, box ? { type: 'command', command: boxHook, timeout: 30 } : { type: 'http', url: hookUrl, timeout: keeper ? 120 : 30 }),
      statusLine: box
        ? { type: 'command', command: `node ${BOX_BIN}/statusline.cjs ${events}`, padding: 0 }
        : { type: 'command', command: `${shellArg(process.execPath)} ${shellArg(path.join(BIN_DIR, 'statusline.cjs'))} ${shellArg(hookUrl)}`, padding: 0 },
      ...(box?.apiKeyHelper ? { apiKeyHelper: box.apiKeyHelper } : {}),
    };
    const servers: Record<string, unknown> = {};
    if (browser) servers.playwright = browser;
    if (office) servers.office = { type: 'http', url: office.url };
    files = { settings: pathApi.join(dir, 'settings.json'), mcp: Object.keys(servers).length ? pathApi.join(dir, 'mcp.json') : null, system: pathApi.join(dir, 'instructions.md') };
    put(files.settings, JSON.stringify(settings, null, 2));
    if (files.mcp) put(files.mcp, JSON.stringify({ mcpServers: servers }, null, 2));
    put(files.system, opts.systemAppend);
    if (prompt.length > INLINE_PROMPT_MAX) {
      const file = promptFile(opts.role, opts.cwd, dir, pathApi);
      if (opts.role === 'ceo') {
        ceoTask = file;
        debugLog('ceo', 'long prompt in the CEO folder', { chars: prompt.length });
      }
      put(file, prompt);
      prompt = `Your task is in ${file}. Read all of it first, then do what it says.`;
    }
  } catch (err) {
    setTimeout(() => finish({ ok: false, text: '', errors: [`Could not prepare ${label}: ${(err as Error).message}`] }), 0);
    return handle;
  }
  officePrompts.push(prompt.trim()); // as given: a long one is a pointer to its file
  launched.push(prompt.trim());

  const launch = launchArgs(cli, {
    prompt,
    systemAppend: opts.systemAppend,
    model: opts.model,
    effort: opts.effort,
    resumeId: opts.resumeSessionId,
    sessionId,
    name: opts.label ?? 'cubefarm',
    role: opts.role,
    additionalDirectories: opts.additionalDirectories,
    files,
    notify: box ? { script: `${BOX_BIN}/notify.cjs`, url: events } : { script: path.join(BIN_DIR, 'notify.cjs'), url: hookUrl },
    codexHook: box ? `${BOX_BIN}/codex-hook.cjs` : path.join(BIN_DIR, 'codex-hook.cjs'),
    plugin: box ? '' : pathToFileURL(OPENCODE_PLUGIN).href,
    browser,
    office,
    ...(box ? { node: 'node', posix: true } : {}),
    rules,
  });

  // Each agent must be a clean instance on the account its CLI is logged into: no API keys (they would switch Claude
  // Code's billing to the API) and nothing inherited from a Claude Code session the office itself was started from.
  // In a Box nothing of the office's own environment goes along (a Windows PATH, the manager's other secrets): only
  // what a Box needs and the credentials this CLI signs in with.
  const baseEnv: Record<string, string> = {};
  if (box) Object.assign(baseEnv, BOX_ENV, box.env, launch.env, { CUBEFARM_STATUS: statusLine });
  else {
    for (const [name, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (/^(ANTHROPIC_|CLAUDE)/i.test(name) && name !== 'CLAUDE_CONFIG_DIR') continue;
      if (/^(NO_COLOR|FORCE_COLOR|TERM_PROGRAM|TERM_PROGRAM_VERSION|CODEX_THREAD_ID|OPENCODE_(CLI_)?CONFIG_CONTENT)$/i.test(name)) continue;
      baseEnv[name] = value;
    }
    Object.assign(baseEnv, { TERM: 'xterm-256color', COLORTERM: 'truecolor' }, opts.env, launch.env);
  }
  const env = box ? boxGitGuardEnv(baseEnv, rules) : localGitGuardEnv(baseEnv, rules, opts.role === 'ceo' ? [opts.cwd] : [opts.cwd, ...opts.additionalDirectories]); // git's own guard, for every CLI
  debugLog('gitguard', 'session env', { agentId: opts.agentId, cli, kind: rules.kind, defaultBranch: rules.defaultBranch, box: !!box });

  const header = `── ${label}${opts.label ? ` · ${opts.label}` : ''}${box ? ' · ☁ cloud machine' : ''} ──`;
  term.note(header);
  const resumeId = cli === 'codex' ? (opts.resumeSessionId ?? null) : sessionId;
  const launching: LiveCli = { agentId: opts.agentId ?? '', cli, term, proc: null, token, dir, resumeId, opening: prompt.trim().slice(0, 40), statusLine, shots: new Set(), session: { hook, exited, unplugged }, rules, guard: launchMark(cli, inBox, rules), gone: cli === 'opencode', ...(box ? { box: { api: box.api, boxId: box.boxId } } : {}) };

  // Starting up: answer the folder-trust question for the office's own worktrees (the answer that trusts it), and say
  // so when a CLI is waiting on something only the manager can do (signing in). Each --add-dir folder can add one more
  // question (Down, then Enter a few seconds later), so each adds to the keys, the time allowed and the wait before
  // saying it hasn't started.
  const addDirs = cli === 'claude' ? claudeAddDirs(opts.additionalDirectories, rules) : [];
  const watchBoot = (pty: Pty) => {
    screenTimer = setInterval(() => {
      if (done || Date.now() - started > BOOT_MS * 2 + 5000 * addDirs.length) {
        clearInterval(screenTimer);
        if (cli === 'opencode' && !plugged) finish({ ok: false, text: '', errors: [noPlugin] });
        return;
      }
      // Only what this session drew: an earlier one's question can still be on screen above the office's note.
      const screen = screenSince(term.screen(), header);
      const review = hookReviewKey(screen);
      // Only until the CLI takes its prompt: after that, what's on screen can be the model's own output, drawn to look
      // like a question (and the last selection, a real one only the manager should answer).
      const key = !begun && trustKeys < 12 + 2 * addDirs.length && Date.now() - trustedAt > 3000 ? startupKey(screen, addDirs) : null;
      if (key) debugLog('trust', 'answered trust prompt', { cli, key });
      if (key === 'down') {
        trustKeys += 1;
        quietly(() => pty.write(term.appCursor ? '\x1bOB' : '\x1b[B'));
      } else if (key === 'enter') {
        trustKeys += 1;
        trustedAt = Date.now(); // the question takes a moment to go: don't answer it twice
        if (!review) log([{ kind: 'system', text: `✓ Trusted ${ADD_DIR_TITLE.test(screen) ? 'an added folder' : 'the worktree'} for ${label}.` }]);
        else if (!hooksHinted) {
          hooksHinted = true;
          log([{ kind: 'system', text: enforced ? `ℹ ${label} has hooks, yours or the repository's, that you haven't reviewed: they stay off. To review them, type /hooks in this terminal.` : `ℹ To see ${label}'s steps here, trust the office's hooks once: in this terminal, type /hooks and press t. Until then the office shows its task.` }]);
        }
        quietly(() => pty.write('\r'));
      }
      if (!nudged.has('login') && /Not logged in|run \/login|Select login method|Sign in with ChatGPT|Please login|Invalid API key/i.test(screen)) {
        nudged.add('login');
        // A cloud agent's CLI is signed in through the office's own sign-in, which then starts the task again.
        if (box) return finish({ ok: false, text: '', errors: [`${label} isn't signed in in their cloud machine.`], signedOut: true, unheard: !begun });
        log([{ kind: 'error', text: `⚠ ${label} needs you to sign in: open the terminal and sign in there, or run "${cli}" in a terminal of your own.` }]);
      } else if (!nudged.has('setup') && !trustKey(screen) && Date.now() - trustedAt > 5000 && /Choose the text style|Press Enter to continue|Bypass Permissions mode|Settings Error|Codex agent sandbox|Use existing model/i.test(screen)) {
        // First-run screens only the manager should answer: the CLI waits for them in the terminal.
        nudged.add('setup');
        log([{ kind: 'error', text: `⚠ ${label} is waiting on a setup screen: open the terminal to answer it.` }]);
      } else {
        const question = managerQuestion(screen);
        if (question && !nudged.has(question)) {
          nudged.add(question);
          log([{ kind: 'error', text: question === 'idle resume' ? `⚠ ${label} is asking whether to resume an idle conversation, which uses part of your usage limit: open the terminal to answer it.` : `⚠ ${label}'s conversation began on another Claude account, so their task wasn't sent: open the terminal to choose an account.` }]);
        }
      }
    }, 1000);
    bootTimer = setTimeout(() => {
      // Nobody would free the CEO, and all their later work would wait.
      if (!done && untaken()) {
        return finish({ ok: false, text: '', errors: [plugged ? `${label} didn't take the task. Name a model for the CEO, as provider/model, or sign in to a provider in ${label}.` : noPlugin] });
      }
      if (done || begun || (cli === 'codex' && !enforced)) return;
      const unheard = cli !== 'opencode' ? '' : plugged ? " With no model it waits: name one in this agent's setup, or sign in there." : " It does nothing without the office's plugin, which hasn't loaded yet.";
      log([{ kind: 'error', text: `⚠ ${label} hasn't started on the task yet. Open the terminal to see what it's waiting for.${unheard}` }]);
    }, BOOT_MS + 5000 * addDirs.length);
  };

  /**
   * Codex tells the office nothing when a turn fails: only its screen does. The watchdog frees an agent left like that,
   * but nobody would the CEO, and all their later work would wait.
   */
  const watchFailure = () => {
    failureTimer = setInterval(() => {
      const failure = Date.now() - term.outputAt > FAILED_QUIET_MS ? codexFailure(screenSince(term.screen(TERM_ROWS), header)) : null;
      if (!failure) return;
      if (interruptions(failure)) interrupted();
      else finish({ ok: false, text: lastText, errors: [failure] });
    }, 5_000);
  };

  /**
   * Codex has no way to run with the office's MCP server alone: one added since the office looked, as it started, would
   * be on. This narrows that gap, it doesn't close it: a session that is over sooner isn't looked at again.
   */
  const watchServers = (command: { file: string; args: string[] }, serversOff: string[]) => {
    serversTimer = setTimeout(() => {
      const look = () => codexServersOff(command, opts.cwd).catch(() => null);
      void look().then((now) => now ?? look()).then((now) => {
        if (now?.join() !== serversOff.join()) finish({ ok: false, text: lastText, errors: ["The MCP servers of your Codex changed while the CEO started, or it doesn't say which there are, so they were stopped."] });
      });
    }, SERVERS_AGAIN_MS);
  };

  /** No CLI came of this session, so none will remove its folder when it closes. */
  const dropFiles = () => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }, () => undefined);

  /** `first`: flags that come before the launch's own. */
  const begin = (first: string[] = []) => {
    if (done || leaving) return dropFiles(); // stopped while its thread was being unarchived, or its version read
    let pty: Pty;
    try {
      pty = spawnPty(cmd!.file, [...cmd!.args, ...first, ...launch.args], { cols: term.cols, rows: term.rows, cwd: opts.cwd, env }, metaOf(launching));
    } catch (err) {
      setTimeout(() => finish({ ok: false, text: '', errors: [`Could not start ${label}: ${(err as Error).message}`] }), 0);
      dropFiles();
      return;
    }
    launching.proc = pty;
    live = launching;
    wire(launching, opts.office);
    shotTimer = setInterval(collectShots, 2000);
    watchBoot(pty);
    if (cli === 'codex' && opts.role === 'ceo') watchFailure();
  };

  /** The same in the agent's Box: the session's files go there first, then the CLI starts under tmux. */
  const beginInBox = async (b: NonNullable<typeof box>) => {
    try {
      boxFiles.push([`${dir}/launch.json`, JSON.stringify({ file: cmd!.file, args: [...cmd!.args, ...launch.args], cwd: opts.cwd, events })]);
      for (const [file, text] of boxFiles) await b.api.write(b.boxId, file, text);
      if (done || leaving) return;
      const pty = boxPty(launching, b, term.cols, term.rows, 0, env);
      launching.proc = pty;
      live = launching;
      wire(launching);
      await pty.open('new');
      remember(launching);
      watchBoot(pty);
    } catch (err) {
      finish({ ok: false, text: '', errors: [`Could not start ${label} in the cloud machine: ${(err as Error).message}`] });
    }
  };

  if (box) void beginInBox(box);
  else if (cli === 'codex' && cmd) {
    void readyCodex(cmd, opts).then(({ hooks, serversOff }) => {
      if (!done) log([codexRulesLine(rules.kind, hooks.version)]);
      begin([...serversOff, ...hooks.args]);
      if (opts.role === 'ceo' && !done) watchServers(cmd, serversOff);
    }, async (error: Error) => {
      const tooOld = await checkCodexVersion(cmd); // installed since the office looked
      finish({ ok: false, text: '', errors: [tooOld ?? `Could not start ${opts.role === 'ceo' ? 'the CEO on ' : ''}your Codex: ${clip(error.message, 240)}`], cliRefused: !!tooOld });
      begin(); // which only tidies up after a session that is over
    });
  }
  // The office looked at its version when it started; another one may be installed since.
  else if (cli === 'opencode' && cmd) {
    void checkOpenCodeVersion(cmd).then((problem) => {
      debugLog('opencode', 'pre-spawn version', { agentId: opts.agentId, ok: !problem });
      if (problem) finish({ ok: false, text: '', errors: [problem], cliRefused: true });
      else if (!done) log([openCodeRulesLine(rules.kind)]);
      begin(); // which only tidies up after a session that is over
    });
  } else begin();

  return handle;
}
