import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { z } from 'zod';
import { killTree } from '#repos/deps.ts';
import { run } from '#core/exec.ts';
import { ceoCliOf, localModel, openCodeModel, type LocalProvider } from '#shared/models.ts';
import type { AgentCli, AgentRole, CliView, EffortLevel } from '#shared/types.ts';
import type { BoxVersions } from '#cloud/boxScripts.ts';
import { CLAUDE_CEO_DENIED_TOOLS, claudeAddDirs, codexAgentArgs, codexCeoArgs, OPENCODE_HELPER, OPENCODE_OFFICE, opencodeCeoPermissions, opencodePermissions } from '#rules/cliRules.ts';
import { GUARDED_COMMAND_SOURCE, type OfficeRules } from '#rules/officeRules.ts';
import { parseVersion, versionAtLeast } from '#core/versions.ts';

// The coding-agent CLIs an agent can run in its terminal, how to find them on this machine, and how to start one on
// a task. Claude Code and Codex ask the office about every tool call through their hooks (a cloud agent's Codex only
// reports them, once the manager trusts its hooks); Codex tells the end of a turn through its notify program. OpenCode's
// plugin asks about every tool call too, and reports its prompts and how each turn ends: the office shows its task
// instead of its tool calls.

export interface CliDef {
  id: AgentCli;
  label: string;
  command: string;
  integrated: boolean;
}

export const CLIS: CliDef[] = [
  { id: 'claude', label: 'Claude Code', command: 'claude', integrated: true },
  { id: 'codex', label: 'Codex', command: 'codex', integrated: true },
  { id: 'opencode', label: 'OpenCode', command: 'opencode', integrated: false },
];

export const isCli = (v: unknown): v is AgentCli => CLIS.some((c) => c.id === v);
export const cliLabel = (id: AgentCli) => CLIS.find((c) => c.id === id)?.label ?? id;

// ---------- finding a CLI ----------

const WIN = process.platform === 'win32';

/** The executable for a command name on PATH: on Windows only .exe/.cmd/.bat/.com, never an extensionless sh shim. */
export function resolveCommand(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const dirs = (env[key] ?? '').split(path.delimiter).filter(Boolean);
  const exts = WIN ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((e) => /^\.(exe|cmd|bat|com)$/i.test(e)) : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = path.join(dir, name + ext.toLowerCase());
      try {
        const st = fs.statSync(file);
        if (st.isFile() && (WIN || (st.mode & 0o111) !== 0)) return file;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/**
 * npm installs Windows CLIs as .cmd shims. Running one puts every argument through cmd.exe, which expands %VARS% and
 * trips over quotes in a prompt, so run what the shim runs instead: the package's .exe, or node on its script.
 */
export function unwrapCmdShim(shimPath: string, text: string): { file: string; args: string[] } | null {
  const line = text.split(/\r?\n/).find((l) => /%\*\s*$/.test(l));
  if (!line) return null;
  const dir = path.dirname(shimPath);
  const targets = [...line.matchAll(/"%dp0%\\([^"]+)"/g)].map((m) => path.join(dir, m[1]));
  const target = targets[targets.length - 1];
  if (!target) return null;
  if (/\.exe$/i.test(target)) return { file: target, args: [] };
  if (!/\.[cm]?js$/i.test(target)) return null;
  const between = line.slice(line.indexOf('"%_prog%"') + '"%_prog%"'.length, line.lastIndexOf(`"%dp0%\\`));
  const nodeFlags = line.includes('"%_prog%"') ? between.trim().split(/\s+/).filter((f) => f.startsWith('--')) : [];
  const localNode = path.join(dir, 'node.exe');
  return { file: fs.existsSync(localNode) ? localNode : process.execPath, args: [...nodeFlags, target] };
}

/**
 * The Claude Code the Agent SDK ships as a per-platform package (the one `cubefarm login` signs in with), so the
 * terminal runtime works without Claude Code installed, on the version the office was tested with. Same lookup as
 * the SDK's own and bin/cubefarm.js.
 */
let bundled: string | null | undefined;

export function bundledClaude(): string | null {
  if (bundled !== undefined) return bundled;
  bundled = null;
  let sdk: string;
  try {
    sdk = createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk');
  } catch {
    return null;
  }
  const { platform, arch } = process;
  // Only Linux needs the report (glibc or musl). On Windows it walks every native handle, and with pseudo-consoles
  // closing on other threads that takes the whole office down.
  const report = platform === 'linux' ? (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined) : undefined;
  const musl = platform === 'linux' && !report?.header?.glibcVersionRuntime;
  const targets = platform === 'linux' ? (musl ? [`linux-${arch}-musl`, `linux-${arch}`] : [`linux-${arch}`, `linux-${arch}-musl`]) : [`${platform}-${arch}`];
  for (const target of targets) {
    try {
      bundled = createRequire(sdk).resolve(`@anthropic-ai/claude-agent-sdk-${target}/claude${WIN ? '.exe' : ''}`);
      return bundled;
    } catch {
      // not installed for this target
    }
  }
  return null;
}

/** How to start a CLI: the program and the arguments that come before the office's own. */
export function commandFor(id: AgentCli): { file: string; args: string[] } | null {
  const bundled = id === 'claude' ? bundledClaude() : null;
  if (bundled) return { file: bundled, args: [] };
  const def = CLIS.find((c) => c.id === id);
  const found = def && resolveCommand(def.command);
  if (!found) return null;
  if (WIN && /\.(cmd|bat)$/i.test(found)) {
    try {
      return unwrapCmdShim(found, fs.readFileSync(found, 'utf8')) ?? { file: found, args: [] };
    } catch {
      return { file: found, args: [] };
    }
  }
  return { file: found, args: [] };
}

type Command = { file: string; args: string[] };

const VERSION_MS = 20_000; // a CLI's first start after an update can be slow

/** How Node starts a CLI. It starts no batch file by itself (a shim unwrapCmdShim doesn't know, such as pnpm's), and cmd.exe finds one in its own folder whatever is in the path. */
function starter({ file, args }: Command, cwd?: string): { program: string; first: string[]; cwd?: string } {
  if (!/\.(cmd|bat)$/i.test(file)) return { program: file, first: args, cwd };
  const local = !file.startsWith('\\\\'); // cmd.exe can't work in a network folder
  return { program: 'cmd.exe', first: ['/d', '/c', local ? `.\\${path.win32.basename(file)}` : file], cwd: local ? path.win32.dirname(file) : cwd };
}

/** What a CLI prints for a few arguments; rejects when it fails or never ends. */
function ask(command: Command, question: string[], exec: typeof run, folder?: string): Promise<string> {
  const { program, first, cwd } = starter(command, folder);
  return Promise.race([
    exec(program, [...first, ...question], { cwd, timeoutMs: VERSION_MS }),
    // Its timeout stops only the program itself: one that stays, or whose child does, would keep a session waiting.
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('it never answered')), VERSION_MS + 1_000).unref()),
  ]);
}

/** The first line of a CLI's `--version`, or null when it doesn't run. */
async function versionLine(command: Command, exec: typeof run): Promise<string | null> {
  const output = await ask(command, ['--version'], exec).catch(() => null);
  return output?.split(/\r?\n/)[0].trim().slice(0, 60) || null;
}

