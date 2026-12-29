import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { clip, type SessionOptions } from './agentRunner.ts';
import { BOX_CDP, type BoxTarget } from '#cloud/boxCli.ts';
import { boxGitGuardEnv } from '#cloud/boxHelpers.ts';
import { BOX_BIN, BOX_CLI_BIN, boxSessionDir } from '#cloud/boxScripts.ts';
import { browserProblem, playwrightMcp } from './browser.ts';
import { claudeAddDirs, claudeHooks, claudeRuleSettings, codexRulesLine, openCodeRulesLine } from '#rules/cliRules.ts';
import { BIN_DIR, BOOT_MS, boxPty, dropTaskFiles, launchMark, leaving, metaOf, officeUrl, OPENCODE_PLUGIN, promptFile, quietly, remember, SESSIONS_DIR, wire, writeHelpers, type LiveCli } from './cliRunner.ts';
import { ADD_DIR_TITLE, bundledClaude, checkCodexVersion, checkOpenCodeVersion, CLIS, codexFailure, codexHookArgs, codexHookCommand, codexHookTrust, codexServersOff, codexThread, commandFor, hookReviewKey, interruptions, launchArgs, managerQuestion, newSessionId, screenSince, startupKey, trustKey, type LaunchContext } from './clis.ts';
import type { CliSession } from './cliSession.ts';
import { BOX_ENV } from '#cloud/cloud.ts';
import { gitGuardProblem, localGitGuardEnv, prepareGitGuard } from '#rules/gitGuard.ts';
import { debugLog } from '#core/log.ts';
import { keeperHookUrl, spawnPty, terminalsAvailable, type Pty } from '#terminal/ptyClient.ts';
import { TERM_ROWS } from '#terminal/terminal.ts';
import { openCodeModel } from '#shared/models.ts';

// Starting a new CLI for a session (cliSession.ts): its command, files and environment, and what it asks as it starts. The
// fork split it from upstream's startCliSession (docs/fork.md).

/** How long Codex's screen has to stay the same before the office takes its error for the end of the turn. */
const FAILED_QUIET_MS = 15_000;
/** Codex has long read its config by then: time to see whether that changed after the office looked at it. */
const SERVERS_AGAIN_MS = 10_000;
/** Prompts longer than this go in a file: Windows caps a command line at 32K characters. */
const INLINE_PROMPT_MAX = 8000;

// ---------- starting up ----------

