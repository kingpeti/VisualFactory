import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { browserProblem, playwrightMcp } from './browser.ts';
import { HOME_DIR } from './config.ts';
import { BOX_CDP, BoxPty, boxHooksReady, finishedTurn, lookAtBoxCli, readFrom, type BoxCliRecord, type BoxTarget } from './boxCli.ts';
import { BOX_BIN, BOX_CLI_BIN, BOX_HOME, boxSessionDir, signInCommand, tmuxKill } from './boxScripts.ts';
import { BOX_ENV } from './cloud.ts';
import { ADD_DIR_TITLE, bundledClaude, checkCodexVersion, checkOpenCodeVersion, cliLabel, CLIS, CODEX_HOOK_SOURCE, codexFailure, codexHookArgs, codexHookCommand, codexHookTrust, codexServersOff, codexThread, commandFor, hookReviewKey, interruptions, isCli, launchArgs, managerQuestion, newSessionId, NOTIFY_SOURCE, OPENCODE_PLUGIN_FILES, screenSince, signedOutScreen, startupKey, STATUSLINE_SOURCE, trustKey, type LaunchContext } from './clis.ts';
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

/** A CLI the keeper held, back in its agent's terminal; null when it exited meanwhile, what was kept of it isn't whole, or that terminal is gone or taken. */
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
  // as without a restart (BootWatch): only from here on can the plugin tell.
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
function idleToolCall(live: LiveCli, body: Record<string, unknown>): Record<string, unknown> {
  const { answer, refusal } = idleGuard(asksOffice(live) ? live.cli : null, live.rules, body);
  if (refusal) {
    debugLog('rules', 'denied at the prompt', { agentId: live.agentId, cli: live.cli, tool: body.tool_name });
    live.term.onIdleRefusal?.(refusal);
  }
  return answer;
}