/** The first OpenCode the office runs. Raise it only after trying the new one; there is no upper bound. */
export const OPENCODE_MIN_VERSION = '2.4.4';

/** Why the office won't run an OpenCode with this version line, and what to install; null when it will. */
export function openCodeVersionProblem(line: string | null): string | null {
  if (versionAtLeast(line, OPENCODE_MIN_VERSION)) return null;
  const version = line === null ? null : parseVersion(line);
  if (!version) {
    return `Could not read OpenCode's version, so the office won't start it. Check that \`opencode --version\` works: cubefarm needs OpenCode 2, ${OPENCODE_MIN_VERSION} or later (npm install -g @opencode/cli).`;
  }
  // OpenCode 2 is another npm package, with a command of the same name.
  const install = version[0] < 2 ? 'npm uninstall -g opencode-ai, then npm install -g @opencode/cli' : 'npm install -g @opencode/cli@latest';
  return `OpenCode ${version.join('.')} is too old: cubefarm needs OpenCode 2, ${OPENCODE_MIN_VERSION} or later. Run ${install}.`;
}

/** The first Codex that says how it runs the office's hooks (codexHookTrust). */
const CODEX_MIN_VERSION = '0.130.0';

/** Why the office won't run a Codex with this version line; null when it will. One it can't read is asked as it starts. */
export function codexVersionProblem(line: string | null): string | null {
  const version = line === null ? null : parseVersion(line);
  if (!version || versionAtLeast(line, CODEX_MIN_VERSION)) return null;
  return `Codex ${version.join('.')} is too old for the office to check its tool calls: cubefarm needs ${CODEX_MIN_VERSION} or later. Run npm install -g @openai/codex@latest.`;
}

/** The same for the OpenCode, or Codex, that is on this computer now. */
export const checkOpenCodeVersion = async (command: Command, exec = run) => openCodeVersionProblem(await versionLine(command, exec));
export const checkCodexVersion = async (command: Command, exec = run) => codexVersionProblem(await versionLine(command, exec));

/** Which CLIs this machine has, with their versions. */
export async function detectClis(): Promise<CliView[]> {
  return Promise.all(
    CLIS.map(async ({ id, label, integrated }) => {
      const command = commandFor(id);
      const version = command && (await versionLine(command, run));
      const problem = !command ? null : id === 'opencode' ? openCodeVersionProblem(version) : id === 'codex' ? codexVersionProblem(version) : null;
      return { id, label, installed: !!command, version, integrated, ...(problem && { problem: `${problem} Then restart the office.` }) }; // it looks only once
    }),
  );
}

/** Why this CLI can't be picked for work on this computer; null when it can, or when the office hasn't looked yet (then the session says so). */
export function cliProblem(clis: CliView[], id: AgentCli): string | null {
  if (!clis.length) return null;
  const found = clis.find((cli) => cli.id === id);
  return found?.installed ? (found.problem ?? null) : `${cliLabel(id)} isn't installed on this computer.`;
}

/**
 * What an agent's next session runs. Only the CLI that made a conversation can resume it, so after a change of coding
 * agent they begin a new one with their pick (`dropped`: whose the last one was). `keep` stays with that CLI instead:
 * it is still running, or the prompt means nothing outside its conversation. Without a terminal it is always Claude Code.
 */
export function nextSession(
  agent: { role: AgentRole; cli: AgentCli | ''; sessionCli: AgentCli | null },
  { defaultCli, inTerminal, resume, keep }: { defaultCli: AgentCli; inTerminal: boolean; resume?: string; keep: boolean },
): { cli: AgentCli; resume?: string; dropped: AgentCli | null } {
  const picked = agent.role === 'ceo' ? ceoCliOf(agent.cli) : agent.cli || defaultCli;
  const cli = !inTerminal ? 'claude' : (keep && agent.sessionCli) || picked;
  const last = agent.sessionCli ?? cli; // nobody noted whose it was: taken for this one's
  return resume && last !== cli ? { cli, dropped: last } : { cli, resume, dropped: null };
}

/** Whose conversation an id from before the office kept that is: Codex numbers its threads with version 7 UUIDs, Claude Code's have version 4. */
export function conversationCli(id: string): AgentCli {
  if (id.startsWith('ses_')) return 'opencode';
  return id[14] === '7' ? 'codex' : 'claude';
}

/** The coding agent picked for the CEO ('': the usual one), or why it can't be; `problemOf` says why a CLI can't start here. */
export function ceoCliChoice(value: string, problemOf: (cli: AgentCli) => string | null): { cli: AgentCli } | { refusal: string } {
  const cli = value || 'claude';
  if (!isCli(cli)) return { refusal: `Unknown coding agent: ${value}.` };
  const problem = problemOf(cli);
  return problem ? { refusal: problem } : { cli };
}

/**
 * Flags that switch off the MCP servers in the manager's own Codex config, for the CEO: they run outside Codex's sandbox,
 * and one the manager approved there may do anything. Throws when Codex doesn't say which there are, or when one has the
 * name of the office's own, which Codex would mix with it.
 */
export async function codexServersOff(command: Command, cwd: string, exec = run): Promise<string[]> {
  const servers = await ask(command, ['-c', 'features.plugins=false', 'mcp', 'list', '--json'], exec, cwd)
    .then((answer) => z.array(z.object({ name: z.string() })).parse(JSON.parse(answer)))
    .catch((error: Error) => {
      throw new Error(`it didn't say which MCP servers it has (${error.message.split('\n')[0]})`);
    });
  if (servers.some(({ name }) => name === 'office')) throw new Error('its config has an MCP server named "office", as the office\'s own is. Give yours another name.');
  return servers.length ? ['-c', `mcp_servers={${servers.map(({ name }) => `${JSON.stringify(name)}={enabled=false}`).join(',')}}`] : [];
}

const hookList = z.object({
  data: z.array(z.object({ hooks: z.array(z.object({ key: z.string(), eventName: z.string(), source: z.string(), currentHash: z.string() })) })),
});

/** The flags that trust the office's own hooks among those Codex lists: the ones it was given as flags. */
function trustOwnHooks(result: unknown): string[] {
  const listed = hookList.safeParse(result).data;
  if (!listed) throw new Error("its list of them can't be read");
  const own = listed.data.flatMap(({ hooks }) => hooks).filter(({ source }) => source === 'sessionFlags');
  if (!own.some(({ eventName }) => eventName === 'preToolUse')) throw new Error('it knows no hook before a tool call');
  const state = own.map(({ key, currentHash }) => `${toml(key)}={enabled=true,trusted_hash=${toml(currentHash)}}`);
  return ['-c', `hooks.state={${state.join(',')}}`];
}

/** What a line of Codex's app server answers to codexHookTrust's requests; nothing for any other line. */
function hookTrustAnswer(line: string): { version?: string | null; args?: string[] } {
  const message = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
  if (message.error) throw new Error(message.error.message);
  if (message.id === 1) return { version: /\/(\d+\.\d+\.\d+)/.exec(String((message.result as { userAgent?: unknown }).userAgent))?.[1] ?? null };
  return message.id === 2 ? { args: trustOwnHooks(message.result) } : {};
}

/**
 * Flags that make Codex run the office's own hooks (`hookArgs`), with its version. It runs no hook nobody trusted, and
 * `--dangerously-bypass-hook-trust` would run a repository's too, which may rewrite a call the office has just allowed.
 * So Codex is asked what it calls each of them and their hashes, which its versions make differently.
 */