/** How to trust Codex's hooks was said once this run (Codex asks at the start of every session until they are). */
let hooksHinted = false;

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
  private screen = ''; // what this session has drawn, at the last look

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
    this.screen = screenSince(session.term.screen(), session.header);
    this.answerTrust();
    this.nudge();
  }

  private noPlugin() {
    this.session.finish({ ok: false, text: '', errors: [`${this.session.label} runs without the office's plugin, so the office can't check what it does. It did nothing, and was stopped. A \`plugin.use\` policy in your OpenCode config, or your organization's, may keep the plugin out.`] });
  }

  private answerTrust() {
    const { session, pty } = this;
    // Only until the CLI takes its prompt: after that, what's on screen can be the model's own output, drawn to look
    // like a question (and the last selection, a real one only the manager should answer).
    const mayAnswer = !session.begun && this.trustKeys < 12 + 2 * this.addDirs.length && Date.now() - this.trustedAt > 3000;
    const key = mayAnswer ? startupKey(this.screen, this.addDirs) : null;
    if (!key) return;
    debugLog('trust', 'answered trust prompt', { cli: session.cli, key });
    this.trustKeys += 1;
    if (key === 'down') {
      quietly(() => pty.write(session.term.appCursor ? '\x1bOB' : '\x1b[B'));
      return;
    }
    this.trustedAt = Date.now(); // the question takes a moment to go: don't answer it twice
    this.tellAnswer();
    quietly(() => pty.write('\r'));
  }

  private tellAnswer() {
    const { label, enforced } = this.session;
    if (!hookReviewKey(this.screen)) return this.session.log([{ kind: 'system', text: `✓ Trusted ${ADD_DIR_TITLE.test(this.screen) ? 'an added folder' : 'the worktree'} for ${label}.` }]);
    if (hooksHinted) return;
    hooksHinted = true;
    this.session.log([{ kind: 'system', text: enforced ? `ℹ ${label} has hooks, yours or the repository's, that you haven't reviewed: they stay off. To review them, type /hooks in this terminal.` : `ℹ To see ${label}'s steps here, trust the office's hooks once: in this terminal, type /hooks and press t. Until then the office shows its task.` }]);
  }

  /** Whether the manager hasn't been told of `what` yet. It then counts as told. */
  private firstTime(what: string): boolean {
    if (this.nudged.has(what)) return false;
    this.nudged.add(what);
    return true;
  }

  private inSetup(): boolean {
    return !trustKey(this.screen) && Date.now() - this.trustedAt > 5000 && SETUP.test(this.screen);
  }

  private nudge() {
    const { session, screen } = this;
    if (SIGN_IN.test(screen) && this.firstTime('login')) return this.needsSignIn();
    if (this.inSetup() && this.firstTime('setup')) return session.log([{ kind: 'error', text: `⚠ ${session.label} is waiting on a setup screen: open the terminal to answer it.` }]);
    const question = managerQuestion(screen);
    if (question && this.firstTime(question)) session.log([{ kind: 'error', text: question === 'idle resume' ? `⚠ ${session.label} is asking whether to resume an idle conversation, which uses part of your usage limit: open the terminal to answer it.` : `⚠ ${session.label}'s conversation began on another Claude account, so their task wasn't sent: open the terminal to choose an account.` }]);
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
    if (session.untaken()) return this.giveUp();
    const tellsNothing = session.cli === 'codex' && !session.enforced;
    if (session.begun || tellsNothing) return;
    session.log([{ kind: 'error', text: `⚠ ${label} hasn't started on the task yet. Open the terminal to see what it's waiting for.${this.openCodeHint()}` }]);
  }

  /** End a session that never took its task: nobody would free the CEO, and all their later work would wait. */
  private giveUp() {
    const { session } = this;
    const { label } = session;
    if (session.plugged) session.finish({ ok: false, text: '', errors: [`${label} didn't take the task. Name a model for the CEO, as provider/model, or sign in to a provider in ${label}.`] });
    else this.noPlugin();
  }

  private openCodeHint(): string {
    if (this.session.cli !== 'opencode') return '';
    return this.session.plugged ? " With no model it waits: name one in this agent's setup, or sign in there." : " It does nothing without the office's plugin, which hasn't loaded yet.";
  }
}

// ---------- a new CLI: files for this session, and the command line ----------

const HOOK_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure', 'Notification'];

/** A command line for Claude Code's shell (Git Bash on Windows): forward slashes, quoted. */
const shellArg = (p: string) => `"${p.replaceAll('\\', '/')}"`;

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

type Command = NonNullable<ReturnType<typeof commandFor>>;

/** What a new CLI is given: its prompt (or where that is), the files the office wrote for it, and its servers. */
type Setup = Pick<LaunchContext, 'prompt' | 'files' | 'browser' | 'office'>;

/** The browser a session gets, and what to say when something is wrong with it. */
type FoundBrowser = { browser: Setup['browser']; issue: string | null };

/** A file the office writes for a session, on this computer or in its Box. */
interface SessionFile {
  file: string;
  text: string;
}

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

/** The servers in a session's mcp.json: the browser, and the office's own tools. */
const mcpServers = ({ browser, office }: Pick<Setup, 'browser' | 'office'>): Record<string, unknown> => ({
  ...(browser && { playwright: browser }),
  ...(office && { office: { type: 'http', url: office.url } }),
});