/** Typed at a CLI waiting at its prompt: a follow-up, or refused when the office can't take it. */
function idlePrompt(live: LiveCli, body: Record<string, unknown>): Record<string, unknown> {
  const text = String(body.prompt ?? '').trim();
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

/** How a session ended, before its cost and turns are added. */
type Ending = Omit<SessionResult, 'costUsd' | 'turns'>;
/** What a CLI reports to the office, or the office's answer to it. */
type HookBody = Record<string, unknown>;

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

const imageMime = (file: string): string | null => (/\.png$/i.test(file) ? 'image/png' : /\.jpe?g$/i.test(file) ? 'image/jpeg' : null);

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
class CliSession implements SessionHandle {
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
  private readonly cb: SessionCallbacks;
  private readonly savesShots: boolean; // its browser's screenshots are only in files (collectShots)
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
    this.savesShots = this.cli !== 'claude' && opts.browserTesting;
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
    this.watchShots();
  }

  // ---------- screenshots ----------

  watchShots() {
    this.watches.push(setInterval(() => this.collectShots(), 2000));
  }

  /** Codex and OpenCode don't send a screenshot along: pass on those their browser saved. all: the last look. */
  private collectShots(all = false) {
    const { live } = this;
    if (!this.savesShots || !live) return;
    if (live.box) return; // collectBoxShots
    for (const shot of newScreenshots(path.join(live.dir, 'browser'), live.shots, all ? Infinity : Date.now())) {
      live.shots.add(shot.name);
      try {
        this.cb.screenshot(fs.readFileSync(shot.file), shot.mime);
      } catch {
        // removed before we got to it
      }
    }
  }

  /** The same in a Box, read from its browser folder there, all at once: the session's last look, before it closes. */
  private async collectBoxShots({ box, dir, shots }: LiveCli) {
    if (!box) return;
    const folder = `${dir}/browser`;
    const files = await box.api.files(box.boxId, folder);
    for (const { name } of files.sort((first, second) => first.name.localeCompare(second.name))) {
      const mime = imageMime(name);
      if (!mime || shots.has(name)) continue;
      const data = await box.api.read(box.boxId, `${folder}/${name}`, { base64: true }).catch(() => null);
      if (!data) continue;
      shots.add(name);
      this.cb.screenshot(Buffer.from(data, 'base64'), mime);
    }
  }

  /** screenshotFile for a Box: the saved screenshot read from the agent's worktree there. */
  private async boxScreenshotFile(text: string) {
    const link = text.match(/\]\(([^)\s]+\.(?:png|jpe?g))\)/i)?.[1];
    const box = this.live?.box;
    if (!link || !box) return;
    const file = link.startsWith('/') ? link : path.posix.join(this.opts.cwd, link);
    const data = await box.api.read(box.boxId, file, { base64: true }).catch(() => null);
    if (data) this.cb.screenshot(Buffer.from(data, 'base64'), imageMime(link) ?? 'image/jpeg');
  }

  /** The images a tool call returned, or the file its screenshot went to. */
  private toolShots(name: string, { text, images }: ReturnType<typeof toolOutput>) {
    // Codex's unnamed screenshots are collected from the browser's folder (a cloud agent's hooks may not be trusted yet).
    if (this.cli === 'claude') for (const image of images) this.cb.screenshot(Buffer.from(image.data, 'base64'), image.mime);
    if (name !== 'mcp__playwright__browser_take_screenshot' || images.length) return;
    if (this.inBox) {
      void this.boxScreenshotFile(text);
      return;
    }
    const saved = screenshotFile(this.opts.cwd, text);
    if (saved) this.cb.screenshot(saved.data, saved.mime);
  }

  // ---------- how a turn and the session end ----------

  /** A cloud agent's CLI that failed (or said nothing) because its login expired: the task waits for a new sign-in. */
  private lostSignIn({ ok, text, errors, interrupted, signedOut }: Ending): boolean {
    const cut = interrupted || signedOut || errors[0] === 'Stopped by manager';
    if (!this.inBox || cut) return false;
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
    this.collectShots(true);
    this.cleanUp();
    const { live } = this;
    const close = () => {
      if (live) this.letGo(live, keep && !signedOut);
      this.cb.tool(null);
      this.cb.finished({ ...ending, costUsd: this.costUsd, turns: this.turns });
    };
    // A Box's screenshots are fetched before its CLI (and its session folder) can go.
    if (live?.box && this.savesShots) void this.collectBoxShots(live).catch(() => undefined).finally(close);
    else close();
  }

  private letGo(live: LiveCli, keep: boolean) {
    if (lives.get(this.term) !== live) return;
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
    const before = interruptions(this.term.screen());
    let looks = 0;
    const look = () => {
      if (this.done) return;
      if (interruptions(this.term.screen()) > before) this.interrupted();
      else if (++looks < 4) setTimeout(look, 1000);
    };
    setTimeout(look, 800);
  };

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
  private readonly events = new Map<string, (body: HookBody, subagent: boolean) => HookBody | void>([
    ['PreToolUse', (body, subagent) => this.toolCall(body, subagent)],
    ['PreSkillShellCommand', (body, subagent) => this.guard(body, subagent)], // a command written into a skill, run as the skill loads: no tool call of its own
    ['PostToolUse', (body, subagent) => this.toolDone(body, subagent)],
    ['PostToolUseFailure', (body, subagent) => this.toolDone(body, subagent)],
    ['UserPromptSubmit', (body, subagent) => this.promptTaken(body, subagent)],
    ['Stop', (body) => this.answered(body)],
    ['StopFailure', (body) => this.turnedAway(body)],
    ['Notification', (body) => this.notified(body)],
    ['StatusLine', (body) => this.statusSeen(body)],
    ['Interrupt', (_body, subagent) => (subagent ? undefined : this.interrupted())], // Codex and OpenCode: Esc in their terminal
    // Codex's notify program and the OpenCode plugin
    ['TurnComplete', (body) => this.turnComplete(body)],
    ['TurnError', (body) => this.turnFailed(body)],
    ['SessionLost', () => this.conversationLost()],
    ['Ready', () => void (this.plugged = true)], // OpenCode's plugin is set up
  ]);

  hook(body: HookBody): HookBody {
    const event = String(body.hook_event_name ?? '');
    const subagent = typeof body.agent_id === 'string' && body.agent_id !== ''; // a subagent's call: kept off the log
    if (!subagent) this.keepSession(event, body);
    return this.events.get(event)?.(body, subagent) ?? {};
  }

  /** The session a hook reports, once there is a conversation to go on with. */
  private reportedSession(event: string, body: HookBody): string | null {
    // OpenCode's plugin has no file to show: the session is there once it takes a prompt. In a Box, its hook script
    // looked for the transcript there.
    if (this.cli !== 'opencode') return resumableSession(body, this.inBox ? () => body.transcript_exists === true : fs.existsSync);
    return event === 'UserPromptSubmit' && typeof body.session_id === 'string' ? body.session_id : null;
  }

  private keepSession(event: string, body: HookBody) {
    // Not yet for a notification, which can come from a question asked before the prompt is taken, or Codex's start.
    if (event === 'Notification' || event === 'SessionStart') return;
    if (body.session_id === this.kept) return;
    const id = this.reportedSession(event, body);
    if (!id) return;
    this.kept = this.mainThread = id;
    if (this.live) {
      this.live.resumeId = id; // /clear and /resume change it
      remember(this.live);
    }
    this.cb.sessionId(id);
  }

  /** A guard event's answer by the session's rules; a refusal is logged with its reason. */
  private guard(body: HookBody, subagent: boolean): HookBody {
    const { cli, opts, rules } = this;
    if (!this.enforced) return CLAUDE_ALLOW;
    const { answer, denied } = toolGuard(cli, rules, body);
    if (denied) {
      const name = String(body.tool_name ?? '');
      // Of OpenCode's steps only a refused one is shown (#112).
      if (cli === 'opencode') this.log([{ kind: 'tool', tool: name, text: `⏺ ${describeTool(opts.cwd, name, toolInput(body))}` }]);
      this.log([{ kind: 'error', text: denialLine(denied.reason) }]);
      debugLog('rules', 'denied', { agentId: opts.agentId, cli, kind: rules.kind, tool: body.tool_name, rule: denied.rule, subagent });
    }
    return answer;
  }

  private toolCall(body: HookBody, subagent: boolean): HookBody {
    if (this.cli === 'opencode' || subagent) return this.guard(body, subagent);
    this.toolStarted(String(body.tool_name ?? ''), body);
    const answer = this.guard(body, subagent);
    if (answer !== CLAUDE_ALLOW) this.cb.tool(null);
    return answer;
  }

  private toolStarted(name: string, body: HookBody) {
    const input = toolInput(body);
    this.busy();
    this.turns += 1;
    this.toolNames.set(String(body.tool_use_id ?? ''), name);
    this.log([{ kind: 'tool', tool: name, text: `⏺ ${describeTool(this.opts.cwd, name, input)}` }, ...(name === 'TodoWrite' ? todoLines(input) : [])]);
    this.cb.tool(name);
    if (name === 'mcp__playwright__browser_navigate' && typeof input.url === 'string') this.cb.browserUrl(input.url);
  }

  private toolDone(body: HookBody, subagent: boolean) {
    if (subagent) return;
    const { cwd } = this.opts;
    const name = this.toolNames.get(String(body.tool_use_id ?? '')) ?? String(body.tool_name ?? '');
    const out = toolOutput(body.tool_response);
    this.toolShots(name, out);
    const url = name.startsWith('mcp__playwright__') ? out.text.match(/Page URL:\s*(\S+)/) : null;
    if (url) this.cb.browserUrl(url[1]);
    if (body.hook_event_name === 'PostToolUseFailure') this.log([{ kind: 'error', text: `  ⎿ ${clip(tidyPaths(cwd, String(body.error ?? out.text ?? 'Error')).split('\n')[0] || 'Error', 200)}` }]);
    else if (name !== 'TodoWrite') this.log(summariseResult(cwd, name, out.text));
    this.cb.tool(null);
  }

  private promptTaken(body: HookBody, subagent: boolean) {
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
    const limits = (body.rate_limits ?? {}) as Record<string, { used_percentage?: unknown; resets_at?: unknown } | null>;
    for (const [type, limit] of Object.entries(limits)) this.usageSeen(type, Number(limit?.used_percentage), Number(limit?.resets_at));
    return { statusLine: this.statusLine };
  }

  /** How much of a usage limit is used, and when it resets (epoch seconds; NaN: not told). */
  private usageSeen(type: string, used: number, resets: number) {
    if (!Number.isFinite(used)) return;
    const resetsAt = resets > 0 ? resets * 1000 : null;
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
    // Pasted, so newlines stay in the message instead of sending it early; then Enter.
    const clean = text.replace(/\x1b\[20[01]~/g, '').replace(/\r\n?/g, '\n');
    this.launched.push(clean.trim());
    this.clearRefused(proc);
    quietly(() => proc.write(`\x1b[200~${clean}\x1b[201~`));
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

// ---------- starting up ----------

const SIGN_IN = /Not logged in|run \/login|Select login method|Sign in with ChatGPT|Please login|Invalid API key/i;
/** First-run screens only the manager should answer: the CLI waits for them in the terminal. */
const SETUP = /Choose the text style|Press Enter to continue|Bypass Permissions mode|Settings Error|Codex agent sandbox|Use existing model/i;

/**
 * Starting up: answer the folder-trust question for the office's own worktrees (the answer that trusts it), and say
 * so when a CLI is waiting on something only the manager can do (signing in). Each --add-dir folder can add one more
 * question (Down, then Enter a few seconds later), so each adds to the keys, the time allowed and the wait before
 * saying it hasn't started.
 */
class BootWatch {
  private readonly addDirs: string[];
  private readonly screenTimer: NodeJS.Timeout;
  private readonly nudged = new Set<string>();
  private trustKeys = 0; // keys pressed on a folder-trust question (a few at most)
  private trustedAt = 0;

  constructor(private readonly session: CliSession, private readonly pty: Pty) {
    this.addDirs = session.cli === 'claude' ? claudeAddDirs(session.opts.additionalDirectories, session.rules) : [];
    this.screenTimer = setInterval(() => this.look(), 1000);
    session.watches.push(this.screenTimer, setTimeout(() => this.overdue(), BOOT_MS + 5000 * this.addDirs.length));
  }

  private look() {
    const { session } = this;
    if (session.done || Date.now() - session.started > BOOT_MS * 2 + 5000 * this.addDirs.length) {
      clearInterval(this.screenTimer);
      if (session.cli === 'opencode' && !session.plugged) this.noPlugin();
      return;
    }
    // Only what this session drew: an earlier one's question can still be on screen above the office's note.
    const screen = screenSince(session.term.screen(), session.header);
    this.answerTrust(screen);
    this.nudge(screen);
  }

  private noPlugin() {
    this.session.finish({ ok: false, text: '', errors: [`${this.session.label} runs without the office's plugin, so the office can't check what it does. It did nothing, and was stopped. A \`plugin.use\` policy in your OpenCode config, or your organization's, may keep the plugin out.`] });
  }

  private answerTrust(screen: string) {
    const { session, pty } = this;
    // Only until the CLI takes its prompt: after that, what's on screen can be the model's own output, drawn to look
    // like a question (and the last selection, a real one only the manager should answer).
    const mayAnswer = !session.begun && this.trustKeys < 12 + 2 * this.addDirs.length && Date.now() - this.trustedAt > 3000;
    const key = mayAnswer ? startupKey(screen, this.addDirs) : null;
    if (!key) return;
    debugLog('trust', 'answered trust prompt', { cli: session.cli, key });
    this.trustKeys += 1;
    if (key === 'down') {
      quietly(() => pty.write(session.term.appCursor ? '\x1bOB' : '\x1b[B'));
      return;
    }
    this.trustedAt = Date.now(); // the question takes a moment to go: don't answer it twice
    this.tellAnswer(screen);
    quietly(() => pty.write('\r'));
  }

  private tellAnswer(screen: string) {
    const { label, enforced } = this.session;
    if (!hookReviewKey(screen)) return this.session.log([{ kind: 'system', text: `✓ Trusted ${ADD_DIR_TITLE.test(screen) ? 'an added folder' : 'the worktree'} for ${label}.` }]);
    if (hooksHinted) return;
    hooksHinted = true;
    this.session.log([{ kind: 'system', text: enforced ? `ℹ ${label} has hooks, yours or the repository's, that you haven't reviewed: they stay off. To review them, type /hooks in this terminal.` : `ℹ To see ${label}'s steps here, trust the office's hooks once: in this terminal, type /hooks and press t. Until then the office shows its task.` }]);
  }

  /** Whether the manager is to be told of `what`, which is on screen, for the first time. It then counts as told. */
  private firstTime(what: string, onScreen: boolean): boolean {
    if (!onScreen || this.nudged.has(what)) return false;
    this.nudged.add(what);
    return true;
  }

  private nudge(screen: string) {
    const { session } = this;
    if (this.firstTime('login', SIGN_IN.test(screen))) return this.needsSignIn();
    const inSetup = !trustKey(screen) && Date.now() - this.trustedAt > 5000 && SETUP.test(screen);
    if (this.firstTime('setup', inSetup)) return session.log([{ kind: 'error', text: `⚠ ${session.label} is waiting on a setup screen: open the terminal to answer it.` }]);
    const question = managerQuestion(screen);
    if (question && this.firstTime(question, true)) session.log([{ kind: 'error', text: question === 'idle resume' ? `⚠ ${session.label} is asking whether to resume an idle conversation, which uses part of your usage limit: open the terminal to answer it.` : `⚠ ${session.label}'s conversation began on another Claude account, so their task wasn't sent: open the terminal to choose an account.` }]);
  }

  private needsSignIn() {
    const { session } = this;
    // A cloud agent's CLI is signed in through the office's own sign-in, which then starts the task again.
    if (session.box) session.finish({ ok: false, text: '', errors: [`${session.label} isn't signed in in their cloud machine.`], signedOut: true, unheard: !session.begun });
    else session.log([{ kind: 'error', text: `⚠ ${session.label} needs you to sign in: open the terminal and sign in there, or run "${session.cli}" in a terminal of your own.` }]);
  }

  /** It should have taken its task by now. */
  private overdue() {
    const { session } = this;
    const { label } = session;
    if (session.done) return;
    // Nobody would free the CEO, and all their later work would wait.
    if (session.untaken()) {
      if (session.plugged) session.finish({ ok: false, text: '', errors: [`${label} didn't take the task. Name a model for the CEO, as provider/model, or sign in to a provider in ${label}.`] });
      else this.noPlugin();
      return;
    }
    const tellsNothing = session.cli === 'codex' && !session.enforced;
    if (session.begun || tellsNothing) return;
    session.log([{ kind: 'error', text: `⚠ ${label} hasn't started on the task yet. Open the terminal to see what it's waiting for.${this.openCodeHint()}` }]);
  }

  private openCodeHint(): string {
    if (this.session.cli !== 'opencode') return '';
    return this.session.plugged ? " With no model it waits: name one in this agent's setup, or sign in there." : " It does nothing without the office's plugin, which hasn't loaded yet.";
  }
}

// ---------- a new CLI: files for this session, and the command line ----------

type Command = NonNullable<ReturnType<typeof commandFor>>;

/** What a new CLI is given: its prompt (or where that is), the files the office wrote for it, and its servers. */
type Setup = Pick<LaunchContext, 'prompt' | 'files' | 'browser' | 'office'>;

/** A new CLI, ready to start. */
interface NewCli {
  command: Command;
  args: string[];
  env: Record<string, string>;
  live: LiveCli;
}

/**
 * The office's own environment for a CLI. Each agent must be a clean instance on the account its CLI is logged into: no
 * API keys (they would switch Claude Code's billing to the API) and nothing inherited from a Claude Code session the
 * office itself was started from.
 */
function officeEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(ANTHROPIC_|CLAUDE)/i.test(name) && name !== 'CLAUDE_CONFIG_DIR') continue;
    if (/^(NO_COLOR|FORCE_COLOR|TERM_PROGRAM|TERM_PROGRAM_VERSION|CODEX_THREAD_ID|OPENCODE_(CLI_)?CONFIG_CONTENT)$/i.test(name)) continue;
    env[name] = value;
  }
  return env;
}