export function codexHookTrust(command: Command, hookArgs: string[], folder: string): Promise<{ version: string | null; args: string[] }> {
  const { program, first, cwd } = starter(command, folder);
  return new Promise((resolve, reject) => {
    const server = spawn(program, [...first, ...hookArgs, 'app-server'], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32' });
    const end = (settle: () => void) => {
      clearTimeout(timer);
      server.stdin.end(); // it closes by itself then, which takes it a few seconds
      settle();
    };
    const fail = (why: string) => end(() => reject(new Error(`it didn't say how it runs the office's hooks (${why})`)));
    const timer = setTimeout(() => {
      void killTree(server);
      fail('it never answered');
    }, VERSION_MS);
    server.stdin.on('error', () => undefined); // gone already: 'close' says so
    server.on('error', (error) => fail(error.message));
    server.on('close', (code) => fail(`it exited with code ${code}`));
    let version: string | null = null;
    let printed = '';
    server.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (printed + chunk).split('\n');
      printed = lines.pop() ?? '';
      try {
        for (const line of lines) {
          const answer = hookTrustAnswer(line);
          if (answer.version !== undefined) version = answer.version;
          const { args } = answer;
          if (args) end(() => resolve({ version, args }));
        }
      } catch (error) {
        fail((error as Error).message.split('\n')[0]);
      }
    });
    const requests = [
      { id: 1, method: 'initialize', params: { clientInfo: { name: 'cubefarm', version: '1' } } },
      { method: 'initialized' },
      { id: 2, method: 'hooks/list', params: { cwds: [folder] } },
    ];
    for (const request of requests) server.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

// ---------- starting one on a task ----------

export interface LaunchContext {
  prompt: string;
  systemAppend: string;
  model: string; // '' = the CLI's own default
  effort: EffortLevel | '';
  resumeId?: string;
  sessionId: string; // Claude Code and OpenCode: the resumed session's id, or the one a new session gets (newSessionId)
  name: string; // shown in Claude Code's prompt box and the terminal title
  role: 'agent' | 'ceo';
  additionalDirectories: string[];
  /** Files the office wrote for this session (settings, MCP config, instructions). */
  files: { settings: string; mcp: string | null; system: string };
  /** Where the CLI's own reports go (Codex's notify, the OpenCode plugin). */
  notify: { script: string; url: string };
  /** Codex's hook program: forwards each hook to the office (notify.url). */
  codexHook: string;
  plugin: string; // file URL of the OpenCode plugin's folder
  /** The Playwright MCP server, when the floor tests in a browser. Claude Code gets it through its MCP config file. */
  browser: { command: string; args: string[] } | null;
  /** The CEO's office tools over MCP. Claude Code gets them through its MCP config file. */
  office: { url: string; tools: string[] } | null;
  /** The node that runs the office's helper scripts where the CLI runs (default: the office's own). */
  node?: string;
  /** The CLI runs on Linux (a cloud agent's Box), whatever this computer is. */
  posix?: boolean;
  rules: OfficeRules;
}

/** Pinned for cloud agents' Boxes (docs/cloud.md); Claude Code and Playwright's MCP follow the office's own (boxVersions). */
export const BOX_CODEX_VERSION = '0.163.0';

/** A field of an installed package's package.json, found from its entry file (its exports may not offer package.json). */
function packageField(pkg: string, field: string): string | null {
  try {
    let dir = path.dirname(createRequire(import.meta.url).resolve(pkg));
    for (let i = 0; i < 6; i++) {
      const file = path.join(dir, 'package.json');
      if (fs.existsSync(file)) {
        const json = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
        if (json.name === pkg) return typeof json[field] === 'string' ? (json[field] as string) : null;
      }
      dir = path.dirname(dir);
    }
  } catch {
    // not installed
  }
  return null;
}

/** The CLI versions a cloud agent's Box runs: Claude Code as the Agent SDK bundles it, Playwright's MCP as the office pins it. */
export function boxVersions(): BoxVersions {
  return {
    claude: packageField('@anthropic-ai/claude-agent-sdk', 'claudeCodeVersion') ?? 'latest',
    playwrightMcp: packageField('@playwright/mcp', 'version') ?? 'latest',
    codex: BOX_CODEX_VERSION,
  };
}

export interface Launch {
  args: string[];
  env: Record<string, string>;
}

/** A local model server's address: `CUBEFARM_<ID>_URL` (e.g. CUBEFARM_OLLAMA_URL) when set, else its usual one. */
export function localUrl(p: LocalProvider, env: NodeJS.ProcessEnv = process.env): string {
  return env[`CUBEFARM_${p.id.toUpperCase()}_URL`]?.trim() || p.url;
}

/** A string as Codex's -c takes it: a JSON string is a valid TOML basic string. */
const toml = (text: string) => JSON.stringify(text);

/** Codex on a local model: its own --oss for Ollama and LM Studio at their usual address, else a provider of the office's. */
function codexLocal(model: string): string[] {
  const local = localModel(model);
  if (!local) return model ? ['-m', model] : [];
  const { provider } = local;
  const url = localUrl(provider);
  if (provider.codexOss && url === provider.url) return ['--oss', '--local-provider', provider.id, '-m', local.model];
  const id = `cubefarm-${provider.id}`;
  return ['-c', `model_providers.${id}={name=${toml(provider.label)},base_url=${toml(url)},wire_api="responses"}`, '-c', `model_provider=${toml(id)}`, '-m', local.model];
}

/**
 * The agent the office's OpenCode sessions run as. Never one the manager may have too: their own OpenCode, when its
 * background service starts, takes over every session that is at work, and gives up on one whose agent it doesn't know.
 */
const OPENCODE_AGENT = 'cubefarm';

/** An id for a new session. OpenCode's must start with "ses"; the rest is for whoever sees it in their own list. */
export const newSessionId = (cli: AgentCli): string => (cli === 'opencode' ? `ses_cubefarm${crypto.randomUUID().replaceAll('-', '')}` : crypto.randomUUID());

/**
 * OpenCode's provider for a local model, through the server's OpenAI-compatible API. It finds Ollama and LM Studio
 * itself, but only some time after it started: a prompt sent by then would run on another model.
 */
function opencodeLocal(provider: LocalProvider, id: string): Record<string, unknown> {
  return {
    providers: {
      [provider.id]: {
        name: provider.label,
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: localUrl(provider) },
        models: { [id]: { modelID: id, capabilities: { tools: true, input: ['text'], output: ['text'] } } },
      },
    },
  };
}

const EFFORT_CODEX: Record<EffortLevel, string> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh' };

/** Codex hooks the office listens to: its steps, and Esc interrupting a turn. Turn endings come from notify. It answers PreToolUse. */
export const CODEX_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Interrupt'];

/**
 * The command Codex runs for each hook. It never changes (the office's address travels in CUBEFARM_HOOK_URL), so a cloud
 * agent's hooks are trusted once in its Codex's /hooks and that holds for every session. On Windows, Codex runs it through
 * PowerShell or cmd depending on its version, and a command starting with a quote fails in both: plain `node` (on the
 * PATH the office gave it) and the script in double quotes work in either. Elsewhere it goes through the shell.
 */
export function codexHookCommand(node: string, script: string, win = WIN): string {
  return win ? `node "${script}"` : [node, script].map((s) => `'${s.replaceAll("'", `'"'"'`)}'`).join(' ');
}

/**
 * The office's hooks in Codex's flags. `checked`: a tool call waits for the office's answer, a little longer than the
 * terminal keeper holds it, and doesn't run when the hook fails (from Codex 0.173 on). A repository's config could
 * switch hooks off, but not over a flag.
 */
export function codexHookArgs(command: string, checked: boolean): string[] {
  const options = (event: string) => (checked && event === 'PreToolUse' ? 'timeout=120,onFailure="block"' : 'timeout=10');
  return [
    ...(checked ? ['-c', 'features.hooks=true'] : []),
    ...CODEX_HOOK_EVENTS.flatMap((event) => ['-c', `hooks.${event}=[{hooks=[{type="command",command=${toml(command)},${options(event)}}]}]`]),
  ];
}

/**
 * Claude Code tools whose result arrives in a later turn. An office session ends with its turn, so nothing would wake
 * the agent. Background shells (run_in_background) stay: agents start dev servers with them.
 */
export const CROSS_TURN_TOOLS = ['Monitor', 'ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger'];

/** An OpenCode session's MCP servers. Their tools are offered as they are (no Code Mode), and no newer protocol is tried first. */
function openCodeServers({ browser, office }: LaunchContext) {
  const common = { codemode: false, protocol: 'legacy' };
  return {
    ...(browser && { playwright: { type: 'local', command: [browser.command, ...browser.args], ...common } }),
    ...(office && { [OPENCODE_OFFICE]: { type: 'remote', url: office.url, oauth: false, ...common } }), // the address is the key to it
  };
}

/**
 * What OpenCode still reads of a repository whose setup is off: its instructions, and the folders with skills. Of two
 * skills with one name the last counts.
 */
function openCodeProject(folder: string) {
  const own = (...names: string[]) => names.map((name) => path.join(folder, name)).filter((file) => fs.existsSync(file));
  return { instructions: own('AGENTS.md', 'CLAUDE.md').slice(0, 1), skills: own('.claude/skills', '.agents/skills', '.opencode/skill', '.opencode/skills') };
}

function openCodeLaunch(ctx: LaunchContext): Launch {
  const local = localModel(ctx.model);
  const name = local ? `${local.provider.id}/${local.model}` : ctx.model;
  const model = openCodeModel(name);
  const { office, rules } = ctx;
  const permissions = ctx.role === 'ceo' ? opencodeCeoPermissions(office?.tools ?? []) : opencodePermissions(rules.kind);
  const project = openCodeProject(rules.workDir);
  const config = {
    plugins: [{ package: ctx.plugin, options: { sessionID: ctx.sessionId, notifyUrl: ctx.notify.url, agent: OPENCODE_AGENT, helper: OPENCODE_HELPER, kind: rules.kind, permissions, flags: process.env.OPENCODE_FLAGS, ...(model && { model }), ...(ctx.resumeId && { prompt: ctx.prompt }) } }],
    instructions: [ctx.files.system, ...project.instructions],
    skills: project.skills,
    automations: false, // a prompt on a timer would come to a session nobody follows any more
    ...(model && { model: name }), // the terminal UI's first pick, before it knows the agent; one it can't read would cost the whole config
    permissions, // for the subagents too
    default_agent: OPENCODE_AGENT, // the plugin's: without the plugin OpenCode takes `build`, which may do nothing here
    // If the manager hides it in their own setup, OpenCode would take another.
    agents: { build: { mode: 'primary', hidden: false, permissions: [{ action: '*', resource: '*', effect: 'deny' }] } },
    ...(local && model && opencodeLocal(local.provider, model.id)),
    mcp: { servers: openCodeServers(ctx) },
    ...(office && { tool_output: { max_lines: 100_000, max_bytes: 100_000 } }), // the rest of a longer answer goes to a file they can't read
  };
  return {
    // A server of its own (--standalone): the shared one would run every agent with the first one's config. The prompt
    // in one piece: one that begins with a dash is no flag. No project argument: it starts in its terminal's folder,
    // and a desk path in its command line would make the desk clean-up take it for a leftover.
    args: ['--standalone', '--auto', '--session', ctx.sessionId, ...(ctx.resumeId ? [] : [`--prompt=${ctx.prompt}`])],
    env: {
      // OpenCode fills in {env:NAME} and {file:PATH}, in a prompt as well.
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config).replace(/\{(?=(?:env|file):)/g, '\\u007b'),
      // Else what the manager has open or selected in their editor goes along with a prompt.
      OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify({ prompt: { editor: false } }),
      OPENCODE_DISABLE_AUTOUPDATE: '1', // several agents at once must not each reinstall it
      // A repository's own setup could switch the office's plugin off, in the middle of a turn too: a `plugin.use` policy,
      // or a plugin of the same name.
      OPENCODE_CONFIG_PROJECT_DISABLE: '1',
      // Code Mode's own files and agents, and tools on other computers: none of them asks the plugin.
      OPENCODE_FLAGS: [process.env.OPENCODE_FLAGS, '-full_codemode', '-codemode_agents', '-machines'].filter(Boolean).join(),
      // With no model named, and nobody signed in, it would send the code to a free one that it hosts itself.
      ...(!model && { OPENCODE_DISABLE_FREE_MODELS: '1' }),
    },
  };
}

function claudeLaunch(ctx: LaunchContext): Launch {
  // EnterWorktree and ExitWorktree would move the session off its desk.
  const disallowed = ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'ExitWorktree', ...CROSS_TURN_TOOLS, ...(ctx.role === 'ceo' ? CLAUDE_CEO_DENIED_TOOLS : [])];
  const args = [
    ...(ctx.resumeId ? ['--resume', ctx.resumeId] : ['--session-id', ctx.sessionId]),
    ...(ctx.model ? ['--model', ctx.model] : []),
    ...(ctx.effort ? ['--effort', ctx.effort] : []),
    // The office's PreToolUse hook answers every permission question: allow, or deny by an office rule (cliRules.ts).
    '--permission-mode',
    'acceptEdits',
    // On top of the manager's own setup (settings, skills, plugins, MCP servers): the office's hooks and servers.
    '--settings',
    ctx.files.settings,
    ...(ctx.files.mcp ? ['--mcp-config', ctx.files.mcp] : []),
    '--append-system-prompt-file',
    ctx.files.system,
    '--name',
    ctx.name,
    ...claudeAddDirs(ctx.additionalDirectories, ctx.rules).flatMap((dir) => ['--add-dir', dir]),
    // The CEO works with the office's tools alone, not the manager's own MCP servers. On macOS and Linux, Claude Code
    // searches through its shell, which the CEO doesn't have, unless its search tools are named.
    ...(ctx.role === 'ceo' ? ['--strict-mcp-config', '--allowedTools', 'Glob', 'Grep'] : []),
    '--disallowedTools',
    ...disallowed,
    '--',
    ctx.prompt,
  ];
  return { args, env: { DISABLE_AUTOUPDATER: '1' } }; // the office's own copy: agents mustn't each try to update it
}

/** What Codex lets a session do. An agent's can't stop to ask: no approvals. In a Box the office checks nothing yet. */
function codexAccess({ role, posix, rules }: LaunchContext, win: boolean): string[] {
  if (role === 'ceo') return codexCeoArgs(win);
  return posix ? ['--dangerously-bypass-approvals-and-sandbox'] : codexAgentArgs(rules.kind, win);
}

function codexLaunch(ctx: LaunchContext): Launch {
  const win = !ctx.posix && WIN;
  const args = [
    '--no-alt-screen',
    '-c',
    `notify=[${[ctx.node ?? process.execPath, ctx.notify.script, ctx.notify.url].map(toml).join(',')}]`,
    '-c',
    `developer_instructions=${toml(ctx.systemAppend)}`,
    ...codexLocal(ctx.model),
    ...(ctx.effort ? ['-c', `model_reasoning_effort=${toml(EFFORT_CODEX[ctx.effort])}`] : []),
    ...(ctx.browser ? ['-c', `mcp_servers.playwright={command=${toml(ctx.browser.command)},args=[${ctx.browser.args.map(toml).join(',')}]}`] : []),
    ...codexHookArgs(codexHookCommand(ctx.node ?? process.execPath, ctx.codexHook, win), !ctx.posix),
    // Codex asks before an MCP call, and refuses it where it may not ask, unless the server is approved.
    ...(ctx.office ? ['-c', `mcp_servers.office={url=${toml(ctx.office.url)},default_tools_approval_mode="approve"}`] : []),
    ...codexAccess(ctx, win),
  ];
  return {
    args: ctx.resumeId ? ['resume', ...args, ctx.resumeId, ctx.prompt] : [...args, '--', ctx.prompt],
    env: { CUBEFARM_HOOK_URL: ctx.notify.url, ...(!ctx.posix && { CUBEFARM_RULES: ctx.rules.kind }) },
  };
}

export function launchArgs(id: AgentCli, ctx: LaunchContext): Launch {
  switch (id) {
    case 'claude':
      return claudeLaunch(ctx);
    case 'codex':
      return codexLaunch(ctx);
    case 'opencode':
      return openCodeLaunch(ctx);
  }
}

// ---------- Codex's saved threads ----------

/** Runs each key's steps one after another; one that fails doesn't hold up the next. */
export function oneAtATime() {
  const tails = new Map<string, Promise<void>>();
  return (key: string, step: () => Promise<unknown>): Promise<void> => {
    const next = (tails.get(key) ?? Promise.resolve()).then(step).then(
      () => undefined,
      () => undefined,
    );
    tails.set(key, next);
    void next.then(() => tails.get(key) === next && tails.delete(key));
    return next;
  };
}

const threadSteps = oneAtATime();

/**
 * Codex saves every terminal session where the manager's own Codex and ChatGPT apps list it with their chats. The
 * office archives its threads there once their CLI is gone (`after`), and unarchives one before resuming it: Codex
 * won't resume an archived thread. A thread's steps run in order; one with nothing to do (already archived) fails.
 */
export function codexThread(action: 'archive' | 'unarchive', id: string, after?: Promise<unknown>): Promise<void> {
  return threadSteps(id, async () => {
    await after;
    const cmd = commandFor('codex');
    if (cmd) await run(cmd.file, [...cmd.args, action, id], { timeoutMs: 30_000 });
  });
}

// ---------- prompts the office answers ----------

const TRUST_PROMPT = /Quick safety check|Do you trust the (files|contents) (in|of) this|trust this folder|allow Codex to work in this folder/i;

/**
 * The key that moves a CLI's folder-trust question toward trusting the office's own worktree: Enter when the
 * selected option says yes, Down when it says no (Claude Code selects "No, exit" first), null when there's no such
 * question on screen.
 */
export function trustKey(screen: string): 'enter' | 'down' | null {
  const at = screen.search(TRUST_PROMPT);
  if (at < 0) return null;
  // The live menu is the last selection on screen: above it can be a previous session's prompt (Codex's "› …") or
  // the same question as it stood before the office restarted.
  const selected = [...screen.slice(at).matchAll(/^\s*[❯›]\s*(?:\d+\.\s*)?(.+)$/gm)].at(-1)?.[1] ?? '';
  if (/^(yes|trust|continue|proceed)\b/i.test(selected.trim())) return 'enter';
  if (/^(no|exit|quit|cancel)\b/i.test(selected.trim())) return 'down';
  return null;
}

const escapeRe = (char: string) => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A pattern for `text` wherever a narrow terminal breaks it into rows: whitespace doesn't count. */
function inRows(text: string): string {
  return [...text.replace(/\s+/g, '')].map(escapeRe).join('\\s*');
}

/** `folder` exactly as a terminal can draw it in rows: a row may break anywhere, a space only where it has one. */
function drawnFolder(folder: string): RegExp {
  const chars = [...folder].map((char) => (/\s/.test(char) ? '\\s+' : escapeRe(char)));
  return new RegExp(`^\\s*${chars.join('(?:[ \\t]*\\n[ \\t]*)?')}\\s*$`);
}

/**
 * Claude Code's question (2.1.326 and later, asked again in every session) about a folder it was started with
 * (`--add-dir`): this title, the folder as given, a note when it's inside a repository, then the question. Its
 * questions about moving the session to a folder or using a worktree ask the same under titles of their own.
 */
export const ADD_DIR_TITLE = new RegExp(inRows('Adding a new directory:'), 'i');
const ADD_DIR_END = new RegExp(`${inRows('This directory is part of the repository')}|${inRows("This session hasn't worked here before")}`, 'i');

/**
 * The key for Claude Code's question about a folder it was started with, only when the folder is one of `addDirs`
 * (the office's own floors' folders): any other folder is the manager's to add. Claude Code wraps the question to the
 * terminal's width, breaking a long folder at its spaces and hyphens. Only the question's own options get a key: a
 * selection below it that is another question's gets none.
 */
function addDirKey(screen: string, addDirs: readonly string[]): 'enter' | 'down' | null {
  const question = screen.slice(lastAt(screen, ADD_DIR_TITLE)).replace(ADD_DIR_TITLE, '');
  const end = question.search(ADD_DIR_END);
  if (end < 0 || !addDirs.some((dir) => drawnFolder(dir).test(question.slice(0, end)))) return null;
  const selected = [...question.slice(end).matchAll(/^\s*❯\s*(.+)$/gm)].at(-1)?.[1].trim();
  if (selected === 'Yes, add it') return 'enter';
  return selected === 'No, exit' || selected === 'No, start without it' ? 'down' : null;
}

/**
 * Codex asks to review new hooks before it starts: a repository's or the manager's own (the office's are trusted by a
 * flag, codexHookTrust), and in a Box the office's, which only show its steps. Trusting them is the manager's call (once,
 * in /hooks): the office moves to "Continue without trusting" (Down) and takes it (Enter).
 */
export function hookReviewKey(screen: string): 'enter' | 'down' | null {
  const at = lastAt(screen, /Hooks need review/);
  // The screen keeps earlier menus' rows: a trust question below the review is the live menu, and a trust question
  // above it can still show a selection of its own.
  if (at < 0 || lastAt(screen, TRUST_PROMPT) > at) return null;
  const selected = [...screen.slice(at).matchAll(/^\s*[❯›]\s*(?:\d+\.\s*)?(.+)$/gm)].at(-1)?.[1] ?? '';
  return /^continue without trusting/i.test(selected.trim()) ? 'enter' : 'down';
}

/** Where the last match of `pattern` on screen starts, or -1. */
function lastAt(screen: string, pattern: RegExp): number {
  return [...screen.matchAll(new RegExp(pattern.source, 'gi'))].at(-1)?.index ?? -1;
}

/**
 * The key for a CLI's start-up menu: the hooks review first, then the folder-trust question. Never the other way
 * round: a trust question still on screen above the review would let trustKey take its "Trust all" option for a yes.
 * Claude Code's question about a folder it was started with, when it's the last question on screen, is answered for
 * `addDirs` only.
 */
export function startupKey(screen: string, addDirs: readonly string[] = []): 'enter' | 'down' | null {
  if (lastAt(screen, ADD_DIR_TITLE) > lastAt(screen, TRUST_PROMPT)) return addDirKey(screen, addDirs);
  return hookReviewKey(screen) ?? trustKey(screen);
}

/**
 * The screen below the last `marker` (the office's note as a session starts), or all of it once the note scrolled
 * away. A narrow terminal breaks the note into rows, so whitespace doesn't count.
 */
export function screenSince(screen: string, marker: string): string {
  const note = [...screen.matchAll(new RegExp(inRows(marker), 'g'))].at(-1);
  return note?.index === undefined ? screen : screen.slice(note.index + note[0].length);
}

/**
 * Claude Code holding a resumed session's prompt for an answer only the manager should give: whether to resend a
 * conversation whose prompt cache expired, which uses part of their usage limit (2.1.304 and later), or which account
 * to go on with, when the conversation began on another one (2.1.339 and later). The office presses nothing.
 */
export function managerQuestion(screen: string): 'idle resume' | 'other account' | null {
  if (/Resume this conversation\?/i.test(screen)) return 'idle resume';
  if (/This session belongs to another account/i.test(screen)) return 'other account';
  return null;
}

/**
 * Lines on screen where a CLI says it interrupted a turn (Claude Code: "Interrupted · What should Claude do
 * instead?", Codex: "Conversation interrupted"). The office takes no Interrupt hook from Claude Code (2.1.335 and later
 * fire it for stops by the system or another session too), so a new one is how the office knows the manager stopped
 * the turn from the terminal.
 */
export function interruptions(screen: string): number {
  return screen.split('\n').filter((l) => /\binterrupted\b/i.test(l)).length;
}

/**
 * What Codex says went wrong when it stands at its prompt after a turn that failed (a model it can't use, a usage
 * limit; "ⓘ" when OpenAI's policy stopped it), or was interrupted: its "■" line, when nothing came after it but the
 * note that a usage limit made it switch models, which starts no turn. Null otherwise.
 */
export function codexFailure(screen: string): string | null {
  const rows = screen.split('\n').map((row) => row.trimEnd());
  const start = rows.findLastIndex((row) => /^[■ⓘ] /.test(row));
  if (start < 0) return null;
  const end = rows.findIndex((row, index) => index > start && !row);
  const after = rows.slice(end < 0 ? rows.length : end).filter((row) => /^(?:›|•(?! Automatically switched ))/.test(row));
  return after.length === 1 && after[0].startsWith('›') ? rows.slice(start, end).map((row) => row.trim()).join(' ').slice(2) : null;
}

/**
 * A CLI saying its login is gone or was turned away, in its own words: Claude Code's "· Please run /login" family
 * ("Login expired", "OAuth token revoked", "Failed to authenticate"), Codex's "access token could not be refreshed…
 * sign in again" and its sign-in screen. Only read at the end of a session that failed or said nothing.
 */
export function signedOutScreen(screen: string): boolean {
  return /Please run \/login|Sign in again to continue|Login expired|OAuth (?:access )?token (?:has )?(?:expired|been revoked|revoked)|Failed to authenticate|access token could not be refreshed|log out and sign in again|Sign in with ChatGPT|run '?`?codex login/i.test(
    screen,
  );
}