/** Starts a new CLI for a session, on this computer or in the agent's Box. */
export class CliStart {
  private readonly token = crypto.randomUUID();
  private readonly sessionId: string;
  private readonly dir: string;
  /** Through the keeper, a hook waits while the office restarts instead of failing: the CLIs allow it longer. */
  private readonly keeper: string | null;
  /** A Box's CLI can't reach the office at all: its hooks write to this file, which the office reads. */
  private readonly events: string;
  private readonly hookUrl: string;
  private readonly boxFiles: SessionFile[] = []; // written into the Box when the CLI starts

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
    if (box) return this.boxCommand();
    const found = commandFor(cli);
    if (!terminalsAvailable) return { problem: `Could not start ${label}: the terminal module could not be loaded on this machine.` };
    if (!found) return { problem: `Could not start ${label}: ${label} isn't installed (no "${cli}" on PATH).` };
    const problem = this.unfit(found);
    return problem ? { problem } : found;
  }

  /** In a Box the CLI is the office's own pinned copy there, by its full path. */
  private boxCommand(): Command | { problem: string } {
    const { cli, label } = this.session;
    if (cli === 'opencode') return { problem: `${label} can't run in a cloud machine yet: give this agent Claude Code or Codex.` };
    return { file: `${BOX_CLI_BIN}/${CLIS.find(({ id }) => id === cli)!.command}`, args: [] };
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

  /** The browser for a session. Its snapshots and unnamed screenshots go to the session's folder, not the worktree. */
  private browser(): Setup['browser'] {
    const { session } = this;
    if (!session.opts.browserTesting) return null;
    const { browser, issue } = session.box ? this.boxBrowser(session.box) : this.localBrowser();
    if (issue) session.log([{ kind: 'error', text: issue }]);
    return browser;
  }

  /** In a Box, Playwright attaches to the Box's own Chromium. */
  private boxBrowser(box: BoxTarget): FoundBrowser {
    if (!box.browser) return { browser: null, issue: "⚠ This cloud machine has no browser, so this session can't test in one." };
    return { browser: { command: `${BOX_CLI_BIN}/playwright-mcp`, args: ['--cdp-endpoint', BOX_CDP, '--output-dir', `${this.dir}/browser`] }, issue: null };
  }

  private localBrowser(): FoundBrowser {
    const browser = playwrightMcp(path.join(this.dir, 'browser'));
    return { browser, issue: browserProblem(browser) };
  }

  private fullPrompt(): string {
    const { prompt, outputSchema } = this.session.opts;
    const text = prompt.replace(/\r\n?/g, '\n'); // OpenCode wouldn't send one with other line ends
    if (!outputSchema) return text;
    return `${text}\n\nWhen you are done, end your final message with your report as one JSON object in a \`\`\`json block, matching this JSON schema:\n${JSON.stringify(outputSchema)}`;
  }

  private put(written: SessionFile) {
    if (this.session.box) this.boxFiles.push(written);
    else fs.writeFileSync(written.file, written.text);
  }

  /** Write the files a session has of its own. */
  private setUp({ prompt, browser, office }: Omit<Setup, 'files'>): Setup {
    const { dir } = this;
    const { box, opts } = this.session;
    const pathApi = box ? path.posix : path;
    if (!box) this.makeFolder();
    const settings = this.claudeSettings();
    const servers = mcpServers({ browser, office });
    const files = { settings: pathApi.join(dir, 'settings.json'), mcp: Object.keys(servers).length ? pathApi.join(dir, 'mcp.json') : null, system: pathApi.join(dir, 'instructions.md') };
    this.put({ file: files.settings, text: JSON.stringify(settings, null, 2) });
    if (files.mcp) this.put({ file: files.mcp, text: JSON.stringify({ mcpServers: servers }, null, 2) });
    this.put({ file: files.system, text: opts.systemAppend });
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
    this.put({ file, text: prompt });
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
    session.shots.watch();
    new BootWatch(session, pty);
    if (cli === 'codex' && opts.role === 'ceo') this.watchFailure();
  }

  /** The same in the agent's Box: the session's files go there first, then the CLI starts under tmux. */
  private async startInBox({ command, args, env, live }: NewCli, box: BoxTarget) {
    const { session, dir, events } = this;
    const { opts, term } = session;
    try {
      this.boxFiles.push({ file: `${dir}/launch.json`, text: JSON.stringify({ file: command.file, args: [...command.args, ...args], cwd: opts.cwd, events }) });
      for (const { file, text } of this.boxFiles) await box.api.write(box.boxId, file, text);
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