/** Starts a new CLI for a session, on this computer or in the agent's Box. */
class CliStart {
  private readonly token = crypto.randomUUID();
  private readonly sessionId: string;
  private readonly dir: string;
  /** Through the keeper, a hook waits while the office restarts instead of failing: the CLIs allow it longer. */
  private readonly keeper: string | null;
  /** A Box's CLI can't reach the office at all: its hooks write to this file, which the office reads. */
  private readonly events: string;
  private readonly hookUrl: string;
  private readonly boxFiles: [string, string][] = []; // written into the Box when the CLI starts

  constructor(private readonly session: CliSession) {
    const { box, cli, opts } = session;
    this.sessionId = opts.resumeSessionId ?? newSessionId(cli);
    this.dir = box ? boxSessionDir(this.token) : path.join(SESSIONS_DIR, this.token);
    this.keeper = box ? null : keeperHookUrl();
    this.events = `${this.dir}/events.jsonl`;
    this.hookUrl = box ? this.events : `${this.keeper ?? officeUrl}/api/hooks/${this.token}`;
  }

  start() {
    const { session } = this;
    const { box, cli, opts, rules } = session;
    const command = this.command();
    if ('problem' in command) return session.failSoon(command.problem);
    const browser = this.browser();
    const guardIssue = box ? null : gitGuardProblem(prepareGitGuard(), rules.kind);
    if (guardIssue) session.log([{ kind: 'error', text: guardIssue }]);
    const prompt = this.fullPrompt();
    const office = opts.office && !box ? { url: `${officeUrl}/api/mcp/${this.token}`, tools: opts.office.names } : null;
    let setup: Setup;
    try {
      setup = this.setUp({ prompt, browser, office });
    } catch (err) {
      return session.failSoon(`Could not prepare ${session.label}: ${(err as Error).message}`);
    }
    const given = setup.prompt.trim(); // a long one is a pointer to its file
    session.officePrompts.push(given);
    session.launched.push(given);
    const launch = launchArgs(cli, this.launchContext(setup));
    const env = this.environment(launch.env);
    debugLog('gitguard', 'session env', { agentId: opts.agentId, cli, kind: rules.kind, defaultBranch: rules.defaultBranch, box: !!box });
    session.term.note(session.header);
    this.run({ command, args: launch.args, env, live: this.newLive(given) });
  }