// ---------- helper scripts the CLIs run ----------

/** Claude Code's status line: posts its data (cost, usage limits) to the office and shows the office's line. */
export const STATUSLINE_SOURCE = String.raw`// cubefarm: Claude Code's status line. Forwards the session's status to the office and prints the office's line.
const url = process.argv[2];
let body = '';
process.stdin.on('data', (c) => (body += c));
process.stdin.on('end', async () => {
  try {
    const status = JSON.parse(body);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hook_event_name: 'StatusLine', session_id: status.session_id, cost: status.cost, rate_limits: status.rate_limits }),
      signal: AbortSignal.timeout(2000),
    });
    const out = await res.json();
    process.stdout.write(String(out.statusLine ?? ''));
  } catch {
    process.stdout.write('cubefarm');
  }
});
`;

/** Codex's notify program: Codex runs it with a JSON argument when a turn completes. */
export const NOTIFY_SOURCE = String.raw`// cubefarm: Codex's notify program. Tells the office a turn is complete.
const [url, payload] = process.argv.slice(2);
let event = {};
try {
  event = JSON.parse(payload ?? '{}');
} catch {}
if (event.type === 'agent-turn-complete') {
  const input = String((event['input-messages'] ?? [])[0] ?? '').slice(0, 300);
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hook_event_name: 'TurnComplete', session_id: event['thread-id'] ?? null, last_assistant_message: event['last-assistant-message'] ?? '', input }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => {});
}
`;

