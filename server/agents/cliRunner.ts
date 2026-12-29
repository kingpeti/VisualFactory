import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { HOME_DIR } from '#core/config.ts';
import { BoxPty, boxHooksReady, finishedTurn, lookAtBoxCli, readFrom, type BoxCliRecord } from '#cloud/boxCli.ts';
import { BOX_HOME, boxSessionDir, signInCommand, tmuxKill } from '#cloud/boxScripts.ts';
import { cliLabel, codexHookSource, codexThread, isCli, NOTIFY_SOURCE, openCodePluginFiles, STATUSLINE_SOURCE } from './clis.ts';
import { adoptPty, discardPty, hooksReady as keeperHooksReady, keeperPid, leaveKeeper, startKeeper, terminalsAvailable, type Pty } from '#terminal/ptyClient.ts';
import type { BoxApi } from '#cloud/box.ts';
import type { HeldPty } from '#terminal/ptyProtocol.ts';
import {
  resultText,
} from './agentRunner.ts';
import type { OfficeTools } from './ceo.ts';
import { CLAUDE_ALLOW, noDecisionAnswer, toolGuard } from '#rules/cliRules.ts';
import { gitGuardMark, hasGitGuard } from '#rules/gitGuard.ts';
import { debugLog } from '#core/log.ts';
import { officeAddress } from '#rules/officeAddress.ts';
import { officeRulesSchema, type OfficeRules } from '#rules/officeRules.ts';
import { type AgentTerminal } from '#terminal/terminal.ts';
import type { AgentCli, AgentRole } from '#shared/types.ts';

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
//
// Here are the CLIs themselves: their calls back, their terminals, and what outlives a session. The session is in
// cliSession.ts, and how a new CLI starts in cliStart.ts.

export { terminalsAvailable };

export const SESSIONS_DIR = path.join(HOME_DIR, 'sessions');
export const BIN_DIR = path.join(HOME_DIR, 'bin');
export const OPENCODE_PLUGIN = path.join(BIN_DIR, 'opencode-plugin');
/** Starting up: how long before the office says the CLI seems to be waiting on something. */
export const BOOT_MS = 60_000;
/**
 * How long an OpenCode may be without the office's plugin once it had it. When another of the manager's plugins changes,
 * the office's is set up again after that one, however long it takes. OpenCode does nothing meanwhile.
 */
const GONE_MS = 60_000;

// ---------- routing the CLIs' calls back to their sessions ----------

export let officeUrl = '';

/** The office's own address, for the hook and MCP endpoints the CLIs call back on. Set once the server listens. */
export function setOfficeUrl(url: string) {
  officeUrl = url;
  if (helpersWritten !== null) renewHelpers(); // for CLIs taken back before an office on any free port knew which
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

let helpersWritten: string | null = null; // for which ports

/**
 * The status line, notify and plugin scripts the CLIs run. Rewritten once per office start, so updates reach them, and
 * again once an office on any free port (SWARM_PORT=0) knows which one it got.
 */
export function writeHelpers() {
  const { ports } = officeAddress();
  if (helpersWritten === ports.join()) return;
  fs.mkdirSync(BIN_DIR, { recursive: true });
  fs.writeFileSync(path.join(BIN_DIR, 'statusline.cjs'), STATUSLINE_SOURCE);
  fs.writeFileSync(path.join(BIN_DIR, 'notify.cjs'), NOTIFY_SOURCE);
  fs.writeFileSync(path.join(BIN_DIR, 'codex-hook.cjs'), codexHookSource(ports));
  fs.mkdirSync(OPENCODE_PLUGIN, { recursive: true });
  for (const [name, text] of Object.entries(openCodePluginFiles(ports))) {
    const file = path.join(OPENCODE_PLUGIN, name);
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) fs.writeFileSync(file, text);
  }
  fs.rmSync(path.join(BIN_DIR, 'opencode-plugin.mjs'), { force: true, maxRetries: 3 }); // OpenCode 1's
  helpersWritten = ports.join();
}

/** For the CLIs that run already. A failure is tried again for the next new CLI: these go on with what is there, most often the same programs. */
function renewHelpers() {
  try {
    writeHelpers();
  } catch (error) {
    console.warn(`could not write the programs CLIs report through to ${BIN_DIR}: those kept running may use older ones`, error);
  }
}

// ---------- plumbing ----------

/** What a tool call returned, as text, and any images in it (Playwright screenshots). */
export function toolOutput(response: unknown): { text: string; images: { data: string; mime: string }[] } {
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
export function quietly(fn: () => void) {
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
export interface LiveCli {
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
export const lives = new Map<AgentTerminal, LiveCli>();
export let leaving = false; // the office is stopping: no CLI starts any more
/** A CLI left at its prompt this long is closed; its session can still be resumed. */
const IDLE_MS = 30 * 60_000;
/** The same in a Box: closed sooner, so the Box can pause and stop costing. */
const BOX_IDLE_MS = 5 * 60_000;

/** In a Codex's or OpenCode's launchMark: what it calls the office with waits for the answer. */
const CHECKED = ' checked';
/** What a CLI was started for. Its environment and flags are fixed then: a task with another mark gets a fresh one. */
export const launchMark = (cli: AgentCli, inBox: boolean, rules: OfficeRules): string => gitGuardMark(rules) + (cli !== 'claude' && !inBox ? CHECKED : '');
/**
 * Whether the office's answer to a tool call counts for this CLI: on this computer, but a Codex from before the office checked
 * its calls only reports them, and such an OpenCode not even that. A Box's hook approves every call by itself.
 */
export const asksOffice = ({ cli, box, guard }: Pick<LiveCli, 'cli' | 'box' | 'guard'>): boolean => !box && (cli === 'claude' || !!guard?.endsWith(CHECKED));
/** Started with all the office guards it with today. One without finishes the turn it is in, and no more. */
export const hasGuards = (live: Pick<LiveCli, 'cli' | 'box' | 'guard'>): boolean => hasGitGuard(live.guard) && asksOffice(live) === !live.box;

export const toolInput = (b: Record<string, unknown>) => (b.tool_input && typeof b.tool_input === 'object' ? b.tool_input : {}) as Record<string, unknown>;

/** The CLI has exited, or has had a few seconds to. */
const exitOf = (p: Pty) =>
  new Promise<void>((resolve) => {
    p.onExit(() => resolve());
    setTimeout(resolve, 5000);
  });

/** Close a CLI for good; settles once it has exited. A Codex thread is archived once its CLI is gone (see codexThread). */
export function endLive(live: LiveCli): Promise<void> {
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

export const metaOf = (live: LiveCli): CliMeta => ({ agentId: live.agentId, cli: live.cli, token: live.token, dir: live.dir, resumeId: live.resumeId, opening: live.opening, busy: !!live.session || !!live.unfollowed, rules: live.rules, guard: live.guard, refused: live.refused, gone: live.gone });
export const remember = (l: LiveCli) => l.proc?.setMeta(metaOf(l));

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
export function wire(live: LiveCli, office?: OfficeTools, takesKeys = true) {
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
export function waitAtPrompt(l: LiveCli) {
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
  renewHelpers();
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
export function boxPty(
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

export function dropTaskFiles(folder: string) {
  for (const name of fs.readdirSync(folder).filter((entry) => CEO_TASK_FILE.test(entry))) quietly(() => fs.rmSync(path.join(folder, name)));
}