  /** The program to run, or why there is none. */
  private command(): Command | { problem: string } {
    const { box, cli, label } = this.session;
    if (box && cli === 'opencode') return { problem: `${label} can't run in a cloud machine yet: give this agent Claude Code or Codex.` };
    // In a Box the CLI is the office's own pinned copy there, by its full path; here, the one found on this computer.
    if (box) return { file: `${BOX_CLI_BIN}/${CLIS.find(({ id }) => id === cli)!.command}`, args: [] };
    const found = commandFor(cli);
    if (!terminalsAvailable) return { problem: `Could not start ${label}: the terminal module could not be loaded on this machine.` };
    if (!found) return { problem: `Could not start ${label}: ${label} isn't installed (no "${cli}" on PATH).` };
    const problem = this.unfit(found);
    return problem ? { problem } : found;
  }

  /** Why the program on this computer can't do this session, if it can't. */
  private unfit({ file }: Command): string | null {
    const { cli, label, opts } = this.session;
    const unknownModel = cli === 'opencode' && opts.model && !openCodeModel(opts.model);
    if (unknownModel) return `${label} names a model as provider/model, like anthropic/claude-opus-5-5. Change the model "${opts.model}" in this agent's setup, or in Settings if it is the office's default.`;
    // cmd.exe runs a batch file, and after a quote in the task takes its words for commands: the CEO has no shell, so
    // they don't start from one. npm's are no problem: commandFor runs what those run.
    if (opts.role === 'ceo' && /\.(cmd|bat)$/i.test(file)) return `Could not start ${label} for the CEO: ${file} is a batch file, which would run text from their tasks as commands. Install ${label} with npm instead.`;
    return null;
  }