/**
 * What the rules might refuse, where the office can't say: guarded commands, every git and gh, what can clear the
 * environment, by a computed name too, and any line with one of the office's ports in it.
 */
const maybeRefused = (ports: readonly number[]): string => JSON.stringify(String.raw`${GUARDED_COMMAND_SOURCE}|\b(?:git|gh|sudo)\b|(?<![\w.-])exec\b|(?<![\w.-]|\$\{?)env\b|\bEnvironment::|\$\{env:[^}]*[*?[]`
  + String.raw`|(?<![\w.-])(?:export|declare|typeset|local|readonly|unset)(?:\s+[\w-]+(?:=(?:"[^"]*"|'[^']*'|[^\s"';&|])*)?)*\s+["']?[^\s"'=;&|]*[$\x60]`
  + (ports.length ? String.raw`|(?<!\d)(?:${ports.join('|')})(?!\d)|\$\{?(?:env:)?SWARM_(?:CLIENT_)?PORT\b` : ''));
const NO_ANSWER = JSON.stringify("Office rule: the office didn't answer, so this call was refused. Try it again in a minute.");

/**
 * Codex's hook program: passes what Codex tells a hook on to the office, and a refusal of a tool call or prompt back. Codex takes
 * {} for a yes and fails a hook that says "allow". Without an answer (the terminal keeper gives {} for a call it held too
 * long for an office that is away) only what the rules might refuse is refused: guarded commands, every line that names
 * git, gh or one of the office's ports or runs env, exec or sudo, MCP calls, a patch in a shell line, and one that leaves the folder it runs in or goes through a link. Agents work on through a
 * restart with the rest.
 * It always exits with 0: Codex ignores a refusal that comes with another code. What it prints is ASCII, since Windows
 * PowerShell runs it and may read other characters wrong.
 */
export const codexHookSource = (ports: readonly number[]): string => `// cubefarm: Codex's hooks. Tells the office what Codex does, and Codex which tool calls the office refuses.
const GUARDED = new RegExp(${maybeRefused(ports)}, 'i');
const NO_ANSWER = ${NO_ANSWER};
${CODEX_HOOK}`;
const CODEX_HOOK = String.raw`const fs = require('node:fs');
const path = require('node:path');
const url = process.env.CUBEFARM_HOOK_URL;
const kind = process.env.CUBEFARM_RULES;
const PATCH_FILE = /^[^\S\n]*\*\*\* (?:(?:Add|Update|Delete) File|Move to): *([^\n]+)/gm;
const OUTSIDE = /^(?:[\\/~]|[A-Za-z]:)/;
const isLink = (file) => {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false; // not there yet
  }
};
/** Whether a patch may write outside its folder: only the office can tell where a link leads. */
const strays = (patch, folder) => {
  const files = [...patch.matchAll(PATCH_FILE)].map(([, file]) => file.trim());
  return !files.length || files.some((file) => {
    const names = file.split(/[\\/]/);
    return OUTSIDE.test(file) || names.includes('..') || names.some((_name, index) => isLink(path.join(folder, ...names.slice(0, index + 1))));
  });
};
const chunks = [];
const refuse = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
const risky = ({ tool_name: tool, tool_input: input, cwd }) => {
  if (kind === 'read-only' || kind === 'ceo' || typeof tool !== 'string' || tool.startsWith('mcp__')) return true;
  if (tool !== 'Bash' && tool !== 'apply_patch') return false;
  if (typeof input?.command !== 'string') return true;
  return tool === 'Bash' ? GUARDED.test(input.command) || input.command.includes('*** Begin Patch') : strays(input.command, typeof cwd === 'string' ? cwd : process.cwd());
};
process.stdin.on('data', (chunk) => chunks.push(chunk));
process.stdin.on('end', async () => {
  let call = null;
  let answer = null;
  try {
    call = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {}
  const asks = !!kind && (call?.hook_event_name ?? 'PreToolUse') === 'PreToolUse';
  try {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.concat(chunks), signal: AbortSignal.timeout(asks ? 115000 : 5000) });
    answer = await response.json();
  } catch {}
  const verdict = answer?.hookSpecificOutput;
  let said = {};
  if (kind && !asks && answer?.decision === 'block' && answer.reason) said = { decision: 'block', reason: String(answer.reason) };
  else if (asks && verdict?.permissionDecision === 'deny' && verdict.permissionDecisionReason) said = refuse(String(verdict.permissionDecisionReason));
  else if (asks && verdict?.permissionDecision !== 'allow' && risky(call ?? {})) said = refuse(NO_ANSWER);
  process.stdout.write(JSON.stringify(said).replace(/[\u0080-\uffff]/g, (character) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')));
});
`;