  /**
   * The browser for a session. Its snapshots and unnamed screenshots go to the session's folder, not the worktree. In a
   * Box, Playwright attaches to the Box's own Chromium.
   */
  private browser(): Setup['browser'] {
    const { session, dir } = this;
    const { box } = session;
    if (!session.opts.browserTesting) return null;
    if (box?.browser) return { command: `${BOX_CLI_BIN}/playwright-mcp`, args: ['--cdp-endpoint', BOX_CDP, '--output-dir', `${dir}/browser`] };
    const browser = box ? null : playwrightMcp(path.join(dir, 'browser'));
    const issue = box ? "⚠ This cloud machine has no browser, so this session can't test in one." : browserProblem(browser);
    if (issue) session.log([{ kind: 'error', text: issue }]);
    return browser;
  }

  private fullPrompt(): string {
    const { prompt, outputSchema } = this.session.opts;
    const text = prompt.replace(/\r\n?/g, '\n'); // OpenCode wouldn't send one with other line ends
    if (!outputSchema) return text;
    return `${text}\n\nWhen you are done, end your final message with your report as one JSON object in a \`\`\`json block, matching this JSON schema:\n${JSON.stringify(outputSchema)}`;
  }

  private put(file: string, text: string) {
    if (this.session.box) this.boxFiles.push([file, text]);
    else fs.writeFileSync(file, text);
  }