/**
 * OpenCode's plugin. No imports: OpenCode loads it from the office's folder. A prompt waits until every plugin is set up,
 * so none is missed, and setup must wait for no prompt and no answer of the office.
 *
 * It puts the first prompt on the office's agent and model: the terminal UI sends it with whatever it knows by then,
 * which is before the config's own agents, on a resumed session too, and may be a hosted model nobody chose. A resumed
 * session's prompt it sends itself: the UI wouldn't while the model the session had is gone.
 *
 * It asks the office about every tool call. Without an answer (the terminal keeper gives {} for a call it held too long)
 * agents work on with what the rules can't refuse, as on Codex.
 */
const openCodePluginSource = (ports: readonly number[]): string => `// cubefarm: tells the office what OpenCode's session does, asks it about every tool call, and puts the session's prompts on the agent and model it was started for.
const GUARDED = new RegExp(${maybeRefused(ports)}, 'i');
const NO_ANSWER = ${NO_ANSWER};
${OPENCODE_PLUGIN}`;
const OPENCODE_PLUGIN = String.raw`const READS = ['read', 'glob', 'grep', 'skill', 'todowrite'];
const EVENTS = ['session.text.ended', 'session.step.started', 'session.execution.started', 'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'];
const MISSED = { hook_event_name: 'TurnError', error: 'the office missed how this turn ended' };
// OpenCode sets a plugin up again whenever this file or another plugin changes: what its process has done is kept apart,
// maybe by an older version of this file, which didn't know all of it.
const kept = (globalThis[Symbol.for('cubefarm.office')] ??= {});
const state = Object.assign(kept, { up: 0, reports: 0, reported: Promise.resolve(), placed: false, prompted: false, waiting: false, overdue: new Set(), unfinished: false, late: undefined, first: false, stopped: false, turn: undefined, broke: undefined, interrupted: false, message: '', reply: '', line: Promise.resolve(), ...kept });

export default {
  id: 'cubefarm.office',
  async setup(ctx) {
    const { sessionID, notifyUrl, agent, helper, kind, permissions, flags, model, prompt } = ctx.options ?? {};
    if (!sessionID || !notifyUrl) return;
    const send = async (body) => {
      try {
        const response = await fetch(notifyUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, session_id: sessionID }), signal: AbortSignal.timeout(120000) });
        return (await response.json()) ?? {};
      } catch {
        return {};
      }
    };
    // Every session here is the office's: a subagent has one of its own. Calls ask at once, not in line with what is
    // told: OpenCode runs those of a step side by side.
    if (kind) {
      await ctx.tool.hook('execute.before', async ({ tool: called, info: told, input, sessionID: caller }) => {
        const tool = String(told?.id ?? called).replaceAll('.', '_');
        // Nothing is told of a tool that is only offered to scripts, when the model calls it by name. It runs all the same.
        const info = told ?? (await ctx.tool.list().catch(() => [])).find(({ id }) => id === tool);
        const shell = /\bCommands run on Windows using (\S+)\.(?:\s|$)/.exec(info?.description)?.[1]; // it is said nowhere else
        const server = info?.options?.namespace;
        const answer = await send({
          hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input ?? {}, cwd: ctx.location.directory, shell,
          ...(server && { mcp: { server, tool: info.name } }),
          ...(!info && { unknown: true }),
          ...(caller !== sessionID && { agent_id: caller }),
        });
        const verdict = answer.hookSpecificOutput;
        if (verdict?.permissionDecision === 'allow') return;
        if (verdict?.permissionDecisionReason) throw new Error(verdict.permissionDecisionReason);
        const harmless = tool === 'shell' ? typeof input?.command === 'string' && !GUARDED.test(input.command) : READS.includes(tool);
        if (kind === 'read-only' || kind === 'ceo' || !harmless) throw new Error(NO_ANSWER);
      });
      // Not in the config: whatever keeps this plugin from its work takes them along, and nobody else may do anything.
      await ctx.agent.transform((agents) => {
        agents.update(agent, (own) => Object.assign(own, { description: "The office's sessions", mode: 'primary', hidden: false, ...(model && { model }) }));
        agents.update(helper, (own) => Object.assign(own, { description: 'Works on a part of the task by itself, beside you and others like it: answers a question that takes much reading, or carries out several steps.', mode: 'subagent', hidden: false }));
      });
    }

    // One after another: the office must not hear that a turn ended before it hears that it began.
    const tell = (body) => (state.line = state.line.then(() => send(body)));
    // Whether this plugin is there, until the office has heard it: with no office for two minutes, the terminal keeper drops
    // what it was told. Not again in line, where it would hold up a prompt, but after the report before it, which must
    // not arrive last.
    const report = (hook_event_name) => {
      const mine = (state.reports += 1);
      state.reported = state.reported.then(async () => {
        for (let say = tell; state.reports === mine && !(await say({ hook_event_name })).heard; say = send) await new Promise((resolve) => setTimeout(resolve, 5000));
      });
    };
    const stop = new AbortController();

    // Not told at once: a message that waited may go on with the work, and when OpenCode is closing nobody stopped it.
    let ending;
    const interrupted = () => {
      state.interrupted = true;
      ending = setTimeout(() => {
        state.interrupted = false;
        tell({ hook_event_name: 'Interrupt' });
      }, 1000);
    };
    const goesOn = () => {
      state.interrupted = false;
      clearTimeout(ending);
    };

    await ctx.session.hook('prompt', async (event) => {
      if (event.sessionID !== sessionID) return;
      if (!state.placed) {
        await ctx.session.switchAgent({ sessionID, agent });
        // The session's own rules come after everybody's, a config that names this agent included. Its subagents get them too.
        if (permissions) await ctx.session.update({ sessionID, permissions });
        if (model) await ctx.session.switchModel({ sessionID, model });
        state.placed = true;
      }
      const stopped = state.interrupted;
      goesOn(); // the office may take longer to answer than the interruption waits
      const answer = await tell({ hook_event_name: 'UserPromptSubmit', prompt: event.prompt.text });
      if (answer.decision === 'block') {
        if (stopped) interrupted();
        throw new Error(answer.reason);
      }
      state.broke = undefined;
      state.reply = '';
      if (!state.turn || state.turn.ended) state.turn = {};
    });

    // A subagent always works in the background, and a command does once it runs over its time limit: the turn ends, and
    // the result begins another one. A command that was started there may be a dev server, which never ends.
    await ctx.shell.hook('create.before', (event) => {
      // An opencode that the command runs would take the office's config, this plugin and its prompt for its own.
      delete event.env.OPENCODE_CONFIG_CONTENT;
      delete event.env.OPENCODE_CLI_CONFIG_CONTENT;
      // And it has to read the repository's, which the agent may be working on.
      delete event.env.OPENCODE_CONFIG_PROJECT_DISABLE;
      delete event.env.OPENCODE_FLAGS;
      if (flags) event.env.OPENCODE_FLAGS = flags;
    });
    // The result of one that still runs names its shell.
    await ctx.tool.hook('execute.after', (event) => {
      const shell = event.result?.metadata?.shellID;
      if (shell && !event.input?.background && !event.input?.persistent) state.overdue.add(shell);
    });
    await ctx.session.hook('experimental.idle', (event) => {
      if (event.sessionID !== sessionID) return;
      state.waiting = event.background.some((work) => work.kind !== 'shell');
      state.unfinished = event.background.some((work) => state.overdue.has(work.shellID));
      if (state.turn) state.turn.idled = true;
    });
    const over = () => tell({ hook_event_name: 'TurnComplete', last_assistant_message: state.reply });
    const ended = (report) => {
      // What is left behind begins another turn when it ends, which may go by unheard.
      state.turn = state.waiting || state.unfinished ? { ended: true } : undefined;
      if (state.waiting) return;
      if (state.unfinished) state.late = setTimeout(report, 600000); // a server after all
      else report();
    };

    // One event that OpenCode can't pass on breaks off all of them, and none comes twice. When that was the end of the
    // turn, OpenCode is at rest and nothing more comes: how the turn went is not known then.
    const missed = async (turn) => {
      await ctx.session.wait({ sessionID }).catch(() => {});
      setTimeout(() => {
        if (state.turn !== turn || stop.signal.aborted) return;
        if (turn.ended && (state.waiting || state.unfinished)) return; // still at work
        if (!turn.idled && !turn.ended) state.waiting = state.unfinished = false; // what the turn before waited for
        clearTimeout(state.late);
        ended(() => tell((state.broke = MISSED)));
      }, 1000);
    };

    const follow = async () => {
      if (state.turn) void missed(state.turn);
      const since = Date.now();
      try {
        for await (const { type, data } of ctx.event.subscribe({ types: EVENTS, signal: stop.signal })) {
          if (data?.sessionID !== sessionID) continue;
          if (type === 'session.text.ended') {
            state.reply = data.assistantMessageID === state.message && state.reply ? state.reply + '\n' + data.text : data.text;
            state.message = data.assistantMessageID;
          } else if (type === 'session.execution.started') {
            goesOn();
            clearTimeout(state.late);
            state.first = true;
            state.stopped = false;
            if (state.turn?.begun) state.broke = MISSED;
            state.turn = { begun: true };
            tell({ hook_event_name: 'UserPromptSubmit' }); // one no prompt began, too: a subagent's result, say
          } else if (type === 'session.step.started') {
            // Something it left behind ended after the office was done with it (Esc, a server the office stopped): it
            // would work on with nobody following. Not known before the model is asked: /compact begins the same way.
            if (state.first) {
              state.broke = undefined;
              const { turn } = state;
              tell({ hook_event_name: 'StepStarted' }).then((answer) => {
                if (answer.decision !== 'block' || state.turn !== turn) return; // it ended meanwhile: not the next one
                state.stopped = true;
                return ctx.session.interrupt({ sessionID });
              }).catch(() => {});
            }
            state.first = false;
          } else if (type === 'session.execution.succeeded') {
            // One with nothing to do in it can follow a turn that broke off, by a /compact that waited, or just so (2.4.4).
            if (state.broke) {
              state.turn = undefined;
              tell(state.broke);
            } else ended(over);
          } else {
            state.turn = undefined;
            if (type === 'session.execution.failed') {
              state.broke = { hook_event_name: 'TurnError', error: String(data.error?.message || data.error?.type || 'error') };
              tell(state.broke);
            } else if (!state.stopped) {
              state.broke = { hook_event_name: 'Interrupt' };
              interrupted();
            }
          }
        }
      } catch {
        if (!stop.signal.aborted) setTimeout(follow, Date.now() - since > 1000 ? 0 : 1000); // at once, unless it breaks off each time
      }
    };
    void follow();
    if (state.interrupted) interrupted();

    if (prompt && !state.prompted) {
      state.prompted = true;
      ctx.session.prompt({ sessionID, text: prompt }).catch((error) => {
        const reason = String(error?.message || error?._tag || error); // "Session not found: ses_…", in 2.4.4 only a Session.NotFoundError
        tell({ hook_event_name: /^Session[. ]?not ?found/i.test(reason) ? 'SessionLost' : 'TurnError', error: reason });
      });
    }
    state.up += 1;
    report('Ready');
    return () => {
      stop.abort();
      clearTimeout(ending);
      // One of several, maybe: each folder that OpenCode has open sets it up, and /reload does before it lets the old one go.
      state.up -= 1;
      if (!state.up) report('Gone');
    };
  },
};
`;

/** The plugin as the folder OpenCode wants. A file that is written again, even the same, sets it up anew in every CLI at work. */
export const openCodePluginFiles = (ports: readonly number[]): Record<string, string> => ({
  'index.js': openCodePluginSource(ports),
  'package.json': JSON.stringify({ name: 'cubefarm-office-plugin', type: 'module', exports: { '.': './index.js' } }),
});