  /** Write the files a session has of its own. */
  private setUp({ prompt, browser, office }: Omit<Setup, 'files'>): Setup {
    const { dir } = this;
    const { box, opts } = this.session;
    const pathApi = box ? path.posix : path;
    if (!box) this.makeFolder();
    const settings = this.claudeSettings();
    const servers: Record<string, unknown> = { ...(browser && { playwright: browser }), ...(office && { office: { type: 'http', url: office.url } }) };
    const files = { settings: pathApi.join(dir, 'settings.json'), mcp: Object.keys(servers).length ? pathApi.join(dir, 'mcp.json') : null, system: pathApi.join(dir, 'instructions.md') };
    this.put(files.settings, JSON.stringify(settings, null, 2));
    if (files.mcp) this.put(files.mcp, JSON.stringify({ mcpServers: servers }, null, 2));
    this.put(files.system, opts.systemAppend);
    return { prompt: prompt.length > INLINE_PROMPT_MAX ? this.promptInFile(prompt, pathApi) : prompt, files, browser, office };
  }

  private makeFolder() {
    const { opts } = this.session;
    writeHelpers();
    fs.mkdirSync(this.dir, { recursive: true });
    // A session the office closed on (or that died with it) left its long prompt behind, where the CEO would find it.
    if (opts.role === 'ceo') dropTaskFiles(opts.cwd);
  }

  /** Put a long prompt in a file: what the CLI is told instead. */
  private promptInFile(prompt: string, pathApi: Pick<typeof path, 'join'>): string {
    const { session } = this;
    const file = promptFile(session.opts.role, session.opts.cwd, this.dir, pathApi);
    if (session.opts.role === 'ceo') {
      session.ceoTask = file;
      debugLog('ceo', 'long prompt in the CEO folder', { chars: prompt.length });
    }
    this.put(file, prompt);
    return `Your task is in ${file}. Read all of it first, then do what it says.`;
  }

  /** The events Claude Code tells the office about. */
  private hookEvents(): string[] {
    const { cli, enforced, opts } = this.session;
    if (!enforced) return HOOK_EVENTS;
    // Only the office's own copy: an older Claude Code stops at an event it doesn't know.
    if (bundledClaude() !== null) return [...HOOK_EVENTS, 'PreSkillShellCommand'];
    if (cli === 'claude') debugLog('rules', "commands written into skills aren't checked: not the Agent SDK's Claude Code", { agentId: opts.agentId });
    return HOOK_EVENTS;
  }

  /** How Claude Code's hooks and status line reach the office. */
  private claudeCallbacks() {
    const { events, hookUrl } = this;
    if (this.session.box) return { hook: { type: 'command', command: `node ${BOX_BIN}/hook.cjs ${events}`, timeout: 30 }, statusLine: `node ${BOX_BIN}/statusline.cjs ${events}` };
    return {
      hook: { type: 'http', url: hookUrl, timeout: this.keeper ? 120 : 30 },
      statusLine: `${shellArg(process.execPath)} ${shellArg(path.join(BIN_DIR, 'statusline.cjs'))} ${shellArg(hookUrl)}`,
    };
  }

  private claudeSettings() {
    const { box, rules } = this.session;
    const { hook, statusLine } = this.claudeCallbacks();
    return {
      ...claudeRuleSettings(rules, box ? 'linux' : process.platform),
      hooks: claudeHooks(this.hookEvents(), hook),
      statusLine: { type: 'command', command: statusLine, padding: 0 },
      ...(box?.apiKeyHelper ? { apiKeyHelper: box.apiKeyHelper } : {}),
    };
  }

  private launchContext(setup: Setup): LaunchContext {
    const { box, opts, rules } = this.session;
    const { events, hookUrl, sessionId } = this;
    return {
      ...setup,
      systemAppend: opts.systemAppend,
      model: opts.model,
      effort: opts.effort,
      resumeId: opts.resumeSessionId,
      sessionId,
      name: opts.label ?? 'cubefarm',
      role: opts.role,
      additionalDirectories: opts.additionalDirectories,
      notify: box ? { script: `${BOX_BIN}/notify.cjs`, url: events } : { script: path.join(BIN_DIR, 'notify.cjs'), url: hookUrl },
      codexHook: box ? `${BOX_BIN}/codex-hook.cjs` : path.join(BIN_DIR, 'codex-hook.cjs'),
      plugin: box ? '' : pathToFileURL(OPENCODE_PLUGIN).href,
      ...(box ? { node: 'node', posix: true } : {}),
      rules,
    };
  }

  /**
   * What the CLI runs with, and git's own guard for every one. In a Box nothing of the office's own environment goes
   * along (a Windows PATH, the manager's other secrets): only what a Box needs and the credentials this CLI signs in with.
   */
  private environment(launchEnv: Record<string, string>): Record<string, string> {
    const { box, opts, rules, statusLine } = this.session;
    if (box) return boxGitGuardEnv({ ...BOX_ENV, ...box.env, ...launchEnv, CUBEFARM_STATUS: statusLine }, rules);
    const env = { ...officeEnv(), TERM: 'xterm-256color', COLORTERM: 'truecolor', ...opts.env, ...launchEnv };
    return localGitGuardEnv(env, rules, opts.role === 'ceo' ? [opts.cwd] : [opts.cwd, ...opts.additionalDirectories]);
  }

  private newLive(prompt: string): LiveCli {
    const { session, token, dir, sessionId } = this;
    const { box, cli, opts, rules, statusLine } = session;
    const resumeId = cli === 'codex' ? (opts.resumeSessionId ?? null) : sessionId;
    return { agentId: opts.agentId ?? '', cli, term: session.term, proc: null, token, dir, resumeId, opening: prompt.slice(0, 40), statusLine, shots: new Set(), session, rules, guard: launchMark(cli, session.inBox, rules), gone: cli === 'opencode', ...(box ? { box: { api: box.api, boxId: box.boxId } } : {}) };
  }

  // ---------- the start itself ----------

  private run(fresh: NewCli) {
    const { box, cli } = this.session;
    if (box) void this.startInBox(fresh, box);
    else if (cli === 'codex') this.startCodex(fresh);
    else if (cli === 'opencode') this.startOpenCode(fresh);
    else this.startHere(fresh);
  }

  /** No CLI came of this session, so none will remove its folder when it closes. */
  private dropFiles() {
    fs.rm(this.dir, { recursive: true, force: true, maxRetries: 5 }, () => undefined);
  }

  /** `first`: flags that come before the launch's own. */
  private startHere({ command, args, env, live }: NewCli, first: string[] = []) {
    const { session } = this;
    const { cli, opts, term } = session;
    if (session.done || leaving) return this.dropFiles(); // stopped while its thread was being unarchived, or its version read
    let pty: Pty;
    try {
      pty = spawnPty(command.file, [...command.args, ...first, ...args], { cols: term.cols, rows: term.rows, cwd: opts.cwd, env }, metaOf(live));
    } catch (err) {
      session.failSoon(`Could not start ${session.label}: ${(err as Error).message}`);
      this.dropFiles();
      return;
    }
    live.proc = pty;
    session.live = live;
    wire(live, opts.office);
    session.watchShots();
    new BootWatch(session, pty);
    if (cli === 'codex' && opts.role === 'ceo') this.watchFailure();
  }

  /** The same in the agent's Box: the session's files go there first, then the CLI starts under tmux. */
  private async startInBox({ command, args, env, live }: NewCli, box: BoxTarget) {
    const { session, dir, events } = this;
    const { opts, term } = session;
    try {
      this.boxFiles.push([`${dir}/launch.json`, JSON.stringify({ file: command.file, args: [...command.args, ...args], cwd: opts.cwd, events })]);
      for (const [file, text] of this.boxFiles) await box.api.write(box.boxId, file, text);
      if (session.done || leaving) return;
      const pty = boxPty(live, box, term.cols, term.rows, 0, env);
      live.proc = pty;
      session.live = live;
      wire(live);
      await pty.open('new');
      remember(live);
      new BootWatch(session, pty);
    } catch (err) {
      session.finish({ ok: false, text: '', errors: [`Could not start ${session.label} in the cloud machine: ${(err as Error).message}`] });
    }
  }

  private startCodex(fresh: NewCli) {
    const { session } = this;
    const { opts, rules } = session;
    const { command } = fresh;
    void readyCodex(command, opts).then(({ hooks, serversOff }) => {
      if (!session.done) session.log([codexRulesLine(rules.kind, hooks.version)]);
      this.startHere(fresh, [...serversOff, ...hooks.args]);
      if (opts.role === 'ceo' && !session.done) this.watchServers(command, serversOff);
    }, async (error: Error) => {
      const tooOld = await checkCodexVersion(command); // installed since the office looked
      session.finish({ ok: false, text: '', errors: [tooOld ?? `Could not start ${opts.role === 'ceo' ? 'the CEO on ' : ''}your Codex: ${clip(error.message, 240)}`], cliRefused: !!tooOld });
      this.startHere(fresh); // which only tidies up after a session that is over
    });
  }

  /** The office looked at its version when it started; another one may be installed since. */
  private startOpenCode(fresh: NewCli) {
    const { session } = this;
    void checkOpenCodeVersion(fresh.command).then((problem) => {
      debugLog('opencode', 'pre-spawn version', { agentId: session.opts.agentId, ok: !problem });
      if (problem) session.finish({ ok: false, text: '', errors: [problem], cliRefused: true });
      else if (!session.done) session.log([openCodeRulesLine(session.rules.kind)]);
      this.startHere(fresh); // which only tidies up after a session that is over
    });
  }

  /**
   * Codex tells the office nothing when a turn fails: only its screen does. The watchdog frees an agent left like that,
   * but nobody would the CEO, and all their later work would wait.
   */
  private watchFailure() {
    const { session } = this;
    const { term, header } = session;
    session.watches.push(setInterval(() => {
      const failure = Date.now() - term.outputAt > FAILED_QUIET_MS ? codexFailure(screenSince(term.screen(TERM_ROWS), header)) : null;
      if (!failure) return;
      if (interruptions(failure)) session.interrupted();
      else session.finish({ ok: false, text: session.lastText, errors: [failure] });
    }, 5_000));
  }

  /**
   * Codex has no way to run with the office's MCP server alone: one added since the office looked, as it started, would
   * be on. This narrows that gap, it doesn't close it: a session that is over sooner isn't looked at again.
   */
  private watchServers(command: Command, serversOff: string[]) {
    const { session } = this;
    session.watches.push(setTimeout(() => {
      const look = () => codexServersOff(command, session.opts.cwd).catch(() => null);
      void look().then((now) => now ?? look()).then((now) => {
        if (now?.join() !== serversOff.join()) session.finish({ ok: false, text: session.lastText, errors: ["The MCP servers of your Codex changed while the CEO started, or it doesn't say which there are, so they were stopped."] });
      });
    }, SERVERS_AGAIN_MS));
  }
}

export function startCliSession(opts: SessionOptions, callbacks: SessionCallbacks): SessionHandle {
  const prev = opts.terminal && lives.get(opts.terminal);
  const rules = sessionRulesOf(opts);
  const waiting = prev && picksUp(prev, opts, rules) ? prev : null;
  if (prev && !waiting) endLive(prev);
  const session = new CliSession(opts, callbacks, rules, waiting);
  if (waiting) session.resume(waiting);
  else if (opts.reattach) session.failSoon(`${session.label} stopped while the office restarted.`); // its CLI didn't make it through the restart after all
  else new CliStart(session).start();
  return session;
}
