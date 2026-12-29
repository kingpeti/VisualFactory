import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { WebSocket } from 'ws';
import type { Backend } from './backend.ts';
import type { SessionHandle, SessionResult } from '#agents/agentRunner.ts';
import { BoxMachines, UnsavedBox, type OwnClis } from '#cloud/boxMachines.ts';
import type { BoxCliRecord, BoxTarget } from '#cloud/boxCli.ts';
import type { BoxSignIn, ReconnectedCli } from '#agents/cliRunner.ts';
import { boxLinkedDir } from '#cloud/boxScripts.ts';
import { CloudError } from '#cloud/box.ts';
import { boxName, Cloud, officeId, redact } from '#cloud/cloud.ts';
import type { PrDetails } from '#repos/github.ts';
import { CEO_DIR, defaultProjectsDir, DESK_SWEEP_INTERVAL_MS, HOME_DIR, LOG_BUFFER, SCHEDULER_INTERVAL_MS, STATE_FILE, SYNC_INTERVAL_MS, VERSION } from '#core/config.ts';
import { askedFor, ceoJobPrompt, ceoSystemPrompt, checkCloseIssue, createOfficeTools, floorCapacity, IssueCap, jobLabel, NOT_ASKED, planDependencies, plannedSize, scalePlan, type CeoJob, type OfficeTools, type TeamNow } from '#agents/ceo.ts';
import { afterClose, ASK_AGAIN_MS, closedWhy, closuresHeld, forgettable, issueOpen, nameList, pullNow, stillOpen, stoppedMessage, toAsk, toHold, type Closure, type FloorState, type KnownPull, type LearnedPull } from '#pipeline/closeCleanup.ts';
import { depsPromptLine, type DepsOutcome } from '#repos/deps.ts';
import { setUpDesk } from '#repos/deskSetup.ts';
import { fixOutcome, MAX_FIX_FAILURES } from '#pipeline/fixOutcome.ts';
import { fixGoesTo, pickTester, PREP_HOLD_MS, prepFailure, prepHeld, type PrepStrikes } from '#pipeline/handOut.ts';
import { HttpError } from '#core/httpError.ts';
import { IssueAges } from '#pipeline/issueAges.ts';
import { issuesResolvedBy, issueTaken } from '#pipeline/issueClaims.ts';
import { debugLog } from '#core/log.ts';
import { CHECKS_ALERT_MS, failedRunIds, MAX_MERGE_FIXES, MERGE_RETRY_MS, mergeStep, movedSincePass, retestPatch } from '#pipeline/mergeGate.ts';
import { orphanedQa } from '#pipeline/qaOrphans.ts';
import { catchUp, failedRunId, logTail, noChangeReason, PR_LIMITS_VERSION, QA_STOPPED, unpushedFix } from '#pipeline/prOwnership.ts';
import { conflictFixInstructions, MAX_QA_ROUNDS, qaGate, qaOutcome, type PreQa, type QaNext } from '#pipeline/qaOutcome.ts';
import { linkedIssuesText, qaInstructions } from '#pipeline/qaPrompt.ts';
import { followKeptCli, resumeNote, resumesAfterRestart, sentAgain } from '#lifecycle/restartRecovery.ts';
import { givesUp, reconcileStep, restartMessage, sessionStart, workState, type ReconcileStep, type RestartCounts, type WorkState } from '#lifecycle/reconcile.ts';
import { diagnose, finding, forget, NUDGE_WAIT_MS, nudgeText, QUIET_MS, triage, unclosedIssues, type Problem, type Remedy, type WatchAgent, type WatchMemory } from '#lifecycle/watchdog.ts';
import { sendBackPatch } from '#pipeline/sendBack.ts';
import { checkQaRetry, checkTriageTarget, triageStep, type TriagePr } from '#pipeline/triage.ts';
import { DEFAULT_PREVIEW, Previews, parsePreviewPatch } from '#previews/previews.ts';
import { PREVIEW_SLUG } from '#previews/previewRunner.ts';
import { pruneQaShots, qaShotsDir, readQaShot, removeQaShots, saveQaShots } from '#pipeline/qaShots.ts';
import { agentPromptPreview, ceoPromptPreview, devBranch, devSystemPrompt, failedLogLines, noPushNudge, ownPrLine, qaBranch, qaSystemPrompt } from '#agents/prompts.ts';
import { QA_RESUME_PROMPT, qaRetry } from '#pipeline/qaRetry.ts';
import { denialLine, sessionRules } from '#rules/officeRules.ts';
import { drainDecision, lastUpdateMessage, POSTPONE_MS, type DrainInput, type LastUpdate } from '#lifecycle/officeUpdate.ts';
import { clampPacingSessions, DEFAULT_PACING_SESSIONS, mayStart, PACING_MS, pacingMessage, resumeRefusal, usageLabel, usageView, waived, warningView, type UsageWarning, type Waiver, type WorkKind } from '#pipeline/pacing.ts';
import { emptyHistory, loadHistory, opsView, recordChecks, recordCost, recordMerges, recordQa, type OpsFloorState, type OpsHistory } from '#history/metrics.ts';
import { clampTrimIdleMin, DEFAULT_TRIM_IDLE_MIN, desksToTrim, formatBytes, freedMessage, idleSince, TRIM_SWEEP_MS } from '#repos/deskTrim.ts';
import { boxVersions, ceoCliChoice, cliLabel, cliProblem, conversationCli, isCli, nextSession } from '#agents/clis.ts';
import { machineName, type MachineProvider } from '#repos/machines.ts';
import { keepStateCopy, loadStateFile, stateCopyFile, StateFileError, type StateLoad } from '#lifecycle/stateFile.ts';
import { MACHINES_DIR, type DeskTrim } from '#repos/workspace.ts';
import { envSecrets, Journal, writeAtomic } from '#history/journal.ts';
import { officeReader } from '#agents/ceoFiles.ts';
import { sampleDay, seeded } from '#history/journalSample.ts';
import { addTenure, apply as applyLedger, buy as buyDecor, emptyLedger, grant as grantCoins, loadLedger, place as placeDecor, progressView, type CommandResult, type Effects, type LedgerEvent, type LedgerState } from '#history/ledger.ts';
import { AgentTerminal } from '#terminal/terminal.ts';
import { Ticker } from './ticker.ts';
import { Outbox } from './outbox.ts';
import { DEFAULT_LISTEN, DEFAULT_VOICE, listenSettings, speaks, Voice, voiceSettings } from '#messages/voice.ts';
import { Notifier } from '#messages/notifier.ts';
import { clip, plainText, stuckAgents } from '#messages/notify.ts';
import { DEFAULT_NOTIFY, notifySettings, officeUrl } from '../shared/notify.ts';
import { cloudSettings, DEFAULT_CLOUD } from '../shared/cloud.ts';
import { agentActivity, lineActivity, sameActivity, type SeenActivity } from '../shared/activity.ts';
import { WeatherService } from '#world/weather.ts';
import { blockers, holdUps, waitsMessage } from '../shared/issues.ts';
import { holdReason, nextHoldPathsAt, parseHoldPaths } from '../shared/holds.ts';
import { dayKey, journalFrame, legacyAgent, legacyRequest } from '../shared/journal.ts';
import { cleanStyle, HAIR_COLORS, SKIN_TONES, type AgentStyle } from '../shared/looks.ts';
import { MESSAGE_MAX, messageProblem } from '../shared/message.ts';
import { achievementDef, type ProgressView } from '../shared/progress.ts';
import { parsePongResult, PONG_PLAYER, recordGame } from '../shared/pong.ts';
import { ceoCliOf, ceoModel, effectiveModel } from '../shared/models.ts';
import { DEFAULT_WEATHER, DEFAULT_WORLD_EVENTS, weatherSettings, worldEventSettings } from '../shared/outside.ts';
import { DEFAULT_THEME_SETTINGS, dueGreeting, themeSettings } from '../shared/themes.ts';
import { CEO_ID, DEFAULT_DOG_NAME, DEFAULT_MAX_AGENTS, FLOOR_SEATS, INSTALL_STEP } from '../shared/types.ts';
import type {
  AgentActivity,
  AgentCli,
  AgentLook,
  AgentPromptView,
  AgentRole,
  AgentStatus,
  AgentTask,
  AgentView,
  CeoInfo,
  CliView,
  ClientEvent,
  CloudSettings,
  DoctorFinding,
  DoctorFix,
  EffortLevel,
  HireRequestView,
  IssueInfo,
  LogEntry,
  LogLine,
  MachineHost,
  OfficeUpdateView,
  OpsView,
  PhoneMessage,
  PongRow,
  PreviewConfig,
  PreviewView,
  PrPreviewView,
  ProjectFolderView,
  PullInfo,
  QaCheck,
  QaView,
  RepoView,
  ServerEvent,
  SwarmSettings,
  UpstreamDrift,
  UsageView,
  UsageWarningView,
  WorldSnapshot,
} from '../shared/types.ts';

// ---------- persisted shape ----------

interface PersistedRepo {
  id: string;
  fullName: string;
  description: string;
  url: string;
  defaultBranch: string;
  floor: number;
  color: string;
  autoAssign: boolean;
  autoMerge: boolean; // PRs merge themselves once QA passes and GitHub's checks are green
  holdPaths: string[]; // PRs changing these (shared/holds.ts), or labelled swarm:hold, wait for the manager anyway
  holdPathsAt?: number; // nextHoldPathsAt when holdPaths were last saved, the floor connected or the office started
  browserTesting: boolean;
  links: string[]; // other connected repos this floor's agents may read
  localPath: string | null; // the manager's own project folder (null: a clone under WORKSPACE_ROOT)
  mission: string;
  summary: string;
  qaBrief: string;
  preview: PreviewConfig; // how the floor's app runs for the preview monitor
  addedAt: number;
  connection: string; // new each time the floor is connected: a hold-paths save names it, so one meant for an earlier floor under the same name is refused
}

interface PersistedAgent {
  id: string;
  name: string;
  repoId: string; // '' for the CEO, who works in the lobby
  role: AgentRole;
  look: AgentLook;
  task: AgentTask | null;
  desk: number; // one numbering per floor, 0 to FLOOR_SEATS - 1
  color: string;
  hair: string;
  skin: string;
  style: AgentStyle | null; // the look editor's picks (null: seeded from the id)
  model: string;
  effort: EffortLevel | '';
  cli: AgentCli | ''; // '' = the office's default CLI
  machine: string | null; // their machine (machines.ts); null for an agent from before machines, until their next task
  host?: MachineHost; // 'box': their machine is an Upstash Box (docs/cloud.md); absent: a folder on this computer
  boxCli?: BoxCliRecord | null; // a cloud agent's live CLI in their Box, to pick up again after a restart
  needsSignIn?: boolean; // a cloud agent whose CLI waits for the manager to sign it in, in their terminal (docs/cloud.md)
  savedOn?: { account: string; box: string | null }; // the Upstash account (Cloud.account) and the Box there with no work left to save before a desk resets it (null: they had none). Any other Box, or theirs since a recovery or a move, is saved first
  status: AgentStatus;
  issueNumber: number | null;
  issueTitle: string | null;
  branch: string | null;
  prNumber: number | null;
  prUrl: string | null;
  startedAt: number | null;
  endedAt: number | null;
  costUsd: number;
  turns: number;
  sessionId: string | null;
  sessionCli: AgentCli | null; // the CLI whose session sessionId is: only it can resume it
  unsaved?: string | null; // the manager's message, until sessionId is known to name a conversation that has it
  lastError: string | null;
  logTail: LogLine[];
}

/** A pull request's trip through QA. */
interface QaRecord extends Omit<QaView, 'ceoLooking'> {
  issueNumber: number | null;
  devSessionId: string | null; // the dev's session, resumed to fix QA findings
  devSessionCli?: AgentCli | null; // the coding agent that made it, the only one that can resume it (absent in older records)
  fixInstructions: string | null;
  sessionFailures: number;
  testedSha: string | null; // the head commit QA is testing
  passedSha: string | null; // the head commit QA signed off on: auto-merge merges exactly that
  fixReason: 'qa' | 'checks' | 'conflict' | 'manager' | null; // why it was last sent back to a developer
  requestedSha?: string | null; // head on which the manager requested changes; never overwrites QA's tested/passed SHA
  mergeFixes: number; // times it went back for failing checks or conflicts
  retests: number; // QA rounds caused by merge fixes or new commits rather than by QA failing it
  preQa: PreQa | null; // a conflict found before QA tested the head is being fixed
  noChangeSha: string | null; // the head a developer last said needed no change (one free re-test per commit)
  pendingSince: number | null; // when auto-merge started waiting on its checks
  mergeRetryAt: number | null; // GitHub refused the merge: try again after this
  alerted: boolean; // the manager has been told it's stuck
  rerunSha: string | null; // the head commit whose failed checks the office re-ran (once per commit)
  rerunAt: number | null;
  qaChecks: PullInfo['checks'] | null; // GitHub's checks when QA last failed it: a later re-run can be the fix
  stuckWhy: string | null; // why it last became needs-human, for the CEO's triage and the manager's alert
  triages: number; // CEO triage jobs it has had (triage.ts caps them)
  escalated: boolean; // needs-human and the manager has been told; cleared when it leaves needs-human
}

/** Their task's session never started. One held for a sign-in in the middle of a task has its id (beginTask clears the last task's). */
const neverStarted = (agent: PersistedAgent) => agent.status === 'preparing' && !(agent.needsSignIn && agent.sessionId);

/** The session a developer's next fix goes on with: their latest, if they have one. */
const devSession = (dev: PersistedAgent | null | undefined, rec: Pick<QaRecord, 'devSessionId' | 'devSessionCli'>) =>
  dev?.sessionId ? { devSessionId: dev.sessionId, devSessionCli: dev.sessionCli } : { devSessionId: rec.devSessionId, devSessionCli: rec.devSessionCli };

/** The PR work a desk is being set up for. author: the PR's author before a fix was handed out (restored if it can't start). */
type PrepJob = { rec: QaRecord; task: 'qa'; queuedAt: number } | { rec: QaRecord; task: 'fix'; author: string | null };
/** The PR an agent's fix or QA run is about. */
type PrRun = Pick<PrepJob, 'rec' | 'task'>;
const prepKey = (repoId: string, prNumber: number, task: PrepJob['task']) => `${repoId}#${prNumber}:${task}`;
/** Issues of one PR quoted in QA's task; the others are named only. */
const QA_ISSUES_QUOTED = 10;
/** What a PR in Swarm.mergingPrs is going through, as the 409s that refuse to touch it meanwhile say it. */
const MERGING_PR = "is being merged right now; if it doesn't merge, try again";
const updatingPr = (base: string) => `is being brought up to date with ${base} right now, and QA tests it next`;

/** Choices made when a project moves into the office. */
interface FloorOptions {
  mission?: string; // brief for the CEO to plan from
  autoAssign?: boolean; // free agents pick up backlog issues as soon as they're filed
}

interface CeoState {
  queue: CeoJob[];
  job: CeoJob | null; // the job the CEO is on right now
  lastReviewAt: number | null;
  lastFingerprint: string | null; // company state at the last review; unchanged means the next review is skipped
  failedReviews: number; // since a job of theirs went well
}

/** An open issue whose PR was closed: auto-assign leaves it for the manager (closeCleanup.ts toHold). */
interface HeldIssue {
  repoId: string;
  issue: number;
  pr: number;
}

interface Persisted {
  settings: SwarmSettings;
  repos: PersistedRepo[];
  agents: PersistedAgent[];
  qa: QaRecord[];
  requests: HireRequestView[];
  ceo: CeoState;
  messages: PhoneMessage[];
  phoneReadAt: number;
  prLimits: number; // the PR budgets (PR_LIMITS_VERSION) needs-human records were judged by
  ops: OpsHistory; // mission control's rolling week of merges, QA verdicts, check runs and costs
  held: HeldIssue[];
  progress: LedgerState; // coins, decorations, achievements and careers (ledger.ts)
  pong: Record<string, PongRow[]>; // each floor's ping-pong leaderboard, by repo id
  officeId: string; // this office on a shared Upstash account: its Boxes carry it (docs/cloud.md)
}

interface Shot {
  data: Buffer;
  mime: string;
  url: string | null;
  at: number;
}

interface AgentRuntime {
  run?: number; // counts their tasks and session starts since the office started: tells one let go from the one after it
  install?: AbortController; // stops the install their desk is at
  desk?: Promise<unknown>; // their desk being set up, or their login cleared, which their next task or session waits for
  log: LogLine[];
  session: SessionHandle | null;
  currentTool: string | null;
  browserUrl: string | null;
  screenshot: { data: Buffer; mime: string; at: number } | null;
  shots: Shot[]; // every screenshot of the current session (QA evidence)
  terminal: AgentTerminal | null; // their terminal, once they've run in the terminal runtime
  qaResume?: { cwd: string; systemAppend: string } | null; // the QA run's one resume for a missing report, until used
  halfDesk?: boolean; // the office stopped while their desk was being set up: that is done again before a session starts there
  starting?: { boxId: string }; // the Box their session is about to start a CLI in, until that has a record (boxCli)
  ran?: { cli: AgentCli; saved: boolean }; // their latest session: its coding agent, and whether sessionId is its own yet (Codex says at a turn's end)
}

interface RepoRuntime {
  issues: IssueInfo[];
  pulls: PullInfo[];
  lastSync: number | null;
  syncError?: string;
  syncing: boolean;
  cloneStatus: RepoView['cloneStatus'];
  cloneError?: string;
  fetchedAt?: number; // when the latest issues/PRs fetch started
  lastMergedAt: string | null; // newest merge seen: a newer one means the folder needs a sync
  folderSync: string | null;
  merging: boolean;
  closedIssues: Map<number, number>; // issues the office learned are closed, and when (closeCleanup.ts)
  closedPulls: Map<number, LearnedPull>; // PRs it learned are closed or merged
  openAt: Map<string, number>; // `issue#<n>` / `pr#<n>` -> when GitHub said one the sync doesn't list is open
}

/** What startup reconciliation decided (reconcileRestart), for finishRestart once the floors have synced. */
interface Restart {
  carryOn: PersistedAgent[];
  interrupted: PersistedAgent[];
  preparing: Set<PersistedAgent>;
  requeue: Set<PersistedAgent>;
  counts: RestartCounts;
}

interface QaReport {
  verdict: 'pass' | 'fail';
  summary: string;
  checks: QaCheck[];
  commands: { command: string; result: string }[];
  screenshots: string[];
  fixInstructions?: string;
}

// ---------- flavour ----------

const FLOOR_COLORS = ['#ff8a5b', '#4fb3e8', '#8fd14f', '#c77dff', '#ffc93c', '#ff6fb5', '#2ec4b6', '#f25f5c'];
const SHIRTS = ['#e63946', '#457b9d', '#2a9d8f', '#f4a261', '#9b5de5', '#f15bb5', '#00bbf9', '#06d6a0', '#ffbe0b', '#8338ec', '#fb5607', '#3a86ff'];
const HAIR = HAIR_COLORS;
const SKIN = SKIN_TONES;
// New agents are named after computing pioneers, then fictional detectives.
const NAMES = [
  'Ada', 'Linus', 'Grace', 'Alan', 'Margaret', 'Dennis', 'Barbara', 'Ken', 'Radia', 'Guido', 'Hedy', 'Tim', 'Katherine',
  'Bjarne', 'Frances', 'Edsger', 'Anita', 'Donald', 'Sophie', 'Yukihiro', 'Jean', 'Niklaus', 'Karen', 'Brendan',
  'Sherlock', 'Marple', 'Poirot', 'Nancy', 'Columbo', 'Fletcher', 'Watson', 'Morse', 'Holmes', 'Maigret',
];

// Names that get the feminine character look: everyone in the name pool above, plus common first names
// for agents the manager names themselves. The manager can always change an agent's look in the console.
const FEMININE_NAMES = new Set(
  (
    'ada grace margaret barbara radia hedy katherine frances anita sophie jean karen marple nancy fletcher ' +
    'alice amanda amelia amy ana anna anne aisha astrid ava bella beth carla caroline charlotte chloe claire clara ' +
    'diana elena elizabeth ella ellie emily emma eva fatima fiona freya georgia hannah harper helen holly ingrid iris ' +
    'isabella ivy jane jasmine jessica julia kate laura leah leila lena lily linda lisa lucy maria marie mary maya mei ' +
    'mia mila monica naomi natalie nina nora olivia paula priya rachel rose ruby sandra sara sarah scarlett sofia ' +
    'stella susan tess tessa tina vera victoria yuki zara zoe'
  ).split(' '),
);
const lookFor = (name: string): AgentLook => (FEMININE_NAMES.has(name.trim().split(/\s+/)[0].toLowerCase()) ? 'feminine' : 'masculine');
const LOOKS: AgentLook[] = ['feminine', 'masculine'];
// Every agent runs Claude Opus 5.5 at medium effort unless the manager overrides it.
const DEFAULT_MODEL = 'claude-opus-5-5';
const EFFORTS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
type NestedSettingsKey = 'voice' | 'themes' | 'weather' | 'worldEvents' | 'listen' | 'notify' | 'cloud';
/** A settings change. The nested sections arrive unchecked (REST's settingsBody): each has a sanitizer of its own. */
type SettingsPatch = Partial<Omit<SwarmSettings, NestedSettingsKey>> & Partial<Record<NestedSettingsKey, unknown>>;
// The CEO thinks harder than the staff: Opus 5.5 at xhigh effort unless the manager changes it.
const CEO_MODEL = 'claude-opus-5-5';
const CEO_EFFORT: EffortLevel = 'xhigh';
const CEO_NAME = 'Morgan';
// The CEO's own folder: its notes about the company live here. Repos are read through their clones.
const CEO_NOTES = path.join(CEO_DIR, 'NOTES.md');
const DEFAULT_PROJECTS_DIR = defaultProjectsDir(path.resolve(import.meta.dirname, '..'));
const MAX_ISSUES_PER_JOB = 12;
const KEEP_MESSAGES = 200;
const KEEP_DECIDED_REQUESTS = 40;

const pick = <T>(arr: T[]) => arr[Math.floor(Math.random() * arr.length)];
const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'agent';

const BUSY: AgentStatus[] = ['preparing', 'working'];
const FREE: AgentStatus[] = ['idle', 'done'];
// An agent whose session failed sits out this long before taking new work, so a broken setup can't burn through the queue.
const ERROR_COOLDOWN_MS = 2 * 60_000;
// Auto-assign stops retrying an issue after this many failed sessions; the manager can still assign it by hand.
const MAX_ISSUE_FAILURES = 2;
// Failed QA runs (sessions, or desks that couldn't be set up) before a PR goes to the manager.
const MAX_QA_FAILURES = 2;
// How long the office waits after Claude's usage limit is hit when Claude doesn't say when it resets.
const LIMIT_PAUSE_MS = 15 * 60_000;
// Everyone on a floor this size or bigger busy at once is a full house (an achievement).
const FULL_HOUSE = 4;
// Mission control's numbers are recomputed after these events (debounced), and every half minute for the clock's sake.
const OPS_EVENTS = new Set<ServerEvent['type']>(['repo', 'repoRemoved', 'agent', 'agentRemoved', 'qa', 'qaRemoved', 'ceo']);
const OPS_TICK_MS = 30_000;
// How often the watchdog looks for stuck work (watchdog.ts).
const WATCHDOG_MS = 60_000;
const oneLine = (err: unknown) => (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0].slice(0, 200);
// While a cloud agent signs in, the office looks whether it's done this often (someone watching their terminal), else less.
const SIGN_IN_POLL_MS = 8_000;
const SIGN_IN_IDLE_POLL_MS = 60_000;
/** How long a recovery waits for Upstash before the office opens. */
const STRAY_BOXES_MS = 30_000;
const STRAY_BOXES_RETRY_MS = 60_000;
// What a session that lost its sign-in mid-task is told when it carries on.
const SIGNED_IN_AGAIN = 'You were signed out in the middle of your task and are signed in again. Carry on where you left off.';

/** A cloud agent's CLI that runs in a Box and can sign in there (OpenCode can't run in one). */
type BoxCliId = 'claude' | 'codex';

/**
 * What a session starts for: a task (null), a message from the manager, one they typed at the CLI's prompt, the session
 * of a CLI that is still running (reattach), or the office's few words to go on, which mean nothing in a new conversation.
 */
type SessionMode = 'message' | 'typed' | 'reattach' | 'carry-on' | null;

/** A cloud agent's CLI isn't signed in in their Box: their task waits for the manager to sign it in (docs/cloud.md). */
class SignInNeeded extends Error {
  constructor(readonly cli: BoxCliId) {
    super(`${cliLabel(cli)} isn't signed in in their cloud machine.`);
  }
}

/** The first three, and how many more. */
const firstOf = (names: string[]) => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;

/** A cloud agent signing in: the task it holds (started once they're signed in) and the sign-in in their terminal. */
interface SignIn {
  cli: BoxCliId;
  held: (() => void) | null;
  /** The held task goes on with this one's conversation, whatever they pick meanwhile. */
  goesOnWith: BoxCliId | null;
  run: BoxSignIn | null;
  starting: boolean;
  poll: NodeJS.Timeout | null;
}

// The latest browser screenshot per agent is kept on disk so monitors survive a server restart.
const SCREENS_DIR = path.join(HOME_DIR, 'screens');
const MIME_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg' };
const screenFile = (agentId: string, mime: string) => path.join(SCREENS_DIR, `${agentId}.${MIME_EXT[mime] ?? 'img'}`);

async function loadScreen(agentId: string): Promise<{ data: Buffer; mime: string; at: number } | null> {
  for (const [mime, ext] of Object.entries(MIME_EXT)) {
    const file = path.join(SCREENS_DIR, `${agentId}.${ext}`);
    try {
      const [data, stat] = await Promise.all([fs.readFile(file), fs.stat(file)]);
      return { data, mime, at: stat.mtimeMs };
    } catch {
      // try the next extension
    }
  }
  return null;
}

// QA's screenshots of each PR's latest round, for the app viewer's QA panel (qaShots.ts).
const QA_SHOTS_DIR = path.join(HOME_DIR, 'qa-shots');

async function removeScreens(agentId: string) {
  await Promise.all(Object.values(MIME_EXT).map((ext) => fs.rm(path.join(SCREENS_DIR, `${agentId}.${ext}`), { force: true })));
}

// Each agent's terminal (screen and scrollback) is saved too, so the office shows what they did after a restart.
const TERMINALS_DIR = path.join(HOME_DIR, 'terminals');
const terminalFile = (agentId: string) => path.join(TERMINALS_DIR, `${agentId}.ansi`);
const TERMINAL_SAVE_MS = 20_000;

// ---------- QA report ----------

const QA_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'checks', 'commands', 'screenshots'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'], description: 'pass only if the change works and meets the issue requirements' },
    summary: { type: 'string', description: 'Two to four sentences for the pull request comment.' },
    checks: {
      type: 'array',
      description: 'Each acceptance criterion, test run or scenario you verified.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'result', 'details'],
        properties: {
          name: { type: 'string' },
          result: { type: 'string', enum: ['pass', 'fail', 'skip'] },
          details: { type: 'string', description: 'What you did and what you observed.' },
        },
      },
    },
    commands: {
      type: 'array',
      description: 'Test suites, linters, builds and other commands you ran.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['command', 'result'],
        properties: { command: { type: 'string' }, result: { type: 'string', description: 'e.g. "42 passed, 0 failed"' } },
      },
    },
    screenshots: {
      type: 'array',
      description: 'One short caption per screenshot you took with browser_take_screenshot, in the order you took them.',
      items: { type: 'string' },
    },
    fixInstructions: { type: 'string', description: 'When the verdict is fail: precise, actionable instructions for the developer.' },
  },
};

function parseReport(result: SessionResult): QaReport | null {
  let raw: unknown = result.structured;
  if (!raw && result.text) {
    // Terminal agents end their last message with the report, usually in a ```json block.
    const fenced = [...result.text.matchAll(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/g)].map((m) => m[1]).reverse();
    for (const json of [...fenced, result.text.match(/\{[\s\S]*\}/)?.[0]].filter((j): j is string => !!j)) {
      try {
        raw = JSON.parse(json);
        break;
      } catch {
        raw = null;
      }
    }
  }
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<QaReport>;
  if (r.verdict !== 'pass' && r.verdict !== 'fail') return null;
  return {
    verdict: r.verdict,
    summary: String(r.summary ?? ''),
    checks: Array.isArray(r.checks) ? r.checks.map((c) => ({ name: String(c.name ?? ''), result: c.result === 'fail' ? 'fail' : c.result === 'skip' ? 'skip' : 'pass', details: String(c.details ?? '') })) : [],
    commands: Array.isArray(r.commands) ? r.commands.map((c) => ({ command: String(c.command ?? ''), result: String(c.result ?? '') })) : [],
    screenshots: Array.isArray(r.screenshots) ? r.screenshots.map(String) : [],
    fixInstructions: r.fixInstructions ? String(r.fixInstructions) : undefined,
  };
}

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');

/** A tab's message on /ws asking for the live office again (ClientEvent 'resync'). */
function isResync(raw: unknown): boolean {
  try {
    return (JSON.parse(String(raw)) as Partial<ClientEvent> | null)?.type === 'resync';
  } catch {
    return false;
  }
}

const ICON = { pass: '✅', fail: '❌', skip: '⏭️' } as const;

const clampMaxAgents = (n: unknown) => Math.max(1, Math.min(FLOOR_SEATS, Math.round(Number(n)) || DEFAULT_MAX_AGENTS));

/** Refuses a manager's message to `to` (an agent's id) the way messageProblem words it: empty, or over MESSAGE_MAX
 * (never cut short). */
function checkMessage(to: string, text: string) {
  const problem = messageProblem(text);
  const chars = text.trim().length;
  if (problem) {
    if (chars > MESSAGE_MAX) console.warn('[messages] refused an oversize message', { to, chars });
    throw new HttpError(400, problem);
  }
  debugLog('messages', 'manager message', { to, chars });
}

export { HttpError };

export class Swarm {
  private state: Persisted = {
    settings: {
      sessionLimit: 0,
      defaultModel: DEFAULT_MODEL,
      defaultEffort: 'medium',
      runtime: 'terminal',
      defaultCli: 'claude',
      scaling: 'approve',
      maxAgents: DEFAULT_MAX_AGENTS,
      ceoHeartbeatMin: 60,
      managerName: '',
      companyName: '',
      dogName: DEFAULT_DOG_NAME,
      projectsDir: DEFAULT_PROJECTS_DIR,
      setupDone: false,
      tutorialStep: 0,
      autoUpdate: true,
      upstreamCheck: false,
      pacingSessions: DEFAULT_PACING_SESSIONS,
      trimIdleDesksMin: DEFAULT_TRIM_IDLE_MIN,
      voice: { ...DEFAULT_VOICE },
      themes: DEFAULT_THEME_SETTINGS,
      weather: { ...DEFAULT_WEATHER },
      worldEvents: { ...DEFAULT_WORLD_EVENTS },
      listen: { ...DEFAULT_LISTEN },
      notify: notifySettings(DEFAULT_NOTIFY, {}),
      cloud: { ...DEFAULT_CLOUD },
    },
    repos: [],
    agents: [],
    qa: [],
    requests: [],
    ceo: { queue: [], job: null, lastReviewAt: null, lastFingerprint: null, failedReviews: 0 },
    messages: [],
    phoneReadAt: 0,
    prLimits: PR_LIMITS_VERSION,
    ops: emptyHistory(),
    held: [],
    progress: emptyLedger(),
    pong: {},
    officeId: officeId(),
  };
  /**
   * The CEO's office tools. Every session gets its own server: one can only be connected to one session at a time, so
   * a shared one left the next session connected but without any tools while an earlier session still held it.
   */
  private officeTools(): OfficeTools {
    const files = officeReader(() => [CEO_DIR, ...this.ceoReadDirs()]);
    return createOfficeTools({
      companyStatus: () => this.companyStatus(),
      agentDetail: (a) => this.agentDetail(a),
      setFloorProfile: (a) => this.setFloorProfile(a),
      scaleTeam: (a) => this.scaleTeam(a),
      configureAgent: (a) => this.configureAgent(a),
      fileIssue: (a) => this.fileIssue(a),
      setDependencies: (a) => this.setDependencies(a),
      closeIssue: (a) => this.closeIssue(a),
      retryQa: (a) => this.triageRetryQa(a),
      sendBack: (a) => this.triageSendBack(a),
      rerunChecks: (a) => this.triageRerunChecks(a),
      closePull: (a) => this.triageClosePull(a),
      escalate: (a) => this.triageEscalate(a),
      listDirectory: (input) => files.list(input.path),
      readFile: (input) => files.read(input.path, input.offset),
      saveNotes: async ({ content }) => {
        // One at a time: they share a temp file, and each answer is about its own.
        const saved = this.notesSaved.then(() => writeAtomic(CEO_NOTES, content));
        this.notesSaved = saved.catch(() => undefined);
        await saved;
        debugLog('ceo', 'notes saved', { chars: content.length });
        return `Saved your notes (${content.length} characters).`;
      },
    });
  }
  private notesSaved: Promise<void> = Promise.resolve();
  private ceoIssues = new IssueCap(MAX_ISSUES_PER_JOB); // issues filed during the current CEO job
  private ceoAsked = false; // the manager asked for work in the current CEO job (a plan, or a message): only then are issues filed
  private messageSeq = 1;
  /** This run started from the copy of the state (startRecovery): what it doesn't know may be wanted again, and stays. */
  private stateLost = false;
  /** Starting from the copy of the state (startRecovery), until its old work is dropped and saved. */
  private recovering = false;
  private strayLook = 0; // the newest look for stray Boxes (stopStrayBoxes): it goes on, the ones before it don't
  private agentRt = new Map<string, AgentRuntime>();
  private seenActivity = new Map<string, SeenActivity>(); // agent id -> their latest action in the log
  private shownActivity = new Map<string, AgentActivity | null>(); // agent id -> the activity clients last heard
  private ticker = new Ticker({
    name: (id) => this.state.agents.find((a) => a.id === id)?.name ?? null,
    author: (repoId, pr) => this.state.agents.find((a) => a.repoId === repoId && a.role !== 'ceo' && a.task !== 'qa' && a.prNumber === pr)?.name ?? null,
  });
  private repoRt = new Map<string, RepoRuntime>();
  private issueAges = new IssueAges(); // when the issues behind recent merges were filed, for the whiteboard
  private deskAlerts = new Map<string, string>(); // agent id -> the desk setup error the manager was last told about
  private machinesKept = new Set<string>(); // cloud machines the manager was told stay, as their work can't be saved
  private prepStrikes = new Map<string, PrepStrikes>(); // `${repoId}#${pr}:${task}` -> its desks that couldn't be set up
  private dropping = new Map<string, string>(); // agent id -> why their task's issue or PR closed: the desk clears once the session ends
  // Everything sent to the tabs on /ws: agent and floor changes batched as patches, terminal lines only where shown.
  private outbox = new Outbox({
    agents: () => this.state.agents.map((a) => ({ id: a.id, floor: this.floorOf(a) })),
    log: (id) => this.agentRt.get(id)?.log ?? [],
    beforeFlush: (ids) => this.updateSigns(ids),
  });
  private user: string | null = null;
  private ghError: string | undefined;
  private saveTimer: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve(); // state file writes, one at a time: they share its temp file
  private logSeq = 1;
  private previews: Previews;
  private officeHead: string | null = null; // the commit the office runs (null: not a git checkout, so no self-update)
  private upstreamDrift: UpstreamDrift | null = null; // the manager's last upstream Check now, kept until a restart
  private officeUpdate = {
    behind: 0,
    requested: false,
    postponedUntil: null as number | null,
    postponedBehind: 0,
    failed: null as string | null,
    failedBehind: null as number | null,
    drainingSince: null as number | null,
    sent: false,
    handedOver: false, // sessions cut off by the hand-over are the restarted office's to recover
  };
  private lastOfficeView = '';
  private clis: CliView[] = []; // coding-agent CLIs found on this machine (lookForClis)
  private cliLooks = 0;
  private refusedClis = new Map<AgentCli, string>(); // why a session's CLI was refused, until the next look at them is in
  /** Phone messages read aloud. The demo keeps its own key and clips, so it never touches the real ones. */
  readonly voice: Voice;
  /** The real local weather (Settings → Weather), read by the server so it's cached and survives a restart. */
  readonly weather: WeatherService;
  /** What the office looked like over the last week, for the time-lapse replay. The demo keeps its own. */
  readonly journal: Journal;
  private readonly envSecrets = envSecrets(process.env);
  /** Notifications to the manager's devices and chat apps (docs/pocket.md). The demo's only log what they'd send. */
  readonly notifier: Notifier;
  /** Settings → Cloud agents: the Upstash account and what cloud agents sign in with (docs/cloud.md). The demo's is fake. */
  readonly cloud: Cloud;
  /** Cloud agents' machines: an Upstash Box each. */
  private boxMachines: BoxMachines;
  /** Cloud agents waiting for a sign-in in their terminal (holdForSignIn), by agent id. */
  private signIns = new Map<string, SignIn>();
  private toldStuck = new Set<string>(); // `${agentId}:${endedAt}`: agents in an error the manager was notified about

  constructor(private backend: Backend) {
    this.weather = new WeatherService({
      api: backend.weather,
      file: path.join(HOME_DIR, backend.demo ? 'demo-weather.json' : 'weather.json'),
      settings: () => this.state.settings.weather,
      changed: (weather) => this.broadcast({ type: 'weather', weather }),
      log: (line) => console.log(line),
    });
    this.voice = new Voice({
      api: backend.voice,
      secretsFile: path.join(HOME_DIR, backend.demo ? 'demo-secrets.json' : 'secrets.json'),
      cacheDir: path.join(HOME_DIR, backend.demo ? 'demo-voice' : 'voice'),
      settings: () => this.state.settings.voice,
      listen: () => this.state.settings.listen,
      messages: () => this.state.messages,
      officeNote: (text) => this.postMessage('office', text),
      keyChanged: (view) => this.broadcast({ type: 'voiceKey', ...view }),
      cacheChanged: (voiceCache) => this.broadcast({ type: 'voiceCache', voiceCache }),
      log: (line) => console.log(line),
    });
    this.journal = new Journal({
      dir: path.join(HOME_DIR, backend.demo ? 'demo-journal' : 'journal'),
      frame: () => journalFrame(this.snapshot(), this.secrets()),
      secrets: () => this.secrets(),
    });
    this.notifier = new Notifier({
      transport: backend.notify,
      secretsFile: path.join(HOME_DIR, backend.demo ? 'demo-secrets.json' : 'secrets.json'),
      pushFile: path.join(HOME_DIR, backend.demo ? 'demo-push.json' : 'push.json'),
      settings: () => this.state.settings.notify,
      broadcast: (note) => this.broadcast({ type: 'notify', note }),
      channelsChanged: (notifyChannels) => this.broadcast({ type: 'notifyChannels', notifyChannels }),
      log: (line) => console.warn(line),
    });
    this.cloud = new Cloud({
      // The demo's fake cloud keeps a file of its own: its tests run beside the notifier's, which share demo-secrets.json.
      secretsFile: path.join(HOME_DIR, backend.demo ? 'demo-cloud-secrets.json' : 'secrets.json'),
      env: backend.cloud.env(),
      boxes: (key) => backend.cloud.boxes(key),
      ghToken: () => backend.cloud.ghToken(),
      office: () => this.state.officeId,
      machines: () => new Set(this.state.agents.filter((a) => a.host === 'box' && a.machine).map((a) => a.machine!)),
      accountChanged: () => {
        if (this.cloud.boxApi()) void this.stopStrayBoxes(); // nobody looked after the Boxes there since that key was used last
      },
      changed: (cloud) => this.broadcast({ type: 'cloud', cloud }),
      log: (line) => console.warn(line),
    });
    this.boxMachines = new BoxMachines({
      api: () => this.cloud.boxApi(),
      office: () => this.state.officeId,
      size: () => this.state.settings.cloud.boxSize,
      versions: boxVersions(),
      git: () => backend.cloud.gitIdentity(this.user),
      githubEnv: () => this.cloud.githubEnv(),
      state: (machine) => this.boxState(machine),
      resettable: (machine, boxId) => {
        const savedOn = this.ownerOf(machine, 'box')?.savedOn;
        return savedOn?.box === boxId && savedOn.account === this.cloud.account()?.id;
      },
      made: (machine, boxId) => {
        const savedOn = this.ownerOf(machine, 'box')?.savedOn;
        if (savedOn) savedOn.box = boxId;
        this.save();
      },
      secrets: () => this.secrets(),
      log: (line) => console.warn(line),
    });
    this.previews = new Previews(backend, {
      emit: (id) => {
        const r = this.state.repos.find((x) => x.id === id);
        if (r && this.repoRt.has(id)) this.emitRepo(r);
      },
      pulls: (id) => this.repoRt.get(id)?.pulls ?? [],
      emitPr: (preview) => this.broadcast({ type: 'prPreview', preview }),
      prRemoved: (repoId, pr) => this.broadcast({ type: 'prPreviewRemoved', repoId, pr }),
      note: (text) => this.toast('info', text),
    });
  }

  // ---------- lifecycle ----------

  async init() {
    const cleanUp = (loaded: Partial<Persisted>) => {
      this.state = {
        settings: { ...this.state.settings, ...loaded.settings },
        repos: (loaded.repos ?? []).map((r) => ({
          ...r,
          autoMerge: r.autoMerge ?? true,
          holdPaths: r.holdPaths ?? [],
          holdPathsAt: nextHoldPathsAt(r.holdPathsAt),
          connection: r.connection ?? `added ${r.addedAt}`, // a floor connected before connections were named: stable across starts
          links: r.links ?? [],
          mission: r.mission ?? '',
          summary: r.summary ?? '',
          qaBrief: r.qaBrief ?? '',
          localPath: r.localPath ?? null,
          preview: { command: r.preview?.command ?? null, env: { ...r.preview?.env } },
        })),
        // Developers and QA testers became agents (docs/agents.md): testers keep their seats, now the east-wall desks.
        agents: (loaded.agents ?? []).map((raw) => legacyAgent<PersistedAgent>(raw)).map((a) => ({
          ...a,
          machine: a.machine ?? null,
          boxCli: a.host === 'box' ? (a.boxCli ?? null) : null,
          effort: a.effort ?? '',
          look: a.look ?? lookFor(a.name),
          style: cleanStyle(a.style),
          task: a.task ?? (a.issueNumber ? 'issue' : null),
          cli: isCli(a.cli) ? a.cli : '',
          sessionCli: a.sessionCli ?? (a.sessionId ? 'claude' : null),
        })),
        qa: (loaded.qa ?? []).map((q) => ({
          ...q,
          testedSha: q.testedSha ?? null,
          passedSha: q.passedSha ?? null,
          fixReason: q.fixReason ?? null,
          mergeFixes: q.mergeFixes ?? 0,
          retests: q.retests ?? 0,
          pendingSince: q.pendingSince ?? null,
          mergeRetryAt: q.mergeRetryAt ?? null,
          alerted: q.alerted ?? false,
          preQa: q.preQa ?? null,
          noChangeSha: q.noChangeSha ?? null,
          devSessionCli: q.devSessionCli ?? (q.devSessionId ? conversationCli(q.devSessionId) : null),
          rerunSha: q.rerunSha ?? null,
          rerunAt: q.rerunAt ?? null,
          qaChecks: q.qaChecks ?? null,
          stuckWhy: q.stuckWhy ?? null,
          triages: q.triages ?? 0,
          escalated: q.escalated ?? q.status === 'needs-human', // stuck before triage existed: the manager was told
          mergeNote: null,
        })),
        requests: (loaded.requests ?? []).map((raw) => legacyRequest<HireRequestView>(raw)),
        ceo: { ...this.state.ceo, ...loaded.ceo },
        messages: loaded.messages ?? [],
        phoneReadAt: loaded.phoneReadAt ?? 0,
        prLimits: loaded.prLimits ?? 1,
        ops: loadHistory(loaded.ops, Date.now()),
        held: loaded.held ?? [],
        progress: loadLedger(loaded.progress),
        pong: loaded.pong && typeof loaded.pong === 'object' ? loaded.pong : {},
        officeId: typeof loaded.officeId === 'string' && /^[a-z0-9]{6}$/.test(loaded.officeId) ? loaded.officeId : this.state.officeId,
      };
      for (const m of this.state.messages) this.messageSeq = Math.max(this.messageSeq, m.id + 1);
      if (!EFFORTS.includes(this.state.settings.defaultEffort)) this.state.settings.defaultEffort = 'medium';
      if (this.state.settings.runtime !== 'sdk') this.state.settings.runtime = 'terminal';
      if (!isCli(this.state.settings.defaultCli)) this.state.settings.defaultCli = 'claude';
      this.state.settings.trimIdleDesksMin = clampTrimIdleMin(this.state.settings.trimIdleDesksMin);
      if (!this.state.settings.defaultModel && this.state.settings.defaultCli === 'claude') this.state.settings.defaultModel = DEFAULT_MODEL;
      // "Max concurrent sessions" (default 4) became an optional session limit. The old default goes; a limit the manager chose stays.
      const old = this.state.settings as SwarmSettings & { maxConcurrent?: number; permissionMode?: string };
      if (old.maxConcurrent !== undefined) {
        if (loaded.settings?.sessionLimit === undefined) old.sessionLimit = old.maxConcurrent === 4 ? 0 : old.maxConcurrent;
        delete old.maxConcurrent;
      }
      delete old.permissionMode; // the office's rules are instructions now, not a permission mode
      // Hiring titled roles became team changes: the approval choice carries over, the team cap (an auto-approve limit) doesn't.
      const hiring = old as SwarmSettings & { hiring?: string; teamCap?: number };
      if (hiring.hiring !== undefined) {
        if (loaded.settings?.scaling === undefined) this.state.settings.scaling = hiring.hiring === 'auto' ? 'auto' : 'approve';
        // Teams hired before the limit existed stay whole: the CEO isn't asked to shrink them to fit a new default.
        const biggest = Math.max(0, ...this.state.repos.map((r) => this.state.agents.filter((a) => a.repoId === r.id).length));
        if (loaded.settings?.maxAgents === undefined) this.state.settings.maxAgents = Math.max(DEFAULT_MAX_AGENTS, biggest);
        delete hiring.hiring;
        delete hiring.teamCap;
      }
      if (this.state.settings.scaling !== 'auto') this.state.settings.scaling = 'approve';
      this.state.settings.maxAgents = clampMaxAgents(this.state.settings.maxAgents);
      this.state.settings.voice = voiceSettings(DEFAULT_VOICE, loaded.settings?.voice);
      this.state.settings.themes = themeSettings(DEFAULT_THEME_SETTINGS, loaded.settings?.themes);
      this.state.settings.weather = weatherSettings(DEFAULT_WEATHER, loaded.settings?.weather);
      this.state.settings.worldEvents = worldEventSettings(DEFAULT_WORLD_EVENTS, loaded.settings?.worldEvents);
      this.state.settings.listen = listenSettings(DEFAULT_LISTEN, loaded.settings?.listen);
      this.state.settings.notify = notifySettings(DEFAULT_NOTIFY, loaded.settings?.notify);
      this.state.settings.cloud = cloudSettings(DEFAULT_CLOUD, loaded.settings?.cloud);
      // Offices that were set up before the setup wizard existed skip it.
      if (loaded.settings && loaded.settings.setupDone === undefined && this.state.repos.length > 0) {
        Object.assign(this.state.settings, { setupDone: true, tutorialStep: -1 });
      }
    };
    const fresh = structuredClone(this.state);
    const startOver = () => {
      this.state = structuredClone(fresh);
      this.messageSeq = 1;
    };
    const load = await loadStateFile(STATE_FILE, (loaded) => {
      startOver(); // a file the clean-up tripped over leaves nothing behind for the copy
      cleanUp(loaded as Partial<Persisted>);
    });
    if (load.from === 'copy') this.startRecovery(load);
    else if (load.from === 'new') startOver();
    await this.voice.init();
    await this.weather.init();
    await this.notifier.init();
    await this.cloud.init();
    if (this.state.settings.cloud.machineKind === 'box' && !this.cloud.boxApi()) this.state.settings.cloud.machineKind = 'local';
    for (const r of this.state.repos) if (r.localPath) this.backend.setLocalPath(r.fullName, r.localPath);
    const interrupted: PersistedAgent[] = [];
    for (const a of this.state.agents) {
      const tail = a.logTail ?? [];
      for (const l of tail) this.logSeq = Math.max(this.logSeq, l.id + 1);
      this.agentRt.set(a.id, { log: tail, session: null, currentTool: null, browserUrl: null, screenshot: await loadScreen(a.id), shots: [], terminal: await this.loadTerminal(a.id) });
    }
    // CLIs the terminal keeper kept running through the restart go back into their terminals, and busy ones carry on.
    // (The CEO's session is resumed instead: its office tools live in this process.)
    const terminalOf = (id: string) => {
      const a = this.state.agents.find((x) => x.id === id);
      return a && a.role !== 'ceo' ? this.terminalFor(a) : null;
    };
    const back: ReconnectedCli[] = await this.backend.reconnectClis(terminalOf).catch((err) => {
      console.warn('could not reconnect to the terminal keeper', err);
      return [];
    });
    // Cloud agents' CLIs kept working in their Boxes while the office was closed: picked up the same way (docs/cloud.md).
    const boxApi = this.cloud.boxApi();
    const boxKept = this.state.agents.filter((a) => a.host === 'box' && a.boxCli);
    if (!boxApi) for (const a of boxKept) a.boxCli = null;
    else {
      const kept = boxKept.map((a) => ({
        agentId: a.id,
        rec: a.boxCli!,
        api: boxApi,
        record: (rec: BoxCliRecord | null) => this.boxCliRecord(a.id, rec),
        connection: (up: boolean) => this.boxMachines.connection(a.machine ?? machineName(a.id), up),
      }));
      back.push(
        ...(await this.backend.cloud.reconnect(kept, terminalOf).catch((err) => {
          console.warn("could not pick up cloud agents' CLIs", err);
          return [];
        })),
      );
      if (!this.recovering) await this.sweepOwnBoxes(); // a recovery looks into every Box before it hands out work (endRecovery), and doesn't wait long
    }
    // Which conversation each CLI is in: one that waits at its prompt may not have told, and then takes no typed text.
    for (const { agentId, cli, resumeId } of back) {
      const agent = this.state.agents.find(({ id }) => id === agentId);
      const rt = this.agentRt.get(agentId);
      if (agent && rt) rt.ran = { cli, saved: !!resumeId && resumeId === agent.sessionId };
    }
    for (const r of this.state.repos) this.repoRt.set(r.id, { issues: [], pulls: [], lastSync: null, syncing: false, cloneStatus: 'pending', lastMergedAt: null, folderSync: null, merging: false, closedIssues: new Map(), closedPulls: new Map(), openAt: new Map() });
    if (this.recovering) this.dropOldPlans();
    const keptOf = (agent: PersistedAgent) => back.find(({ agentId }) => agentId === agent.id);
    const restart = await this.reconcileRestart((agent) => followKeptCli(agent, keptOf(agent), this.recovering));
    interrupted.push(...restart.interrupted);
    for (const c of back) if (c.busy && !restart.carryOn.some((a) => a.id === c.agentId)) this.agentRt.get(c.agentId)?.terminal?.releaseIdle?.();
    for (const agent of restart.carryOn) {
      const kept = keptOf(agent);
      if (kept) this.reattachSession(agent, kept);
    }
    this.backend.hooksReady();
    // Cloud agents who waited for a sign-in: still signed out (a new sign-in starts in their terminal), or signed in now.
    for (const a of this.state.agents) if (a.host === 'box' && a.needsSignIn) void this.checkSignIn(a);

    try {
      this.user = await this.backend.user();
    } catch (err) {
      this.ghError = `GitHub CLI is not ready: ${(err as Error).message}. Run "gh auth login".`;
      console.warn(this.ghError);
    }

    if (this.backend.demo && this.state.repos.length === 0) {
      // The demo opens on a busy office; the tutorial still runs so it can be tried.
      Object.assign(this.state.settings, { setupDone: true, managerName: 'Demo Manager', companyName: 'Demo Co.' });
      for (const r of await this.backend.listMyRepos()) {
        const repo = await this.connectRepo(r.nameWithOwner);
        const size = Math.min(this.backend.demoTeam?.(repo.floor) ?? 4, FLOOR_SEATS);
        if (size > this.state.settings.maxAgents) this.state.settings.maxAgents = size; // the big-company demo fills its floors
        for (let i = 1; i < size; i++) this.hireAgent(repo.id, {}); // connecting hired the first
        this.updateRepo(repo.id, { autoAssign: true });
      }
      // Mission control opens on a week that already happened.
      this.state.ops = this.backend.seedOps?.(this.state.repos.map((r) => r.id), Date.now()) ?? this.state.ops;
    }
    for (const r of this.state.repos) this.ensureAgent(r);
    this.ensureCeo(interrupted);
    // Agents from before the ledger start their careers now.
    for (const a of this.state.agents) if (a.role !== 'ceo') applyLedger(this.state.progress, { kind: 'hired', agentId: a.id, at: Date.now() });

    for (const r of this.state.repos) void this.cloneRepo(r.id);
    await Promise.all(this.state.repos.map((r) => this.syncRepo(r.id)));
    // Anything still alive in a desk (or a preview) is left over from before the restart, except around the CLIs that
    // kept running through it: their dev servers and commands are theirs.
    await Promise.all([
      ...this.state.agents.map((a) => {
        const repo = this.state.repos.find((r) => r.id === a.repoId);
        if (!repo || back.some((c) => c.agentId === a.id)) return undefined;
        return this.releaseDesk(a, repo).catch(() => undefined);
      }),
      this.previews.clearOrphans(this.state.repos),
    ]);
    for (const r of this.state.repos) void this.previews.refreshDefault(r);
    if (!this.stateLost) void pruneQaShots(QA_SHOTS_DIR, new Set(this.state.qa.map((q) => `${q.repoId}#${q.prNumber}`)));
    this.finishRestart(restart);
    // A PR the restart left in "testing" with nobody on it: test it again (the result, if any, was lost).
    for (const rec of orphanedQa(this.state.qa, this.state.agents, BUSY)) this.setQa(rec, { status: 'queued', qaAgentId: null });
    if (this.recovering) await this.endRecovery();
    if (this.state.prLimits < PR_LIMITS_VERSION) this.catchUpPrs();
    this.officeHead = await this.backend.office.head();
    const updated = await this.backend.office.takeLastUpdate().catch(() => null);
    if (updated) await this.reportUpdate(updated);
    setInterval(() => this.state.repos.forEach((r, i) => setTimeout(() => void this.syncRepo(r.id), i * 1500)), SYNC_INTERVAL_MS);
    setInterval(() => this.schedule(), SCHEDULER_INTERVAL_MS);
    setInterval(() => this.previews.sweepPrs(), 15_000);
    setInterval(() => void this.saveTerminals(), TERMINAL_SAVE_MS);
    // Every minute in the demo, so a short idle time shows its phone message soon.
    setInterval(() => {
      void this.trimIdleDesks();
      void this.voice.prune();
      void this.journal.prune().catch((err) => console.warn('could not prune the journal', err));
    }, this.backend.demo ? 60_000 : TRIM_SWEEP_MS);
    setInterval(() => {
      this.state.repos.forEach((r, i) => setTimeout(() => void this.sweepFloor(r.id), i * 1500));
      void this.sweepMachines();
    }, DESK_SWEEP_INTERVAL_MS);
    void this.sweepMachines();
    setInterval(() => this.greet(), 60_000);
    setTimeout(() => this.greet(), 5000);
    setInterval(() => this.emitOps(), OPS_TICK_MS); // the clock moves the numbers too: the last hour, today, errors turning into alarms
    setInterval(() => this.notifyStuck(), 60_000);
    setInterval(() => this.watchdogTick(), WATCHDOG_MS);
    void this.lookForClis();
    await this.journal.start();
    // A fresh demo office has yesterday to replay too.
    if (this.backend.demo) void this.journal.hasPastDays().then((has) => (has ? undefined : this.journalSample())).catch((err) => console.warn('could not write the sample day', err));
    this.save();
    // Tabs connect after this, so each one's snapshot has at least these: later changes go out as patches on them.
    this.outbox.seed(
      this.state.agents.map((a) => {
        const { log: _log, ...view } = this.agentView(a, false);
        return view;
      }),
      this.state.repos.map((r) => this.repoView(r)),
    );
    setTimeout(() => this.schedule(), 1000);
    // The start is through, so this state works. After a recovery it is the one without the old work.
    if (load.from !== 'new') await keepStateCopy(STATE_FILE, load.from === 'state' ? load.text : JSON.stringify(this.state, null, 2));
  }

  /**
   * The state file was damaged or gone, and the office starts from its copy. The copy says who was at work and what the
   * CEO was doing when it was made: taking that up would do old work again. So until the old work is dropped and saved
   * (endRecovery) nothing else is saved or handed out, and an office that stops before that starts from the copy again.
   */
  private startRecovery({ copyAt, damaged }: Extract<StateLoad, { from: 'copy' }>) {
    this.stateLost = true;
    this.recovering = true;
    const copy = stateCopyFile(STATE_FILE);
    const madeAt = new Date(copyAt).toLocaleString();
    const what = damaged ? `damaged (${damaged.problem})` : 'gone';
    const kept = damaged
      ? `The damaged file is kept as ${damaged.aside}.`
      : `If you removed it to start a new, empty office, stop this one and move both ${STATE_FILE} and ${copy} away.`;
    console.warn(`the saved state ${STATE_FILE} is ${what}: starting from ${copy}, made ${madeAt}. ${kept}`);
    this.postMessage(
      'office',
      [
        `⚠️ The office's saved state was ${what}, so it started from its copy ${path.basename(copy)}, made ${madeAt}.`,
        'People, floors, settings and results from after that are missing.',
        'Nothing merges by itself on these floors until you turn auto-merge on again: check held paths and auto-assign first. A floor you have to connect again starts with auto-merge on and no held paths.',
        "Open work starts over from the queue, and QA tests the open pull requests again. The CEO's chats, plans, reviews and team proposals from the copy are dropped: ask again for what you still need.",
        kept,
      ].join(' '),
    );
  }

  /** An ordinary start: a CLI started just before a crash, that no record names, would work the same desk as the one the office starts. */
  private async sweepOwnBoxes() {
    const swept = new Set<string>();
    const sweep = async (agent: PersistedAgent, machine: string) => {
      if (await this.boxMachines.sweepStrays(machine, () => this.ownClis(agent)).catch(() => false)) swept.add(machine);
    };
    const inCloud = this.state.agents.filter((agent) => agent.host === 'box' && agent.machine);
    await Promise.all(inCloud.map((agent) => sweep(agent, agent.machine!)));
    const look = ++this.strayLook;
    setTimeout(() => void this.stopStrayBoxes(look, swept), STRAY_BOXES_RETRY_MS);
  }

  /** Recovery, before the floors sync: what the CEO was at goes, merging waits for the manager, and QA looks at the pull requests again. */
  private dropOldPlans() {
    // An old chat or plan could file its issues twice. An onboarding files none, and only a triage tells the manager of a stuck PR.
    const stays = (job: CeoJob) => job.kind === 'onboard' || job.kind === 'triage';
    const { agents, ceo, qa, repos, requests } = this.state;
    if (ceo.job && !stays(ceo.job)) ceo.job = null;
    ceo.queue = ceo.queue.filter(stays);
    for (const agent of agents) if (agent.role === 'ceo') Object.assign(agent, { sessionId: null, sessionCli: null }); // the next chat would go on with the old plan
    for (const agent of agents) delete agent.savedOn;
    for (const request of requests) if (request.status === 'pending') this.decide(request, { status: 'rejected', note: 'Dropped: the office started from an older copy of its state.', decidedBy: 'auto' });
    // Auto-merge may have been turned off since, or a held path added.
    for (const repo of repos) repo.autoMerge = false;
    // What became of a pull request since (new commits, a later round, requested changes) is lost with the file, so an old
    // verdict sends nobody out. What the manager decided still stands: changes they asked for, a QA they stopped.
    const decided = ['passed', 'failed', 'fixing', 'needs-human'];
    for (const rec of qa) {
      Object.assign(rec, { devSessionId: null, devSessionCli: null }); // the next fix is told everything, in a conversation of its own
      const theirs = rec.fixReason === 'manager' || (rec.status === 'needs-human' && rec.summary === QA_STOPPED);
      if (theirs || !decided.includes(rec.status)) continue;
      this.setQa(rec, { ...retestPatch(rec), sessionFailures: 0, ...(rec.preQa && { fixReason: rec.preQa.fixReason, preQa: null }) }); // QA gets the test it was queued for
    }
  }

  /** Recovery, once nobody has old work any more: the first save replaces the damaged file, and only then work goes out. */
  private async endRecovery() {
    // Upstash may answer late or never, and the office opens only after this.
    const inTime = await Promise.race([this.stopStrayBoxes().then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), STRAY_BOXES_MS))]);
    if (!inTime) console.warn('Upstash has not answered yet: cloud machines this office does not know may still be at work');
    try {
      await this.writeState(true);
    } catch (error) {
      throw new StateFileError(
        `The office stopped before it handed out any work: it started from the copy of its saved state, and its first save failed (${oneLine(error)}).\n  ${STATE_FILE}\nNothing was saved there. Start the office again once it can write to that folder.`,
      );
    }
    this.recovering = false;
  }

  /**
   * A CLI at work in a cloud machine that the copy doesn't know is on an issue somebody else gets now: it is stopped, and a
   * Box nobody has stays, paused. Tried every minute until each was looked into (`done`), while work is handed out: the
   * office doesn't stand still for Upstash. An agent at work by then may have a CLI starting that no record names yet:
   * that Box is left alone and looked into later, another one of theirs isn't. A sign-in that is open is such a session
   * too, so their machine is looked into after it. An ordinary start goes on with this for the machines it couldn't look
   * into, as the office may have been stopped before a recovery was through with them, and so does another key. Each new
   * look (`look`) starts over with every machine, so an earlier one has nothing left to do.
   */
  private async stopStrayBoxes(look = ++this.strayLook, done = new Set<string>(), told = new Set<string>()) {
    if (look !== this.strayLook) return;
    const failed = (what: string, error: unknown) => {
      if (!told.has(what)) console.warn(`could not ${what}, trying again every minute: ${oneLine(error)}`);
      told.add(what);
    };
    const machines = await this.boxMachines.list().catch((error) => failed('look for cloud machines at work', error));
    if (look !== this.strayLook) return;
    const left = [...new Set(machines ?? [])].filter((machine) => !done.has(machine)); // two Boxes with its label name it twice
    await Promise.all(
      left.map(async (machine) => {
        const owner = this.ownerOf(machine, 'box');
        const signIn = owner && this.signIns.get(owner.id);
        if (signIn?.run || signIn?.starting) return;
        try {
          if (!owner) await this.boxMachines.putAway(machine);
          else if (!(await this.boxMachines.sweepStrays(machine, () => this.ownClis(owner)))) return;
          done.add(machine);
        } catch (error) {
          failed(`stop what runs in cloud machine ${machine}`, error);
        }
      }),
    );
    const answered = machines && (machines.length || this.cloud.boxApi()); // without the key it's empty, and the manager may still add it
    if (!answered || left.some((machine) => !done.has(machine))) setTimeout(() => void this.stopStrayBoxes(look, done, told), STRAY_BOXES_RETRY_MS);
  }

  /**
   * Startup reconciliation (reconcile.ts), before anything is reattached or scheduled: GitHub is asked about every task
   * and each desk is looked for. Finished work is cleared now (as its closure would); CLIs the keeper kept are followed
   * again only on open work at a desk that's still there; everyone else who was busy is stopped, to resume or start
   * over once the floors have synced (finishRestart). alive: the agent's CLI kept working on this task.
   */
  private async reconcileRestart(alive: (a: PersistedAgent) => boolean): Promise<Restart> {
    const plan = new Map<PersistedAgent, ReconcileStep>();
    await Promise.all(
      this.state.agents.map(async (a) => {
        const repo = this.state.repos.find((r) => r.id === a.repoId);
        const rt = repo && this.repoRt.get(repo.id);
        if (!repo || !rt || a.role === 'ceo' || !a.task) return;
        const [issue, pr] = await Promise.all([
          a.task === 'issue' && a.issueNumber ? this.backend.issueState(repo.fullName, a.issueNumber).catch(() => null) : null,
          a.prNumber ? this.backend.prDetails(repo.fullName, a.prNumber).catch(() => null) : null,
        ]);
        // What GitHub said is learned like a sync's asks, so cleanUpClosed clears the desks, QA records and holds.
        if (issue === 'CLOSED' && a.issueNumber) rt.closedIssues.set(a.issueNumber, Date.now());
        if (pr && pr.state !== 'OPEN' && !rt.closedPulls.has(pr.number)) {
          rt.closedPulls.set(pr.number, { number: pr.number, state: pr.state, headRefName: pr.headRefName, closesIssues: pr.closesIssues, isCrossRepository: pr.isCrossRepository, at: Date.now() });
          this.holdIssues(repo, rt.closedPulls.get(pr.number)!);
        }
        plan.set(
          a,
          reconcileStep({
            role: a.role,
            status: a.status,
            task: a.task,
            work: workState(issue, pr?.state ?? null),
            // A cloud agent's desk is in their Box: taken to be there (Upstash may be unreachable, and looking wakes it).
            // One being set up again for the manager's message is set up once more with it.
            deskExists: a.host === 'box' || (a.status === 'preparing' && !!a.unsaved) || this.backend.deskExists(this.deskOf(a, repo)),
            cliAlive: alive(a),
            resumable: resumesAfterRestart(a, neverStarted(a), this.backend.demo),
            recovered: this.recovering,
          }),
        );
      }),
    );
    const out: Restart = { carryOn: [], interrupted: [], preparing: new Set(), requeue: new Set(), counts: { cleared: 0, reattached: 0, resumed: 0, requeued: 0 } };
    for (const a of this.state.agents) {
      const step = plan.get(a);
      if (givesUp(step, this.recovering)) out.requeue.add(a);
      if (!BUSY.includes(a.status)) continue;
      if (step === 'reattach' || (step === undefined && alive(a))) {
        out.carryOn.push(a);
        continue;
      }
      if (neverStarted(a)) out.preparing.add(a);
      this.cutOff(a, 'The swarm server restarted while this agent was working.');
      out.interrupted.push(a);
    }
    // The first sync may find their pull request, whose fixes would go on with the old conversation.
    if (this.recovering) for (const agent of out.requeue) Object.assign(agent, { sessionId: null, sessionCli: null });
    for (const r of this.state.repos) this.cleanUpClosed(r);
    for (const [a, step] of plan) if (step === 'clear' && !a.task) out.counts.cleared++;
    out.counts.reattached = out.carryOn.filter((a) => a.role !== 'ceo').length;
    return out;
  }

  /** An agent the office's restart or update found at work: recover() decides how it goes on. */
  private cutOff(a: PersistedAgent, lastError: string) {
    const rt = this.agentRt.get(a.id);
    if (rt && a.status === 'preparing' && a.host !== 'box') rt.halfDesk = true;
    Object.assign(a, { status: 'stopped', lastError });
  }

  /** After the startup sync: the restart's interrupted work resumes or goes back in line, and the phone hears what happened. */
  private finishRestart(r: Restart) {
    this.recover([...r.interrupted, ...[...r.requeue].filter((a) => !r.interrupted.includes(a))], r.preparing, r.requeue, r.counts);
    const text = restartMessage(r.counts);
    if (text) this.postMessage('office', text);
  }

  /**
   * Agents cut off by a server restart pick their session back up, told what they were doing. QA, demo agents, tasks
   * still being prepared and work whose desk is gone (requeue) start over from the queue, without a strike.
   */
  private recover(agents: PersistedAgent[], preparing: Set<PersistedAgent>, requeue = new Set<PersistedAgent>(), counts: RestartCounts = { cleared: 0, reattached: 0, resumed: 0, requeued: 0 }) {
    for (const a of agents) {
      if (!a.task) continue; // its issue or PR closed while the office was down: the startup sync cleared the desk
      const fix = a.task === 'fix' ? this.state.qa.find((q) => q.devAgentId === a.id && q.status === 'fixing') : undefined;
      if (requeue.has(a) || !resumesAfterRestart(a, preparing.has(a), this.backend.demo)) {
        this.appendLog(a, [{ kind: 'system', text: '↺ The office server restarted. Starting over from the queue.' }]);
        const rec = a.task === 'qa' ? this.state.qa.find((q) => q.qaAgentId === a.id && q.status === 'testing') : undefined;
        if (rec) this.setQa(rec, { status: 'queued' });
        if (fix) this.setQa(fix, { status: 'failed' });
        this.clearTask(a);
        counts.requeued++;
        continue;
      }
      if (this.slotsFull()) continue; // stays 'stopped'; the manager can resume it later
      counts.resumed++;
      // What the manager wrote, if no conversation that can be resumed has it yet.
      void (a.unsaved ? this.sendAgain(a, a.unsaved) : this.message(a.id, resumeNote(a, fix), 'office')).catch((err) => console.warn(`could not resume ${a.name}`, err));
    }
  }

  /** One-off, on the first start with bigger PR budgets: PRs the manager got under the old ones go back to work. */
  private catchUpPrs() {
    const back: string[] = [];
    for (const rec of this.state.qa) {
      const status = catchUp(rec);
      if (!status) continue;
      const repo = this.state.repos.find((r) => r.id === rec.repoId);
      this.setQa(rec, { status, mergeNote: null, pendingSince: null, mergeRetryAt: null, alerted: false });
      back.push(`#${rec.prNumber}${repo ? ` on ${repo.fullName}` : ''}`);
    }
    this.state.prLimits = PR_LIMITS_VERSION;
    if (back.length) this.postMessage('office', `↩️ Developers now get more tries at their PRs, so ${back.join(', ')} went back to them instead of waiting for you.`);
  }

  // ---------- views ----------

  private repoView(r: PersistedRepo): RepoView {
    const rt = this.repoRt.get(r.id)!;
    return {
      id: r.id,
      fullName: r.fullName,
      description: r.description,
      url: r.url,
      defaultBranch: r.defaultBranch,
      floor: r.floor,
      color: r.color,
      autoAssign: r.autoAssign,
      autoMerge: r.autoMerge,
      holdPaths: r.holdPaths,
      holdPathsAt: r.holdPathsAt ?? 0,
      connection: r.connection,
      folderSync: rt.folderSync,
      browserTesting: r.browserTesting,
      links: r.links,
      mission: r.mission,
      summary: r.summary,
      qaBrief: r.qaBrief,
      localPath: r.localPath,
      checkoutPath: this.backend.mainDir(r.fullName),
      cloneStatus: rt.cloneStatus,
      cloneError: rt.cloneError,
      issues: rt.issues,
      pulls: rt.pulls,
      held: this.state.held.filter((h) => h.repoId === r.id).map((h) => ({ issue: h.issue, pr: h.pr })),
      lastSync: rt.lastSync,
      syncError: rt.syncError,
      previewConfig: r.preview,
      preview: this.previews.view(r),
    };
  }

  private agentView(a: PersistedAgent, withLog: boolean): AgentView {
    const rt = this.agentRt.get(a.id)!;
    return {
      id: a.id,
      name: a.name,
      repoId: a.repoId,
      role: a.role,
      look: a.look,
      task: a.task,
      desk: a.desk,
      color: a.color,
      hair: a.hair,
      skin: a.skin,
      style: a.style,
      model: a.model,
      effort: a.effort,
      cli: a.cli,
      host: a.host === 'box' ? 'box' : 'local',
      ...(a.host === 'box' ? { cloud: this.boxMachines.stateOf(a.machine ?? machineName(a.id)), needsSignIn: !!a.needsSignIn, signInCli: this.heldCli(a) } : {}),
      terminal: !!rt.terminal,
      status: a.status,
      issueNumber: a.issueNumber,
      issueTitle: a.issueTitle,
      branch: a.branch,
      prNumber: a.prNumber,
      prUrl: a.prUrl,
      currentTool: rt.currentTool,
      startedAt: a.startedAt,
      endedAt: a.endedAt,
      costUsd: a.costUsd,
      turns: a.turns,
      browserUrl: rt.browserUrl,
      hasScreenshot: !!rt.screenshot,
      screenshotAt: rt.screenshot?.at ?? null,
      lastError: a.lastError,
      career: a.role === 'ceo' ? null : (this.state.progress.careers[a.id] ?? null),
      log: withLog ? rt.log : [],
      activity: this.activityOf(a),
    };
  }

  /** What the sign over their head says (shared/activity.ts): from their status and latest action, never raw input. */
  private activityOf(a: PersistedAgent): AgentActivity | null {
    const chat = a.role === 'ceo' && this.state.ceo.job?.kind === 'chat';
    const { status, task, issueNumber, prNumber, startedAt } = a;
    const currentTool = this.agentRt.get(a.id)?.currentTool ?? null;
    return agentActivity({ status, task, currentTool, issueNumber, prNumber, startedAt }, this.seenActivity.get(a.id) ?? null, chat);
  }

  private qaView(q: QaRecord): QaView {
    return {
      repoId: q.repoId,
      prNumber: q.prNumber,
      status: q.status,
      ...(q.fixReason === 'manager' ? { managerRequested: true } : {}),
      round: q.round,
      devAgentId: q.devAgentId,
      qaAgentId: q.qaAgentId,
      summary: q.summary,
      checks: q.checks,
      commentUrl: q.commentUrl,
      mergeNote: q.mergeNote,
      heldFor: q.heldFor ?? null,
      ceoLooking: q.status === 'needs-human' && !q.escalated && this.triageJob(q) != null,
      updatedAt: q.updatedAt,
      shots: q.shots ?? [],
    };
  }

  snapshot(): WorldSnapshot {
    return {
      user: this.user,
      ghReady: !this.ghError,
      ghError: this.ghError,
      demo: this.backend.demo,
      machinesRoot: MACHINES_DIR,
      settings: this.state.settings,
      repos: this.state.repos.map((r) => this.repoView(r)),
      // no terminal lines: each tab asks for the ones it shows (shared/watch.ts)
      agents: this.state.agents.map((a) => this.agentView(a, false)),
      qa: this.state.qa.map((q) => this.qaView(q)),
      prPreviews: this.previews.prViews(),
      requests: this.state.requests,
      ceo: this.ceoInfo(),
      messages: this.state.messages.slice(-100),
      phoneReadAt: this.state.phoneReadAt,
      usage: this.usageNow(),
      ops: this.opsNow(),
      doctor: this.doctorView(),
      clis: this.clis,
      ...this.voice.keyView(),
      voiceCache: this.voice.cacheInfo(),
      weather: this.weather.current(),
      ticker: this.ticker.recent(),
      notifyChannels: this.notifier.channelsView(),
      cloud: this.cloud.view(),
      version: VERSION,
      officeCommit: this.officeHead?.slice(0, 7) ?? null,
      officeUpdate: this.officeHead ? this.officeUpdateView() : undefined,
      progress: this.progressView(),
      pong: this.state.pong,
    };
  }

  /** The short commit the office runs, or null when it isn't a git checkout. */
  officeCommit(): string | null {
    return this.officeHead?.slice(0, 7) ?? null;
  }

  /** The agent's latest screenshot: null when it has none right now, undefined for an unknown agent. */
  screenshot(agentId: string) {
    const rt = this.agentRt.get(agentId);
    return rt ? rt.screenshot : undefined;
  }

  // ---------- clients ----------

  addClient(ws: WebSocket) {
    this.outbox.add(ws);
    ws.on('close', () => this.outbox.remove(ws));
    ws.on('message', (raw) => {
      // A tab back from the time-lapse asks for the live office again, and the terminal lines it shows with it;
      // otherwise it's saying what it shows (shared/watch.ts).
      if (isResync(raw)) {
        this.send(ws, { type: 'snapshot', data: this.snapshot() });
        this.outbox.resync(ws);
      } else this.outbox.receive(ws, String(raw));
    });
    this.send(ws, { type: 'snapshot', data: this.snapshot() });
  }

  /** The floor an agent's desk is on, for routing their terminal lines: 0 for the CEO in the lobby, null for none. */
  private floorOf(a: PersistedAgent): number | null {
    if (a.role === 'ceo') return 0;
    return this.state.repos.find((r) => r.id === a.repoId)?.floor ?? null;
  }

  private send(ws: WebSocket, ev: ServerEvent) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(ev));
  }

  private broadcast(ev: ServerEvent) {
    this.outbox.broadcast(ev);
    this.observe(ev);
  }

  /** What follows from an event besides the tabs hearing it: ticker lines and mission control's numbers. */
  private observe(ev: ServerEvent) {
    for (const item of this.ticker.observe(ev)) this.broadcast({ type: 'ticker', item });
    if (OPS_EVENTS.has(ev.type)) this.opsSoon();
    this.journal.record(ev);
  }

  /** Values the journal must never write: the ElevenLabs key and secret-looking environment variables. */
  private secrets(): string[] {
    const key = this.voice.secret();
    return [...this.envSecrets, ...(key ? [key] : []), ...this.cloud.secretValues()];
  }

  /** POST /api/journal/sample (demo only): writes a made-up working day as yesterday's journal, to replay. */
  async journalSample(): Promise<{ day: string }> {
    if (!this.backend.demo) throw new HttpError(400, 'Sample days are only for the demo office');
    const today = new Date();
    const midnight = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).getTime();
    const day = await this.journal.writeDay(sampleDay(journalFrame(this.snapshot(), this.secrets()), midnight, seeded(Number(dayKey(midnight).replace(/-/g, '')))));
    return { day };
  }

  private toast(level: 'info' | 'success' | 'error', text: string) {
    this.broadcast({ type: 'toast', level, text });
  }

  private emitRepo(r: PersistedRepo) {
    const repo = this.repoView(r);
    this.observe({ type: 'repo', repo });
    // to the tabs with the next batch: a big company syncs and merges many times a minute
    this.outbox.repo(repo);
  }

  private emitAgent(a: PersistedAgent) {
    // A session can finish after its agent was let go (their floor disconnected mid-task); they're gone, so say nothing.
    if (!this.agentRt.has(a.id)) return;
    const { log: _log, ...rest } = this.agentView(a, false);
    this.shownActivity.set(a.id, rest.activity ?? null);
    this.observe({ type: 'agent', agent: rest });
    // to the tabs with the next batch: a busy agent changes tools many times a minute
    this.outbox.agent(rest);
  }

  private setQa(rec: QaRecord, patch: Partial<QaRecord>) {
    const told = rec.status === 'needs-human' && rec.escalated;
    Object.assign(rec, { updatedAt: Date.now() }, patch);
    if (rec.status !== 'passed') rec.heldFor = null; // a new pass weighs the hold again
    if (!this.state.qa.includes(rec)) return; // it left QA (its PR closed) while a session on it was still wrapping up
    if (rec.status !== 'needs-human') rec.escalated = false;
    else this.ledger({ kind: 'needs-human', repoId: rec.repoId, pr: rec.prNumber });
    this.broadcast({ type: 'qa', qa: this.qaView(rec) });
    this.save();
    // Every way a PR reaches the manager (escalated by the CEO, or straight to them) passes here.
    if (!told && rec.status === 'needs-human' && rec.escalated) this.notifyNeedsHuman(rec);
  }

  private appendLog(a: PersistedAgent, entries: LogEntry[]) {
    const rt = this.agentRt.get(a.id);
    if (!rt) return;
    const t = Date.now();
    const lines: LogLine[] = [];
    for (const e of entries) {
      const line: LogLine = { id: this.logSeq++, t, kind: e.kind, text: e.text, tool: e.tool };
      rt.log.push(line);
      lines.push(line);
      const act = lineActivity(line);
      if (act) this.seenActivity.set(a.id, { ...act, at: t });
    }
    if (rt.log.length > LOG_BUFFER) rt.log.splice(0, rt.log.length - LOG_BUFFER);
    this.outbox.log(a.id, lines);
    this.save();
  }

  /** Before new lines go out: a new action changes the sign over their head (tool changes already sent most of them). */
  private updateSigns(agentIds: string[]) {
    for (const id of agentIds) {
      const a = this.state.agents.find((x) => x.id === id);
      if (a && !sameActivity(this.activityOf(a), this.shownActivity.get(id))) this.emitAgent(a);
    }
  }

  // ---------- persistence ----------

  private save() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => void this.writeState().catch((err) => console.warn('could not save the state', err)), 1500);
  }

  /**
   * Write the state file now, e.g. before the office stops or answers a hold-paths save. Waits for a write in progress.
   * During a recovery only its own first save (recovery) writes: the damaged file stays until then.
   */
  writeState(recovery = false): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.recovering && !recovery) return Promise.resolve();
    const next = this.writing.then(() => this.writeStateFile());
    this.writing = next.catch(() => undefined);
    return next;
  }

  private async writeStateFile() {
    for (const a of this.state.agents) a.logTail = (this.agentRt.get(a.id)?.log ?? []).slice(-200);
    await writeAtomic(STATE_FILE, JSON.stringify(this.state, null, 2), true);
  }

  // ---------- lookups ----------

  private repo(id: string) {
    const r = this.state.repos.find((x) => x.id === id);
    if (!r) throw new HttpError(404, `Repo ${id} is not connected`);
    return r;
  }

  private agent(id: string) {
    const a = this.state.agents.find((x) => x.id === id);
    if (!a) throw new HttpError(404, `No agent ${id}`);
    return a;
  }

  private running() {
    return this.state.agents.filter((a) => BUSY.includes(a.status)).length;
  }

  /** Cloud agents working on a task in their Box, which an office restart doesn't stop. */
  private inBoxes() {
    return this.state.agents.filter((a) => a.host === 'box' && a.status === 'working' && !!a.boxCli);
  }

  /** True when the manager has set a session limit and every slot is taken. */
  private slotsFull() {
    const limit = this.state.settings.sessionLimit;
    return limit > 0 && this.running() >= limit;
  }

  private agentSlug(a: PersistedAgent) {
    return `${slugify(a.name)}-${a.id.slice(0, 4)}`;
  }

  /** The machines an agent's machine is one of: folders on this computer, or Upstash Boxes (docs/cloud.md). */
  private machinesFor(a: Pick<PersistedAgent, 'host'>): MachineProvider {
    return a.host === 'box' ? this.boxMachines : this.backend.machines;
  }

  /** Where an agent works: their machine's worktree, or (from before machines, until their next task) their floor desk. */
  private deskOf(a: PersistedAgent, repo: PersistedRepo) {
    return a.machine ? this.machinesFor(a).deskDir(a.machine, repo.fullName) : this.backend.deskDir(repo.fullName, this.agentSlug(a));
  }

  /** Stop what an agent left running at their desk: on their port, or started there. */
  private releaseDesk(a: PersistedAgent, repo: PersistedRepo) {
    return a.machine ? this.machinesFor(a).release(a.machine, repo.fullName, this.port(a)) : this.backend.releaseDesk(repo.fullName, this.agentSlug(a), this.port(a));
  }

  /**
   * An agent's machine; one from before machines moves to theirs now, at the start of a task. Their sessions were kept
   * by the old desk folder (Claude Code stores them by folder), so none is resumed from the machine: fixes start fresh.
   */
  private machineOf(a: PersistedAgent) {
    if (a.machine) return a.machine;
    a.machine = machineName(a.id);
    a.sessionId = null;
    a.sessionCli = null;
    for (const q of this.state.qa) if (q.devAgentId === a.id) q.devSessionId = null;
    this.appendLog(a, [{ kind: 'system', text: '🖥️ Moving to a machine of their own: their own clone of the repository, worktree and temp folder.' }]);
    this.save(); // a restart from here on must know the machine is theirs, or its sweep takes it
    return a.machine;
  }

  /** The environment of an agent's sessions on their machine; nothing extra for one not on a machine yet. */
  private machineEnv(a: PersistedAgent): Record<string, string> | undefined {
    try {
      return a.machine ? this.machinesFor(a).env(a.machine) : undefined;
    } catch (err) {
      console.warn(`could not set up ${a.name}'s machine environment: ${oneLine(err)}`);
      return undefined;
    }
  }

  /** Whose machine it is on that host now. */
  private ownerOf(machine: string, host: MachineHost) {
    return this.state.agents.find((agent) => agent.role !== 'ceo' && (agent.host ?? 'local') === host && (agent.machine ?? machineName(agent.id)) === machine);
  }

  /**
   * Remove a machine, saying where its unpushed work went, or once that it stays; that one, and one still in use, is tried again by sweepMachines.
   * boxId: only this Box of it.
   */
  private async removeMachine(machine: string, name: string | null, host: MachineHost = 'local', boxId?: string) {
    const keep = () => !!this.ownerOf(machine, host);
    const r = await this.machinesFor({ host }).remove(machine, { keep, boxId }).catch((): Awaited<ReturnType<MachineProvider['remove']>> => ({ removed: false, patches: [] }));
    if (r.patches.length) this.postMessage('office', `🧳 ${name ?? 'A former agent'} left work that was on no GitHub branch: saved in ${path.dirname(r.patches[0])}.`);
    if (r.removed && r.leftOut?.length) this.postMessage('office', `⚠️ Some work ${name ?? 'a former agent'} left in their cloud machine is not saved, and went with it: ${firstOf(r.leftOut)}.`);
    if (r.removed) this.machinesKept.delete(machine);
    if (r.problem && !this.machinesKept.has(machine)) {
      this.machinesKept.add(machine);
      this.postMessage('office', `⚠️ The cloud machine ${name ?? 'a former agent'} left stays: its work could not be saved (${oneLine(r.problem)}). The office tries again ${this.stateLost ? 'at its next start' : 'every now and then'}. If you don't need that work, delete the Box ${boxName(this.state.officeId, machine)} in your Upstash console.`);
    }
    if (host === 'box' && r.removed) void this.cloud.count().catch(() => undefined);
    if (host === 'box' && this.stateLost) void this.stopStrayBoxes(); // sweepMachines doesn't try again in this run
    return r.removed;
  }

  /** Machines whose agents are gone (on this computer, or Boxes of this office): removed while still in use, or left by an office that stopped half-way. */
  private async sweepMachines() {
    if (this.stateLost) return; // people the lost state knows still have theirs if the manager brings it back
    for (const host of ['local', 'box'] as const) {
      for (const machine of await this.machinesFor({ host }).list().catch(() => [])) if (!this.ownerOf(machine, host)) await this.removeMachine(machine, null, host);
    }
  }

  private clearTask(a: PersistedAgent) {
    Object.assign(a, { status: 'idle', task: null, issueNumber: null, issueTitle: null, branch: null, prNumber: null, prUrl: null, lastError: null, unsaved: null });
    this.emitAgent(a);
  }

  // ---------- GitHub / repos ----------

  listGithubRepos(owner?: string) {
    return this.backend.listMyRepos(owner);
  }

  /**
   * Give a GitHub repo a floor. Its main checkout is one of your own folders: the one you picked, else the folder in
   * your projects folder that already has it as origin, else a fresh clone into your projects folder.
   */
  async connectRepo(fullName: string, opts: FloorOptions & { localPath?: string } = {}): Promise<RepoView> {
    const existing = this.state.repos.find((r) => r.id.toLowerCase() === fullName.toLowerCase());
    if (existing) throw new HttpError(409, `${fullName} is already floor ${existing.floor}`);
    const meta = await this.backend.repoMeta(fullName);
    const folder = opts.localPath ?? (await this.projectFolderFor(meta.nameWithOwner));
    const floor = this.state.repos.reduce((m, r) => Math.max(m, r.floor), 0) + 1;
    const repo: PersistedRepo = {
      id: meta.nameWithOwner,
      fullName: meta.nameWithOwner,
      description: meta.description,
      url: meta.url,
      defaultBranch: meta.defaultBranch,
      floor,
      color: FLOOR_COLORS[(floor - 1) % FLOOR_COLORS.length],
      autoAssign: !!opts.autoAssign,
      autoMerge: true,
      holdPaths: [],
      holdPathsAt: nextHoldPathsAt(),
      browserTesting: true,
      links: [],
      localPath: folder,
      mission: (opts.mission ?? '').trim().slice(0, 4000),
      summary: '',
      qaBrief: '',
      preview: { ...DEFAULT_PREVIEW, env: {} },
      addedAt: Date.now(),
      connection: crypto.randomUUID(), // not the clock: a floor connected again within the same millisecond, or after it stepped back, is another connection
    };
    this.backend.setLocalPath(repo.fullName, folder);
    this.state.repos.push(repo);
    this.repoRt.set(repo.id, { issues: [], pulls: [], lastSync: null, syncing: false, cloneStatus: 'pending', lastMergedAt: null, folderSync: null, merging: false, closedIssues: new Map(), closedPulls: new Map(), openAt: new Map() });
    this.save();
    this.emitRepo(repo);
    this.toast('success', `${repo.fullName} moved into floor ${floor}`);
    this.ensureAgent(repo);
    void this.cloneRepo(repo.id);
    void this.syncRepo(repo.id);
    // The CEO studies every new floor and sizes its team; a brief given here is the manager asking for a plan.
    this.enqueueCeo({ kind: 'onboard', repoId: repo.id, at: Date.now() });
    if (repo.mission) this.enqueueCeo({ kind: 'plan', repoId: repo.id, at: Date.now() });
    return this.repoView(repo);
  }

  /** Where a GitHub repo's checkout goes when you connect it without picking a folder. */
  private async projectFolderFor(fullName: string): Promise<string> {
    const root = this.state.settings.projectsDir;
    const folders = await this.backend.scanProjects(root).catch(() => []);
    const match = folders.find((f) => f.github?.toLowerCase() === fullName.toLowerCase());
    if (match) return match.path;
    const name = fullName.split('/')[1];
    const taken = folders.find((f) => f.name.toLowerCase() === name.toLowerCase());
    if (taken) throw new HttpError(409, `${taken.path} already exists and isn't a clone of ${fullName}. Connect that folder instead, or rename it first.`);
    return path.join(root, name); // cloned there when the floor opens
  }

  /** A brand-new project: a folder in your projects folder, pushed to a new GitHub repo. */
  async createRepo(name: string, opts: FloorOptions & { description?: string; visibility: 'private' | 'public'; owner?: string }) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new HttpError(400, 'Project names may only contain letters, numbers, ".", "-" and "_"');
    const created = await this.backend.createProject(this.state.settings.projectsDir, name, opts).catch((err: Error) => {
      throw new HttpError(400, err.message);
    });
    return this.connectRepo(created.fullName, { mission: opts.mission, autoAssign: opts.autoAssign, localPath: created.path });
  }

  /** The folders in your projects folder (or another folder you point at), and which are floors already. */
  async listProjectFolders(dir?: string): Promise<{ root: string; folders: ProjectFolderView[] }> {
    const root = dir?.trim() ? path.resolve(dir.trim()) : this.state.settings.projectsDir;
    const folders = await this.backend.scanProjects(root).catch((err: Error) => {
      throw new HttpError(400, err.message);
    });
    const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
    const floorOf = (f: { path: string; github: string | null }) =>
      this.state.repos.find((r) => (r.localPath && same(r.localPath, f.path)) || (f.github && r.id.toLowerCase() === f.github.toLowerCase()))?.floor ?? null;
    return { root, folders: folders.map((f) => ({ name: f.name, path: f.path, git: f.git, github: f.github, floor: floorOf(f) })) };
  }

  /** Give one of your folders a floor. It must already be on GitHub; otherwise publish it first. */
  async connectFolder(dir: string, opts: FloorOptions = {}) {
    const f = await this.backend.inspectFolder(dir).catch((err: Error) => {
      throw new HttpError(400, err.message);
    });
    if (!f.github) throw new HttpError(400, `${f.name} ${f.git ? "isn't on GitHub yet" : "isn't a git repository yet"}. Publish it to GitHub first.`);
    return this.connectRepo(f.github, { ...opts, localPath: f.path });
  }

  /** Put one of your folders on GitHub (only what's committed goes up), then give it a floor. */
  async publishFolder(dir: string, opts: FloorOptions & { name?: string; visibility: 'private' | 'public'; description?: string }) {
    const f = await this.backend.inspectFolder(dir).catch((err: Error) => {
      throw new HttpError(400, err.message);
    });
    const name = (opts.name?.trim() || f.name).replace(/[^A-Za-z0-9._-]+/g, '-');
    const fullName = await this.backend.publishFolder(f.path, { name, visibility: opts.visibility, description: opts.description }).catch((err: Error) => {
      throw new HttpError(400, err.message);
    });
    return this.connectRepo(fullName, { mission: opts.mission, autoAssign: opts.autoAssign, localPath: f.path });
  }

  disconnectRepo(id: string) {
    const repo = this.repo(id);
    this.state.ceo.queue = this.state.ceo.queue.filter((j) => j.repoId !== id);
    for (const r of this.state.requests.filter((x) => x.repoId === id && x.status === 'pending')) {
      this.decide(r, { status: 'rejected', note: 'The floor was disconnected.', decidedBy: null });
    }
    for (const a of this.state.agents.filter((x) => x.repoId === id)) this.fireAgent(a.id, true);
    void this.previews.remove({ ...repo });
    this.state.repos = this.state.repos.filter((r) => r.id !== id);
    for (const q of this.state.qa.filter((x) => x.repoId === id)) {
      this.broadcast({ type: 'qaRemoved', repoId: id, prNumber: q.prNumber });
      void removeQaShots(qaShotsDir(QA_SHOTS_DIR, id, q.prNumber)).catch(() => undefined);
    }
    this.state.qa = this.state.qa.filter((q) => q.repoId !== id);
    this.state.held = this.state.held.filter((h) => h.repoId !== id);
    delete this.state.pong[id];
    for (const r of this.state.repos) r.links = r.links.filter((l) => l !== id);
    this.repoRt.delete(id);
    // Keep floors contiguous.
    this.state.repos.sort((a, b) => a.floor - b.floor).forEach((r, i) => (r.floor = i + 1));
    this.backend.setLocalPath(repo.fullName, null);
    this.save();
    this.broadcast({ type: 'repoRemoved', repoId: id });
    for (const r of this.state.repos) this.emitRepo(r);
    this.toast('info', repo.localPath ? `${repo.fullName} left the building. Your folder ${repo.localPath} is untouched.` : `${repo.fullName} disconnected (its clone stays on disk)`);
  }

  updateRepo(
    id: string,
    patch: Partial<Pick<PersistedRepo, 'autoAssign' | 'autoMerge' | 'browserTesting' | 'color' | 'links' | 'mission' | 'summary' | 'qaBrief'>> & {
      previewCommand?: unknown;
      previewEnv?: unknown;
      holdPaths?: unknown;
      connection?: string; // the connection the tab saw: a save meant for an earlier floor under this name is refused
    },
  ) {
    const repo = this.repo(id);
    if (patch.connection !== undefined && patch.connection !== repo.connection) throw new HttpError(409, 'This floor was connected again since: its hold paths start afresh');
    let holdPaths: string[] | undefined;
    try {
      if (patch.holdPaths !== undefined) holdPaths = parseHoldPaths(patch.holdPaths);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    const preview = parsePreviewPatch(patch.previewCommand, patch.previewEnv);
    repo.preview = { ...repo.preview, ...preview };
    if (preview.command === null) void this.previews.refreshDefault(repo);
    if (patch.autoAssign !== undefined) repo.autoAssign = !!patch.autoAssign;
    if (patch.autoMerge !== undefined) {
      repo.autoMerge = !!patch.autoMerge;
      if (repo.autoMerge) void this.syncRepo(repo.id);
    }
    if (holdPaths) {
      repo.holdPaths = holdPaths;
      repo.holdPathsAt = nextHoldPathsAt(repo.holdPathsAt);
      if (repo.autoMerge) void this.syncRepo(repo.id); // passed PRs are weighed against the new list
    }
    if (patch.browserTesting !== undefined) repo.browserTesting = !!patch.browserTesting;
    if (patch.color && /^#[0-9a-f]{6}$/i.test(patch.color)) repo.color = patch.color;
    if (Array.isArray(patch.links)) repo.links = patch.links.filter((l) => l !== id && this.state.repos.some((r) => r.id === l));
    if (typeof patch.mission === 'string') repo.mission = patch.mission.trim().slice(0, 4000);
    if (typeof patch.summary === 'string') repo.summary = patch.summary.trim().slice(0, 140);
    if (typeof patch.qaBrief === 'string') repo.qaBrief = patch.qaBrief.trim().slice(0, 2500);
    this.save();
    this.emitRepo(repo);
    setTimeout(() => this.schedule(), 200);
    return this.repoView(repo);
  }

  // ---------- auto-merge ----------

  /**
   * Auto-merge (floors with it on): a swarm PR merges itself once QA has signed off on its latest commit and GitHub's
   * checks are green. Failing checks and merge conflicts go back to a developer; new commits after QA's sign-off send
   * it back to QA. Merging deletes the remote branch, and the floor's folder then fast-forwards (syncRepo sees the merge).
   */
  private async advanceMerges(repo: PersistedRepo) {
    const rt = this.repoRt.get(repo.id);
    if (!rt || !repo.autoMerge || rt.merging) return;
    rt.merging = true;
    let merged = false;
    try {
      for (const rec of this.state.qa.filter((q) => q.repoId === repo.id && q.status === 'passed')) {
        if (rec.status !== 'passed') continue; // changed while an earlier PR was merging (e.g. the manager requested changes)
        const pr = rt.pulls.find((p) => p.number === rec.prNumber && p.state === 'OPEN');
        if (!pr || !pr.headRefName.startsWith('swarm/')) continue; // people's own PRs are theirs to merge
        // Only act on PR data fetched after the record last changed (a fix may have just pushed).
        if ((rt.fetchedAt ?? 0) < rec.updatedAt) continue;
        try {
          // A head QA never tested is requeued (mergeStep): weighing its hold now would tell the manager it passed, and
          // it counts as held meanwhile, so no path can merge it unweighed.
          const moved = rec.passedSha != null && pr.headSha !== rec.passedSha;
          const held = moved ? null : await this.holdFor(repo, pr);
          if (rec.status !== 'passed') continue; // the manager requested changes while its files were read
          if (!moved && held !== (rec.heldFor ?? null)) this.setHeld(repo, rec, pr, held);
          if (await this.advanceMerge(repo, rec, pr, moved || !!held)) merged = true;
        } catch (err) {
          console.warn(`auto-merge of ${repo.fullName}#${pr.number} failed`, err);
          if (rec.status === 'passed') this.mergeNote(rec, `auto-merge hit a problem: ${oneLine(err)}`); // not on a PR sent back meanwhile
        }
      }
    } finally {
      rt.merging = false;
    }
    if (merged) {
      await this.syncRepo(repo.id);
      setTimeout(() => this.schedule(), 200);
    }
  }

  /** Why a passed PR waits for the manager (shared/holds.ts), or null. Its changed files are read once per head commit. */
  private async holdFor(repo: PersistedRepo, pr: PullInfo): Promise<string | null> {
    if (!repo.holdPaths.length) return holdReason(pr.labels, null, []);
    const key = `${repo.id}#${pr.number}`;
    let seen = this.prFilesSeen.get(key);
    if (seen?.sha !== pr.headSha) {
      let files: string[];
      try {
        files = await this.backend.prFiles(repo.fullName, pr.number);
      } catch (error) {
        // Fail closed: the caller skips the merge and notes why on the card; the next sync tries again.
        console.warn(`could not read the files ${repo.fullName}#${pr.number} changes, so it can't merge itself yet`, error);
        throw new Error(`could not read its changed files: ${oneLine(error)}`);
      }
      seen = { sha: pr.headSha, files };
      this.prFilesSeen.set(key, seen);
    }
    // Thousands of files against the hold paths take a while: weigh them once per head, labels and hold paths.
    const inputs = JSON.stringify([pr.labels ?? [], repo.holdPaths]);
    if (seen.verdict?.inputs !== inputs) seen.verdict = { inputs, reason: holdReason(pr.labels, seen.files, repo.holdPaths) };
    return seen.verdict.reason;
  }

  /** Mark a passed PR held (or no longer held); the manager hears once when it first waits for them. */
  private setHeld(repo: PersistedRepo, rec: QaRecord, pr: PullInfo, held: string | null) {
    const first = !!held && !rec.heldFor;
    if (held) debugLog('holds', 'held', { repo: repo.fullName, pr: pr.number, reason: held });
    else debugLog('holds', 'released', { repo: repo.fullName, pr: pr.number });
    this.setQa(rec, { heldFor: held, mergeNote: null });
    if (!first) return;
    const name = repo.fullName.split('/')[1] ?? repo.fullName;
    this.postMessage('office', `✋ PR #${pr.number} on ${repo.fullName} passed QA and is held for you: ${pr.title} (${held}).`);
    this.notifier.notify('needsHuman', `PR #${pr.number} is held for you`, `${name}: ${pr.title} (${held})`, `${name} #${pr.number} ${pr.title}`);
  }

  /**
   * One step towards merging a passed PR. A held one takes every step but the merge itself and updating its branch: its
   * conflicts go back to a developer, and a branch behind the base waits as it is until the manager's Merge updates it.
   */
  private async advanceMerge(repo: PersistedRepo, rec: QaRecord, pr: PullInfo, held = false): Promise<boolean> {
    let step = mergeStep(pr, rec, Date.now(), { base: repo.defaultBranch });
    if (step.do === 'details') {
      // GitHub works mergeability out lazily and lists often say UNKNOWN; asking about the PR itself gets an answer.
      const d = await this.backend.prDetails(repo.fullName, pr.number);
      pr = { ...pr, headSha: d.headSha, mergeable: d.mergeable, mergeState: d.mergeState };
      step = mergeStep(pr, rec, Date.now(), { base: repo.defaultBranch, detailed: true });
    }
    if (rec.status !== 'passed') return false; // changed while GitHub was asked
    Object.assign(rec, step.set);
    if (step.do === 'requeue') return this.retest(repo, rec, pr.headSha, 'advance');
    if (step.do === 'rerun') {
      // A red check may be a flake or an outage: re-run it once for this commit before a developer is sent to fix it.
      try {
        await this.backend.rerunFailedJobs(repo.fullName, step.runIds);
      } catch (err) {
        console.warn(`could not re-run the failed checks of ${repo.fullName}#${pr.number}`, err);
        if (rec.status !== 'passed') return false; // the manager's request (and its instructions) stand
        return this.sendBack(repo, rec, step.reason, step.instructions, step.needsHuman);
      }
      if (rec.status !== 'passed') return false; // changed while GitHub was asked
      this.setQa(rec, { rerunSha: pr.headSha, rerunAt: Date.now(), pendingSince: null, alerted: false, mergeNote: 're-running a failed check' });
      return false;
    }
    if (step.do === 'send-back') return this.sendBack(repo, rec, step.reason, step.instructions, step.needsHuman);
    if (step.do === 'wait') {
      if (step.alert) {
        this.postMessage('office', `⏳ PR #${pr.number} on ${repo.fullName} passed QA, but its checks (${pr.pendingChecks.join(', ')}) have been running for over ${CHECKS_ALERT_MS / 60_000} minutes. It merges as soon as they finish.`);
      }
      return step.note === undefined ? false : this.mergeNote(rec, step.note);
    }
    // Updating a held PR would cost a QA round, and a new "held for you", every time the base branch moves.
    if (step.do === 'update-branch' && held) return this.mergeNote(rec, `behind ${repo.defaultBranch}: updated when you merge`);
    if ((step.do !== 'update-branch' && step.do !== 'merge') || held) return false;
    // The hold paths may have been saved while GitHub was asked: weigh them again (cached per head) before updating the
    // branch or merging.
    const holdNow = await this.holdFor(repo, pr);
    if (rec.status !== 'passed') return false;
    if (holdNow) {
      this.setHeld(repo, rec, pr, holdNow);
      return false;
    }
    const merging = `${repo.id}#${pr.number}`;
    if (this.mergingPrs.has(merging)) return false; // the manager's Merge is on it
    if (step.do === 'update-branch') {
      // The repo only merges up-to-date branches. GitHub merges the base in cleanly (or refuses), and QA tests the
      // result: the merged head is code QA never saw. A change request meanwhile is refused: it would record the head
      // this update replaces, and the base merged in would then look like the developer's fix.
      this.mergeNote(rec, `updating the branch with ${repo.defaultBranch}`);
      this.mergingPrs.set(merging, updatingPr(repo.defaultBranch));
      try {
        await this.backend.updateBranch(repo.fullName, pr.number);
        const details = await this.backend.prDetails(repo.fullName, pr.number).catch(() => null); // it moved either way
        return this.retest(repo, rec, details?.headSha ?? '', 'update-branch');
      } finally {
        this.mergingPrs.delete(merging);
      }
    }
    this.mergeNote(rec, 'merging…');
    let error = '';
    this.mergingPrs.set(merging, MERGING_PR);
    try {
      for (const method of ['squash', 'merge', 'rebase'] as const) {
        try {
          await this.backend.mergePull(repo.fullName, pr.number, method, rec.passedSha ?? pr.headSha);
          error = '';
          break;
        } catch (err) {
          error = oneLine(err).replace(/^gh .*? failed: /, '');
          if (rec.status !== 'passed') return false; // it left passed meanwhile (e.g. a sync re-queued a new head): no more attempts, no alert
          if (!/not allowed/i.test(error)) break; // only a merge method the repo turned off is worth another try
          // Hold paths saved while GitHub was asked hold it before the next method too.
          const heldNow = await this.holdFor(repo, pr);
          if (rec.status !== 'passed') return false;
          if (heldNow) {
            this.setHeld(repo, rec, pr, heldNow);
            return false;
          }
        }
      }
    } finally {
      this.mergingPrs.delete(merging);
    }
    if (error && /head (branch|commit)/i.test(error)) return this.mergeNote(rec, 'new commits arrived; QA checks them first'); // the next sync re-queues it
    if (error) {
      rec.mergeRetryAt = Date.now() + MERGE_RETRY_MS;
      if (!rec.alerted) {
        rec.alerted = true;
        this.postMessage('office', `⚠️ PR #${pr.number} on ${repo.fullName} passed QA and its checks, but GitHub won't merge it: ${error}. The office retries every ${MERGE_RETRY_MS / 60_000} minutes; merge it yourself, or change the repo's merge rules, if it keeps failing.`);
      }
      return this.mergeNote(rec, `merge blocked: ${error}`);
    }
    this.toast('success', `🔀 Merged PR #${pr.number} into ${repo.defaultBranch}: ${pr.title}`);
    this.notifyMerge(repo, pr.number, pr.title);
    await this.closeResolvedIssues(repo, pr.number, pr);
    return true;
  }

  /**
   * After the office merges a PR: close the issues it resolves now rather than waiting for GitHub's "Closes #N" (which
   * lags, and never comes when the link wasn't recognised), so the scheduler doesn't hand them out again. Never throws.
   */
  private async closeResolvedIssues(repo: PersistedRepo, prNumber: number, pr: Pick<PullInfo, 'headRefName' | 'closesIssues' | 'isCrossRepository'>) {
    const numbers = issuesResolvedBy(pr);
    const rt = this.repoRt.get(repo.id);
    if (rt && rt.issues.some((i) => numbers.includes(i.number))) {
      rt.issues = rt.issues.filter((i) => !numbers.includes(i.number));
      this.emitRepo(repo);
    }
    // A merge is the normal end: whoever only remembers the PR or its issues is cleared, and nobody's session stops.
    if (rt) {
      for (const n of numbers) rt.closedIssues.set(n, Date.now());
      this.learnPull(repo, { ...pr, number: prNumber }, 'MERGED');
    }
    for (const n of numbers) {
      try {
        if ((await this.backend.issueState(repo.fullName, n)) !== 'OPEN') continue;
        await this.backend.closeIssue(repo.fullName, n, `Shipped in #${prNumber}`);
      } catch (err) {
        console.warn(`could not close ${repo.fullName}#${n} after merging #${prNumber}`, err);
      }
    }
  }

  /** Show where auto-merge stands on a PR's card. Doesn't count as a change to the record. */
  private mergeNote(rec: QaRecord, text: string | null) {
    if (rec.mergeNote !== text) {
      rec.mergeNote = text;
      this.broadcast({ type: 'qa', qa: this.qaView(rec) });
    }
    return false;
  }

  /**
   * QA passed an older commit than the PR's head: QA tests the new one before anyone merges it. Only a passed record
   * goes back, so a head is requeued once: a queued or testing record is already on its way.
   */
  private retest(repo: PersistedRepo, rec: QaRecord, headSha: string, via: 'advance' | 'update-branch' | 'sync' | 'manual-merge') {
    if (rec.status !== 'passed') return false;
    debugLog('merge', 'head moved since QA pass, requeued', { repo: repo.fullName, pr: rec.prNumber, passedSha: rec.passedSha, headSha, path: via });
    this.setQa(rec, retestPatch(rec));
    setTimeout(() => this.schedule(), 200);
    return false;
  }

  /** QA passed, but the PR can't merge as it is: a developer fixes it, and QA re-tests if the code changed. */
  private sendBack(repo: PersistedRepo, rec: QaRecord, reason: 'checks' | 'conflict', fixInstructions: string, needsHuman: boolean) {
    if (needsHuman) {
      this.stuck(rec, { mergeNote: null }, `it still ${reason === 'conflict' ? `conflicts with ${repo.defaultBranch}` : 'fails its checks'} after ${MAX_MERGE_FIXES} fixes`);
      return false;
    }
    this.setQa(rec, { status: 'failed', fixReason: reason, fixInstructions, mergeFixes: rec.mergeFixes + 1, mergeNote: null, pendingSince: null });
    setTimeout(() => this.schedule(), 200);
    return false;
  }

  /** Fast-forward the floor's main checkout (usually your own project folder) and report how it stands. */
  private async syncFolder(repo: PersistedRepo) {
    const rt = this.repoRt.get(repo.id);
    if (!rt || rt.cloneStatus !== 'ready') return rt?.folderSync ?? null;
    const own = this.backend.office.isOwnFolder(this.backend.mainDir(repo.fullName)); // updating the running office restarts it mid-work
    const sync = await this.backend.syncMain(repo.fullName, repo.defaultBranch, { touch: !own }).catch((err) => ({ status: `sync failed: ${oneLine(err)}`, behind: 0, updatable: false }));
    const status = sync?.status ?? null;
    if (own && sync) this.setOfficeBehind(sync.updatable ? sync.behind : 0);
    if (!this.repoRt.has(repo.id)) return null;
    const before = rt.folderSync;
    rt.folderSync = status;
    this.emitRepo(repo);
    if (status && status !== before) {
      const name = repo.localPath ? path.basename(repo.localPath) : repo.fullName;
      if (status.startsWith('updated')) this.toast('success', `📁 ${name}: ${status}`);
      else if (/behind|diverged|failed/.test(status)) this.toast('info', `📁 ${name} wasn't updated: ${status}`);
    }
    return status;
  }

  /** The manager's "Sync now". */
  async syncFolderNow(repoId: string) {
    return { folderSync: await this.syncFolder(this.repo(repoId)) };
  }

  /** Remove the floor's desks, desk folders and swarm/qa branches nobody uses any more; say so when something went. */
  private async sweepFloor(repoId: string) {
    if (this.stateLost) return; // as in sweepMachines: the lost state may know whose they are
    const repo = this.state.repos.find((r) => r.id === repoId);
    const rt = this.repoRt.get(repoId);
    if (!repo || !rt || rt.cloneStatus !== 'ready') return;
    try {
      const pulls = rt.lastSync ? rt.pulls : await this.backend.listPulls(repo.fullName);
      const agents = this.state.agents.filter((a) => a.repoId === repo.id);
      const keep = {
        // Floor desks: the previews', and those of agents not on a machine yet. Old desks go once their agents moved.
        desks: [...agents.filter((a) => !a.machine).map((a) => this.agentSlug(a)), PREVIEW_SLUG, ...this.previews.prSlugs(repo)],
        branches: [...agents.flatMap((a) => (a.branch ? [a.branch] : [])), ...pulls.filter((p) => p.state === 'OPEN').map((p) => p.headRefName)],
      };
      const r = await this.backend.sweepDesks(repo.fullName, keep);
      for (const a of agents) if (a.machine) r.branches += await this.machinesFor(a).sweep(a.machine, repo.fullName, keep.branches).catch(() => 0);
      const desks = r.desks + r.folders;
      const saved = r.patches.length ? ` (${r.patches.length} patch${r.patches.length === 1 ? '' : 'es'} saved to ${path.dirname(r.patches[0])})` : '';
      console.log(`desk sweep ${repo.fullName}: ${desks} desks, ${r.branches} branches removed${saved}${r.skipped.length ? `, ${r.skipped.length} still in use` : ''}`);
      if (!desks && !r.branches) return;
      const removed = [desks && `${desks} old desk${desks === 1 ? '' : 's'}`, r.branches && `${r.branches} finished branch${r.branches === 1 ? '' : 'es'}`].filter(Boolean).join(' and ');
      const text = `🧹 ${repo.fullName.split('/')[1]}: removed ${removed}${saved}`;
      this.toast('info', text);
      this.postMessage('office', text);
    } catch (err) {
      console.warn(`desk sweep ${repo.fullName} failed: ${oneLine(err)}`);
    }
  }

  // ---------- the floor's app (preview monitor) ----------

  /** Run the floor's app from its preview worktree: the default branch, or an open PR. Replaces what it is running now. */
  async startPreview(id: string, pr?: number | null): Promise<PreviewView> {
    const repo = this.repo(id);
    return this.previews.start(repo, `${repo.fullName.split('/')[1]} app`, pr);
  }

  stopPreview(id: string): Promise<PreviewView> {
    return this.previews.stop(this.repo(id));
  }

  /** The PR theatre: run an open PR beside the floor's main preview (kept when it's already up, unless restart). */
  startPrPreview(id: string, pr: number, restart = false): Promise<PrPreviewView> {
    const repo = this.repo(id);
    return this.previews.startPr(repo, pr, `${repo.fullName.split('/')[1]} app`, restart);
  }

  stopPrPreview(id: string, pr: number): Promise<void> {
    return this.previews.stopPr(this.repo(id), pr);
  }

  /** An open app viewer's heartbeat: the PR preview it has on screen (null: none). */
  watchPreview(viewer: string, repoId: string | null, pr: number | null) {
    if (repoId) this.repo(repoId);
    this.previews.watch(viewer, repoId, pr);
  }

  /** The address of a sync proxy in front of the floor's app (pr null) or a PR preview, for compare mode's synced scrolling. */
  async previewSyncUrl(id: string, pr: number | null): Promise<{ url: string }> {
    return { url: await this.previews.syncUrl(this.repo(id), pr) };
  }

  /** Whether the preview gateway may pass requests on to `port` (a preview's or a sync proxy's). */
  previewProxied(port: number): boolean {
    return this.previews.proxied(port);
  }

  /** One of QA's screenshots from a PR's latest round. */
  async qaShot(repoId: string, pr: number, index: number): Promise<{ data: Buffer; mime: string } | null> {
    const shot = this.state.qa.find((q) => q.repoId === repoId && q.prNumber === pr)?.shots?.[index];
    if (!shot) return null;
    const data = await readQaShot(qaShotsDir(QA_SHOTS_DIR, repoId, pr), index, shot.mime);
    return data && { data, mime: shot.mime };
  }

  /**
   * Server shutdown: stop every floor's app so nothing is left holding a preview port. Agents' CLIs keep working
   * through a restart (the terminal keeper holds them for the next start) and stop when the office quits.
   */
  async shutdown(restart = false): Promise<void> {
    this.backend.cloud.detach(); // cloud agents' CLIs carry on in their Boxes: their records are final from here
    await this.writeState().catch((err) => console.warn('could not save the state', err));
    await this.journal.close().catch((err) => console.warn('could not write the journal', err));
    await this.backend.releaseClis(restart); // before the terminals are saved: whatever they print next waits in the keeper
    await this.saveTerminals(true);
    await this.previews.stopAll(this.state.repos);
  }

  private async cloneRepo(id: string) {
    const repo = this.state.repos.find((r) => r.id === id);
    const rt = this.repoRt.get(id);
    if (!repo || !rt || rt.cloneStatus === 'cloning') return;
    rt.cloneStatus = 'cloning';
    rt.cloneError = undefined;
    this.emitRepo(repo);
    try {
      await this.backend.ensureClone(repo.fullName);
      rt.cloneStatus = 'ready';
      void this.previews.refreshDefault(repo);
      void this.sweepFloor(id);
    } catch (err) {
      rt.cloneStatus = 'error';
      rt.cloneError = (err as Error).message;
      this.toast('error', `Could not clone ${repo.fullName}: ${rt.cloneError}`);
    }
    if (this.repoRt.has(id)) this.emitRepo(repo);
  }

  async syncRepo(id: string) {
    const repo = this.state.repos.find((r) => r.id === id);
    const rt = this.repoRt.get(id);
    if (!repo || !rt || rt.syncing) return;
    rt.syncing = true;
    try {
      const started = Date.now();
      const [issues, pulls] = await Promise.all([this.backend.listIssues(repo.fullName), this.backend.listPulls(repo.fullName)]);
      rt.issues = issues;
      rt.pulls = pulls;
      this.issueAges.learn(repo.id, issues);
      this.issueAges.stamp(repo.id, pulls);
      void this.lookUpIssueAges(repo);
      rt.lastSync = Date.now();
      rt.fetchedAt = started;
      rt.syncError = undefined;
      await this.askGitHub(repo, rt);
      if (!this.repoRt.has(id)) return; // disconnected meanwhile
      this.settleLearned(rt);
      this.ledgerPulls(repo, rt.pulls); // while the QA records still say who wrote what
      this.cleanUpClosed(repo);
      this.recordSync(repo, rt.pulls);
      this.reconcilePulls(repo, rt.pulls);
      // Something was merged since the last look (by the office or anyone else): bring the folder up to date.
      const newest = pulls.reduce<string | null>((m, p) => (p.mergedAt && (!m || p.mergedAt > m) ? p.mergedAt : m), null);
      if (newest !== rt.lastMergedAt) {
        rt.lastMergedAt = newest;
        void this.syncFolder(repo);
      }
      // Hand-merge floors: a passed PR that got new commits goes back to QA (auto-merge's merge gate does this itself).
      if (!repo.autoMerge) {
        for (const rec of movedSincePass(this.state.qa.filter((record) => record.repoId === repo.id), rt.pulls, started)) {
          this.retest(repo, rec, rt.pulls.find((pull) => pull.number === rec.prNumber)?.headSha ?? '', 'sync');
        }
      }
      void this.advanceMerges(repo);
    } catch (err) {
      rt.syncError = (err as Error).message;
    } finally {
      rt.syncing = false;
    }
    if (this.repoRt.has(id)) this.emitRepo(repo);
  }

  /** When the issues behind the day's merges were filed, if the office never saw them open (e.g. after a restart). */
  private async lookUpIssueAges(repo: PersistedRepo) {
    const wanted = this.issueAges.wanted(repo.id, this.repoRt.get(repo.id)?.pulls ?? [], Date.now());
    if (!wanted.length) return;
    for (const n of wanted) this.issueAges.know(repo.id, n, (await this.backend.issueDetails(repo.fullName, n).catch(() => null))?.createdAt);
    const rt = this.repoRt.get(repo.id);
    if (!rt) return;
    this.issueAges.stamp(repo.id, rt.pulls);
    this.emitRepo(repo);
  }

  /** Tell the ledger what a sync saw: open PRs (and their checks), merges, and which PRs went away. */
  private ledgerPulls(repo: PersistedRepo, pulls: PullInfo[]) {
    const now = Date.now();
    for (const pr of pulls) {
      if (pr.state === 'OPEN') this.ledger({ kind: 'pr-open', repoId: repo.id, pr: pr.number, title: pr.title, author: this.prAuthor(repo, pr), checks: pr.checks, at: now });
      else if (pr.state === 'MERGED') {
        const at = pr.mergedAt ? Date.parse(pr.mergedAt) : now;
        this.ledger({ kind: 'merged', repoId: repo.id, repoName: repo.fullName, pr: pr.number, title: pr.title, author: this.prAuthor(repo, pr), at: Number.isFinite(at) ? Math.min(at, now) : now });
      }
    }
    this.ledger({ kind: 'listed', repoId: repo.id, numbers: pulls.map((p) => p.number), at: now });
  }

  /**
   * Every swarm PR goes through QA, including ones opened before QA existed or while the server was down. (Merged and
   * closed PRs leave QA, and agents who had them are cleared, in cleanUpClosed.)
   */
  private reconcilePulls(repo: PersistedRepo, pulls: PullInfo[]) {
    for (const pr of pulls) {
      if (pr.state !== 'OPEN' || pr.isDraft || !pr.headRefName.startsWith('swarm/')) continue;
      if (this.state.qa.some((q) => q.repoId === repo.id && q.prNumber === pr.number)) continue;
      const dev = this.state.agents.find((a) => a.repoId === repo.id && a.role !== 'ceo' && a.task !== 'qa' && (a.prNumber === pr.number || a.branch === pr.headRefName));
      this.queueQa(repo, pr.number, dev ?? null, pr.closesIssues[0] ?? null);
    }
    this.save();
  }

  async createIssue(repoId: string, title: string, body: string, assignTo?: string) {
    const repo = this.repo(repoId);
    if (!title.trim()) throw new HttpError(400, 'An issue needs a title');
    if (assignTo) {
      // Before it's filed: trying again would file it twice.
      const assignee = this.agent(assignTo);
      if (assignee.repoId !== repo.id || assignee.role === 'ceo') throw new HttpError(400, `${assignee.name} doesn't work on ${repo.fullName}`);
      this.checkCanWork(assignee);
    }
    const number = await this.backend.createIssue(repo.fullName, title.trim(), body);
    await this.syncRepo(repo.id);
    this.toast('success', `Issue #${number} filed on ${repo.fullName}`);
    // It is filed now, whoever works on it: someone who got other work meanwhile leaves it on the board.
    if (assignTo) await this.assign(assignTo, number).catch((error: Error) => this.toast('error', `Issue #${number} stays on the board: ${error.message}`));
    setTimeout(() => this.schedule(), 200);
    return number;
  }

  async mergePull(repoId: string, number: number, method: 'squash' | 'merge' | 'rebase' = 'squash') {
    const repo = this.repo(repoId);
    const pr = this.repoRt.get(repo.id)?.pulls.find((p) => p.number === number) ?? (await this.backend.prDetails(repo.fullName, number));
    // QA passed one commit: GitHub merges exactly that, and refuses if anything was pushed after it. A record back in
    // QA or with a developer keeps that pass, and only that commit may merge. A stuck one (needs-human) is the manager's
    // own "Merge anyway": no QA round is coming, so it merges the head they see.
    const rec = this.state.qa.find((record) => record.repoId === repo.id && record.prNumber === number && record.passedSha && record.status !== 'needs-human');
    const merging = `${repo.id}#${number}`;
    const doing = this.mergingPrs.get(merging);
    if (doing) throw new HttpError(409, `PR #${number} ${doing}`);
    this.mergingPrs.set(merging, MERGING_PR);
    try {
      await this.backend.mergePull(repo.fullName, number, method, rec?.passedSha ?? undefined);
    } catch (error) {
      // GitHub's wording varies (and "out of date" isn't a new commit): the PR's head says whether it moved.
      const details = rec?.passedSha ? await this.backend.prDetails(repo.fullName, number).catch(() => null) : null;
      if (!rec || !details?.headSha) throw error;
      if (details.headSha !== rec.passedSha) {
        if (rec.status !== 'passed') throw new HttpError(409, "QA hasn't passed the PR's latest commits yet; merge it once QA passes them");
        this.retest(repo, rec, details.headSha, 'manual-merge');
        throw new HttpError(409, 'New commits arrived after QA passed; QA is testing them again');
      }
      if (details.mergeState !== 'BEHIND' || rec.status !== 'passed') throw error;
      // The repo only merges up-to-date branches (a held PR waits as it is): update it, and QA tests the merged head.
      this.mergingPrs.set(merging, updatingPr(repo.defaultBranch));
      try {
        await this.backend.updateBranch(repo.fullName, number);
      } catch (updateError) {
        console.warn(`could not update the branch of ${repo.fullName}#${number} for the manager's merge`, updateError);
        throw new Error(`The branch is behind ${repo.defaultBranch} and the office could not update it: ${oneLine(updateError)}`);
      }
      const updated = await this.backend.prDetails(repo.fullName, number).catch(() => null); // it moved either way
      this.retest(repo, rec, updated?.headSha ?? '', 'manual-merge');
      throw new HttpError(409, `The branch was behind ${repo.defaultBranch}: the office updated it and QA is testing it again; merge it once it passes`);
    } finally {
      // Only now: a change request while the branch was updated would record the head the update replaces.
      this.mergingPrs.delete(merging);
    }
    this.toast('success', `Merged PR #${number} into ${repo.defaultBranch}`);
    this.notifyMerge(repo, number, pr.title);
    await this.closeResolvedIssues(repo, number, pr);
    await this.syncRepo(repo.id);
    setTimeout(() => this.schedule(), 200);
  }

  /** The manager's Close on a PR: closed on GitHub, and its QA, fix and anyone working on it stop now. */
  async closePull(repoId: string, number: number) {
    const repo = this.repo(repoId);
    const pr = this.repoRt.get(repo.id)?.pulls.find((p) => p.number === number) ?? (await this.backend.prDetails(repo.fullName, number).catch(() => null));
    await this.backend.closePull(repo.fullName, number);
    this.learnPull(repo, { number, headRefName: pr?.headRefName ?? '', closesIssues: pr?.closesIssues ?? [], isCrossRepository: pr?.isCrossRepository }, 'CLOSED');
    await this.syncRepo(repo.id);
  }

  /** The manager's Close on an issue: closed on GitHub as not planned, and whoever works on it stops now. */
  async closeIssueByManager(repoId: string, number: number, resolvedBy?: number) {
    const repo = this.repo(repoId);
    const rt = this.repoRt.get(repo.id);
    const state = rt?.issues.some((i) => i.number === number) ? 'OPEN' : await this.backend.issueState(repo.fullName, number).catch(() => null);
    checkCloseIssue({ floor: repo.floor, number, state, pulls: rt?.pulls ?? [] });
    const by = this.state.settings.managerName || 'the manager';
    // From the office doctor, for an issue a merged PR resolved: closed as completed, not as not planned.
    if (resolvedBy) await this.backend.closeIssue(repo.fullName, number, `Resolved by #${resolvedBy}; closed by ${by} from the cubefarm office.`, 'completed');
    else await this.backend.closeIssue(repo.fullName, number, `Closed as not planned by ${by} from the cubefarm office.`, 'not planned');
    this.toast('info', `Closed #${number} on ${repo.fullName}`);
    this.learnIssueClosed(repo, number);
    await this.syncRepo(repo.id);
  }

  // ---------- closed issues and PRs ----------

  /** The floor's issues and PRs as the office knows them now (closeCleanup.ts). */
  private floorState(rt: RepoRuntime): FloorState {
    return { fetchedAt: rt.fetchedAt ?? 0, openIssues: rt.issues.map((i) => i.number), pulls: rt.pulls, closedIssues: rt.closedIssues, closedPulls: rt.closedPulls };
  }

  /** The floor's agents whose work a closure can end. One whose stopped session is still ending is left to finish. */
  private holders(repo: PersistedRepo) {
    return this.state.agents.filter((a) => a.repoId === repo.id && !this.dropping.has(a.id));
  }

  /** Ask GitHub about the issues and PRs agents, QA records or holds hold that the last sync doesn't list. */
  private async askGitHub(repo: PersistedRepo, rt: RepoRuntime) {
    const held = this.state.held.filter((h) => h.repoId === repo.id).map((h) => h.issue);
    const ask = toAsk(this.holders(repo), this.state.qa.filter((q) => q.repoId === repo.id), held, this.floorState(rt), rt.openAt, Date.now());
    await Promise.all([
      ...ask.issues.map(async (n) => {
        const state = await this.backend.issueState(repo.fullName, n).catch(() => null);
        if (state === 'CLOSED') rt.closedIssues.set(n, Date.now());
        else if (state === 'OPEN') rt.openAt.set(`issue#${n}`, Date.now());
      }),
      ...ask.pulls.map(async (n) => {
        const pr = await this.backend.prDetails(repo.fullName, n).catch(() => null);
        if (pr?.state === 'OPEN') rt.openAt.set(`pr#${n}`, Date.now());
        else if (pr) {
          rt.closedPulls.set(n, { number: n, state: pr.state, headRefName: pr.headRefName, closesIssues: pr.closesIssues, isCrossRepository: pr.isCrossRepository, at: Date.now() });
          this.holdIssues(repo, rt.closedPulls.get(n)!);
        }
      }),
    ]);
  }

  /** After a sync: forget closures it shows reopened, and keep what it lists in step with closures learned since it started. */
  private settleLearned(rt: RepoRuntime) {
    const gone = forgettable(this.floorState(rt), Date.now());
    for (const n of gone.issues) rt.closedIssues.delete(n);
    for (const n of gone.pulls) rt.closedPulls.delete(n);
    for (const [key, at] of rt.openAt) if (Date.now() - at > ASK_AGAIN_MS) rt.openAt.delete(key);
    const f = this.floorState(rt);
    rt.issues = rt.issues.filter((i) => issueOpen(i.number, f) !== false);
    rt.pulls = rt.pulls.map((p) => (p.state === 'OPEN' && pullNow(p.number, f)?.state === 'CLOSED' ? { ...p, state: 'CLOSED' as const } : p));
  }

  /** Stop and clear the work on the floor's closed issues and PRs (closeCleanup.ts). Returns the names of those it stopped. */
  private cleanUpClosed(repo: PersistedRepo): string[] {
    const rt = this.repoRt.get(repo.id);
    if (!rt) return [];
    const f = this.floorState(rt);
    const gone = this.state.held.filter((h) => h.repoId === repo.id && issueOpen(h.issue, f) === false);
    if (gone.length) {
      this.state.held = this.state.held.filter((h) => !gone.includes(h));
      this.emitRepo(repo);
    }
    const closures = closuresHeld(this.holders(repo), this.state.qa.filter((q) => q.repoId === repo.id), f);
    // PR previews of PRs that merged or closed stop too, held by anyone or not; what the office learned first counts.
    // Not before the first sync: an empty list would read as every PR gone.
    if (rt.lastSync) this.previews.pullsChanged(repo, [...rt.pulls.filter((p) => !rt.closedPulls.has(p.number)), ...rt.closedPulls.values()]);
    return closures.flatMap((c) => this.applyClosure(repo, c));
  }

  private applyClosure(repo: PersistedRepo, c: Closure): string[] {
    const plan = afterClose(c, this.holders(repo), this.state.qa.filter((q) => q.repoId === repo.id), BUSY);
    const agent = (id: string) => this.state.agents.find((a) => a.id === id)!;
    const why = closedWhy(c);
    const stopped = plan.stop.map(agent);
    for (const a of stopped) this.stopForClosure(a, why);
    for (const a of plan.clear.map(agent)) {
      const merged = c.kind === 'pr' && c.merged;
      if (a.task === 'qa') this.dropTask(a, null); // they only tested it
      else this.dropTask(a, merged ? `🎉 PR #${c.number} was merged. Ready for the next issue.` : `↺ ${why[0].toUpperCase()}${why.slice(1)}. Cleared desk.`, merged ? 'done' : 'system');
    }
    if (plan.dropQa) this.dropRecord(repo, c.number);
    if (stopped.length) this.postMessage('office', stoppedMessage(stopped.map((a) => a.name), c, repo.fullName));
    if (stopped.length || plan.clear.length || plan.dropQa) {
      this.save();
      setTimeout(() => this.schedule(), 200);
    }
    return stopped.map((a) => a.name);
  }

  /** A desk still being set up: whatever hangs in it (an install, a checkout) is stopped, so prepare() gives up and the next task needn't wait it out. */
  private cutSetUp(agent: PersistedAgent) {
    const repo = this.state.repos.find((candidate) => candidate.id === agent.repoId);
    if (!repo || agent.status !== 'preparing') return;
    this.agentRt.get(agent.id)?.install?.abort(); // npm's command line names no desk, so releasing it wouldn't find npm
    this.clearOut(agent, repo);
  }

  /** Stop what an agent left running at their desk, before the next one is set up there. */
  private clearOut(agent: PersistedAgent, repo: PersistedRepo) {
    const rt = this.agentRt.get(agent.id);
    if (rt) rt.desk = Promise.all([rt.desk, this.releaseDesk(agent, repo).catch(() => undefined)]);
  }

  /** End a session whose issue or PR closed, as ■ Stop does. Its desk is cleared once the session has ended. */
  private stopForClosure(a: PersistedAgent, why: string) {
    this.cutSetUp(a);
    a.status = 'stopped';
    a.lastError = `Stopped: ${why}`;
    this.dropping.set(a.id, why);
    this.appendLog(a, [{ kind: 'system', text: `■ Stopped: ${why}.` }]);
    this.emitAgent(a);
    this.agentRt.get(a.id)?.session?.stop(); // no session yet (preparing): prepare() gives up and clears it
    this.giveUpHeld(a); // waiting for their sign-in: there's no session to end
  }

  /** Clear the desk of an agent whose work closed, as ↺ Clear desk does. */
  private dropTask(a: PersistedAgent, text: string | null, kind: LogLine['kind'] = 'system') {
    this.dropping.delete(a.id);
    this.agentRt.get(a.id)?.terminal?.releaseIdle?.();
    this.clearTask(a);
    if (text) this.appendLog(a, [{ kind, text }]);
  }

  /** A task given up before its session started: one stopped because its issue or PR closed clears the desk now. */
  private abandoned(agent: PersistedAgent, run: number | undefined): null {
    // Not for a run let go before: the closed one may be a newer task, whose session is still ending.
    if (this.runOf(agent) === run && this.dropping.has(agent.id)) this.dropTask(agent, '↺ Cleared desk. Ready for new work.');
    return null;
  }

  /** A closed or merged PR leaves QA, so its QA or fix is never handed out again. */
  private dropRecord(repo: PersistedRepo, prNumber: number) {
    const rec = this.state.qa.find((q) => q.repoId === repo.id && q.prNumber === prNumber);
    if (!rec) return;
    this.state.qa = this.state.qa.filter((q) => q !== rec);
    this.broadcast({ type: 'qaRemoved', repoId: repo.id, prNumber });
    void removeQaShots(qaShotsDir(QA_SHOTS_DIR, repo.id, prNumber)).catch(() => undefined);
    this.clearPrepStrikes(repo.id, prNumber);
    this.fixNudged.delete(`${repo.id}#${prNumber}`);
    this.prFilesSeen.delete(`${repo.id}#${prNumber}`);
    this.qaWaits.delete(`${repo.id}#${prNumber}`);
    this.save();
  }

  /** The office closed an issue, or found it closed: off the board, and its work cleaned up now. Returns who it stopped. */
  private learnIssueClosed(repo: PersistedRepo, n: number): string[] {
    const rt = this.repoRt.get(repo.id);
    if (!rt) return [];
    rt.closedIssues.set(n, Date.now());
    if (rt.issues.some((i) => i.number === n)) {
      rt.issues = rt.issues.filter((i) => i.number !== n);
      this.emitRepo(repo);
    }
    return this.cleanUpClosed(repo);
  }

  /**
   * The office closed or merged a PR, or found it so: its work is cleaned up now, not at the next sync. A closed PR's
   * issues wait for the manager, unless it was closed to be built again (rebuild). Returns who it stopped.
   */
  private learnPull(repo: PersistedRepo, pr: Omit<KnownPull, 'state'>, state: 'CLOSED' | 'MERGED', rebuild = false): string[] {
    const rt = this.repoRt.get(repo.id);
    if (!rt) return [];
    const known: LearnedPull = { number: pr.number, headRefName: pr.headRefName, closesIssues: pr.closesIssues, isCrossRepository: pr.isCrossRepository, state, at: Date.now() };
    rt.closedPulls.set(pr.number, known);
    if (!rebuild) this.holdIssues(repo, known);
    if (state === 'CLOSED' && rt.pulls.some((p) => p.number === pr.number && p.state === 'OPEN')) {
      rt.pulls = rt.pulls.map((p) => (p.number === pr.number ? { ...p, state } : p));
      this.emitRepo(repo);
    }
    return this.cleanUpClosed(repo);
  }

  /** A closed PR's open issues wait for the manager instead of going back to auto-assign (toHold). */
  private holdIssues(repo: PersistedRepo, pr: KnownPull) {
    const rt = this.repoRt.get(repo.id);
    const add = rt ? toHold(pr, this.floorState(rt)).filter((n) => !this.isHeld(repo.id, n)) : [];
    if (!add.length) return;
    this.state.held.push(...add.map((issue) => ({ repoId: repo.id, issue, pr: pr.number })));
    this.emitRepo(repo);
    this.save();
  }

  private isHeld(repoId: string, n: number) {
    return this.state.held.some((h) => h.repoId === repoId && h.issue === n);
  }

  // ---------- agents ----------

  hireAgent(
    repoId: string,
    opts: {
      name?: string;
      model?: string;
      effort?: string;
      look?: string;
      cli?: string;
      /** Where they work: 'local', 'box', or '' / absent for the office default (Settings → Cloud agents). */
      host?: string;
      /** Refuse rather than fall back to this computer when they can't be a cloud agent (the manager chose). */
      strict?: boolean;
      appearance?: { color: string; hair: string; skin: string };
      /** Their id, when it's known before they're hired (a team change's): their look is seeded from it. */
      id?: string;
    },
  ) {
    const repo = this.repo(repoId);
    const team = this.state.agents.filter((a) => a.repoId === repo.id);
    const max = this.state.settings.maxAgents;
    if (team.length >= max) throw new HttpError(409, `Floor ${repo.floor} already has ${team.length} agents, its most (${max}). Raise "Most agents per floor" in Settings to add more.`);
    const used = new Set(team.map((a) => a.desk));
    let desk = 0;
    while (used.has(desk)) desk++;
    if (desk >= FLOOR_SEATS) throw new HttpError(409, `Floor ${repo.floor} has no free desk (${FLOOR_SEATS} desks)`);
    const name = opts.name?.trim().slice(0, 24) || this.freeName();
    const cli = isCli(opts.cli) ? opts.cli : '';
    const host = this.hostFor(opts.host, cli || this.state.settings.defaultCli, !!opts.strict);
    // A cloud agent's CLI is the one the office installs in their Box, not this computer's.
    // On the default, only the manager's own hire is refused: a floor being connected gets its team anyway.
    const problem = host !== 'local' ? null : cli ? this.namedTrouble(cli) : opts.strict ? this.cannotStart({ host, cli }) : null;
    if (problem) throw new HttpError(400, problem);
    const id = opts.id && !this.state.agents.some((a) => a.id === opts.id) ? opts.id : crypto.randomUUID();
    const agent: PersistedAgent = {
      id,
      name,
      repoId: repo.id,
      role: 'agent',
      look: LOOKS.includes(opts.look as AgentLook) ? (opts.look as AgentLook) : lookFor(name),
      task: null,
      desk,
      color: opts.appearance?.color ?? pick(SHIRTS),
      hair: opts.appearance?.hair ?? pick(HAIR),
      skin: opts.appearance?.skin ?? pick(SKIN),
      style: null,
      model: opts.model ?? '',
      effort: EFFORTS.includes(opts.effort as EffortLevel) ? (opts.effort as EffortLevel) : '',
      cli,
      machine: machineName(id),
      ...(host === 'box' ? { host } : {}),
      status: 'idle',
      issueNumber: null,
      issueTitle: null,
      branch: null,
      prNumber: null,
      prUrl: null,
      startedAt: null,
      endedAt: null,
      costUsd: 0,
      turns: 0,
      sessionId: null,
      sessionCli: null,
      lastError: null,
      logTail: [],
    };
    this.state.agents.push(agent);
    applyLedger(this.state.progress, { kind: 'hired', agentId: agent.id, at: Date.now() });
    this.agentRt.set(agent.id, { log: [], session: null, currentTool: null, browserUrl: null, screenshot: null, shots: [], terminal: null });
    this.appendLog(agent, [{ kind: 'system', text: `👋 ${name} joined floor ${repo.floor} (${repo.fullName})${host === 'box' ? ', working in the cloud' : ''}.` }]);
    this.save();
    this.broadcast({ type: 'agent', agent: this.agentView(agent, false) });
    if (host === 'box') this.bringUpBox(agent);
    setTimeout(() => this.schedule(), 200);
    return this.agentView(agent, true);
  }

  // ---------- cloud agents (docs/cloud.md) ----------

  /**
   * Where a new (or moving) agent works: what was asked, else the office default. A cloud agent needs the Upstash key,
   * room under the plan's Box limit and a CLI a Box can run (Claude Code or Codex). `strict`: the manager asked for the
   * cloud, so say why not; otherwise (a floor's first agent, the demo) they work on this computer instead.
   */
  private hostFor(asked: string | undefined, cli: AgentCli, strict: boolean, moving?: PersistedAgent): MachineHost {
    const want: MachineHost = asked === 'box' || asked === 'local' ? asked : this.state.settings.cloud.machineKind;
    if (want === 'local') return 'local';
    const why = !this.cloud.boxApi()
      ? 'Cloud agents need your Upstash Box API key first: Settings → Cloud agents.'
      : cli === 'opencode'
        ? "OpenCode can't run in a cloud machine yet: give this agent Claude Code or Codex."
        : !this.boxRoom(moving)
          ? `Your Upstash plan's Box limit (${this.state.settings.cloud.boxLimit}) is reached. Raise it in Settings → Cloud agents if your plan allows more, or delete Boxes you don't need.`
          : null;
    if (!why) return 'box';
    if (strict || asked === 'box') throw new HttpError(409, why);
    return 'local';
  }

  /** There's room for one more Box under the plan's limit (Boxes on the account, or cloud agents, whichever is more). */
  private boxRoom(moving?: PersistedAgent) {
    const agents = this.state.agents.filter((a) => a.host === 'box' && a !== moving).length;
    return Math.max(this.cloud.view().boxes?.total ?? 0, agents) < this.state.settings.cloud.boxLimit;
  }

  /** Create and set up a new cloud agent's Box in the background, so their first task doesn't wait for it. */
  private bringUpBox(a: PersistedAgent) {
    const machine = this.machineOf(a);
    const note = (text: string) => this.appendLog(a, [{ kind: 'system', text: `☁ ${text}` }]);
    void this.boxMachines
      .ensure(machine, note)
      .then(() => {
        note('Their cloud machine is ready.');
        void this.cloud.count().catch(() => undefined);
        void this.checkSignIn(a);
      })
      .catch((err) => {
        const why = redact(oneLine(err), this.secrets());
        this.appendLog(a, [{ kind: 'error', text: `✗ Their cloud machine couldn't be set up: ${why}` }]);
        this.postMessage('office', `⚠️ ${a.name}'s cloud machine couldn't be set up: ${why.slice(0, 240)}`);
      });
  }

  /**
   * Move an agent between this computer and the cloud, while they have no task. Their old machine goes (unpushed work
   * saved to leftovers); sessions can't move between machines, so their next one starts fresh.
   */
  private moveAgent(a: PersistedAgent, to: MachineHost, cli = a.cli) {
    if ((a.host ?? 'local') === to) return;
    if (a.task || BUSY.includes(a.status)) throw new HttpError(409, `${a.name} is on a task: move them once it's done.`);
    const host = this.hostFor(to, cli || this.state.settings.defaultCli, true, a);
    const from = a.host ?? 'local';
    this.agentRt.get(a.id)?.terminal?.releaseIdle?.(); // a CLI still waiting at its prompt stays where it was
    const rt = this.agentRt.get(a.id);
    if (rt) rt.desk = undefined; // one still being set up there is nothing to wait for
    if (a.machine) void this.removeMachine(a.machine, a.name, from);
    if (from === 'box') delete a.savedOn; // the Box may stay (no key, no answer, a failed save), and is theirs again when they move back
    if (host === 'box') a.host = 'box';
    else delete a.host;
    a.boxCli = null;
    this.dropSignIn(a.id);
    delete a.needsSignIn;
    a.sessionId = null;
    a.sessionCli = null;
    for (const q of this.state.qa) if (q.devAgentId === a.id) q.devSessionId = null;
    this.appendLog(a, [{ kind: 'system', text: host === 'box' ? '☁ Moving to the cloud: an Upstash Box of their own.' : '🖥️ Moving back to this computer.' }]);
    if (host === 'box') this.bringUpBox(a);
  }

  /**
   * What a cloud agent's session runs with: their Box, set up and awake, and the credentials their CLI signs in with.
   * Without a key from the office, their CLI uses its own login in the Box: it's checked first (a signed-out one throws
   * SignInNeeded), except for a prompt the manager already typed into the CLI.
   */
  private async boxTarget(a: PersistedAgent, cli: AgentCli, browserTesting: boolean, check = true): Promise<BoxTarget> {
    const api = this.cloud.boxApi();
    if (!api) throw new Error('Cloud agents need your Upstash Box API key: Settings → Cloud agents.');
    const machine = this.machineOf(a);
    const boxId = await this.boxMachines.ensure(machine, (text) => this.appendLog(a, [{ kind: 'system', text: `☁ ${text}` }]));
    const rt = this.agentRt.get(a.id);
    const starting = { boxId };
    if (rt) rt.starting = starting;
    const creds = await this.cloud.credentials(cli);
    if (creds.missing.length) throw new Error(`Cloud agents can't sign in yet. Missing: ${creds.missing.join('; ')}.`);
    if (check && creds.ownLogin && cli !== 'opencode' && (await this.boxMachines.signedIn(machine, cli).catch(() => null)) === false) throw new SignInNeeded(cli);
    // The Box's own Chromium starts with a first tab; Playwright attaches to it.
    const browser = browserTesting ? await api.browser(boxId).catch(() => false) : false;
    const record = (rec: BoxCliRecord | null) => {
      if (rec && rt?.starting === starting) rt.starting = undefined;
      this.boxCliRecord(a.id, rec);
    };
    return { api, boxId, env: creds.env, apiKeyHelper: creds.apiKeyHelper, browser, record, connection: (up) => this.boxMachines.connection(machine, up) };
  }

  private ownClis(agent: PersistedAgent): OwnClis {
    const starting = BUSY.includes(agent.status) ? this.agentRt.get(agent.id)?.starting : undefined;
    return { tokens: agent.boxCli ? [agent.boxCli.token] : [], startingIn: starting?.boxId };
  }

  /** A cloud agent's live CLI record changed: kept with them, so a restart picks the CLI up. Gone with no task: the Box can pause. */
  private boxCliRecord(agentId: string, rec: BoxCliRecord | null) {
    const a = this.state.agents.find((x) => x.id === agentId);
    if (!a) return;
    const was = a.boxCli;
    a.boxCli = rec;
    if (rec && was && was.token === rec.token && was.offset === rec.offset && was.busy === rec.busy && was.resumeId === rec.resumeId) return;
    this.save();
    if (!rec && was && !a.task && a.machine && a.host === 'box') void this.boxMachines.pause(a.machine).catch(() => undefined);
  }

  /** A machine's Box changed state: its agent's card shows it. */
  private boxState(machine: string) {
    const a = this.state.agents.find((x) => x.host === 'box' && x.machine === machine);
    if (a) this.emitAgent(a);
  }

  // Settings → Cloud agents (REST)

  setCloudKey(key: string) {
    return this.cloud.setKey(key).then((view) => {
      if (!view.keySet && this.state.settings.cloud.machineKind === 'box') {
        // No key, no cloud: new agents work on this computer until it's back.
        this.state.settings.cloud = { ...this.state.settings.cloud, machineKind: 'local' };
        this.broadcast({ type: 'settings', settings: this.state.settings });
        this.save();
      }
      return view;
    });
  }

  setCloudToken(kind: string, value: string) {
    if (kind !== 'github' && kind !== 'anthropic' && kind !== 'openai') throw new HttpError(400, 'kind must be github, anthropic or openai');
    return this.cloud.setToken(kind, value).then((view) => {
      // A key for their CLI now: agents waiting to sign in don't need to any more.
      for (const a of this.state.agents) if (a.host === 'box' && a.needsSignIn) void this.checkSignIn(a);
      return view;
    });
  }

  // ---------- signing cloud agents in (docs/cloud.md) ----------

  /**
   * A cloud agent's CLI has no login in their Box (a new Box, or one that expired): they're marked as needing a sign-in
   * and take no work, the task they were starting (if any) waits, and the CLI's own sign-in starts in their terminal.
   */
  private holdForSignIn(a: PersistedAgent, cli: BoxCliId, task: (() => void) | null, { expired = false, goesOn = false } = {}) {
    if (!this.state.agents.includes(a) || a.host !== 'box') return;
    if (task && !goesOn && (a.cli || this.state.settings.defaultCli) !== cli) return task(); // another one was picked meanwhile: the task begins with that
    const s = this.signInOf(a, cli);
    const label = cliLabel(cli);
    if (task) {
      s.goesOnWith = goesOn ? cli : null;
      a.status = 'preparing';
      const run = this.runOf(a);
      const prRun = this.prRunOf(a);
      s.held = () => {
        if (this.underWay(a, run)) task();
        else this.giveUpRun(a, run, prRun); // stopped meanwhile
      };
      this.appendLog(a, [{ kind: 'system', text: `⏸ Their task waits until ${label} is signed in.` }]);
    }
    if (!a.needsSignIn) {
      a.needsSignIn = true;
      this.appendLog(a, [
        {
          kind: 'error',
          text: `🔑 ${expired ? `${label}'s sign-in in their cloud machine expired.` : `${label} isn't signed in in their cloud machine yet.`} Sign it in in their terminal (at their desk, or 🔑 Sign in): open the link there and finish signing in.`,
        },
      ]);
      this.postMessage('office', `🔑 ${a.name} needs you to sign ${label} in${expired ? ' again' : ''}: walk to their desk or tap 🔑 Sign in on their card, then follow the link in their terminal. Their cloud machine keeps the sign-in.`);
    }
    this.emitAgent(a);
    this.save();
    void this.startSignIn(a);
  }

  /** Their sign-in's state, made (or switched to another CLI, keeping the held task) when needed. */
  private signInOf(a: PersistedAgent, cli: BoxCliId): SignIn {
    let s = this.signIns.get(a.id);
    if (!s) {
      s = { cli, held: null, goesOnWith: null, run: null, starting: false, poll: null };
      this.signIns.set(a.id, s);
    } else if (s.cli !== cli) {
      s.run?.stop();
      s.run = null;
      s.cli = cli;
    }
    return s;
  }

  /** Their sign-in goes (they left, moved to this computer): its CLI closes and a held task is dropped with it. */
  private dropSignIn(agentId: string) {
    const s = this.signIns.get(agentId);
    if (!s) return;
    this.signIns.delete(agentId);
    if (s.poll) clearTimeout(s.poll);
    s.run?.stop();
  }

  /** The coding agent to sign in: the one a held task's conversation is with, else their pick. */
  private signInCli(a: PersistedAgent): AgentCli {
    return this.heldCli(a) || a.cli || this.state.settings.defaultCli;
  }

  /** The coding agent whose conversation the task held for a sign-in goes on with. */
  private heldCli(a: PersistedAgent): BoxCliId | null {
    const sign = this.signIns.get(a.id);
    return sign?.held ? sign.goesOnWith : null;
  }

  /** At a task that waits for no sign-in: one in their terminal would end the CLI there. Their next session's check asks for it. */
  private atWork(a: PersistedAgent) {
    return BUSY.includes(a.status) && !this.signIns.get(a.id)?.held;
  }

  /** The task that waits for their sign-in is given up: from here on it's their pick that has to be signed in. */
  private giveUpHeld(a: PersistedAgent) {
    const sign = this.signIns.get(a.id);
    const held = sign?.held;
    if (!sign || !held) return;
    sign.held = null;
    held();
    void this.checkSignIn(a, true);
  }

  /** Start the CLI's own sign-in in their terminal, unless it's running already. */
  private async startSignIn(a: PersistedAgent) {
    const cli = this.signInCli(a);
    const api = this.cloud.boxApi();
    if (!a.needsSignIn || a.host !== 'box' || cli === 'opencode' || !api || this.atWork(a)) return;
    const s = this.signInOf(a, cli);
    if (s.run || s.starting) return;
    s.starting = true;
    try {
      const boxId = await this.boxMachines.ensure(this.machineOf(a), (text) => this.appendLog(a, [{ kind: 'system', text: `☁ ${text}` }]));
      if (!a.needsSignIn || this.signIns.get(a.id) !== s || s.cli !== cli || !this.state.agents.includes(a) || this.atWork(a)) return;
      s.run = this.backend.cloud.signIn({ api, boxId, cli, term: this.terminalFor(a), agentId: a.id }, (code) => void this.signInEnded(a, s, code));
      this.emitAgent(a); // their terminal is there to open now
      this.pollSignIn(a, s);
    } catch (err) {
      this.appendLog(a, [{ kind: 'error', text: `✗ Couldn't start signing in: ${redact(oneLine(err), this.secrets())}` }]);
    } finally {
      s.starting = false;
      if (this.signIns.get(a.id) === s && s.cli !== cli) void this.startSignIn(a); // another one is needed since
    }
  }

  /** While the sign-in runs, look now and then whether it's done (often while someone watches their terminal). */
  private pollSignIn(a: PersistedAgent, s: SignIn) {
    if (s.poll) clearTimeout(s.poll);
    const wait = this.agentRt.get(a.id)?.terminal?.watched ? SIGN_IN_POLL_MS : SIGN_IN_IDLE_POLL_MS;
    s.poll = setTimeout(() => {
      s.poll = null;
      if (this.signIns.get(a.id) !== s || !s.run) return;
      const { cli } = s;
      void this.boxMachines
        .signedIn(this.machineOf(a), cli)
        .catch(() => null)
        .then((ok) => {
          if (this.signIns.get(a.id) !== s || this.signInCli(a) !== cli) return;
          if (ok) this.signedIn(a);
          else if (s.run) this.pollSignIn(a, s);
        });
    }, wait);
  }

  /** The sign-in's CLI exited: signed in, or the manager can start it again from their terminal. */
  private async signInEnded(a: PersistedAgent, s: SignIn, code: number) {
    if (this.signIns.get(a.id) !== s) return;
    s.run = null;
    if (s.poll) clearTimeout(s.poll);
    const { cli } = s;
    const ok = await this.boxMachines.signedIn(this.machineOf(a), cli).catch(() => null);
    if (this.signIns.get(a.id) !== s || s.run || this.signInCli(a) !== cli) return;
    if (ok) return this.signedIn(a);
    this.agentRt.get(a.id)?.terminal?.note(`Not signed in yet. 🔑 Sign in starts it again.`);
    this.appendLog(a, [{ kind: 'error', text: `🔑 ${cliLabel(s.cli)} didn't finish signing in${code > 0 ? ` (it exited with code ${code})` : ''}. 🔑 Sign in in their terminal starts it again.` }]);
  }

  /** Their CLI is signed in: the flag goes and the task it held starts (a sign-in still on screen gets a moment to finish). */
  private signedIn(a: PersistedAgent) {
    const s = this.signIns.get(a.id);
    const label = cliLabel(this.signInCli(a));
    this.signIns.delete(a.id);
    if (s?.poll) clearTimeout(s.poll);
    const run = s?.run;
    if (run) setTimeout(() => run.stop(), 3000);
    if (!a.needsSignIn) return;
    a.needsSignIn = false;
    this.appendLog(a, [{ kind: 'done', text: `✔ ${label} is signed in in their cloud machine.${s?.held ? ' Back to the task.' : ''}` }]);
    this.emitAgent(a);
    this.save();
    const held = s?.held;
    if (held) {
      a.startedAt = Date.now(); // the wait was the manager's: the watchdog doesn't count it
      setTimeout(held, run ? 3000 : 0);
    }
    else setTimeout(() => this.schedule(), 200);
  }

  /**
   * Is a cloud agent's CLI signed in? Looked at when their Box is set up, after a restart and when keys or their CLI
   * change. `fresh`: their CLI changed, so a sign-in for the old one stops.
   */
  private async checkSignIn(a: PersistedAgent, fresh = false) {
    const cli = this.signInCli(a);
    if (a.host !== 'box' || a.role === 'ceo' || !this.cloud.boxApi()) return;
    const s = this.signIns.get(a.id);
    if (fresh && s && s.cli !== cli) {
      s.run?.stop();
      s.run = null;
    }
    if (cli === 'opencode') return this.signedIn(a);
    const creds = await this.cloud.credentials(cli).catch(() => null);
    const ok = !creds ? null : creds.ownLogin ? await this.boxMachines.signedIn(this.machineOf(a), cli).catch(() => null) : true;
    if (!this.state.agents.includes(a) || a.host !== 'box' || cli !== this.signInCli(a)) return;
    if (ok === true) this.signedIn(a);
    else if (ok === false && !this.atWork(a)) this.holdForSignIn(a, cli, null);
  }

  /** POST /api/agents/:id/sign-in: start a cloud agent's sign-in (over) in their terminal: it ended, went stale or never started. */
  signIn(id: string) {
    const a = this.agent(id);
    if (a.host !== 'box') throw new HttpError(409, `${a.name} works on this computer: their coding agent signs in there.`);
    if (!a.needsSignIn) throw new HttpError(409, `${a.name}'s coding agent is signed in already.`);
    const s = this.signIns.get(a.id);
    if (s?.run) {
      // Start over: a link that went stale (Codex's code lasts 15 minutes) or a sign-in that went wrong.
      if (s.poll) clearTimeout(s.poll);
      s.run.stop();
      s.run = null;
    }
    this.terminalFor(a);
    void this.startSignIn(a);
    return this.agentView(a, false);
  }

  /** The demo's stand-in for a login that expired (POST /api/cloud/demo-expire): every cloud agent's Box is signed out. */
  expireSignIns() {
    const expire = this.backend.cloud.expireSignIns;
    if (!expire) throw new HttpError(404, 'Sign-ins can only be expired in the demo office.');
    expire();
    // Idle ones notice at once, as their next task's check would; working ones when their session fails.
    for (const a of this.state.agents) if (a.host === 'box' && !a.task) void this.checkSignIn(a);
  }

  testCloud() {
    return this.cloud.test();
  }

  deleteCloudOrphans() {
    if (this.stateLost) throw new HttpError(409, 'The office started from an older copy of its state, so these Boxes may have work of people it lost. Its next start saves that work and removes them.');
    return this.cloud.deleteOrphans((machine, boxId) => this.removeMachine(machine, null, 'box', boxId));
  }

  /** Every floor has at least one agent. */
  private ensureAgent(repo: PersistedRepo) {
    if (this.state.agents.some((a) => a.repoId === repo.id)) return;
    this.hireAgent(repo.id, {});
  }

  /** A name from the pool that no agent or waiting candidate has. */
  private freeName() {
    const taken = new Set([...this.state.agents.map((a) => a.name), ...this.state.requests.filter((r) => r.status === 'pending').map((r) => r.name)]);
    return NAMES.find((n) => !taken.has(n)) || `Agent ${this.state.agents.length + 1}`;
  }

  updateAgent(id: string, patch: { name?: string; model?: string; effort?: string; cli?: string; host?: string; look?: string; color?: string; hair?: string; style?: unknown }) {
    const agent = this.agent(id);
    const newHost = agent.role !== 'ceo' && (patch.host === 'box' || patch.host === 'local') ? patch.host : null;
    const cli = patch.cli === undefined ? agent.cli : agent.role === 'ceo' ? this.pickCeoCli(patch.cli) : isCli(patch.cli) ? patch.cli : '';
    const changed = cli !== agent.cli;
    const host = newHost ?? agent.host ?? 'local';
    if (changed || host !== (agent.host ?? 'local')) {
      // All of it before the move, which can't be taken back.
      if (changed && host === 'box' && (cli || this.state.settings.defaultCli) === 'opencode') throw new HttpError(400, `${agent.name} works in the cloud, where OpenCode can't run yet: move them to this computer first.`);
      const problem = (changed && cli && host !== 'box' && this.namedTrouble(cli)) || this.cannotStart({ host, cli });
      if (problem) throw new HttpError(400, problem);
    }
    if (newHost) this.moveAgent(agent, newHost, cli);
    if (changed && agent.role === 'ceo') debugLog('ceo', 'coding agent changed', { from: agent.cli, to: cli });
    agent.cli = cli;
    // Another coding agent in their Box has a login of its own (or needs one).
    if (changed && agent.host === 'box') void this.checkSignIn(agent, true);
    if (patch.name?.trim() && patch.name.trim() !== agent.name) {
      agent.name = patch.name.trim().slice(0, 24);
      agent.look = lookFor(agent.name);
    }
    if (LOOKS.includes(patch.look as AgentLook)) agent.look = patch.look as AgentLook;
    if (patch.color && /^#[0-9a-f]{6}$/i.test(patch.color)) agent.color = patch.color;
    if (patch.hair && /^#[0-9a-f]{6}$/i.test(patch.hair)) agent.hair = patch.hair;
    if (patch.style !== undefined) agent.style = cleanStyle(patch.style); // null: back to the seeded look
    if (patch.model !== undefined) agent.model = String(patch.model).trim();
    if (patch.effort !== undefined) agent.effort = EFFORTS.includes(patch.effort as EffortLevel) ? (patch.effort as EffortLevel) : '';
    this.save();
    this.emitAgent(agent);
  }

  /** The coding agent the manager picks for the CEO, unless it can't be. */
  private pickCeoCli(value: string): AgentCli {
    const choice = ceoCliChoice(value, (cli) => this.namedTrouble(cli));
    if ('cli' in choice) return choice.cli;
    debugLog('ceo', 'coding agent refused', { cli: value });
    throw new HttpError(400, choice.refusal);
  }

  fireAgent(id: string, force = false) {
    const a = this.agent(id);
    if (a.role === 'ceo') throw new HttpError(409, `${a.name} runs the company and can't be let go.`);
    if (!force && this.state.agents.filter((x) => x.repoId === a.repoId).length <= 1) {
      throw new HttpError(409, `${a.name} is the only agent on this floor, and every floor keeps at least one.`);
    }
    for (const r of this.state.requests.filter((x) => x.kind === 'let-go' && x.agentId === id && x.status === 'pending')) {
      this.decide(r, { status: 'approved', note: 'They were let go directly.', decidedBy: 'manager' });
    }

    // A desk being set up for them notices and gives up (prepare() checks the status), rather than start a session.
    if (BUSY.includes(a.status)) a.status = 'stopped';
    this.dropSignIn(id);
    this.agentRt.get(id)?.session?.stop();
    this.agentRt.get(id)?.terminal?.releaseIdle?.();
    this.agentRt.get(id)?.terminal?.dispose();
    void removeScreens(id);
    void fs.rm(terminalFile(id), { force: true }).catch(() => undefined);
    for (const q of this.state.qa) {
      if (q.qaAgentId === id && q.status === 'testing') this.setQa(q, { status: 'queued', qaAgentId: null });
      if (q.devAgentId === id) q.devAgentId = null;
      if (q.devAgentId === null && q.status === 'fixing') this.setQa(q, { status: 'failed' });
    }
    const repo = this.state.repos.find((r) => r.id === a.repoId);
    if (repo) {
      const slug = this.agentSlug(a);
      const main = this.backend.mainDir(repo.fullName); // now: a disconnect points the floor elsewhere before this runs
      void this.releaseDesk(a, repo)
        .then<unknown>(() => (a.machine ? this.removeMachine(a.machine, a.name, a.host ?? 'local') : this.backend.removeDesk(repo.fullName, slug, main)))
        .catch(() => undefined)
        .then(() => this.sweepFloor(repo.id));
    }
    this.state.agents = this.state.agents.filter((x) => x.id !== id);
    applyLedger(this.state.progress, { kind: 'let-go', agentId: id });
    this.agentRt.delete(id);
    this.seenActivity.delete(id);
    this.shownActivity.delete(id);
    this.save();
    this.broadcast({ type: 'agentRemoved', agentId: id });
  }

  stopAgent(id: string) {
    const a = this.agent(id);
    if (!BUSY.includes(a.status)) return;
    this.cutSetUp(a);
    a.status = 'stopped';
    a.lastError = 'Stopped by manager';
    this.appendLog(a, [{ kind: 'manager', text: '■ Manager stopped this session.' }]);
    this.giveUpHeld(a);
    this.agentRt.get(id)?.session?.stop();
    this.emitAgent(a);
    this.save();
  }

  /** An agent whose CLI kept working through the office's restart: the office follows its session again. */
  private reattachSession(a: PersistedAgent, kept: ReconnectedCli) {
    const repo = this.state.repos.find(({ id }) => id === a.repoId);
    if (!repo) return;
    // The running CLI says whose session it is: the agent's record may still name the one before, or none yet.
    a.sessionId = kept.resumeId ?? (a.sessionCli === kept.cli ? a.sessionId : null);
    a.sessionCli = kept.cli;
    this.appendLog(a, [{ kind: 'system', text: '↻ The office restarted; their CLI kept working and the office is following it again.' }]);
    this.startAgentSession(a, repo, this.deskOf(a, repo), '', '', a.sessionId ?? undefined, undefined, 'reattach');
  }

  /** The manager pressed Esc in the agent's terminal and the CLI stopped its turn: a Stop that leaves the CLI to them. */
  private interrupted(a: PersistedAgent) {
    if (!BUSY.includes(a.status)) return;
    a.status = 'stopped';
    a.lastError = 'Interrupted in the terminal';
    this.appendLog(a, [{ kind: 'manager', text: '■ Interrupted in the terminal. Type there to carry on.' }]);
  }

  resetAgent(id: string) {
    const a = this.agent(id);
    if (BUSY.includes(a.status)) throw new HttpError(409, `${a.name} is busy; stop them first`);
    for (const q of this.state.qa) {
      if (q.qaAgentId === id && q.status === 'testing') this.setQa(q, { status: 'queued', qaAgentId: null });
      if (q.devAgentId === id && q.status === 'fixing') this.setQa(q, { status: 'failed' });
    }
    this.agentRt.get(id)?.terminal?.releaseIdle?.();
    this.nextRun(a); // a stopped session may still have to report
    this.clearTask(a);
    this.appendLog(a, [{ kind: 'system', text: '↺ Cleared desk. Ready for new work.' }]);
    this.save();
  }

  private issueTaken(repo: PersistedRepo, n: number) {
    return issueTaken(
      n,
      this.state.agents.filter((a) => a.repoId === repo.id),
      this.repoRt.get(repo.id)?.pulls ?? [],
      Date.now(),
    );
  }

  private ensureSlot() {
    if (this.slotsFull()) {
      throw new HttpError(429, `All ${this.state.settings.sessionLimit} session slots are busy. Raise or clear the session limit in the manager's console, or wait.`);
    }
  }

  /** `waitForDeps`: refuse an issue that still waits for open ones (a sticky carried to a desk; the console may override). */
  async assign(agentId: string, issueNumber: number, note?: string, waitForDeps = false) {
    const a = this.agent(agentId);
    const repo = this.repo(a.repoId);
    if (a.role === 'ceo') throw new HttpError(400, `${a.name} runs the company; give issues to the agents on the floors.`);
    this.checkCanWork(a);
    this.ensureSlot();
    const issues = this.repoRt.get(repo.id)?.issues ?? [];
    const issue = issues.find((i) => i.number === issueNumber);
    if (!issue) throw new HttpError(404, `Issue #${issueNumber} is not open on ${repo.fullName}`);
    const waits = waitForDeps ? blockers(issue.body, new Set(issues.map((i) => i.number))) : [];
    if (waits.length) throw new HttpError(409, waitsMessage(issueNumber, waits));
    const holder = this.state.agents.find((x) => x.id !== a.id && x.repoId === repo.id && x.issueNumber === issueNumber && BUSY.includes(x.status));
    if (holder) throw new HttpError(409, `${holder.name} is already working on #${issueNumber}`);
    if (this.isHeld(repo.id, issueNumber)) {
      // Assigned by hand: its wait after its PR closed is over.
      this.state.held = this.state.held.filter((h) => !(h.repoId === repo.id && h.issue === issueNumber));
      this.emitRepo(repo);
    }
    void this.runTask(a, repo, issue, note);
    return this.agentView(a, false);
  }

  private port(a: PersistedAgent) {
    return 5200 + (parseInt(a.id.slice(0, 4), 16) % 700);
  }

  private linkedRepos(repo: PersistedRepo) {
    return repo.links.map((id) => this.state.repos.find((r) => r.id === id)).filter((r): r is PersistedRepo => !!r);
  }

  /**
   * How an agent's next session runs: the CLI in their terminal (the terminal runtime), or Claude Code through the
   * SDK; and whose conversation it leaves behind (nextSession's `dropped`).
   */
  private sessionRuntime(agent: PersistedAgent, resume?: string, mode: SessionMode = null): { dropped: AgentCli | null; how: { terminal?: AgentTerminal; cli?: AgentCli; label?: string; resumeSessionId?: string } } {
    // A cloud agent's CLI always runs in a terminal: their Box's, which needs nothing from this computer.
    const inTerminal = agent.host === 'box' || (this.state.settings.runtime === 'terminal' && this.backend.terminals);
    // One that can't start here any more (an OpenCode 1) would refuse to carry on: they begin again with their own.
    const goesOn = mode === 'carry-on' && !!resume && !!agent.sessionCli && (agent.host === 'box' || !this.cliTrouble(agent.sessionCli));
    const { cli, resume: resumeSessionId, dropped } = nextSession(agent, { defaultCli: this.state.settings.defaultCli, inTerminal, resume, keep: goesOn || mode === 'typed' || mode === 'reattach' });
    if (!inTerminal) return { dropped, how: { resumeSessionId } };
    const what = agent.role === 'ceo' ? agent.issueTitle : agent.task === 'qa' ? `QA · PR #${agent.prNumber}` : agent.task === 'fix' ? `fixing PR #${agent.prNumber}` : agent.issueNumber ? `#${agent.issueNumber} ${agent.issueTitle ?? ''}` : null;
    return { dropped, how: { terminal: this.terminalFor(agent), cli, label: `${agent.name}${what ? ` · ${what}` : ''}`.slice(0, 80).trim(), resumeSessionId } };
  }

  /** Says in the agent's log that their last conversation is left behind. */
  private noteFreshSession(agent: PersistedAgent, dropped: AgentCli | null, cli: AgentCli = 'claude') {
    if (!dropped) return;
    this.appendLog(agent, [{ kind: 'system', text: `↺ Their last session was ${cliLabel(dropped)}'s: they start a new one with ${cliLabel(cli)}.` }]);
    debugLog('clis', 'fresh session after a coding-agent switch', { agentId: agent.id, from: dropped, to: cli });
  }

  /** The model to ask for (the Agent SDK runs Claude Code). '' lets another coding agent use its own default. */
  private modelFor(a: PersistedAgent, cli: AgentCli | undefined) {
    return effectiveModel(a.model, cli ?? 'claude', this.state.settings, DEFAULT_MODEL);
  }

  // ---------- terminals ----------

  private async loadTerminal(agentId: string): Promise<AgentTerminal | null> {
    if (!(await fs.stat(terminalFile(agentId)).catch(() => null))) return null;
    const t = this.newTerminal(agentId);
    await t.load(terminalFile(agentId));
    return t;
  }

  /** The agent's terminal, made the first time they run in the terminal runtime. */
  private terminalFor(a: PersistedAgent): AgentTerminal {
    const rt = this.agentRt.get(a.id)!;
    rt.terminal ??= this.newTerminal(a.id);
    return rt.terminal;
  }

  private newTerminal(agentId: string) {
    const t = new AgentTerminal();
    // Typed at a CLI waiting at its prompt after its task: a follow-up, which starts synchronously when it can.
    t.onIdlePrompt = (text) => {
      const run = this.agentRt.get(agentId)?.run;
      const follow = () => {
        if (this.agentRt.get(agentId)?.run !== run) return; // on to something else, which closes that CLI or follows it
        void this.message(agentId, text, 'terminal').catch(() => {
          // Refused while the office still looks at what their last turn left. A Box's CLI is at it by then (here, it isn't sent): followed in a moment.
          const agent = this.state.agents.find((candidate) => candidate.id === agentId);
          if (agent?.host === 'box' && BUSY.includes(agent.status)) setTimeout(follow, 1000);
        });
      };
      follow();
      return !!this.agentRt.get(agentId)?.session;
    };
    t.onIdleRefusal = (reason) => {
      const agent = this.state.agents.find((candidate) => candidate.id === agentId);
      if (agent) this.appendLog(agent, [{ kind: 'error', text: denialLine(reason) }]);
    };
    return t;
  }

  private async saveTerminals(all = false) {
    for (const [id, rt] of this.agentRt) {
      if (rt.terminal && (all || rt.terminal.dirty)) await rt.terminal.save(terminalFile(id)).catch((err) => console.warn('could not save a terminal', err));
    }
  }

  /** A browser opened an agent's terminal (/ws/term?agent=<id>). */
  attachTerminal(agentId: string, ws: WebSocket) {
    const a = this.state.agents.find((x) => x.id === agentId);
    // Opening the terminal of a cloud agent who waits for a sign-in (at their desk, or 🔑 Sign in) starts one if none runs.
    if (a?.needsSignIn && a.host === 'box') {
      this.terminalFor(a);
      void this.startSignIn(a);
    }
    const t = this.agentRt.get(agentId)?.terminal;
    if (!t) return ws.close(4404, 'That agent has no terminal');
    t.attach(ws);
  }

  private buildSystemAppend(a: PersistedAgent, repo: PersistedRepo, cwd: string, branch: string, fixing?: { pr: number; headRef: string }, deps?: DepsOutcome) {
    return devSystemPrompt({ agent: a, repo, port: this.port(a), cwd, branch, linked: this.linkedDirs(repo, a), fixing, depsLine: depsPromptLine(deps) });
  }

  /** The floor's linked repos where the agent reads them: the floor checkouts here, or their copies in a cloud agent's Box. */
  private linkedDirs(repo: PersistedRepo, a?: PersistedAgent) {
    return this.linkedRepos(repo).map((r) => ({ fullName: r.fullName, dir: a?.host === 'box' ? boxLinkedDir(r.fullName) : this.backend.mainDir(r.fullName) }));
  }

  /** What an agent is told on a task, previewed with placeholders for the task's details. */
  agentPrompt(id: string): AgentPromptView {
    const a = this.agent(id);
    if (a.role === 'ceo') return ceoPromptPreview(ceoSystemPrompt(this.ceoPromptInput(a)));
    const repo = this.repo(a.repoId);
    return agentPromptPreview({ agent: a, repo, port: this.port(a), slug: slugify(a.name), linked: this.linkedDirs(repo, a) });
  }

  private beginTask(a: PersistedAgent, patch: Partial<PersistedAgent>, banner: string, preparing: string) {
    const rt = this.agentRt.get(a.id)!;
    this.nextRun(a);
    this.dropping.delete(a.id);
    Object.assign(a, {
      status: 'preparing' as AgentStatus,
      startedAt: Date.now(),
      endedAt: null,
      costUsd: 0,
      turns: 0,
      lastError: null,
      unsaved: null,
      ...patch,
    });
    rt.screenshot = null;
    rt.browserUrl = null;
    rt.shots = [];
    void removeScreens(a.id);
    this.appendLog(a, [
      { kind: 'system', text: '' },
      { kind: 'system', text: `━━━ ${banner} ━━━` },
      { kind: 'system', text: preparing },
    ]);
    this.emitAgent(a);
    this.save();
  }

  /** Which of the agent's tasks and session starts this is, counted since the office started. */
  private runOf(agent: PersistedAgent) {
    return this.agentRt.get(agent.id)?.run;
  }

  /** Whatever was still being set up for the agent is over: this comes in its place. */
  private nextRun(agent: PersistedAgent) {
    const rt = this.agentRt.get(agent.id);
    if (!rt) return undefined;
    rt.session = null; // one still winding down takes no more messages, and its result is a late one (lateResult)
    rt.currentTool = null;
    rt.starting = undefined;
    rt.run = (rt.run ?? 0) + 1;
    return rt.run;
  }

  private prRunOf(agent: PersistedAgent): PrRun | null {
    const { task } = agent;
    const rec = task === 'qa' || task === 'fix' ? this.state.qa.find((record) => record.repoId === agent.repoId && record.prNumber === agent.prNumber) : undefined;
    return rec && (task === 'qa' || task === 'fix') ? { rec, task } : null;
  }

  /**
   * That task is still being set up. The agent may have been stopped meanwhile, or stopped and given another task, which is
   * being set up as well.
   */
  private underWay(agent: PersistedAgent, run: number | undefined) {
    return agent.status === 'preparing' && this.runOf(agent) === run;
  }

  /** A run let go before its session started. Its PR, if it has one, goes back in line. */
  private giveUpRun(agent: PersistedAgent, run: number | undefined, prRun: PrRun | null): void {
    if (prRun && this.stillHas(agent, run, prRun)) this.setQa(prRun.rec, prRun.task === 'qa' ? { status: 'queued', qaAgentId: null } : { status: 'failed' });
    this.abandoned(agent, run);
  }

  /** The result of a session that was stopped, its agent given another task before it came: only its cost and its PR are left to see to. */
  private lateResult(agent: PersistedAgent, repo: PersistedRepo, run: number | undefined, prRun: PrRun | null, result: SessionResult) {
    const now = Date.now();
    recordCost(this.state.ops, repo.id, result.costUsd, now);
    this.ledger({ kind: 'session', agentId: agent.id, key: `${agent.id}:late:${now}`, costUsd: result.costUsd, turns: result.turns });
    if (!BUSY.includes(agent.status)) this.clearOut(agent, repo); // a new task's set-up does it itself
    if (!prRun || !this.stillHas(agent, run, prRun)) return;
    if (prRun.task === 'qa') this.qaStopped(prRun.rec);
    else this.setQa(prRun.rec, { status: 'failed' });
  }

  /** The PR is still marked as this run's: nobody else has it, nor a newer run of the same agent. */
  private stillHas(agent: PersistedAgent, run: number | undefined, { rec, task }: PrRun) {
    const held = task === 'qa' ? rec.status === 'testing' && rec.qaAgentId === agent.id : rec.status === 'fixing' && rec.devAgentId === agent.id;
    const newer = this.runOf(agent) !== run && agent.task === task && agent.prNumber === rec.prNumber;
    return this.state.qa.includes(rec) && held && !newer;
  }

  /** The manager stopped a PR's QA: what happens to it is theirs to decide. */
  private qaStopped(rec: QaRecord) {
    this.setQa(rec, { status: 'needs-human', qaAgentId: null, sessionFailures: rec.sessionFailures + (this.limited() ? 0 : 1), summary: QA_STOPPED, escalated: true });
  }

  /** The Upstash account where a cloud agent's Box, if they have one, isn't known to be saved (savedOn): null when it's fine to reset. Which Box that is, prepareDesk checks. */
  private unsavedOn(a: PersistedAgent) {
    const account = a.host === 'box' ? this.cloud.account() : null;
    return account?.id === a.savedOn?.account ? null : account;
  }

  /** Saves what a cloud agent's Box on that account still has of work nobody goes on with. Throws while it can't: a new desk would wipe it, so their task waits. */
  private async saveOldWork(a: PersistedAgent, account: NonNullable<ReturnType<Cloud['account']>>) {
    const { patches, leftOut, problem, box } = await this.boxMachines.saveWork(this.machineOf(a), account.api);
    if (patches.length) this.postMessage('office', `🧳 Work in ${a.name}'s cloud machine that was on no GitHub branch is saved in ${path.dirname(patches[0])}.`);
    if (problem) throw new CloudError(`Old work in ${a.name}'s cloud machine could not be saved, and a new desk would wipe it. The next task they get tries again. To go on without that machine, clear their desk and move them to this computer: it stays. (${oneLine(problem)})`, 'other');
    if (leftOut.length) this.postMessage('office', `⚠️ Some work in ${a.name}'s cloud machine is not saved, and a new desk there removes it: ${firstOf(leftOut)}.`);
    a.savedOn = { account: account.id, box };
    this.save();
  }

  /** Sets the desk up once the work in the Box it will be in is saved: another one than was saved is saved first. */
  private async onceSaved(agent: PersistedAgent, run: number | undefined, prepareDesk: () => Promise<string>): Promise<string> {
    for (;;) {
      for (let account = this.unsavedOn(agent); account && this.underWay(agent, run); account = this.unsavedOn(agent)) await this.saveOldWork(agent, account);
      // From here to the desk nothing is awaited: another Upstash key saved in between would be another Box, not saved yet.
      if (!this.underWay(agent, run)) throw new Error('let go'); // and maybe moved: their machine is another one by now
      const cwd = await prepareDesk().catch((error) => {
        if (!(error instanceof UnsavedBox)) throw error;
        delete agent.savedOn; // theirs is gone, or another key was saved meanwhile
        return null;
      });
      if (cwd !== null) return cwd;
    }
  }

  /**
   * job: the PR fix or QA run this desk is for; if the desk can't be set up, the PR pays for it, not the agent.
   * base.head: the commit the desk has to be on. The branch may have moved since the office looked (GitHub updates one in
   * its own time, say), and then this desk is no good: the PR is handed out again, with its new commit.
   */
  private async prepare(a: PersistedAgent, repo: PersistedRepo, base: { pr?: number; head?: string }, branch: string, job?: PrepJob): Promise<{ cwd: string; deps: DepsOutcome } | null> {
    const run = this.runOf(a);
    try {
      if (this.repoRt.get(repo.id)?.cloneStatus !== 'ready') await this.cloneRepo(repo.id);
      const note = (text: string) => this.appendLog(a, [{ kind: 'system', text }]);
      // One at a time: what a run let go still does there (a checkout, an install) must not hit the desk of the one after it.
      const rt = this.agentRt.get(a.id);
      const desk = (rt?.desk ?? Promise.resolve()).then(async () => {
        if (!this.underWay(a, run)) return null;
        const cwd = await setUpDesk(rt?.terminal, {
          release: () => this.releaseDesk(a, repo),
          prepare: () => this.onceSaved(a, run, () => this.machinesFor(a).prepareDesk(this.machineOf(a), repo.fullName, { defaultBranch: repo.defaultBranch, pr: base.pr }, branch, note)),
        });
        this.deskAlerts.delete(a.id);
        if (rt) rt.halfDesk = false;
        const head = base.head && (await this.machinesFor(a).head(this.machineOf(a), repo.fullName));
        if (!this.underWay(a, run)) return null;
        if (head !== base.head) throw new Error(`the desk is at commit ${head?.slice(0, 7)} instead of ${base.head?.slice(0, 7)}: the PR moved meanwhile`);
        if (job) this.prepStrikes.delete(prepKey(repo.id, job.rec.prNumber, job.task));
        // Outside the repo's git lock, so other desks keep checking out meanwhile. A failed install never fails the task.
        return { cwd, deps: await this.installDeps(a, cwd, repo) };
      });
      if (rt) rt.desk = desk.catch(() => undefined);
      const ready = await desk;
      return this.underWay(a, run) ? ready : this.abandoned(a, run); // stopped or fired while preparing, or its issue or PR closed
    } catch (err) {
      if (!this.underWay(a, run)) return this.abandoned(a, run);
      // Upstash refusing or unreachable is the cloud's trouble, not the PR's: it goes back in line without a strike.
      const cloud = err instanceof CloudError;
      if (job && !cloud) {
        this.jobDeskFailed(a, repo, job, (err as Error).message);
        return null;
      }
      if (job) {
        if (this.state.qa.includes(job.rec)) this.setQa(job.rec, job.task === 'fix' ? { status: 'failed', devAgentId: job.author } : { status: 'queued', qaAgentId: null, updatedAt: job.queuedAt });
        this.clearTask(a);
      }
      a.status = 'error';
      a.endedAt = Date.now();
      a.lastError = (err as Error).message;
      this.appendLog(a, [{ kind: 'error', text: `✗ ${a.lastError}` }]);
      if (this.deskAlerts.get(a.id) !== a.lastError) {
        // Once per agent and error: retries that fail the same way don't ring the phone again.
        this.deskAlerts.set(a.id, a.lastError);
        this.postMessage('office', `⚠️ ${a.name}'s desk couldn't be set up: ${a.lastError.slice(0, 240)}`);
      }
      this.emitAgent(a);
      this.save();
      return null;
    }
  }

  /**
   * A desk couldn't be set up for a PR's fix or QA run (#199). Nothing ran, so the agent is free again at once. The PR
   * is handed out again; after repeated failures it sits out a while (one phone message), and in time needs the manager.
   */
  private jobDeskFailed(a: PersistedAgent, repo: PersistedRepo, job: PrepJob, error: string) {
    const { rec, task } = job;
    this.appendLog(a, [
      { kind: 'error', text: `✗ ${error}` },
      { kind: 'system', text: `Nothing ran, so ${a.name} is free for other work.` },
    ]);
    this.clearTask(a);
    this.save();
    if (!this.state.qa.includes(rec)) return;
    const key = prepKey(repo.id, rec.prNumber, task);
    const step = prepFailure(this.prepStrikes.get(key), rec.sessionFailures, task === 'fix' ? MAX_FIX_FAILURES : MAX_QA_FAILURES, Date.now());
    this.prepStrikes.set(key, step.strikes);
    const needsHuman = step.next === 'needs-human';
    this.setQa(rec, {
      ...(task === 'fix' ? { status: needsHuman ? 'needs-human' : 'failed', devAgentId: job.author } : needsHuman ? { status: 'needs-human', qaAgentId: null } : { status: 'queued', qaAgentId: null, updatedAt: job.queuedAt }), // a tester's PR keeps its place in line
      sessionFailures: step.sessionFailures,
      ...(needsHuman ? { mergeNote: "its desk couldn't be set up", stuckWhy: "its desk couldn't be set up", escalated: true } : {}), // no CEO tool fixes a desk: straight to the manager
    });
    if (step.next === 'retry') return;
    const what = task === 'fix' ? 'fix' : 'QA run';
    const why = `desks couldn't be set up for its ${what} twice in a row: ${error.slice(0, 240)}`;
    this.postMessage(
      'office',
      needsHuman
        ? `⚠️ PR #${rec.prNumber} on ${repo.fullName} needs you: ${why}`
        : `⚠️ PR #${rec.prNumber} on ${repo.fullName} waits ${Math.round(PREP_HOLD_MS / 60_000)} minutes before anyone tries its ${what} again: ${why}`,
    );
  }

  private clearPrepStrikes(repoId: string, prNumber: number) {
    for (const task of ['fix', 'qa'] as const) this.prepStrikes.delete(prepKey(repoId, prNumber, task));
  }

  /** The desk's dependencies, shown on the agent's card ("Installing dependencies") while npm runs. */
  private async installDeps(a: PersistedAgent, cwd: string, repo: PersistedRepo): Promise<DepsOutcome> {
    const rt = this.agentRt.get(a.id);
    const stop = new AbortController();
    if (rt) rt.install = stop;
    const cb = {
      signal: stop.signal,
      log: (lines: string[]) => this.appendLog(a, lines.map((text) => ({ kind: text.startsWith('⚠') ? 'error' : 'system', text }) as LogEntry)),
      installing: () => {
        if (!rt) return;
        rt.currentTool = INSTALL_STEP;
        this.emitAgent(a);
      },
    };
    try {
      // A cloud agent's dependencies are installed in their Box, outside this computer's install limit.
      return await (a.host === 'box' ? this.boxMachines.installDeps(this.machineOf(a), repo.fullName, cb) : this.backend.installDeps(cwd, cb));
    } finally {
      if (rt?.install === stop) rt.install = undefined;
      if (rt?.currentTool === INSTALL_STEP) {
        rt.currentTool = null;
        this.emitAgent(a);
      }
    }
  }

  private async runTask(a: PersistedAgent, repo: PersistedRepo, issue: IssueInfo, note?: string) {
    const branch = devBranch(issue.number, slugify(a.name));
    this.beginTask(
      a,
      { task: 'issue', issueNumber: issue.number, issueTitle: issue.title, branch, prNumber: null, prUrl: null, sessionId: null },
      `Issue #${issue.number}: ${issue.title}`,
      `Preparing worktree on ${branch}…`,
    );
    const run = this.runOf(a);
    // GitHub's word, not the last sync's: an issue closed since then isn't started.
    const live = await this.backend.issueState(repo.fullName, issue.number).catch(() => null);
    if (!this.underWay(a, run)) return void this.abandoned(a, run);
    const rt = this.repoRt.get(repo.id);
    if (rt && !stillOpen({ kind: 'issue', number: issue.number }, this.floorState(rt), live)) {
      this.appendLog(a, [{ kind: 'system', text: `Issue #${issue.number} is closed; nothing to do.` }]);
      this.clearTask(a);
      this.learnIssueClosed(repo, issue.number);
      return;
    }
    const desk = await this.prepare(a, repo, {}, branch);
    if (!desk) return;
    const { cwd } = desk;

    const prompt = [
      `Please resolve GitHub issue #${issue.number}: ${issue.title}`,
      `URL: ${issue.url}`,
      issue.labels.length ? `Labels: ${issue.labels.join(', ')}` : '',
      '',
      issue.body?.trim() || '(The issue has no description.)',
      note ? `\nNote from the manager: ${note}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    this.startAgentSession(a, repo, cwd, prompt, this.buildSystemAppend(a, repo, cwd, branch, undefined, desk.deps));
  }

  private startAgentSession(
    a: PersistedAgent,
    repo: PersistedRepo,
    cwd: string,
    prompt: string,
    systemAppend: string,
    resumeSessionId?: string,
    outputSchema?: Record<string, unknown>,
    /** message: the manager's follow-up; typed: one they typed at the CLI; reattach: follow the CLI that kept working through a restart. */
    mode: SessionMode = null,
  ) {
    const rt = this.agentRt.get(a.id);
    if (!rt || !this.state.agents.includes(a)) return; // let go meanwhile
    const run = this.nextRun(a);
    // Theirs until a conversation has it (below): a Box or a desk can take a while to be ready.
    if (mode !== 'reattach') a.unsaved = mode === 'message' ? prompt : null;
    // A cloud agent's session runs in their Box: it's awake and set up, their linked repos fetched there, and their
    // credentials resolved first. (Following a CLI that kept working there needs none of that.)
    if (a.host === 'box' && mode !== 'reattach') {
      const prRun = this.prRunOf(a);
      // A follow-up is at work from here on: nothing else starts meanwhile, a Stop counts, and a restart goes on with it.
      if (!BUSY.includes(a.status)) a.status = 'working';
      this.activity.set(a.id, Date.now());
      this.emitAgent(a);
      const stillOn = () => this.runOf(a) === run && BUSY.includes(a.status);
      const closeCli = mode === 'typed' ? rt.terminal?.releaseIdle : null; // already at what the manager typed
      const letGo = () => {
        if (closeCli && rt.terminal?.releaseIdle === closeCli) void closeCli(); // else it ended, or a newer session is at it
        this.giveUpRun(a, run, prRun);
      };
      const cli = this.sessionRuntime(a, resumeSessionId, mode).how.cli ?? 'claude';
      const note = (text: string) => this.appendLog(a, [{ kind: 'system', text }]);
      void Promise.resolve(rt.desk)
        .then(() => {
          if (!stillOn()) throw new Error('let go'); // and maybe moved: getting a Box ready would make a new one
          return this.boxTarget(a, cli, repo.browserTesting, mode !== 'typed');
        })
        .then(async (box) => {
          if (!stillOn()) return letGo();
          const linked = await this.boxMachines.linkRepos(this.machineOf(a), this.linkedRepos(repo).map((r) => r.fullName), note).catch(() => []);
          if (!stillOn()) return letGo();
          // Another coding agent was picked meanwhile: this one's credentials and sign-in check aren't theirs.
          if ((this.sessionRuntime(a, resumeSessionId, mode).how.cli ?? 'claude') !== cli) return this.startAgentSession(a, repo, cwd, prompt, systemAppend, resumeSessionId, outputSchema, mode);
          this.launchSession(a, repo, cwd, prompt, systemAppend, resumeSessionId, outputSchema, mode, box, linked);
        })
        .catch((err) => {
          if (!stillOn()) return letGo();
          rt.starting = undefined; // their task may wait a long time for a sign-in
          if (err instanceof SignInNeeded) return this.holdForSignIn(a, err.cli, () => this.startAgentSession(a, repo, cwd, prompt, systemAppend, resumeSessionId, outputSchema, mode), { goesOn: mode === 'carry-on' && a.sessionCli === err.cli });
          const why = redact(oneLine(err), this.secrets());
          this.appendLog(a, [{ kind: 'error', text: `✗ ${why}` }]);
          void this.onFinished(a, repo, { ok: false, text: '', costUsd: 0, turns: 0, errors: [why] });
        });
      return;
    }
    this.launchSession(a, repo, cwd, prompt, systemAppend, resumeSessionId, outputSchema, mode);
  }

  private launchSession(
    a: PersistedAgent,
    repo: PersistedRepo,
    cwd: string,
    prompt: string,
    systemAppend: string,
    resumeSessionId: string | undefined,
    outputSchema: Record<string, unknown> | undefined,
    mode: SessionMode,
    box?: BoxTarget,
    linked?: string[],
  ) {
    const rt = this.agentRt.get(a.id);
    if (!rt || !this.state.agents.includes(a)) return; // let go meanwhile
    // A session started in a folder that's gone dies at once (Windows exit 267): set the desk up again first. (A Box's
    // desk is taken to be there: looking would wake it.)
    if (a.host !== 'box' && sessionStart(!rt.halfDesk && this.backend.deskExists(cwd), mode === 'typed' || mode === 'reattach' ? mode : null) === 'prepare') {
      const machine = a.machine;
      // An agent who moved to their machine meanwhile can't resume a session from their old desk (machineOf).
      void this.restoreDesk(a, repo).then((dir) => dir && this.startAgentSession(a, repo, dir, prompt, systemAppend, a.machine === machine ? resumeSessionId : undefined, outputSchema, mode));
      return;
    }
    a.status = 'working';
    this.activity.set(a.id, Date.now());
    const { run } = rt;
    const prRun = this.prRunOf(a);
    const { how, dropped } = this.sessionRuntime(a, resumeSessionId, mode);
    this.noteFreshSession(a, dropped, how.cli);
    const ran = { cli: how.cli ?? 'claude', saved: !!how.resumeSessionId };
    rt.ran = ran;
    const linkedDirs = linked ?? (a.host === 'box' ? [] : this.linkedRepos(repo).map((linkedRepo) => this.backend.mainDir(linkedRepo.fullName)));
    const machineEnv = this.machineEnv(a);
    this.emitAgent(a);
    const active = (entries: LogEntry[]) => {
      if (entries.some((e) => e.kind !== 'manager')) this.activity.set(a.id, Date.now());
    };
    rt.session = this.backend.startSession(
      {
        cwd,
        prompt,
        systemAppend,
        model: this.modelFor(a, how.cli),
        effort: a.effort || this.state.settings.defaultEffort,
        browserTesting: repo.browserTesting,
        additionalDirectories: linkedDirs,
        role: a.role,
        task: a.task,
        rules: sessionRules({ role: a.role, task: a.task, defaultBranch: repo.defaultBranch, workDir: cwd, temp: machineEnv?.TMP ?? (a.host === 'box' ? '/tmp' : null), readOnlyDirs: linkedDirs }),
        env: machineEnv,
        outputSchema,
        ...(box ? { box } : {}),
        // An agent's CLI stays at its prompt after building or fixing, for the manager and for follow-ups; after QA it
        // closes, so the next QA run of that PR is a fresh session.
        keepAlive: a.task !== 'qa',
        typed: mode === 'typed',
        reattach: mode === 'reattach',
        agentId: a.id,
        ...how,
      },
      {
        log: (entries) => {
          active(entries);
          this.appendLog(a, entries);
        },
        tool: (name) => {
          if (rt.run !== run) return; // late, like its result: the agent has another task
          this.activity.set(a.id, Date.now());
          if (rt.currentTool === name) return;
          rt.currentTool = name;
          this.emitAgent(a);
        },
        sessionId: (id) => {
          if (rt.run !== run) return;
          ran.saved = !!id;
          if (id) a.unsaved = null;
          a.sessionId = id;
          a.sessionCli = id ? ran.cli : null;
          this.save(); // an office that crashed goes on with a CLI only if it finds its agent at work, on that conversation
        },
        browserUrl: (url) => {
          if (rt.run !== run) return;
          rt.browserUrl = url;
          this.emitAgent(a);
        },
        screenshot: (data, mime) => {
          if (rt.run !== run) return;
          const at = Date.now();
          rt.screenshot = { data, mime, at };
          rt.shots.push({ data, mime, url: rt.browserUrl, at });
          if (rt.shots.length > 12) rt.shots.shift();
          this.broadcast({ type: 'screen', agentId: a.id, url: rt.browserUrl, at });
          void removeScreens(a.id)
            .then(() => fs.mkdir(SCREENS_DIR, { recursive: true }))
            .then(() => fs.writeFile(screenFile(a.id, mime), data))
            .catch((err) => console.warn('could not save screenshot', err));
        },
        limited: (at) => this.pauseForLimit(at),
        usageWarning: (info) => this.paceForWarning(info),
        finished: (result) => {
          if (result.cliRefused) {
            // It was replaced since the office looked: nobody else should try it meanwhile.
            this.refusedClis.set(how.cli ?? 'claude', result.errors.join('; '));
            void this.lookForClis();
          }
          if (rt.run !== run) return this.lateResult(a, repo, run, prRun, result);
          // A cloud agent's CLI whose login expired: the task carries on once it's signed in again, in the same
          // conversation if it has one to resume yet.
          const again = () => {
            if (ran.saved && a.sessionId && !result.unheard) return this.startAgentSession(a, repo, cwd, SIGNED_IN_AGAIN, systemAppend, a.sessionId, outputSchema, 'carry-on');
            if (mode !== 'reattach') return this.startAgentSession(a, repo, cwd, a.unsaved ?? prompt, systemAppend, resumeSessionId, outputSchema, mode);
            a.status = 'idle'; // followed after a restart, which knows no prompt but the manager's message
            if (a.unsaved) return void this.sendAgain(a, a.unsaved).catch((err) => console.warn(`could not resume ${a.name}`, err));
            this.requeue(a, 'signed in again, with no conversation to go on with');
          };
          if (a.host === 'box' && result.signedOut) void this.signedOutMidTask(a, repo, result, how.cli ?? 'claude', again);
          else void this.onFinished(a, repo, result, mode === 'message');
        },
      },
    );
  }

  /** A cloud agent's session that ended because their CLI's login is gone (cliRunner's signedOut). */
  private async signedOutMidTask(a: PersistedAgent, repo: PersistedRepo, result: SessionResult, cli: AgentCli, again: () => void) {
    const rt = this.agentRt.get(a.id);
    if (!rt || !this.state.agents.includes(a)) return;
    rt.session = null; // over: a message would be lost there
    rt.currentTool = null;
    const run = this.runOf(a);
    const prRun = this.prRunOf(a);
    const creds = cli === 'opencode' ? null : await this.cloud.credentials(cli).catch(() => null);
    const stillOn = () => this.runOf(a) === run && a.status !== 'stopped' && !this.dropping.has(a.id) && a.host === 'box';
    if (cli !== 'opencode' && creds?.ownLogin && stillOn()) {
      // The login its servers turned away is forgotten, so the Box reads as signed out until the manager signs it in again.
      const signedOut = this.boxMachines.signOut(this.machineOf(a), cli).catch(() => undefined);
      rt.desk = Promise.all([rt.desk, signedOut]); // whatever they do next looks at their login after it
      await signedOut;
    }
    if (!this.state.agents.includes(a)) return; // fired
    if (this.runOf(a) !== run) return this.lateResult(a, repo, run, prRun, result);
    if (cli === 'opencode' || !creds?.ownLogin || !stillOn()) {
      // A key from Settings that was turned away has nothing to sign in here: the session failed like any other.
      const errors = creds && !creds.ownLogin ? [`${cliLabel(cli)} turned the key it was given away: check it in Settings → Cloud agents.`] : result.errors;
      return this.onFinished(a, repo, { ...result, errors });
    }
    if (this.silenced.delete(a.id)) return; // the demo's pretend restart cut it off: reconciled like after a real one
    a.costUsd += result.costUsd;
    a.turns += result.turns;
    recordCost(this.state.ops, repo.id, result.costUsd, Date.now());
    this.holdForSignIn(a, cli, again, { expired: true, goesOn: !!a.sessionId && a.sessionCli === cli && !result.unheard });
  }

  private async onFinished(a: PersistedAgent, repo: PersistedRepo, result: SessionResult, followUp = false) {
    const rt = this.agentRt.get(a.id);
    if (!rt || !this.state.agents.includes(a)) return; // fired
    if (this.officeUpdate.handedOver && a.host !== 'box') return; // stopped for the office's update: recovered like after a restart
    if (this.silenced.delete(a.id)) return; // the demo's pretend restart cut it off: reconciled like after a real one
    rt.session = null;
    rt.currentTool = null;
    a.endedAt = Date.now();
    a.costUsd += result.costUsd;
    a.turns += result.turns;
    recordCost(this.state.ops, repo.id, result.costUsd, a.endedAt);
    this.ledger({ kind: 'session', agentId: a.id, key: `${a.id}:${a.startedAt}:${a.endedAt}`, costUsd: result.costUsd, turns: result.turns }, false); // emitted below
    // Dev servers the agent forgot to stop would otherwise keep its port and lock its desk folder.
    void this.releaseDesk(a, repo).catch(() => undefined);
    if (result.interrupted) this.interrupted(a);

    if (this.dropping.has(a.id)) this.dropTask(a, '↺ Cleared desk. Ready for new work.'); // stopped: its issue or PR closed
    else if (result.cliRefused && followUp) this.fail(a, result, 'your message'); // they keep their branch and conversation
    else if (result.cliRefused) {
      a.status = 'idle';
      this.requeue(a, "their coding agent can't start");
    } else if (a.task === 'qa') await this.onQaFinished(a, repo, result);
    else if (a.task === 'fix') await this.onFixFinished(a, repo, result);
    else await this.onIssueFinished(a, repo, result);

    this.emitAgent(a);
    this.save();
    this.applyTeamChanges();
    void this.syncRepo(repo.id);
    setTimeout(() => this.schedule(), 500);
  }

  private minutes(a: PersistedAgent) {
    return a.startedAt && a.endedAt ? Math.max(1, Math.round((a.endedAt - a.startedAt) / 60000)) : 0;
  }

  private fail(a: PersistedAgent, result: SessionResult, what: string) {
    a.status = 'error';
    a.lastError = result.errors.join('; ') || 'Session failed';
    this.appendLog(a, [{ kind: 'error', text: `✗ ${a.lastError}` }]);
    this.toast('error', `${a.name} hit a problem on ${what}: ${a.lastError.slice(0, 120)}`);
  }

  private async onIssueFinished(a: PersistedAgent, repo: PersistedRepo, result: SessionResult) {
    const escaped = repo.fullName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = result.text.match(new RegExp(`https://github\\.com/${escaped}/pull/(\\d+)`, 'i'));
    if (m) {
      a.prNumber = Number(m[1]);
      a.prUrl = m[0];
    } else if (a.branch) {
      const run = this.runOf(a);
      const pr = await this.backend.prForBranch(repo.fullName, a.branch).catch(() => null);
      if (this.runOf(a) !== run) return; // stopped, and given another task meanwhile
      if (pr) {
        a.prNumber = pr.number;
        a.prUrl = pr.url;
      }
    }

    if (a.status === 'stopped') return; // the manager already logged the stop
    if (!result.ok) {
      this.issueFailed(repo, a.issueNumber);
      return this.fail(a, result, `#${a.issueNumber}`);
    }
    this.issueFailures.delete(`${repo.id}#${a.issueNumber}`);
    a.status = 'done';
    if (a.prNumber) this.ledger({ kind: 'opened', repoId: repo.id, pr: a.prNumber, title: a.issueTitle ?? '', author: a.id, at: Date.now() }, false);
    this.appendLog(a, [{ kind: 'done', text: `✔ Finished in ${this.minutes(a)}m · ${a.turns} turns${a.prNumber ? ` · PR #${a.prNumber}` : ' · no PR found'}` }]);
    const failedEarly = a.prNumber ? this.state.qa.find((q) => q.repoId === repo.id && q.prNumber === a.prNumber && q.status === 'failed') : undefined;
    if (failedEarly) {
      // QA failed the PR while this session was still going (#199): the fix was kept for them, and resumes this session.
      this.setQa(failedEarly, { devAgentId: a.id, ...devSession(a, failedEarly) });
      this.appendLog(a, [{ kind: 'system', text: `📨 QA already failed PR #${a.prNumber}; fixing it is next.` }]);
    } else if (a.prNumber) {
      this.queueQa(repo, a.prNumber, a, a.issueNumber);
      this.appendLog(a, [{ kind: 'system', text: `📨 Handed PR #${a.prNumber} to QA.` }]);
      this.toast('success', `${a.name} opened PR #${a.prNumber} for #${a.issueNumber}; it's off to QA`);
    } else {
      this.noPullRequest(a, repo);
    }
  }

  /**
   * An issue session ended without a PR, which would leave the issue "taken" with nobody on it. The same developer,
   * who has the context and the worktree, is asked once to finish; after that the issue goes back on the board.
   */
  private noPullRequest(a: PersistedAgent, repo: PersistedRepo) {
    const key = `${repo.id}#${a.issueNumber}`;
    if (this.recovering || this.nudged.has(key)) return this.releaseIssue(a, repo); // nothing new starts before a recovery is saved
    this.nudged.add(key);
    // message() starts the session before its first await, so the scheduler can't hand this developer other work first.
    void this.message(
      a.id,
      `You finished without opening a pull request for #${a.issueNumber}. Finish the remaining steps now: commit, push your branch and open the PR with "Closes #${a.issueNumber}". If the issue can't be done, open a draft PR that explains why.`,
      'office',
    ).catch(() => this.releaseIssue(a, repo));
  }

  private releaseIssue(a: PersistedAgent, repo: PersistedRepo) {
    const n = a.issueNumber;
    this.clearTask(a);
    this.postMessage('office', `⚠️ ${a.name} finished #${n} on ${repo.fullName} without opening a pull request, so it's back on the board for anyone.`);
  }

  // ---------- QA ----------

  private queueQa(repo: PersistedRepo, prNumber: number, dev: PersistedAgent | null, issueNumber: number | null) {
    const rt = this.repoRt.get(repo.id);
    if (rt && !stillOpen({ kind: 'pr', number: prNumber }, this.floorState(rt))) return; // it closed: QA has nothing to test
    let rec = this.state.qa.find((q) => q.repoId === repo.id && q.prNumber === prNumber);
    if (rec) {
      if (rec.status === 'testing') return;
      this.setQa(rec, { status: 'queued', devAgentId: dev?.id ?? rec.devAgentId, ...devSession(dev, rec) });
    } else {
      rec = {
        repoId: repo.id,
        prNumber,
        status: 'queued',
        round: 1,
        devAgentId: dev?.id ?? null,
        qaAgentId: null,
        summary: null,
        checks: [],
        commentUrl: null,
        updatedAt: Date.now(),
        issueNumber,
        ...devSession(dev?.prNumber === prNumber ? dev : null, { devSessionId: null }),
        fixInstructions: null,
        sessionFailures: 0,
        mergeNote: null,
        testedSha: null,
        passedSha: null,
        fixReason: null,
        mergeFixes: 0,
        retests: 0,
        pendingSince: null,
        mergeRetryAt: null,
        alerted: false,
        preQa: null,
        noChangeSha: null,
        rerunSha: null,
        rerunAt: null,
        qaChecks: null,
        stuckWhy: null,
        triages: 0,
        escalated: false,
      };
      this.state.qa.push(rec);
      this.setQa(rec, {});
    }
    setTimeout(() => this.schedule(), 200);
  }

  /** Manager's "send to QA" for any open PR (including ones opened by people); with `agentId`, that free agent tests it now. */
  async sendToQa(repoId: string, prNumber: number, agentId?: string) {
    const repo = this.repo(repoId);
    const pr = this.repoRt.get(repo.id)?.pulls.find((p) => p.number === prNumber && p.state === 'OPEN');
    if (!pr) throw new HttpError(404, `PR #${prNumber} is not open on ${repo.fullName}`);
    const rec = this.state.qa.find((q) => q.repoId === repo.id && q.prNumber === prNumber);
    if (rec?.status === 'testing' || rec?.status === 'fixing') throw new HttpError(409, `PR #${prNumber} is already ${rec.status}`);
    this.refuseWhileMerging(repo.id, prNumber); // whatever its status: the manager's Merge anyway may be on a stuck one
    const tester = agentId ? this.agent(agentId) : null;
    if (tester && (tester.repoId !== repo.id || tester.role === 'ceo')) throw new HttpError(400, `${tester.name} doesn't work on ${repo.fullName}`);
    if (tester) this.checkCanWork(tester);
    if (tester) this.ensureSlot();
    if (rec && (rec.status === 'needs-human' || rec.status === 'passed' || rec.status === 'failed')) {
      // a fresh start: the manager decided it deserves another round
      rec.round += 1;
      rec.sessionFailures = 0;
      rec.mergeNote = null;
      if (rec.preQa) Object.assign(rec, { fixReason: rec.preQa.fixReason, preQa: null }); // QA gets the test it was queued for
    }
    const dev = this.state.agents.find((a) => a.repoId === repo.id && a.role !== 'ceo' && a.task !== 'qa' && (a.prNumber === prNumber || a.branch === pr.headRefName));
    this.clearPrepStrikes(repo.id, prNumber);
    this.queueQa(repo, prNumber, dev ?? null, pr.closesIssues[0] ?? null);
    const queued = this.state.qa.find((q) => q.repoId === repo.id && q.prNumber === prNumber && q.status === 'queued');
    if (tester && queued) {
      void this.runQa(tester, repo, queued); // marks it testing at once, before the scheduler's next pass
      this.toast('info', `${tester.name} is testing PR #${prNumber}`);
    } else this.toast('info', `PR #${prNumber} is queued for QA`);
  }

  /** Manager's "request changes" on a PR QA passed: a developer makes them, then a fresh QA round tests the PR. */
  async requestChanges(repoId: string, prNumber: number, note: string) {
    const repo = this.repo(repoId);
    const find = () => this.state.qa.find((record) => record.repoId === repo.id && record.prNumber === prNumber);
    const status = find()?.status;
    if (status !== 'passed') {
      console.warn('[refine] refused a change request on a PR that has not passed QA', { repo: repo.fullName, pr: prNumber, status: status ?? null });
      throw new HttpError(409, `PR #${prNumber} ${status ? `is ${status}` : "isn't in QA"}: only a PR that passed QA can get requested changes`);
    }
    await this.sendBackToDev(repoId, prNumber, note, undefined, true);
    debugLog('refine', 'manager requested changes', { repo: repo.fullName, pr: prNumber, requestedSha: find()?.requestedSha ?? null, chars: note.length });
  }

  /**
   * Reopening a passed PR while GitHub merges it can't be honoured: the PR may merge without that round. Nor while the
   * office updates its branch: a change request would record the head the update replaces.
   */
  private refuseWhileMerging(repoId: string, prNumber: number) {
    const doing = this.mergingPrs.get(`${repoId}#${prNumber}`);
    if (doing) throw new HttpError(409, `PR #${prNumber} ${doing}`);
  }

  /**
   * Manager's "send back to dev" for a PR that needs a human or failed QA: a developer fixes it, with the note.
   * allowPassed: also reopen a PR QA passed (requestChanges only; CEO triage never may).
   */
  async sendBackToDev(repoId: string, prNumber: number, note?: string, from?: string, allowPassed = false) {
    const repo = this.repo(repoId);
    const find = () => this.state.qa.find((q) => q.repoId === repo.id && q.prNumber === prNumber);
    const listed = this.repoRt.get(repo.id)?.pulls.find((p) => p.number === prNumber);
    sendBackPatch(prNumber, listed, find(), repo.defaultBranch, note, from, allowPassed); // refuse before asking GitHub
    // The last sync's mergeability may be stale or UNKNOWN: ask about the PR itself whether it conflicts now.
    const details = await this.backend.prDetails(repo.fullName, prNumber).catch((error: unknown) => {
      // A change request records the head it asks to change: a cached one may be stale, and a later NO CHANGE NEEDED
      // would then look like a push.
      if (allowPassed) throw new HttpError(502, `Couldn't read PR #${prNumber}'s latest commit from GitHub (${oneLine(error)}); try again`);
      return null;
    });
    this.refuseWhileMerging(repo.id, prNumber); // after the await: a merge (a Merge anyway, too) or branch update may have started meanwhile
    const pr = details && listed ? { ...listed, headSha: details.headSha, state: details.state, mergeable: details.mergeable, mergeState: details.mergeState } : listed;
    const rec = find();
    const patch = sendBackPatch(prNumber, pr, rec, repo.defaultBranch, note, from, allowPassed);
    this.clearPrepStrikes(repo.id, prNumber);
    this.setQa(rec!, { ...patch, preQa: null });
    setTimeout(() => this.schedule(), 200);
    this.toast('info', `PR #${prNumber} goes back to a developer${patch.fixReason === 'conflict' ? ' to resolve its conflicts' : ''}`);
  }

  private buildQaSystemAppend(a: PersistedAgent, repo: PersistedRepo, cwd: string, branch: string, pr: PrDetails, testStep: string, deps?: DepsOutcome) {
    return qaSystemPrompt({ agent: a, repo, port: this.port(a), cwd, branch, pr, testStep, depsLine: depsPromptLine(deps) });
  }

  private async runQa(a: PersistedAgent, repo: PersistedRepo, rec: QaRecord) {
    const branch = qaBranch(rec.prNumber, slugify(a.name));
    const job: PrepJob = { rec, task: 'qa', queuedAt: rec.updatedAt };
    this.qaWaits.set(`${repo.id}#${rec.prNumber}`, Date.now() - rec.updatedAt); // queued since its last change
    this.setQa(rec, { status: 'testing', qaAgentId: a.id });
    this.beginTask(
      a,
      { task: 'qa', issueNumber: rec.issueNumber, issueTitle: `PR #${rec.prNumber}`, branch, prNumber: rec.prNumber, prUrl: null, sessionId: null },
      `QA · PR #${rec.prNumber} · round ${rec.round}`,
      `Checking out PR #${rec.prNumber}…`,
    );
    const run = this.runOf(a);
    const stopped = () => this.giveUpRun(a, run, job);

    let pr: PrDetails;
    try {
      pr = await this.backend.prDetails(repo.fullName, rec.prNumber);
      if (!this.underWay(a, run)) return stopped();
      Object.assign(a, { issueTitle: pr.title, prUrl: pr.url });
      this.emitAgent(a);
    } catch (err) {
      if (!this.underWay(a, run)) return stopped();
      a.status = 'error';
      a.endedAt = Date.now();
      a.lastError = (err as Error).message;
      this.appendLog(a, [{ kind: 'error', text: `✗ ${a.lastError}` }]);
      this.setQa(rec, { status: 'queued', qaAgentId: null });
      this.emitAgent(a);
      return;
    }
    if (pr.state !== 'OPEN') {
      this.appendLog(a, [{ kind: 'system', text: `PR #${pr.number} is ${pr.state.toLowerCase()}; nothing to test.` }]);
      this.clearTask(a);
      this.dropRecord(repo, rec.prNumber);
      this.learnPull(repo, pr, pr.state);
      return;
    }
    // QA never spends a session on a stale branch: a conflict goes to the developer first, a branch behind is updated.
    const gate = qaGate(pr, rec, repo.autoMerge);
    if (gate.do === 'send-back') {
      this.appendLog(a, [{ kind: 'system', text: `PR #${pr.number} conflicts with ${repo.defaultBranch}; it goes back to its developer before QA.` }]);
      this.clearTask(a);
      if (gate.needsHuman) {
        this.sendBack(repo, rec, 'conflict', rec.fixInstructions ?? '', true);
        return;
      }
      // QA's last findings stay on the record for the test QA was queued for, which follows the merge.
      this.setQa(rec, { status: 'failed', qaAgentId: null, fixReason: 'conflict', preQa: { sha: pr.headSha, fixReason: rec.fixReason }, mergeFixes: rec.mergeFixes + 1, mergeNote: null });
      setTimeout(() => this.schedule(), 200);
      return;
    }
    if (gate.do === 'update-branch') {
      this.appendLog(a, [{ kind: 'system', text: `Updating PR #${pr.number}'s branch with ${repo.defaultBranch} first…` }]);
      try {
        await this.backend.updateBranch(repo.fullName, pr.number);
        pr = await this.backend.prDetails(repo.fullName, pr.number);
      } catch (err) {
        this.appendLog(a, [{ kind: 'system', text: `  ⎿ GitHub couldn't update it (${oneLine(err)}); testing it as it is.` }]);
      }
    }
    // After the update, which reads the PR again: its description and its issues have to match.
    const resolved = issuesResolvedBy(pr);
    // The office's own PR that names no issue at all: only the record knows it.
    if (!resolved.length && rec.issueNumber && rec.devAgentId && !pr.isCrossRepository) resolved.push(rec.issueNumber);
    const issues = await Promise.all(resolved.map(async (number, index) => ({ number, issue: index < QA_ISSUES_QUOTED ? await this.backend.issueDetails(repo.fullName, number).catch(() => null) : null })));
    if (!this.underWay(a, run)) return stopped();

    // What QA signs off, and the checks in its task, are those of the commit on its desk.
    const desk = await this.prepare(a, repo, { pr: rec.prNumber, head: pr.headSha }, branch, job);
    if (!desk) return stopped();
    const { cwd } = desk;
    const lastTestedSha = rec.testedSha;
    rec.testedSha = pr.headSha;

    const dev = rec.devAgentId ? this.state.agents.find((x) => x.id === rec.devAgentId) : null;
    // A last-round fail sent back for a merge fix (QA never passed it): QA's findings first, then a full re-check.
    const failedConflict = rec.fixReason === 'conflict' && !rec.passedSha;
    const qa = qaInstructions({
      ...pr,
      round: rec.round,
      fixReason: failedConflict ? 'qa' : rec.fixReason,
      // QA vouched for passedSha only: a later head it was given but never passed (it gave up, or a conflict came
      // first) is unreviewed, so the review starts from the pass.
      lastTestedSha: failedConflict ? null : (rec.passedSha ?? lastTestedSha),
      summary: rec.summary,
      fixInstructions: rec.fixInstructions,
      defaultBranch: repo.defaultBranch,
    });
    const prompt = [
      `Please QA pull request #${pr.number}: ${pr.title}`,
      `URL: ${pr.url}`,
      `Author: ${dev ? (dev.id === a.id ? `you, in an earlier session` : dev.name) : 'a teammate'} · QA round ${rec.round}`,
      qa.checks,
      qa.retest,
      '',
      'PR description:',
      pr.body.trim() || '(empty)',
      linkedIssuesText(issues, pr.closesElsewhere),
    ]
      .filter((l) => l !== '')
      .join('\n');

    const systemAppend = this.buildQaSystemAppend(a, repo, cwd, branch, pr, qa.testStep, desk.deps);
    const rt = this.agentRt.get(a.id);
    if (!rt) return; // let go meanwhile
    rt.qaResume = { cwd, systemAppend };
    this.startAgentSession(a, repo, cwd, prompt, systemAppend, undefined, QA_SCHEMA);
  }

  private async onQaFinished(a: PersistedAgent, repo: PersistedRepo, result: SessionResult) {
    const rec = this.state.qa.find((q) => q.repoId === repo.id && q.prNumber === a.prNumber);
    const rt = this.agentRt.get(a.id)!;
    const report = result.ok ? parseReport(result) : null;
    const resume = rt.qaResume;
    const next = qaRetry({ stopped: a.status === 'stopped', limited: this.limited(), ok: result.ok, report: !!report, canResume: !!resume && !!a.sessionId });
    if (next === 'resume' && resume && a.sessionId) {
      // Same session, context and screenshots: they likely ended a turn to wait on something that never woke them.
      rt.qaResume = null;
      a.endedAt = null;
      this.appendLog(a, [{ kind: 'system', text: '↻ The session ended without a QA report. Resuming it once to finish.' }]);
      this.startAgentSession(a, repo, resume.cwd, QA_RESUME_PROMPT, resume.systemAppend, a.sessionId, QA_SCHEMA, 'carry-on');
      return;
    }

    if (next === 'give-up' || !report) {
      if (a.status !== 'stopped') this.fail(a, { ...result, errors: result.errors.length ? result.errors : ['QA finished without a usable report'] }, `QA of PR #${a.prNumber}`);
      if (rec && a.status === 'stopped') this.qaStopped(rec);
      else if (rec) {
        const failures = rec.sessionFailures + (this.limited() ? 0 : 1); // the usage limit isn't the PR's fault
        const patch = { qaAgentId: null, sessionFailures: failures };
        if (failures >= MAX_QA_FAILURES) this.stuck(rec, patch, `QA ended without a usable report ${failures} times in a row`);
        else this.setQa(rec, { ...patch, status: 'queued' });
      }
      return;
    }

    const pass = report.verdict === 'pass';
    this.appendLog(a, [{ kind: pass ? 'done' : 'error', text: `${pass ? '✅ QA passed' : '❌ QA failed'} PR #${a.prNumber} · ${report.checks.length} checks · ${rt.shots.length} screenshots` }]);

    // Evidence + comment on the PR
    let commentUrl: string | null = null;
    if (!rec) a.status = 'done';
    else {
      // They stay at work until the verdict is in: free, they could be let go or tidied up by the watchdog, and the PR tested again.
      const run = this.runOf(a);
      const counts = () => this.runOf(a) === run && BUSY.includes(a.status) && this.stillHas(a, run, { rec, task: 'qa' });
      const taken = rt.shots.map((shot, i) => ({ data: shot.data, mime: shot.mime, page: shot.url, caption: report.screenshots[i] ?? `Screenshot ${i + 1}` }));
      // On a fail: a conflict with the default branch is the merge gate's job, not the manager's (on QA's last round),
      // and the checks are recorded so a re-run of a red one can count as the fix.
      const pull = !pass ? await this.backend.prDetails(repo.fullName, rec.prNumber).catch(() => null) : null;
      const next = qaOutcome(pass, rec, pull);
      try {
        if (counts()) this.appendLog(a, [{ kind: 'system', text: '📎 Uploading evidence and posting the QA report on the PR…' }]);
        const body = counts() ? await this.renderQaComment(a, repo, rec, report, rt.shots, next) : null;
        if (body && counts()) {
          commentUrl = (await this.backend.commentPull(repo.fullName, rec.prNumber, body)) || null;
          this.appendLog(a, [{ kind: 'system', text: `  ⎿ ${commentUrl ?? 'comment posted'}` }]);
        }
      } catch (err) {
        this.appendLog(a, [{ kind: 'error', text: `  ⎿ Could not post the QA report: ${(err as Error).message}` }]);
      }
      if (!counts()) {
        // Stopped before it was in: the PR is the manager's to decide, unless it went back in line or a newer run has it.
        if (this.stillHas(a, run, { rec, task: 'qa' })) this.qaStopped(rec);
        this.appendLog(a, [{ kind: 'system', text: `QA of PR #${rec.prNumber} was let go before its verdict was in, so it doesn't count.` }]);
        this.abandoned(a, run); // its PR closed or merged meanwhile: their desk is cleared
        return;
      }
      a.status = 'done';
      this.ledger({ kind: 'qa', repoId: repo.id, pr: rec.prNumber, round: rec.round, pass, tester: a.id, author: rec.devAgentId, at: Date.now() });
      const key = `${repo.id}#${rec.prNumber}`;
      recordQa(this.state.ops, repo.id, pass, this.qaWaits.get(key) ?? null, Date.now());
      this.qaWaits.delete(key);
      const qaRounds = rec.round - rec.retests; // rounds QA itself asked for
      const nextStatus = next === 'conflict' ? 'failed' : next;
      const fixInstructions = report.fixInstructions ?? report.checks.filter((c) => c.result === 'fail').map((c) => `${c.name}: ${c.details}`).join('\n');
      this.setQa(rec, {
        status: nextStatus,
        summary: report.summary,
        checks: report.checks,
        commentUrl: commentUrl ?? rec.commentUrl,
        fixInstructions,
        sessionFailures: 0,
        fixReason: pass ? null : 'qa',
        preQa: null,
        passedSha: pass ? rec.testedSha : null,
        mergeNote: null,
        pendingSince: null,
        mergeRetryAt: null,
        alerted: false,
        qaChecks: pull?.checks ?? null,
        shots: [],
      });
      // QA's findings travel with the merge fix; the developer's push then gets one more QA round.
      if (next === 'conflict') this.sendBack(repo, rec, 'conflict', conflictFixInstructions(fixInstructions, repo.defaultBranch), false);
      const stillConflicts = pull && (pull.mergeable === 'CONFLICTING' || pull.mergeState === 'DIRTY') ? `, and it still conflicts with ${repo.defaultBranch} with its ${MAX_MERGE_FIXES} merge fixes used up` : '';
      const triaged = nextStatus === 'needs-human' && this.stuck(rec, {}, `it failed QA ${qaRounds} times, the most QA rounds a PR gets (${MAX_QA_ROUNDS})${stillConflicts}`);
      this.toast(
        pass ? 'success' : 'error',
        pass
          ? `✅ ${a.name} passed PR #${rec.prNumber}${repo.autoMerge ? "; it merges once GitHub's checks are green" : ': ready to merge'}`
          : nextStatus === 'needs-human'
            ? `❌ PR #${rec.prNumber} failed QA ${qaRounds} times${triaged ? `; ${this.ceo().name} takes a look before it comes to you` : ' and needs a human'}`
            : next === 'conflict'
              ? `❌ ${a.name} failed PR #${rec.prNumber}, and it conflicts with ${repo.defaultBranch}; sending it back to merge and fix`
              : `❌ ${a.name} failed PR #${rec.prNumber}; sending it back to the developer`,
      );
      // Last, once the verdict counts: they replace the earlier round's on disk, which the record showed until now.
      const folder = qaShotsDir(QA_SHOTS_DIR, repo.id, rec.prNumber);
      rec.shots = await saveQaShots(folder, taken).catch((err) => {
        console.warn(`could not keep QA's screenshots of PR #${rec.prNumber}: ${oneLine(err)}`);
        return [];
      });
      if (this.state.qa.includes(rec)) this.broadcast({ type: 'qa', qa: this.qaView(rec) });
      else await removeQaShots(folder).catch(() => undefined); // the PR left QA during the save, and its folder with it
    }
  }

  private async renderQaComment(a: PersistedAgent, repo: PersistedRepo, rec: QaRecord, report: QaReport, shots: Shot[], next: QaNext) {
    const pass = report.verdict === 'pass';
    const images: string[] = [];
    const evidence = shots.slice(-8);
    const offset = shots.length - evidence.length;
    const folder = `pr-${rec.prNumber}/round-${rec.round}-${Date.now().toString(36)}`;
    for (const [i, shot] of evidence.entries()) {
      const n = offset + i + 1;
      const ext = MIME_EXT[shot.mime] ?? 'png';
      const file = `${folder}/${String(n).padStart(2, '0')}.${ext}`;
      try {
        const url = await this.backend.uploadEvidence(repo.fullName, file, shot.data);
        const caption = report.screenshots[n - 1] ?? `Screenshot ${n}`;
        images.push(`**${n}. ${caption}**${shot.url ? ` · \`${shot.url}\`` : ''}\n\n<img src="${url}" alt="${caption.replace(/"/g, "'")}" width="760">`);
      } catch (err) {
        this.appendLog(a, [{ kind: 'error', text: `  ⎿ screenshot ${n} upload failed: ${(err as Error).message.slice(0, 120)}` }]);
      }
    }
    const dev = rec.devAgentId ? this.state.agents.find((x) => x.id === rec.devAgentId) : null;
    const lines = [
      `## 🔍 QA report: ${pass ? '✅ Passed' : '❌ Failed'}`,
      `**Tester:** ${a.name} (cubefarm agent, in a fresh session) · **Round:** ${rec.round}${dev ? ` · **Author:** ${dev.name}` : ''}`,
      '',
      report.summary,
      '',
      '| | Check | Details |',
      '|---|---|---|',
      ...report.checks.map((c) => `| ${ICON[c.result]} | ${cell(c.name)} | ${cell(c.details)} |`),
    ];
    if (report.commands.length) {
      lines.push('', '<details><summary>🧪 Commands run</summary>', '', '| Command | Result |', '|---|---|', ...report.commands.map((c) => `| \`${cell(c.command)}\` | ${cell(c.result)} |`), '', '</details>');
    }
    if (!pass && report.fixInstructions) lines.push('', '### 🔧 What needs fixing', '', report.fixInstructions);
    if (images.length) lines.push('', '### 📸 Evidence', '', ...images.flatMap((img) => [img, '']));
    else lines.push('', '_No browser screenshots were taken in this round._');
    const merge = repo.autoMerge ? "merges automatically once GitHub's checks pass" : 'ready for the manager to merge';
    lines.push('', `<sub>Posted by cubefarm · ${pass ? merge : next === 'needs-human' ? 'needs a human decision' : next === 'conflict' ? `sent back to the developer to merge ${repo.defaultBranch} and fix` : 'sent back to the developer for fixes'}</sub>`);
    return lines.join('\n');
  }

  /** Send a failed PR back to the agent who wrote it (or any free agent on the floor). */
  private async runFix(dev: PersistedAgent, repo: PersistedRepo, rec: QaRecord) {
    const original = rec.devAgentId === dev.id;
    const pull = this.repoRt.get(repo.id)?.pulls.find((p) => p.number === rec.prNumber);
    const headRef = pull?.headRefName ?? dev.branch ?? `pr-${rec.prNumber}`;
    const qaAgent = rec.qaAgentId ? this.state.agents.find((x) => x.id === rec.qaAgentId) : null;
    this.fixNudged.delete(`${repo.id}#${rec.prNumber}`);
    const author = rec.devAgentId;
    this.ledger({ kind: 'fix', repoId: repo.id, pr: rec.prNumber, key: `${rec.round}:${rec.mergeFixes}`, at: Date.now() });
    this.setQa(rec, { status: 'fixing', devAgentId: dev.id });
    this.beginTask(
      dev,
      // The session they held was another task's (QA, say); the author's own is resumed below, from rec.devSessionId.
      { task: 'fix', issueNumber: rec.issueNumber, issueTitle: pull?.title ?? `PR #${rec.prNumber}`, branch: headRef, prNumber: rec.prNumber, prUrl: pull?.url ?? null, sessionId: null },
      rec.fixReason === 'manager' ? `Manager-requested changes on PR #${rec.prNumber}` : rec.fixReason === 'conflict' ? `Resolving conflicts on PR #${rec.prNumber}` : rec.fixReason === 'checks' ? `Fixing checks on PR #${rec.prNumber}` : `Fixing PR #${rec.prNumber} after QA round ${rec.round}`,
      `Checking out PR #${rec.prNumber}…`,
    );
    const job: PrepJob = { rec, task: 'fix', author };
    const run = this.runOf(dev);
    // GitHub's word, not the last sync's: a PR closed or merged since then gets no fix.
    const live = await this.backend.prDetails(repo.fullName, rec.prNumber).catch(() => null);
    if (!this.underWay(dev, run)) return this.giveUpRun(dev, run, job);
    if (live && live.state !== 'OPEN') {
      this.appendLog(dev, [{ kind: 'system', text: `PR #${rec.prNumber} is ${live.state.toLowerCase()}; nothing to fix.` }]);
      this.clearTask(dev);
      this.dropRecord(repo, rec.prNumber);
      this.learnPull(repo, live, live.state);
      return;
    }
    const desk = await this.prepare(dev, repo, { pr: rec.prNumber }, headRef, job);
    if (!desk) return this.giveUpRun(dev, run, job);
    const { cwd } = desk;
    const failed = rec.checks.filter((c) => c.result === 'fail');
    const takeover = original ? '' : ' A teammate wrote it, so read the PR and the linked issue first.';
    const push = `push to the same branch: git push origin HEAD:${headRef}`;
    const runId = rec.fixReason === 'checks' ? failedRunId(rec.fixInstructions) : null;
    const runLog = runId ? logTail(await this.backend.failedRunLog(repo.fullName, runId).catch(() => '')) : '';
    if (!this.underWay(dev, run)) return this.giveUpRun(dev, run, job);
    // A conflict QA never passed (it failed the last round) goes out as a QA fix: its instructions add the merge.
    const mergeFix =
      rec.fixReason === 'conflict' && (rec.preQa || rec.passedSha)
        ? [
            rec.preQa
              ? `Pull request #${rec.prNumber} (${pull?.url ?? ''}) conflicts with ${repo.defaultBranch} because other work was merged first, so it comes back to you before QA tests it.${takeover}`
              : `QA passed pull request #${rec.prNumber} (${pull?.url ?? ''}), but it now conflicts with ${repo.defaultBranch} because other work was merged first.${takeover}`,
            // A conflict found before QA keeps QA's last findings for the re-test, not for this fix.
            !rec.preQa && rec.fixInstructions ? `\nWhat needs fixing:\n${rec.fixInstructions}` : '',
            '',
            `Bring it up to date: git fetch origin && git merge origin/${repo.defaultBranch}. Resolve the conflicts so both this change and the newly merged work keep working, run the project's checks, and ${push}`,
          ]
        : rec.fixReason === 'checks'
          ? [
              `QA passed pull request #${rec.prNumber} (${pull?.url ?? ''}), but GitHub checks failed on it.${takeover}`,
              '',
              `Failed checks:\n${rec.fixInstructions ?? ''}`,
              ...(runId ? failedLogLines(runId, runLog) : []),
              '',
              `Read the logs with gh pr checks ${rec.prNumber} -R ${repo.fullName} (for GitHub Actions: gh run view <run id> -R ${repo.fullName} --log-failed). Fix the cause, run the same checks locally where you can, and ${push}`,
              `If a failure clearly has nothing to do with this change (a flaky test or a service outage), re-run it instead with gh run rerun <run id> -R ${repo.fullName} --failed, and say so.`,
            ]
          : null;
    const qaFix = [
      original
        ? `${qaAgent && qaAgent.id !== dev.id ? qaAgent.name : 'QA'} tested your pull request #${rec.prNumber} and it FAILED (round ${rec.round}).`
        : `You are taking over pull request #${rec.prNumber} (${pull?.url ?? ''}), written by a teammate, because QA failed it (round ${rec.round}). Read the PR and the linked issue first.`,
      '',
      `QA summary: ${rec.summary ?? ''}`,
      failed.length ? `Failed checks:\n${failed.map((c) => `- ${c.name}: ${c.details}`).join('\n')}` : '',
      rec.fixInstructions ? `\nWhat needs fixing:\n${rec.fixInstructions}` : '',
      rec.commentUrl ? `\nFull report with screenshots: ${rec.commentUrl}` : '',
      '',
      `Fix these problems, re-run the relevant checks, and push to the same branch: git push origin HEAD:${headRef}`,
      ownPrLine(repo.defaultBranch),
      'Then reply with a short summary of what you changed. Do not open a new pull request; QA will re-test automatically.',
    ];
    const mergeEnd = 'Then reply with a short summary of what you did. Do not open a new pull request; the office merges it once the checks pass, after another QA round if the code changed.';
    const managerFix = rec.fixReason === 'manager' ? [
      `QA passed pull request #${rec.prNumber} (${pull?.url ?? ''}). The manager explicitly requested additional changes; this is not a failed QA review.${takeover}`,
      rec.fixInstructions ?? '',
      `Apply only the requested changes, run the relevant checks, and ${push}.`,
      ownPrLine(repo.defaultBranch),
      'Do not open a new pull request, merge or deploy. Summarize the changes; a fresh QA round must review them.',
    ] : null;
    const prompt = (managerFix ?? (mergeFix ? [...mergeFix, ownPrLine(repo.defaultBranch), mergeEnd] : qaFix)).filter((line) => line !== '').join('\n');
    const resume = original && rec.devSessionId ? rec.devSessionId : undefined;
    if (resume && rec.devSessionCli) dev.sessionCli = rec.devSessionCli; // their latest session may be another coding agent's
    this.startAgentSession(dev, repo, cwd, prompt, this.buildSystemAppend(dev, repo, cwd, headRef, { pr: rec.prNumber, headRef }, desk.deps), resume);
  }

  private async onFixFinished(a: PersistedAgent, repo: PersistedRepo, result: SessionResult) {
    const rec = this.state.qa.find((q) => q.repoId === repo.id && q.prNumber === a.prNumber);
    const run = this.runOf(a);
    // Did it push anything? A checks fix may only re-run a flaky check, so only QA and conflict fixes are asked.
    const current = rec && result.ok && a.status !== 'stopped' && rec.fixReason !== 'checks' ? await this.prHead(a, repo, rec.prNumber) : null;
    if (this.runOf(a) !== run) return this.giveUpRun(a, run, rec ? { rec, task: 'fix' } : null); // stopped, and given another task meanwhile
    if (a.status === 'stopped') {
      if (rec?.status === 'fixing') this.setQa(rec, { status: 'failed' });
      return;
    }
    if (!result.ok) {
      this.fail(a, result, `the fix for PR #${a.prNumber}`);
      // Someone else gets a go before it lands on the manager.
      const failures = rec ? rec.sessionFailures + (this.limited() ? 0 : 1) : 0;
      if (rec && failures >= MAX_FIX_FAILURES) this.stuck(rec, { sessionFailures: failures }, `${failures} fix sessions in a row failed`);
      else if (rec) this.setQa(rec, { status: 'failed', sessionFailures: failures });
      return;
    }
    if (!rec || !this.state.qa.includes(rec)) {
      a.status = 'done';
      this.appendLog(a, [{ kind: 'done', text: `✔ Fix pushed for PR #${a.prNumber} in ${this.minutes(a)}m. Back to QA.` }]);
      return;
    }
    const head = current?.headSha ?? null;
    const step = fixOutcome(rec, head, this.minutes(a), !this.limited(), current?.checks ?? null);
    const noChange = noChangeReason(result.text);
    // The answer drops (some of) the manager's request: theirs to decide, whatever the head did meanwhile (GitHub couldn't
    // say, or someone moved it), told about commits QA hasn't seen or that couldn't be checked for.
    if (rec.fixReason === 'manager' && noChange != null) return this.noChangeToManager(a, repo, rec, noChange, head == null ? 'unknown' : step.pushed ? 'moved' : 'unmoved');
    if (!step.pushed && head) {
      // Asked once to push or say why nothing needs to change, before it counts as a strike.
      const key = `${repo.id}#${rec.prNumber}`;
      const next = unpushedFix(rec, head, { nudged: this.fixNudged.has(key), noChange, counts: !this.limited() });
      if (next.do === 'retest') {
        this.fixNudged.delete(key);
        a.status = 'done';
        this.appendLog(a, [{ kind: 'done', text: `✔ No change needed for PR #${rec.prNumber}: ${noChange?.replace(/[.!\s]+$/, '')}. Back to QA for a re-test.` }]);
        this.setQa(rec, { ...next.set, ...devSession(a, rec) });
        this.toast('info', `${a.name} says PR #${rec.prNumber} needs no change; QA re-tests it`);
        return;
      }
      if (next.do === 'needs-human' && noChange != null) return this.noChangeToManager(a, repo, rec, noChange);
      if (next.do === 'nudge') {
        this.fixNudged.add(key);
        a.status = 'done';
        this.appendLog(a, [{ kind: 'system', text: `No new commits were pushed for PR #${rec.prNumber}; asking ${a.name} once more.` }]);
        // message() starts the session before its first await, so the scheduler can't hand this developer other work first.
        void this.message(a.id, noPushNudge(rec.prNumber, repo.defaultBranch, rec.fixReason === 'manager'), 'office').catch(() => {
          if (rec.status !== 'fixing') return;
          this.unpushed(a, repo, rec, step);
          this.emitAgent(a);
          setTimeout(() => this.schedule(), 500);
        });
        return;
      }
    }
    if (!step.pushed) return this.unpushed(a, repo, rec, step);
    a.status = 'done';
    this.appendLog(a, [step.log]);
    this.setQa(rec, { ...step.set, ...devSession(a, rec) });
    this.toast(
      'info',
      step.set.status === 'passed'
        ? `${a.name} fixed PR #${rec.prNumber}; it merges once it passes again`
        : 'preQa' in step.set
          ? `${a.name} brought PR #${rec.prNumber} up to date; QA tests it`
          : step.set.retests
            ? `${a.name} re-ran the failed checks on PR #${rec.prNumber}; QA re-tests it`
            : `${a.name} pushed fixes for PR #${rec.prNumber}; QA round ${rec.round} is queued`,
    );
  }

  /**
   * A developer's NO CHANGE NEEDED on changes the manager asked for goes straight to the manager: no CEO triage.
   * head: whether the PR has commits since the request, which QA hasn't seen (a Merge anyway would ship them), or
   * GitHub couldn't say.
   */
  private noChangeToManager(agent: PersistedAgent, repo: PersistedRepo, rec: QaRecord, noChange: string, head: 'moved' | 'unknown' | 'unmoved' = 'unmoved') {
    const unseen =
      head === 'moved'
        ? "; the PR has new commits since the request, which QA hasn't seen"
        : head === 'unknown'
          ? "; GitHub couldn't say whether the PR has new commits since the request, which QA wouldn't have seen"
          : '';
    const reason = noChange.replace(/[.!\s]+$/, '') + unseen;
    this.fixNudged.delete(`${repo.id}#${rec.prNumber}`);
    agent.status = 'done';
    this.appendLog(agent, [{ kind: 'done', text: `✔ No change needed for PR #${rec.prNumber}: ${reason}. The manager decides.` }]);
    debugLog('refine', 'developer says no change needed', { repo: repo.fullName, pr: rec.prNumber, head });
    this.setQa(rec, { status: 'needs-human', sessionFailures: 0, mergeNote: `the developer says no change is needed${unseen}`, stuckWhy: `the developer says no change is needed: ${reason}`, ...devSession(agent, rec) });
    this.escalate(rec, null);
    this.toast('info', `${agent.name} says PR #${rec.prNumber} needs no change; it needs you`);
  }

  /** A fix that pushed nothing counts as a failed session (fixOutcome's step). */
  private unpushed(a: PersistedAgent, repo: PersistedRepo, rec: QaRecord, step: ReturnType<typeof fixOutcome>) {
    // Like a failed session: someone gets another go, with the same instructions, before it lands on the CEO.
    this.fixNudged.delete(`${repo.id}#${rec.prNumber}`);
    const needsHuman = step.set.status === 'needs-human';
    a.status = 'error';
    a.lastError = `No new commits were pushed for PR #${rec.prNumber}`;
    this.appendLog(a, [step.log]);
    const triaged = needsHuman ? this.stuck(rec, step.set, `it went back for fixes, but ${step.set.sessionFailures} fix sessions in a row ended without pushing a commit`) : (this.setQa(rec, step.set), false);
    const next = !needsHuman ? '; it goes back for another try' : triaged ? `; ${this.ceo().name} takes a look` : '; it needs you';
    this.toast('error', `${a.name} ended the fix for PR #${rec.prNumber} without pushing a commit${next}`);
  }

  /** The PR's head commit and checks now; null (with a warning in the agent's log) when GitHub can't be asked. */
  private async prHead(a: PersistedAgent, repo: PersistedRepo, prNumber: number): Promise<Pick<PrDetails, 'headSha' | 'checks'> | null> {
    try {
      return await this.backend.prDetails(repo.fullName, prNumber);
    } catch (err) {
      console.warn(`could not read the head of ${repo.fullName}#${prNumber}`, err);
      this.appendLog(a, [{ kind: 'system', text: `⚠ Could not check PR #${prNumber} for new commits (${oneLine(err)}); taking the fix at its word.` }]);
      return null;
    }
  }

  /** The manager's message no conversation that can be resumed has: a new one begins with it. */
  private sendAgain(a: PersistedAgent, text: string) {
    a.unsaved = sentAgain(text);
    return this.message(a.id, a.unsaved);
  }

  /** A message for an agent: sent into their running session, or a follow-up that resumes it. terminal: the manager typed it at their CLI's prompt, where it's already running; office: the office's own, to go on with assigned work. */
  async message(id: string, text: string, from: 'manager' | 'terminal' | 'office' = 'manager') {
    const typed = from === 'terminal';
    const a = this.agent(id);
    if (a.role === 'ceo') return this.messageCeo(text);
    const repo = this.repo(a.repoId);
    // Typed at the CLI's prompt, it's already there whatever its length: only an empty one is nothing to log.
    if (!typed && text !== a.unsaved) checkMessage(id, text); // one sent again was checked, and may be several by now
    else if (!text.trim()) throw new HttpError(400, 'Empty message');
    text = text.trim();
    const rt = this.agentRt.get(id)!;
    if (rt.session) {
      if (!typed) rt.session.send(text);
      if (a.unsaved && from !== 'office') a.unsaved += `\n\n${text}`; // it's where the first one went
      this.appendLog(a, [{ kind: 'manager', text: `▶ Manager: ${text}` }]);
      return;
    }
    if (BUSY.includes(a.status)) throw new HttpError(409, `${a.name} is still setting up; try again in a moment`);
    // A manager's message that no conversation has yet can begin one.
    const goesOn = !!a.sessionId || (from === 'manager' && !!a.unsaved);
    // Typed at a CLI whose conversation has no id yet: sessionId is an earlier one's, which that CLI isn't in.
    const elsewhere = typed && rt.ran?.saved === false;
    if (!goesOn || elsewhere || !a.branch || a.task === 'qa') throw new HttpError(409, `${a.name} has no session to continue. Give them an issue or a PR to test instead.`);
    this.ensureSlot();
    this.appendLog(a, [{ kind: 'manager', text: `▶ Manager: ${text}` }]);
    // One that no conversation has for sure goes along, stopped or not.
    if (from === 'manager' && a.unsaved && a.unsaved !== text) {
      this.appendLog(a, [{ kind: 'system', text: 'Your message before goes along with it: they may not have had that.' }]);
      text = `${sentAgain(a.unsaved)}\n\n${text}`;
    }
    const cwd = this.deskOf(a, repo);
    a.lastError = null;
    a.startedAt = Date.now();
    if (a.task === null) a.task = 'issue';
    const fixing = a.task === 'fix' && a.prNumber ? { pr: a.prNumber, headRef: a.branch } : undefined;
    this.startAgentSession(a, repo, cwd, text, this.buildSystemAppend(a, repo, cwd, a.branch, fixing), a.sessionId ?? undefined, undefined, typed ? 'typed' : from === 'manager' ? 'message' : 'carry-on');
  }

  updateSettings(patch: SettingsPatch) {
    const s = this.state.settings;
    const { defaultCli, runtime } = s;
    if (patch.sessionLimit !== undefined) s.sessionLimit = Math.max(0, Math.round(Number(patch.sessionLimit)) || 0);
    // The default model belongs to the default coding agent: a new agent starts on its own default.
    if (isCli(patch.defaultCli) && patch.defaultCli !== s.defaultCli) {
      s.defaultCli = patch.defaultCli;
      if (patch.defaultModel === undefined) s.defaultModel = s.defaultCli === 'claude' ? DEFAULT_MODEL : '';
    }
    if (patch.defaultModel !== undefined) s.defaultModel = String(patch.defaultModel).trim() || (s.defaultCli === 'claude' ? DEFAULT_MODEL : '');
    if (patch.defaultEffort !== undefined && EFFORTS.includes(patch.defaultEffort)) s.defaultEffort = patch.defaultEffort;
    if (patch.runtime === 'terminal' || patch.runtime === 'sdk') s.runtime = patch.runtime;
    if (s.defaultCli !== defaultCli || s.runtime !== runtime) this.tellWhoCannotStart();
    if (s.defaultCli !== defaultCli) for (const a of this.state.agents) if (a.host === 'box' && !a.cli && a.needsSignIn) void this.checkSignIn(a, true);
    if (patch.scaling === 'approve' || patch.scaling === 'auto') s.scaling = patch.scaling;
    if (patch.maxAgents !== undefined) s.maxAgents = clampMaxAgents(patch.maxAgents);
    if (patch.ceoHeartbeatMin !== undefined) s.ceoHeartbeatMin = Math.max(0, Math.min(1440, Math.round(Number(patch.ceoHeartbeatMin)) || 0));
    if (typeof patch.managerName === 'string') s.managerName = patch.managerName.trim().slice(0, 40);
    if (typeof patch.companyName === 'string') s.companyName = patch.companyName.trim().slice(0, 60);
    if (typeof patch.dogName === 'string') s.dogName = patch.dogName.trim().slice(0, 24) || DEFAULT_DOG_NAME;
    if (typeof patch.projectsDir === 'string' && patch.projectsDir.trim()) s.projectsDir = path.resolve(patch.projectsDir.trim());
    if (typeof patch.setupDone === 'boolean') s.setupDone = patch.setupDone;
    if (patch.tutorialStep !== undefined) s.tutorialStep = Math.max(-1, Math.round(Number(patch.tutorialStep)) || 0);
    if (typeof patch.autoUpdate === 'boolean') s.autoUpdate = patch.autoUpdate;
    if (typeof patch.upstreamCheck === 'boolean') s.upstreamCheck = patch.upstreamCheck;
    if (patch.pacingSessions !== undefined) s.pacingSessions = clampPacingSessions(patch.pacingSessions);
    if (patch.trimIdleDesksMin !== undefined) {
      s.trimIdleDesksMin = clampTrimIdleMin(patch.trimIdleDesksMin);
      setTimeout(() => void this.trimIdleDesks(), 1000);
    }
    if (patch.voice !== undefined) {
      const keepDays = s.voice.keepDays;
      s.voice = voiceSettings(s.voice, patch.voice);
      if (s.voice.keepDays !== keepDays) setTimeout(() => void this.voice.prune(), 500);
    }
    if (patch.themes !== undefined) {
      s.themes = themeSettings(s.themes, patch.themes);
      setTimeout(() => this.greet(), 1000);
    }
    if (patch.weather !== undefined) {
      s.weather = weatherSettings(s.weather, patch.weather);
      this.weather.settingsChanged();
    }
    if (patch.worldEvents !== undefined) s.worldEvents = worldEventSettings(s.worldEvents, patch.worldEvents);
    if (patch.listen !== undefined) s.listen = listenSettings(s.listen, patch.listen);
    if (patch.notify !== undefined) {
      const url = (patch.notify as { officeUrl?: unknown } | null)?.officeUrl;
      if (url !== undefined && officeUrl(url) === null) throw new HttpError(400, 'The office URL must be an http(s) address, e.g. https://office.your-tailnet.ts.net');
      s.notify = notifySettings(s.notify, patch.notify);
    }
    if (patch.cloud !== undefined) {
      const next: CloudSettings = cloudSettings(s.cloud, patch.cloud);
      if (next.machineKind === 'box' && !this.cloud.boxApi()) throw new HttpError(400, 'Save your Upstash Box API key first: cloud agents run in your Upstash account.');
      s.cloud = next;
    }
    this.save();
    this.broadcast({ type: 'settings', settings: s });
    this.emitCeo();
    setTimeout(() => this.schedule(), 200);
    return s;
  }

  /** The setup wizard: who you are, the company, and your CEO. */
  setup(x: { managerName?: string; companyName?: string; scaling?: string; ceoName?: string; ceoLook?: string; ceoColor?: string }) {
    this.updateSettings({
      managerName: x.managerName,
      companyName: x.companyName,
      ...(x.scaling === 'auto' || x.scaling === 'approve' ? { scaling: x.scaling } : {}),
    });
    const ceo = this.ceo();
    this.updateAgent(ceo.id, { name: x.ceoName, color: x.ceoColor });
    if (LOOKS.includes(x.ceoLook as AgentLook)) this.updateAgent(ceo.id, { look: x.ceoLook });
    return this.state.settings;
  }

  // ---------- scheduling ----------

  /**
   * Can this agent take work now? One whose last session failed sits out a short cooldown, then gets work like everyone
   * else instead of waiting for the manager to reset them.
   */
  private isFree(a: PersistedAgent) {
    if (a.needsSignIn) return false; // a cloud agent waiting to be signed in takes no work (docs/cloud.md)
    if (this.cannotStart(a)) return false; // each try would count against the issue or PR they got
    return FREE.includes(a.status) || (a.status === 'error' && Date.now() - (a.endedAt ?? 0) >= ERROR_COOLDOWN_MS);
  }

  /** Why an agent's coding agent can't start on this computer; null when it can, or when it isn't started here (in the cloud, by the SDK). */
  private cannotStart(agent: Pick<PersistedAgent, 'host' | 'cli'>): string | null {
    if (agent.host === 'box' || this.state.settings.runtime !== 'terminal' || !this.backend.terminals) return null;
    return this.cliTrouble(agent.cli || this.state.settings.defaultCli);
  }

  /** The same for a CLI. OpenCode's version decides, so it has to wait until the office has read it. */
  private cliTrouble(cli: AgentCli): string | null {
    if (!this.clis.length && cli === 'opencode') return "The office hasn't read OpenCode's version yet.";
    return this.namedTrouble(cli);
  }

  /** The same for one picked by its name, which can be before the office has looked. */
  private namedTrouble(cli: AgentCli): string | null {
    return this.refusedClis.get(cli) ?? cliProblem(this.clis, cli);
  }

  /** Which CLIs this computer has: when the office starts, and when one was replaced while it ran. */
  private async lookForClis() {
    const look = ++this.cliLooks;
    const clis = await this.backend.detectClis().catch((error) => void console.warn('could not look for agent CLIs', error));
    if (look !== this.cliLooks) return; // a later look knows better
    if (!clis) return this.tellWhoCannotStart();
    this.refusedClis.clear();
    if (JSON.stringify(clis) === JSON.stringify(this.clis)) return;
    this.clis = clis;
    this.broadcast({ type: 'clis', clis });
    for (const { id, version, problem } of clis) {
      if (problem) console.warn(problem);
      if (id === 'opencode') debugLog('opencode', 'version check', { version, ok: !problem });
    }
    this.tellWhoCannotStart();
  }

  /** Refuses work the manager hands to an agent who is busy or couldn't start on it. */
  private checkCanWork(agent: PersistedAgent) {
    if (BUSY.includes(agent.status)) throw new HttpError(409, `${agent.name} is busy: ${this.agentDoing(agent)}`);
    const problem = this.cannotStart(agent);
    if (problem) throw new HttpError(409, `${agent.name} can't take work: ${problem}`);
  }

  /** Once the office knows its CLIs, or its default changed: whose can't start, so the manager knows why they take no work. */
  private tellWhoCannotStart() {
    const team = this.state.agents.filter(({ role }) => role !== 'ceo');
    for (const problem of new Set(team.map((agent) => this.cannotStart(agent)))) {
      if (!problem) continue;
      const agents = team.filter((agent) => this.cannotStart(agent) === problem);
      for (const agent of agents) this.appendLog(agent, [{ kind: 'error', text: `⏸ They take no work: ${problem}` }]);
      this.postMessage('office', `⏸ ${agents.map(({ name }) => name).join(', ')} can't take work: ${problem} You can also give them another coding agent (Team tab, or Settings for the default).`);
    }
  }

  /** A floor's agents who can take work now, by desk. */
  private available(repo: PersistedRepo) {
    return this.state.agents.filter((a) => a.repoId === repo.id && a.role !== 'ceo' && this.isFree(a)).sort((x, y) => x.desk - y.desk);
  }

  private scheduleOffset = 0;
  private issueFailures = new Map<string, number>(); // `${repoId}#${issue}` → failed sessions on it
  private nudged = new Set<string>(); // `${repoId}#${issue}`: its agent was asked once to finish the missing PR
  private mergingPrs = new Map<string, string>(); // `${repoId}#${pr}`: GitHub is merging it now (auto-merge or the manager's Merge) or the office updating its branch: MERGING_PR or updatingPr
  private prFilesSeen = new Map<string, { sha: string; files: string[]; verdict?: { inputs: string; reason: string | null } }>(); // `${repoId}#${pr}`: its changed files at that head, for merge holds
  private fixNudged = new Set<string>(); // `${repoId}#${pr}`: its fix session was asked once to push or say why not
  private pausedUntil = 0; // Claude's usage limit was hit: nothing new starts before this
  private pacingUntil = 0; // Claude warned about usage: new issues are paced until this
  private pacingLimit: string | null = null; // which of Claude's limits the pacing is for
  private lastWarning: UsageWarningView | null = null; // the latest usage warning, for the usage meter
  private waiver: Waiver | null = null; // pacing the manager cleared with "Resume full speed"
  private lastUsage = '';

  /** Backlog issues that can start now, most urgent first: the ones holding up the longest chain of other issues, then the oldest. */
  private readyIssues(repo: PersistedRepo) {
    const issues = this.repoRt.get(repo.id)!.issues;
    const open = new Set(issues.map((i) => i.number));
    const weight = holdUps(issues);
    return issues
      .filter(
        (i) =>
          !i.labels.some((l) => /^(swarm:skip|wontfix|question)$/i.test(l)) &&
          !this.issueTaken(repo, i.number) &&
          !this.isHeld(repo.id, i.number) &&
          blockers(i.body, open).length === 0 &&
          (this.issueFailures.get(`${repo.id}#${i.number}`) ?? 0) < MAX_ISSUE_FAILURES,
      )
      .map((issue) => ({ issue, ...weight.get(issue.number)! }))
      .sort((x, y) => y.chain - x.chain || y.waiting - x.waiting || x.issue.number - y.issue.number);
  }

  /**
   * Finish work in flight: test queued PRs (oldest first) and get failed ones fixed. Returns true if work started.
   * Any free agent but the PR's author tests it (handOut.ts pickTester); its author goes on with other work meanwhile. A failed PR goes back to its author when they're free; while the
   * author is still in a session on it, it waits for them; otherwise any free agent takes it. A PR whose desks keep
   * failing to set up sits out.
   */
  private startPipelineWork(repo: PersistedRepo): boolean {
    const free = this.available(repo);
    if (!free.length) return false;
    const now = Date.now();
    const floor = this.floorState(this.repoRt.get(repo.id)!);
    const waiting = (status: QaRecord['status'], task: PrepJob['task']) =>
      this.state.qa
        .filter(
          (q) =>
            q.repoId === repo.id &&
            q.status === status &&
            stillOpen({ kind: 'pr', number: q.prNumber }, floor) &&
            !prepHeld(this.prepStrikes.get(prepKey(repo.id, q.prNumber, task)), now),
        )
        .sort((x, y) => x.updatedAt - y.updatedAt);
    const fixes = waiting('failed', 'fix');
    const owed = new Set(fixes.map((q) => q.devAgentId).filter((id): id is string => !!id));
    for (const rec of waiting('queued', 'qa')) {
      const othersCan = this.state.agents.some((a) => a.repoId === repo.id && a.role !== 'ceo' && a.id !== rec.devAgentId && a.status !== 'stopped' && !this.cannotStart(a));
      const tester = pickTester(free, rec.devAgentId, owed, othersCan, now - rec.updatedAt);
      if (!tester) continue;
      void this.runQa(tester, repo, rec);
      return true;
    }
    for (const rec of fixes) {
      const author = this.state.agents.find((a) => a.id === rec.devAgentId && a.repoId === repo.id && a.role !== 'ceo') ?? null;
      const headRef = this.repoRt.get(repo.id)!.pulls.find((p) => p.number === rec.prNumber)?.headRefName ?? null;
      const to = fixGoesTo(author, !!author && free.includes(author), rec.prNumber, headRef);
      if (to === 'wait') continue; // the author gets it when their session ends
      void this.runFix(to === 'author' ? author! : (free.find((a) => !owed.has(a.id)) ?? free[0]), repo, rec);
      return true;
    }
    return false;
  }

  /**
   * Give a free agent the next backlog issue (auto-assign floors only). Returns true if work started. Issues that say
   * "Depends on #N" wait until #N is closed; the rest go in readyIssues() order.
   */
  private startIssueWork(repo: PersistedRepo): boolean {
    if (!repo.autoAssign || !this.mayStart('issue')) return false;
    const agent = this.available(repo)[0];
    const next = agent ? this.readyIssues(repo)[0] : undefined;
    if (!agent || !next) return false;
    // assign() flips the agent to 'preparing' synchronously, so the next pass sees it as busy.
    void this.assign(agent.id, next.issue.number).catch((err) => console.warn('auto-assign failed', err));
    return agent.status === 'preparing';
  }

  private limited() {
    return Date.now() < this.pausedUntil;
  }

  /** Claude turned a session away for the usage limit: start nothing new until it resets, rather than failing agent after agent. */
  private pauseForLimit(resetsAt: number | null) {
    const until = (resetsAt ?? Date.now() + LIMIT_PAUSE_MS) + 30_000;
    if (until <= this.pausedUntil) return;
    const fresh = Date.now() >= this.pausedUntil;
    this.pausedUntil = until;
    if (fresh) this.postMessage('office', `⏸ Claude's usage limit was reached. The office starts no new work until ${new Date(until).toLocaleTimeString()}; sessions already running carry on.`);
    this.emitUsage();
  }

  /** Claude warned that usage is getting high: pace new issues until the window resets, rather than run into the limit. */
  private paceForWarning(info: UsageWarning) {
    const now = Date.now();
    this.lastWarning = warningView(info, now);
    const until = info.resetsAt && info.resetsAt > now ? info.resetsAt : now + PACING_MS;
    // The manager already resumed full speed for this window: they topped up, or their usage was reset.
    if (until <= this.pacingUntil || waived(info, this.waiver, now)) return this.emitUsage();
    const fresh = now >= this.pacingUntil;
    this.pacingUntil = until;
    this.pacingLimit = info.rateLimitType;
    if (fresh) this.postMessage('office', pacingMessage(info, until, this.state.settings.pacingSessions, now));
    this.emitUsage();
  }

  /** The manager's "Resume full speed" (they topped up, or their usage was reset): pacing ends now. A hard pause never does. */
  resumeFullSpeed(): UsageView {
    const now = Date.now();
    const refused = resumeRefusal({ now, pausedUntil: this.pausedUntil, pacingUntil: this.pacingUntil });
    if (refused) throw new HttpError(409, refused);
    this.waiver = { until: this.pacingUntil, limit: this.pacingLimit };
    this.pacingUntil = 0;
    this.postMessage('office', '⏩ You resumed full speed: new issues start as usual again. If Claude turns a session away at the limit, the office still pauses until it resets.');
    this.emitUsage();
    setTimeout(() => this.schedule(), 200);
    return this.usageNow();
  }

  /** The demo's stand-in for Claude's usage warning or limit (POST /api/usage/simulate), so pacing and the pause can be tried. */
  simulateUsage(kind: unknown): UsageView {
    const fake = this.backend.simulateUsage;
    if (!fake) throw new HttpError(404, 'Usage can only be simulated in the demo office.');
    if (kind !== 'warning' && kind !== 'limit') throw new HttpError(400, 'kind must be "warning" or "limit"');
    const usage = fake(kind, Date.now());
    if ('limitResetsAt' in usage) this.pauseForLimit(usage.limitResetsAt);
    else {
      this.waiver = null; // a simulated warning always paces, even after Resume full speed
      this.paceForWarning(usage);
    }
    return this.usageNow();
  }

  /** May work of this kind start now, as far as Claude's usage goes? */
  private mayStart(kind: WorkKind) {
    return mayStart(kind, { now: Date.now(), pausedUntil: this.pausedUntil, pacingUntil: this.pacingUntil, running: this.running(), pacingSessions: this.state.settings.pacingSessions });
  }

  private usageNow() {
    return usageView({ now: Date.now(), pausedUntil: this.pausedUntil, pacingUntil: this.pacingUntil }, this.lastWarning);
  }

  private emitUsage() {
    const usage = this.usageNow();
    const key = JSON.stringify(usage);
    if (key === this.lastUsage) return;
    const was = this.lastUsage ? (JSON.parse(this.lastUsage) as typeof usage).state : 'normal';
    this.lastUsage = key;
    this.broadcast({ type: 'usage', usage });
    if (usage.state !== was && usage.state !== 'normal') {
      const until = usage.until ? new Date(usage.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'it resets';
      if (usage.state === 'paused') this.notifier.notify('usage', "Claude's usage limit was reached", `The office starts no new work until ${until}; running sessions carry on.`);
      else this.notifier.notify('usage', 'Pacing new work', `Claude warned that usage is high, so new issues start slowly until ${until}.`);
    }
  }

  /** Pacing and pauses run out on their own: say so when pacing ends. */
  private tickUsage() {
    if (this.pacingUntil && Date.now() >= this.pacingUntil) {
      this.pacingUntil = 0;
      this.postMessage('office', "✅ Claude's usage is back to normal. The office starts new work at full speed again.");
    }
    this.emitUsage();
  }

  // ---------- mission control ----------

  private opsTimer: NodeJS.Timeout | null = null;
  private lastOps = '';
  private qaWaits = new Map<string, number>(); // `${repoId}#${pr}` -> how long its QA run in progress waited for a tester

  /** A sync's merges (stamped with their issues' ages) and finished check runs go into mission control's history. */
  private recordSync(repo: PersistedRepo, pulls: PullInfo[]) {
    const now = Date.now();
    if (recordMerges(this.state.ops, repo.id, pulls, now) + recordChecks(this.state.ops, repo.id, pulls, now) > 0) this.save();
  }

  /** Every floor as mission control sees it now. */
  private opsNow(): OpsView {
    const floors: OpsFloorState[] = this.state.repos.map((r) => {
      const rt = this.repoRt.get(r.id);
      return {
        repoId: r.id,
        floor: r.floor,
        ready: rt?.lastSync ? this.readyIssues(r).length : 0,
        agents: this.state.agents.filter((a) => a.repoId === r.id),
        prs: (rt?.pulls ?? [])
          .filter((p) => p.state === 'OPEN')
          .map((p) => {
            const q = this.state.qa.find((x) => x.repoId === r.id && x.prNumber === p.number);
            return { number: p.number, qa: q ? this.qaView(q) : null, why: q?.stuckWhy ?? q?.mergeNote ?? null };
          }),
      };
    });
    return opsView(floors, this.state.ops, Date.now());
  }

  /** Recompute mission control shortly: changes usually come several at a time. */
  private opsSoon() {
    this.opsTimer ??= setTimeout(() => this.emitOps(), 400);
  }

  /** Broadcast mission control's numbers, but only when they changed: the wall repaints only then. */
  private emitOps() {
    if (this.opsTimer) clearTimeout(this.opsTimer);
    this.opsTimer = null;
    const ops = this.opsNow();
    const key = JSON.stringify(ops);
    if (key === this.lastOps) return;
    this.lastOps = key;
    this.broadcast({ type: 'ops', ops });
  }

  /** A failed session releases its issue for someone else; an issue that keeps failing waits for the manager. */
  private issueFailed(repo: PersistedRepo, n: number | null) {
    if (n == null || this.limited()) return; // the usage limit isn't the issue's fault
    const key = `${repo.id}#${n}`;
    const failures = (this.issueFailures.get(key) ?? 0) + 1;
    this.issueFailures.set(key, failures);
    if (failures === MAX_ISSUE_FAILURES) {
      this.postMessage('office', `⚠️ Issue #${n} on ${repo.fullName} failed ${failures} sessions in a row, so auto-assign skips it now. Assign it to someone by hand once it's sorted.`);
    }
  }

  /**
   * Hand out work for free session slots. Finishing beats starting: QA and QA fixes on every floor go before any new issue.
   * Within each phase floors take turns (one job per floor per pass), and the starting floor rotates between calls,
   * so no repo can hog the slots.
   */
  private schedule() {
    if (this.recovering) return; // the old work isn't dropped yet
    this.tickUsage();
    this.progressTick();
    if (this.officeUpdateTick()) return; // draining for the office's own update
    this.applyTeamChanges(); // before handing out work, so agents on their way out get none
    if (this.limited()) return;
    // Management first: the CEO's jobs are short and shape everyone else's work.
    this.maybeHeartbeat();
    this.startCeoWork();
    const repos = this.state.repos.filter((r) => {
      const rt = this.repoRt.get(r.id);
      return rt && rt.lastSync != null && rt.cloneStatus !== 'error';
    });
    if (repos.length === 0) return;
    this.scheduleOffset = (this.scheduleOffset + 1) % repos.length;
    const order = [...repos.slice(this.scheduleOffset), ...repos.slice(0, this.scheduleOffset)];
    for (const start of [(r: PersistedRepo) => this.startPipelineWork(r), (r: PersistedRepo) => this.startIssueWork(r)]) {
      let progress = true;
      while (progress) {
        progress = false;
        for (const repo of order) {
          if (this.slotsFull()) return;
          if (start(repo)) progress = true;
        }
      }
    }
  }

  // ---------- the office's own update ----------

  private drainInput(): DrainInput {
    const u = this.officeUpdate;
    return {
      now: Date.now(),
      behind: this.officeHead ? u.behind : 0,
      launcher: this.backend.office.launcher,
      autoUpdate: this.state.settings.autoUpdate !== false,
      requested: u.requested,
      postponedUntil: u.postponedUntil,
      postponedBehind: u.postponedBehind,
      failed: u.failed,
      failedBehind: u.failedBehind,
      drainingSince: u.drainingSince,
      sent: u.sent,
      running: this.running() - this.inBoxes().length, // cloud agents carry on in their Boxes through the restart
    };
  }

  private officeUpdateView(): OfficeUpdateView {
    const u = this.officeUpdate;
    const input = this.drainInput();
    const d = drainDecision(input);
    const until = u.postponedUntil ? new Date(u.postponedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    const detail = d.state === 'failed' ? u.failed : d.state === 'waiting' ? `Postponed until ${until}, or until a newer commit lands.` : null;
    return { state: d.state, behind: input.behind, launcher: input.launcher, drainingSince: u.drainingSince ?? d.drainingSince, running: input.running, detail, ...(this.upstreamDrift && { upstream: this.upstreamDrift }) };
  }

  private emitOfficeUpdate() {
    if (!this.officeHead) return;
    const view = this.officeUpdateView();
    const key = JSON.stringify(view);
    if (key === this.lastOfficeView) return;
    this.lastOfficeView = key;
    this.broadcast({ type: 'officeUpdate', officeUpdate: view });
  }

  /** The own-folder check found the office this many commits behind GitHub. */
  private setOfficeBehind(behind: number) {
    const u = this.officeUpdate;
    if (u.failed && u.failedBehind === null) u.failedBehind = behind; // only a newer commit retries a failed update by itself
    u.behind = behind;
    if (behind === 0) Object.assign(u, { requested: false, failed: null, failedBehind: null });
    this.officeUpdateTick();
  }

  /**
   * Take the office's own update one step (see drainDecision): drain, and once nothing is running, or the drain timed
   * out, hand it to the launcher. True while nothing new may start.
   */
  private officeUpdateTick(): boolean {
    if (!this.officeHead) return false;
    const u = this.officeUpdate;
    const d = drainDecision(this.drainInput());
    if (d.state === 'draining' && u.drainingSince === null) {
      const running = this.running();
      this.postMessage(
        'office',
        `⬆️ Updating the office (${u.behind} new commit${u.behind === 1 ? '' : 's'}). Nothing new starts${running ? ` while ${running} running session${running === 1 ? '' : 's'} finish` : ''}; then it installs and restarts.`,
      );
    }
    u.drainingSince = d.drainingSince;
    if (d.send) void this.handOver(d.timedOut);
    this.emitOfficeUpdate();
    return d.state === 'draining' || d.state === 'updating';
  }

  /** Drained: hand the update to the launcher. Sessions still running after the timeout stop the way a restart stops them. */
  private async handOver(timedOut: boolean) {
    const u = this.officeUpdate;
    const from = this.officeHead!;
    u.sent = true;
    // Cloud agents working in their Boxes carry on through the restart: the restarted office picks them up.
    const busy = this.state.agents.filter((a) => BUSY.includes(a.status) && !this.inBoxes().includes(a));
    if (timedOut) this.postMessage('office', `⏱ ${busy.length} session${busy.length === 1 ? ' was' : 's were'} still running after 20 minutes. Stopped; the work goes back to the queue after the update.`);
    this.emitOfficeUpdate();
    u.handedOver = true;
    await this.writeState().catch((err) => console.warn('could not save the state', err)); // still "working": the restarted office recovers them
    for (const a of busy) this.agentRt.get(a.id)?.session?.stop();
    try {
      const result = await this.backend.office.update(from);
      if (result) await this.afterUpdate(result); // the demo: nothing restarts
    } catch (err) {
      await this.afterUpdate({ from, to: from, ok: false, error: `the launcher didn't take the update: ${oneLine(err)}`, installed: false, built: false, at: Date.now() });
    }
  }

  /** An update that didn't restart the office (the demo, or a failed hand-over): recover like a restart would, then report it. */
  private async afterUpdate(result: LastUpdate) {
    const u = this.officeUpdate;
    Object.assign(u, { sent: false, handedOver: false, requested: false, drainingSince: null });
    const interrupted = this.state.agents.filter((a) => BUSY.includes(a.status) && !this.inBoxes().includes(a));
    const preparing = new Set(interrupted.filter((a) => a.status === 'preparing'));
    for (const a of interrupted) {
      this.cutOff(a, 'The office updated itself while this agent was working.');
      const rt = this.agentRt.get(a.id);
      if (rt) Object.assign(rt, { session: null, currentTool: null });
    }
    this.ensureCeo(interrupted);
    this.recover(interrupted, preparing);
    interrupted.forEach((a) => this.emitAgent(a));
    await this.reportUpdate(result);
    if (!result.ok) u.failedBehind = u.behind;
    const own = this.state.repos.find((r) => this.backend.office.isOwnFolder(this.backend.mainDir(r.fullName)));
    if (own) await this.syncFolder(own);
    this.emitCeo();
    this.save();
    setTimeout(() => this.schedule(), 300);
  }

  /** One phone message about the last update (the launcher's last-update.json, or the demo's fake). */
  private async reportUpdate(result: LastUpdate) {
    const commits = result.ok && result.to ? await this.backend.office.commitsBetween(result.from, result.to) : null;
    this.postMessage('office', lastUpdateMessage(result, commits));
    Object.assign(this.officeUpdate, { failed: result.ok ? null : result.error || 'unknown error', failedBehind: null });
  }

  /** The manager's Update now (drain now, even with automatic updates off) or Later (not for 2 hours, or until a newer commit). */
  updateOffice(action: unknown): OfficeUpdateView {
    if (action !== 'now' && action !== 'later') throw new HttpError(400, 'action must be "now" or "later"');
    const u = this.officeUpdate;
    if (!this.officeHead || !this.backend.office.launcher) throw new HttpError(409, 'The office can only update itself when its launcher started it (npm run dev or npm start).');
    if (u.sent) throw new HttpError(409, 'The update is already under way.');
    if (u.behind <= 0) throw new HttpError(409, 'The office is up to date: there is nothing to update.');
    if (action === 'now') Object.assign(u, { requested: true, postponedUntil: null });
    else Object.assign(u, { requested: false, postponedUntil: Date.now() + POSTPONE_MS, postponedBehind: u.behind });
    this.officeUpdateTick();
    setTimeout(() => this.schedule(), 200);
    return this.officeUpdateView();
  }

  /**
   * The manager's Check now (#2): how far the office's GitHub repo is behind the repo it was forked from. GitHub is
   * asked only here, never while the check is off, and nothing is fetched or merged.
   */
  async checkUpstream(): Promise<OfficeUpdateView> {
    if (this.state.settings.upstreamCheck !== true) throw new HttpError(409, 'Turn on the upstream check first.');
    if (!this.officeHead) throw new HttpError(409, "The office doesn't run from a git checkout, so it has no upstream to compare with.");
    try {
      this.upstreamDrift = await this.backend.office.upstreamDrift();
    } catch (error) {
      const why = (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 200);
      console.warn(`[upstream] check failed: ${why}`);
      this.upstreamDrift = { checkedAt: Date.now(), ok: false, behind: 0, text: `Couldn't check upstream: ${why}`, url: null };
    }
    debugLog('upstream', 'checked', this.upstreamDrift);
    this.emitOfficeUpdate();
    return this.officeUpdateView();
  }

  // ---------- the CEO ----------

  private ceo() {
    return this.state.agents.find((a) => a.id === CEO_ID)!;
  }

  /** The company always has a CEO. One cut off by a server restart picks its job back up. */
  private ensureCeo(interrupted: PersistedAgent[]) {
    let a = this.state.agents.find((x) => x.id === CEO_ID);
    if (!a) {
      a = {
        id: CEO_ID,
        name: CEO_NAME,
        repoId: '',
        role: 'ceo',
        look: lookFor(CEO_NAME),
        task: null,
        desk: 0,
        color: '#e63946',
        hair: '#2b2118',
        skin: pick(SKIN),
        style: null,
        model: CEO_MODEL,
        effort: CEO_EFFORT,
        cli: 'claude',
        machine: null,
        status: 'idle',
        issueNumber: null,
        issueTitle: null,
        branch: null,
        prNumber: null,
        prUrl: null,
        startedAt: null,
        endedAt: null,
        costUsd: 0,
        turns: 0,
        sessionId: null,
        sessionCli: null,
        lastError: null,
        logTail: [],
      };
      this.state.agents.push(a);
      this.agentRt.set(a.id, { log: [], session: null, currentTool: null, browserUrl: null, screenshot: null, shots: [], terminal: null });
      this.appendLog(a, [{ kind: 'system', text: `🏛️ ${a.name} moved into the corner office. The CEO studies every floor, sizes its team and plans its work.` }]);
    }
    const i = interrupted.indexOf(a);
    if (i >= 0) {
      interrupted.splice(i, 1);
      a.status = 'idle';
      a.lastError = null;
      this.appendLog(a, [{ kind: 'system', text: '↺ The office server restarted. Picking the job back up.' }]);
    }
    if (this.state.ceo.job) {
      this.state.ceo.queue.unshift(this.state.ceo.job);
      this.state.ceo.job = null;
    }
    this.state.ceo.lastReviewAt ??= Date.now(); // the first review comes one heartbeat after the office opens
  }

  private ceoFloor(repoId?: string) {
    const repo = repoId ? this.state.repos.find((r) => r.id === repoId) : undefined;
    if (!repo) return null;
    return { floor: repo.floor, fullName: repo.fullName, clone: this.backend.mainDir(repo.fullName), mission: repo.mission, backlog: this.repoRt.get(repo.id)?.issues.length ?? 0 };
  }

  private ceoInfo(): CeoInfo {
    const c = this.state.ceo;
    const view = (j: CeoJob) => ({ kind: j.kind, label: jobLabel(j, this.ceoFloor(j.repoId)) });
    const min = this.state.settings.ceoHeartbeatMin;
    return {
      queue: c.queue.map(view),
      job: c.job ? view(c.job) : null,
      lastReviewAt: c.lastReviewAt,
      nextReviewAt: min > 0 && c.lastReviewAt ? this.reviewDueAt() : null,
    };
  }

  private emitCeo() {
    this.broadcast({ type: 'ceo', ceo: this.ceoInfo() });
  }

  /** Queue a job for the CEO: one onboarding and one plan per floor, one review, and chat messages merge into one reply. */
  private enqueueCeo(job: CeoJob) {
    const q = this.state.ceo.queue;
    const same = q.findIndex((j) => j.kind === job.kind && (job.kind === 'review' || job.kind === 'chat' || (j.repoId === job.repoId && j.prNumber === job.prNumber)));
    if (same >= 0) q[same] = job.kind === 'chat' ? { ...q[same], text: `${q[same].text}\n${job.text}` } : job;
    else q.push(job);
    this.emitCeo();
    this.save();
    setTimeout(() => this.schedule(), 150);
  }

  /** Start the CEO's next job when they're free and a session slot is open. Replies to the manager go first. */
  private startCeoWork(): void {
    const a = this.state.agents.find((x) => x.id === CEO_ID);
    const c = this.state.ceo;
    // A triage whose PR is no longer stuck (the manager stepped in, or it closed) has nothing left to do.
    const stale = c.queue.filter((j) => j.kind === 'triage' && !this.stuckRecord(j));
    if (stale.length) {
      c.queue = c.queue.filter((j) => !stale.includes(j));
      this.emitCeo();
      this.save();
    }
    if (!a || BUSY.includes(a.status) || c.job || c.queue.length === 0) return;
    if (this.slotsFull()) return;
    const rank: Record<CeoJob['kind'], number> = { chat: 0, triage: 0, onboard: 1, plan: 1, review: 2 };
    // A floor's jobs wait for its clone and first sync, so the CEO has something to read.
    const ready = (j: CeoJob) => {
      const rt = j.repoId ? this.repoRt.get(j.repoId) : undefined;
      return !rt || rt.cloneStatus === 'error' || (rt.cloneStatus === 'ready' && rt.lastSync != null);
    };
    const job = [...c.queue].sort((x, y) => rank[x.kind] - rank[y.kind]).find(ready);
    if (!job) return;
    c.queue.splice(c.queue.indexOf(job), 1);
    const rt = job.repoId ? this.repoRt.get(job.repoId) : undefined;
    if (job.repoId && (!rt || rt.cloneStatus === 'error')) {
      const repo = this.state.repos.find((r) => r.id === job.repoId);
      if (repo) this.postMessage('office', `⚠️ ${a.name} couldn't study floor ${repo.floor}: the repository clone failed (${rt?.cloneError ?? 'unknown error'}).`);
      this.emitCeo();
      this.save();
      return this.startCeoWork();
    }
    void this.runCeoJob(a, job);
  }

  /** The coding agent the CEO's next session runs. */
  private ceoCli(agent: PersistedAgent): AgentCli {
    return this.state.settings.runtime === 'terminal' && this.backend.terminals ? ceoCliOf(agent.cli) : 'claude';
  }

  private ceoPromptInput(agent: PersistedAgent): Parameters<typeof ceoSystemPrompt>[0] {
    const { settings } = this.state;
    return { name: agent.name, company: settings.companyName, manager: settings.managerName, notesFile: CEO_NOTES, sessionLimit: settings.sessionLimit, maxAgents: settings.maxAgents, scaling: settings.scaling, cli: this.ceoCli(agent) };
  }

  /** The floors' clones the CEO reads. */
  private ceoReadDirs(): string[] {
    return this.state.repos.filter((floorRepo) => this.repoRt.get(floorRepo.id)?.cloneStatus === 'ready').map((floorRepo) => this.backend.mainDir(floorRepo.fullName));
  }

  private async runCeoJob(a: PersistedAgent, job: CeoJob) {
    const rt = this.agentRt.get(a.id)!;
    const floor = this.ceoFloor(job.repoId);
    const label = jobLabel(job, floor);
    this.state.ceo.job = job;
    Object.assign(a, { status: 'working' as AgentStatus, task: null, issueNumber: null, issueTitle: label, startedAt: Date.now(), endedAt: null, costUsd: 0, turns: 0, lastError: null });
    this.appendLog(a, [
      { kind: 'system', text: '' },
      { kind: 'system', text: `━━━ ${label} ━━━` },
    ]);
    if (job.kind === 'chat') this.appendLog(a, [{ kind: 'manager', text: `▶ Manager: ${job.text}` }]);
    if (job.kind === 'review') {
      this.state.ceo.lastReviewAt = Date.now();
      this.state.ceo.lastFingerprint = this.fingerprint();
    }
    this.ceoIssues = new IssueCap(MAX_ISSUES_PER_JOB);
    this.ceoAsked = askedFor(job);
    this.emitAgent(a);
    this.emitCeo();
    this.save();
    await fs.mkdir(CEO_DIR, { recursive: true }).catch(() => undefined);
    const triage = job.kind === 'triage' ? await this.triagePr(job) : null;
    if (a.status !== 'working') {
      // stopped before the session started
      this.state.ceo.job = null;
      if (job.kind === 'triage') this.endTriage(job);
      this.emitCeo();
      return;
    }
    // A chat carries on from the CEO's last session, so "why did you propose that?" has an answer.
    const { how, dropped } = this.sessionRuntime(a, job.kind === 'chat' ? (a.sessionId ?? undefined) : undefined);
    this.noteFreshSession(a, dropped, how.cli);
    const cli = how.cli ?? 'claude';
    const floorDirs = this.ceoReadDirs();
    rt.session = this.backend.startSession(
      {
        cwd: CEO_DIR,
        prompt: ceoJobPrompt(job, floor, triage),
        systemAppend: ceoSystemPrompt(this.ceoPromptInput(a)),
        model: ceoModel(a.model, cli, this.state.settings, CEO_MODEL),
        effort: a.effort || CEO_EFFORT,
        browserTesting: false,
        additionalDirectories: floorDirs,
        role: 'ceo',
        rules: sessionRules({ role: 'ceo', defaultBranch: '', workDir: CEO_DIR, temp: null, readOnlyDirs: floorDirs }),
        office: this.officeTools(),
        ...how,
      },
      {
        log: (entries) => this.appendLog(a, entries),
        tool: (name) => {
          if (rt.currentTool === name) return;
          rt.currentTool = name;
          this.emitAgent(a);
        },
        sessionId: (id) => {
          a.sessionId = id;
          a.sessionCli = id ? cli : null;
        },
        browserUrl: () => undefined,
        screenshot: () => undefined,
        turn: (text) => this.postMessage('ceo', text),
        limited: (at) => this.pauseForLimit(at),
        usageWarning: (info) => this.paceForWarning(info),
        finished: (result) => this.onCeoFinished(a, result),
      },
    );
  }

  private onCeoFinished(a: PersistedAgent, result: SessionResult) {
    const rt = this.agentRt.get(a.id);
    if (!rt || this.officeUpdate.handedOver) return;
    rt.session = null;
    rt.currentTool = null;
    a.endedAt = Date.now();
    a.costUsd += result.costUsd;
    a.turns += result.turns;
    recordCost(this.state.ops, '', result.costUsd, a.endedAt);
    const job = this.state.ceo.job;
    this.state.ceo.job = null;
    if (job?.kind === 'triage') this.endTriage(job);
    if (result.interrupted) this.interrupted(a);
    if (a.status === 'stopped') {
      // the manager already logged the stop
    } else if (!result.ok) {
      a.status = 'error';
      a.lastError = result.errors.join('; ') || 'Session failed';
      if (job?.kind === 'review') {
        this.state.ceo.lastFingerprint = null; // nobody looked: the next one is due though nothing changes
        this.state.ceo.failedReviews++;
      }
      this.appendLog(a, [{ kind: 'error', text: `✗ ${a.lastError}` }]);
      const what = job ? jobLabel(job, this.ceoFloor(job.repoId)).toLowerCase() : 'working';
      this.postMessage('office', `⚠️ ${a.name} hit a problem while ${what}: ${a.lastError.slice(0, 240)}`);
    } else {
      a.status = 'done';
      this.state.ceo.failedReviews = 0;
      const filed = this.ceoIssues.total ? ` · ${this.ceoIssues.total} issue${this.ceoIssues.total === 1 ? '' : 's'} filed` : '';
      this.appendLog(a, [{ kind: 'done', text: `✔ Done in ${this.minutes(a)}m · ${a.turns} turns${filed}` }]);
    }
    for (const id of this.ceoIssues.repos) void this.syncRepo(id);
    this.emitAgent(a);
    this.emitCeo();
    this.save();
    setTimeout(() => this.schedule(), 300);
  }

  /** The manager's phone → the CEO. Injected into a running session, otherwise the CEO picks it up next. */
  async messageCeo(text: string) {
    checkMessage(CEO_ID, text);
    const t = text.trim();
    const a = this.ceo();
    this.postMessage('manager', t);
    const rt = this.agentRt.get(a.id)!;
    if (rt.session) {
      try {
        rt.session.send(`Message from the manager (they read your reply on their phone, so keep it short):\n${t}`);
        this.appendLog(a, [{ kind: 'manager', text: `▶ Manager: ${t}` }]);
        this.ceoIssues.managerMessage(); // a new request: the issue cap counts from here
        this.ceoAsked = true;
        return;
      } catch (error) {
        if (!(error instanceof HttpError)) throw error; // else this session takes no message any more: the next one gets it
      }
    }
    this.enqueueCeo({ kind: 'chat', text: t, at: Date.now() });
  }

  requestReview() {
    if (this.state.repos.length === 0) throw new HttpError(400, 'Connect a repo first: the CEO needs a floor to review.');
    this.enqueueCeo({ kind: 'review', at: Date.now() });
  }

  onboardFloor(repoId: string) {
    const repo = this.repo(repoId);
    this.enqueueCeo({ kind: 'onboard', repoId: repo.id, at: Date.now() });
  }

  /** The manager hands the CEO a brief for a floor; the CEO turns it into issues and a team. */
  planFloor(repoId: string, mission?: string) {
    const repo = this.repo(repoId);
    if (typeof mission === 'string') {
      repo.mission = mission.trim().slice(0, 4000);
      this.emitRepo(repo);
    }
    if (!repo.mission) throw new HttpError(400, 'Write a brief first: what should this floor build?');
    this.enqueueCeo({ kind: 'plan', repoId: repo.id, at: Date.now() });
  }

  /** Everything the heartbeat cares about. When it hasn't changed since the last review, the review is skipped. */
  private fingerprint() {
    const data = {
      repos: this.state.repos.map((r) => {
        const rt = this.repoRt.get(r.id);
        return [r.id, r.mission, r.summary, rt?.issues.map((i) => i.number), rt?.pulls.filter((p) => p.state === 'OPEN').map((p) => p.number)];
      }),
      agents: this.state.agents.filter((a) => a.role !== 'ceo').map((a) => [a.id, FREE.includes(a.status) ? 'free' : a.status]),
      qa: this.state.qa.map((q) => [q.repoId, q.prNumber, q.status]),
      requests: this.state.requests.filter((r) => r.status === 'pending').map((r) => r.id),
    };
    return crypto.createHash('sha1').update(JSON.stringify(data)).digest('hex');
  }

  /** When the CEO's next review is due. Each one that fails doubles the wait, or a CEO who can't work would fail all night. */
  private reviewDueAt(): number {
    return (this.state.ceo.lastReviewAt ?? 0) + this.state.settings.ceoHeartbeatMin * 60_000 * 2 ** Math.min(this.state.ceo.failedReviews, 4);
  }

  private maybeHeartbeat() {
    const min = this.state.settings.ceoHeartbeatMin;
    const c = this.state.ceo;
    if (!min || this.state.repos.length === 0 || c.job?.kind === 'review' || c.queue.some((j) => j.kind === 'review')) return;
    if (Date.now() < this.reviewDueAt()) return;
    if (this.fingerprint() === c.lastFingerprint) {
      c.lastReviewAt = Date.now(); // nothing changed since the last review
      this.emitCeo();
      this.save();
      return;
    }
    this.enqueueCeo({ kind: 'review', at: Date.now() });
  }

  // ---------- triage ----------

  /**
   * A PR the office can't move on its own (needs-human): the CEO triages it first, at most MAX_TRIAGES times, and the
   * manager hears when the CEO escalates or takes no action, or when it keeps getting stuck. True: it went to the CEO.
   */
  private stuck(rec: QaRecord, patch: Partial<QaRecord>, why: string): boolean {
    if (!this.state.qa.includes(rec)) return false; // its PR closed: nothing is stuck
    this.setQa(rec, { ...patch, status: 'needs-human', stuckWhy: why });
    const step = triageStep({ kind: 'stuck', triages: rec.triages });
    if (step.do !== 'triage') {
      this.escalate(rec, step.do === 'escalate' ? step.note : null);
      return false;
    }
    rec.triages += 1;
    this.enqueueCeo({ kind: 'triage', repoId: rec.repoId, prNumber: rec.prNumber, at: Date.now() });
    this.setQa(rec, {}); // the card shows the CEO looking
    return true;
  }

  /** Tell the manager a stuck PR needs them, once each time it gets stuck. note: what the CEO adds. */
  private escalate(rec: QaRecord, note: string | null) {
    if (rec.status !== 'needs-human' || rec.escalated) return;
    this.setQa(rec, { escalated: true });
    const repo = this.state.repos.find((r) => r.id === rec.repoId);
    if (repo) this.postMessage('office', `⚠️ PR #${rec.prNumber} on ${repo.fullName} needs you: ${rec.stuckWhy ?? 'it is stuck'}.${note ? ` ${note}` : ''}`);
  }

  /** The CEO's triage job for this PR, queued or running. */
  private triageJob(q: Pick<QaRecord, 'repoId' | 'prNumber'>) {
    const c = this.state.ceo;
    return [c.job, ...c.queue].find((j) => j?.kind === 'triage' && j.repoId === q.repoId && j.prNumber === q.prNumber) ?? null;
  }

  /** The record a triage job is for, while it is still waiting on a decision. */
  private stuckRecord(job: CeoJob) {
    return this.state.qa.find((q) => q.repoId === job.repoId && q.prNumber === job.prNumber && q.status === 'needs-human' && !q.escalated);
  }

  /** What a triage job's prompt says about its PR: the QA record and GitHub's view of it now. null: no longer stuck. */
  private async triagePr(job: CeoJob): Promise<TriagePr | null> {
    const rec = this.stuckRecord(job);
    const repo = this.state.repos.find((r) => r.id === job.repoId);
    if (!rec || !repo) return null;
    const listed = this.repoRt.get(repo.id)?.pulls.find((p) => p.number === rec.prNumber);
    const pr = await this.backend.prDetails(repo.fullName, rec.prNumber).catch(() => null);
    if ((pr ?? listed)?.state !== 'OPEN') return null;
    return {
      number: rec.prNumber,
      title: pr?.title ?? listed?.title ?? '',
      url: pr?.url ?? listed?.url ?? '',
      round: rec.round,
      why: rec.stuckWhy,
      summary: rec.summary,
      fixInstructions: rec.fixInstructions,
      mergeNote: rec.mergeNote,
      checks: pr?.checks ?? listed?.checks ?? 'none',
      failedChecks: pr?.failedChecks ?? listed?.failedChecks.map((c) => c.name) ?? [],
      pendingChecks: pr?.pendingChecks ?? listed?.pendingChecks ?? [],
      mergeable: pr?.mergeable ?? listed?.mergeable ?? 'UNKNOWN',
      mergeState: pr?.mergeState ?? listed?.mergeState ?? 'UNKNOWN',
      triage: rec.triages,
    };
  }

  /** A triage job ended (done, failed or stopped): a PR still waiting on a decision goes to the manager. */
  private endTriage(job: CeoJob) {
    const rec = this.stuckRecord(job);
    const pull = rec && this.repoRt.get(rec.repoId)?.pulls.find((p) => p.number === rec.prNumber);
    const step = triageStep({ kind: 'ended', acted: !rec || (pull != null && pull.state !== 'OPEN') }); // a closed PR leaves QA on the next sync
    if (rec && step.do === 'escalate') this.escalate(rec, step.note);
  }

  /** The stuck PR a triage tool names; refused unless it is on the current triage job's floor (see checkTriageTarget). */
  private async triageTarget(target: { floor: number; pr: number }) {
    const job = this.state.ceo.job;
    const jobFloor = job?.kind === 'triage' ? (this.state.repos.find((jobRepo) => jobRepo.id === job.repoId)?.floor ?? null) : null;
    const repo = this.state.repos.find((candidate) => candidate.floor === target.floor);
    const pr = Number(target.pr);
    const listed = repo ? this.repoRt.get(repo.id)?.pulls.find((pull) => pull.number === pr) : undefined;
    // The last sync may be a minute old and doesn't list closed PRs: ask GitHub about this one.
    const fresh = repo && target.floor === jobFloor ? await this.backend.prDetails(repo.fullName, pr).catch(() => null) : null;
    const rec = repo ? this.state.qa.find((record) => record.repoId === repo.id && record.prNumber === pr) : undefined;
    checkTriageTarget({ jobFloor, floor: target.floor, pr, pull: fresh ?? listed, status: rec?.status });
    // Only a head read just now: a cached one can be stale, and checkQaRetry would take it for the requested changes.
    return { repo: repo!, rec: rec!, listed, head: fresh?.headSha ?? null };
  }

  private async triageRetryQa(x: { floor: number; pr: number }) {
    const { repo, rec, head } = await this.triageTarget(x);
    checkQaRetry(rec, head);
    await this.sendToQa(repo.id, rec.prNumber);
    return `PR #${rec.prNumber} is queued for QA round ${rec.round}.`;
  }

  private async triageSendBack(x: { floor: number; pr: number; note: string }) {
    const { repo, rec } = await this.triageTarget(x);
    const note = String(x.note ?? '').trim();
    if (!note) throw new HttpError(400, 'Say what the developer should do: the note goes with the fix.');
    await this.sendBackToDev(repo.id, rec.prNumber, note, `${this.ceo().name}, the CEO`);
    return `PR #${rec.prNumber} goes back to a developer with QA's findings and your note.`;
  }

  private async triageRerunChecks(x: { floor: number; pr: number }) {
    const { repo, rec, listed, head } = await this.triageTarget(x);
    checkQaRetry(rec, head); // with a manager request pending it always ends in sendToQa
    const runIds = failedRunIds(listed?.failedChecks ?? []);
    if (!listed || !runIds.length) {
      const failed = listed?.failedChecks.map((c) => c.name) ?? [];
      throw new HttpError(409, `PR #${rec.prNumber} has no failed GitHub Actions runs to re-run${failed.length ? ` (${failed.join(', ')} can't be re-run from here)` : ''}.`);
    }
    this.refuseWhileMerging(repo.id, rec.prNumber); // before GitHub re-runs anything: the manager's Merge anyway is on it
    await this.backend.rerunFailedJobs(repo.fullName, runIds);
    const runs = `${runIds.length} failed run${runIds.length === 1 ? '' : 's'}`;
    if (rec.status !== 'needs-human' || this.mergingPrs.has(`${repo.id}#${rec.prNumber}`)) return `Re-running ${runs} on PR #${rec.prNumber}. The manager decided on it meanwhile, so it stays as they left it.`;
    // A pending manager request keeps the old passedSha, but that pass no longer clears the PR to merge.
    if (rec.passedSha && rec.passedSha === listed.headSha && rec.fixReason !== 'manager') {
      // QA signed off on this commit: the merge gate waits for the re-run and merges if it goes green.
      this.setQa(rec, { status: 'passed', rerunSha: listed.headSha, rerunAt: Date.now(), pendingSince: null, mergeNote: 're-running a failed check' });
      return `Re-running ${runs} on PR #${rec.prNumber}. QA passed this commit, so it merges if they go green.`;
    }
    await this.sendToQa(repo.id, rec.prNumber);
    return `Re-running ${runs} on PR #${rec.prNumber}, and it is queued for QA round ${rec.round}.`;
  }

  private async triageClosePull(x: { floor: number; pr: number; comment: string }) {
    const { repo, rec, listed } = await this.triageTarget(x);
    const comment = String(x.comment ?? '').trim();
    if (!comment) throw new HttpError(400, 'Say why the pull request is closing: the comment is posted on it.');
    const issues = listed ? issuesResolvedBy(listed) : [];
    const ceo = this.ceo().name;
    await this.backend.commentPull(repo.fullName, rec.prNumber, `${comment}\n\n<sub>Closed by ${ceo}, the cubefarm CEO, after triage.${issues.length ? ' Its issue stays open, so it is built again.' : ''}</sub>`);
    // Closing deletes no branch and leaves the issue open, so the scheduler hands it out again.
    await this.backend.closePull(repo.fullName, rec.prNumber);
    this.postMessage('office', `🗂️ ${ceo} closed PR #${rec.prNumber} on floor ${repo.floor}: ${comment.split('\n')[0].slice(0, 200)}`);
    this.dropRecord(repo, rec.prNumber);
    this.learnPull(repo, { number: rec.prNumber, headRefName: listed?.headRefName ?? '', closesIssues: listed?.closesIssues ?? [], isCrossRepository: listed?.isCrossRepository }, 'CLOSED', true); // built again
    void this.syncRepo(repo.id);
    return `Closed PR #${rec.prNumber}.${issues.length ? ` ${issues.map((n) => `#${n}`).join(', ')} stay${issues.length === 1 ? 's' : ''} open, so a developer builds it again.` : ''}`;
  }

  private async triageEscalate(x: { floor: number; pr: number; reason: string }) {
    const { rec } = await this.triageTarget(x);
    const step = triageStep({ kind: 'escalate', reason: String(x.reason ?? '').split('\n')[0].slice(0, 300) });
    if (step.do === 'escalate') this.escalate(rec, step.note && `${this.ceo().name}: ${step.note}`);
    return `The manager has PR #${rec.prNumber} now, with your diagnosis.`;
  }

  // ---------- idle desks ----------

  private bootAt = Date.now();
  private deskWatch = new Map<string, { busyAt: number | null; trimmedAt: number | null }>(); // desk → what the sweeps saw
  private trimming = false;

  /** An agent's desk is in use: a task (preparing, working, testing or fixing) or a live CLI in their terminal. Hands off a fired agent's. */
  private deskBusy(a: PersistedAgent) {
    const rt = this.agentRt.get(a.id);
    return !rt || !this.state.agents.includes(a) || BUSY.includes(a.status) || !!rt.session || !!rt.terminal?.live;
  }

  /**
   * Free disk space on desks idle longer than settings.trimIdleDesksMin: every agent's desk, and each floor's preview
   * worktree while no preview runs. One desk at a time, once per idle stretch; one phone message per sweep that freed anything.
   */
  private async trimIdleDesks() {
    const min = this.state.settings.trimIdleDesksMin;
    if (!min || this.trimming) return;
    this.trimming = true;
    try {
      const now = Date.now();
      type Desk = { key: string; name: string; endedAt: number | null; busy: () => boolean; trim: (stillIdle: () => boolean) => Promise<DeskTrim | null> };
      const desks: Desk[] = [];
      for (const a of this.state.agents) {
        const repo = this.state.repos.find((r) => r.id === a.repoId);
        if (!repo) continue;
        const name = `${a.name}'s desk on ${repo.fullName}`;
        const trim = a.machine ? (idle: () => boolean) => this.machinesFor(a).trimDesk(a.machine!, repo.fullName, idle) : (idle: () => boolean) => this.backend.trimDesk(repo.fullName, this.agentSlug(a), idle);
        desks.push({ key: a.id, name, endedAt: a.endedAt, busy: () => this.deskBusy(a), trim });
      }
      for (const repo of this.state.repos) {
        const busy = () => !this.state.repos.includes(repo) || this.previews.active(repo);
        desks.push({ key: `preview:${repo.id}`, name: `the preview desk of ${repo.fullName}`, endedAt: null, busy, trim: (idle) => this.backend.trimDesk(repo.fullName, PREVIEW_SLUG, idle) });
      }
      for (const key of this.deskWatch.keys()) if (!desks.some((d) => d.key === key)) this.deskWatch.delete(key);
      const seen = desks.map((d) => {
        const w = this.deskWatch.get(d.key) ?? { busyAt: null, trimmedAt: null };
        this.deskWatch.set(d.key, w);
        const busy = d.busy();
        if (busy) w.busyAt = now;
        return { key: d.key, busy, idleSince: idleSince(d.endedAt, w.busyAt, this.bootAt), trimmedAt: w.trimmedAt };
      });
      const due = new Set(desksToTrim(seen, min, now));
      let freed = 0;
      let count = 0;
      for (const d of desks.filter((x) => due.has(x.key))) {
        // Asked again inside the repo lock: a task that started since is never pulled out from under its agent.
        const result = await d.trim(() => !d.busy()).catch((err) => {
          console.warn(`could not trim ${d.name}:`, oneLine(err));
          return undefined;
        });
        if (result === undefined) continue;
        // Folders Windows still had locked are tried again at the next sweep.
        if (!result?.skipped.length) this.deskWatch.get(d.key)!.trimmedAt = Date.now();
        if (!result?.freed) continue;
        freed += result.freed;
        count++;
        const locked = result.skipped.length ? `; still locked: ${result.skipped.join(', ')}` : '';
        console.log(`trimmed ${d.name}: freed ${formatBytes(result.freed)} (${result.removed.join(', ')})${locked}`);
      }
      if (count) this.postMessage('office', freedMessage(freed, count));
    } finally {
      this.trimming = false;
    }
  }

  // ---------- the watchdog and the office doctor (#262) ----------

  private activity = new Map<string, number>(); // agent id -> their session's latest output or tool activity
  private watch: WatchMemory = { remedied: new Map(), nudged: new Map() };
  private doctor: DoctorFinding[] = [];
  private ignored = new Set<string>(); // findings the manager ignored, until they go away
  private lastDoctor = '';
  private silenced = new Set<string>(); // sessions the demo's pretend restart cut off: their end is ignored
  private stalled = new Set<string>(); // the demo's stuck sessions

  /**
   * A session about to start in a desk folder that's gone: the desk is set up again first, on the same branch (at the
   * PR's head when there is one). Null when it couldn't be (prepare() said why) or the agent was stopped meanwhile. A
   * tester's has to be at the commit their task is about: otherwise the PR goes back in line, to be tested anew.
   */
  private async restoreDesk(a: PersistedAgent, repo: PersistedRepo): Promise<string | null> {
    const run = this.nextRun(a);
    a.status = 'preparing';
    this.appendLog(a, [{ kind: 'system', text: this.agentRt.get(a.id)?.halfDesk ? 'The office stopped while their desk was being set up, so that is done again first.' : 'Their desk folder is gone, so it is set up again first.' }]);
    this.emitAgent(a);
    const rec = a.task === 'qa' ? this.state.qa.find((record) => record.repoId === repo.id && record.prNumber === a.prNumber && record.status === 'testing' && record.qaAgentId === a.id) : undefined;
    const job: PrepJob | undefined = rec && { rec, task: 'qa', queuedAt: rec.updatedAt };
    const desk = await this.prepare(a, repo, { pr: a.prNumber ?? undefined, head: rec?.testedSha ?? undefined }, a.branch ?? `swarm/desk-${this.agentSlug(a)}`, job);
    if (desk) return desk.cwd;
    if (job) {
      this.giveUpRun(a, run, job);
      if (job.rec.status === 'queued') job.rec.testedSha = null; // nobody finished testing it, so the next one starts from the last pass
    }
    return null;
  }

  /** When an agent's session last showed signs of life. Claude Code reports every step; other CLIs may only report a turn's end, so their terminal output counts too. */
  private activeAt(a: PersistedAgent) {
    const rt = this.agentRt.get(a.id);
    const term = rt?.terminal;
    const cli = rt?.ran?.cli ?? a.sessionCli ?? (a.cli || this.state.settings.defaultCli);
    return Math.max(this.activity.get(a.id) ?? a.startedAt ?? Date.now(), cli !== 'claude' && term ? term.outputAt : 0);
  }

  /** The agent's task as the office knows it now (closeCleanup.ts). */
  private workOf(a: PersistedAgent): WorkState {
    const rt = this.repoRt.get(a.repoId);
    if (!rt || !a.task) return 'unknown';
    const f = this.floorState(rt);
    const issue = a.task === 'issue' && a.issueNumber != null ? issueOpen(a.issueNumber, f) : null;
    return workState(issue === null ? null : issue ? 'OPEN' : 'CLOSED', a.prNumber != null ? (pullNow(a.prNumber, f)?.state ?? null) : null);
  }

  /** Every minute: find what's stuck (watchdog.ts), heal what can safely be healed, and list the rest for the doctor. heal false: only list. */
  private watchdogTick(heal = true) {
    const now = Date.now();
    forget(this.watch, now);
    // A cloud agent whose Box is being set up, that the office can't reach right now or that waits to be signed in isn't stuck: left be.
    const away = (a: PersistedAgent) => a.host === 'box' && (!!a.needsSignIn || ['creating', 'setting-up', 'disconnected'].includes(this.boxMachines.stateOf(a.machine ?? machineName(a.id))));
    const agents: WatchAgent[] = this.state.agents.filter((a) => !away(a)).map((a) => ({
      id: a.id,
      name: a.name,
      repoId: a.repoId,
      role: a.role,
      status: a.status,
      task: a.task,
      issueNumber: a.issueNumber,
      prNumber: a.prNumber,
      startedAt: a.startedAt,
      activeAt: this.activeAt(a),
      work: this.workOf(a),
    }));
    const unclosed = this.state.repos.flatMap((r) => {
      const rt = this.repoRt.get(r.id);
      return rt?.lastSync ? unclosedIssues(r.id, rt.issues.map((i) => i.number), rt.pulls) : [];
    });
    const { auto, doctor } = triage(diagnose(agents, this.state.qa, unclosed, now), this.watch, now);
    if (heal) {
      const done = auto.map(({ problem, remedy }) => this.remedy(problem, remedy, now)).filter((t): t is string => !!t);
      if (done.length) {
        this.postMessage('office', `🩺 The watchdog ${nameList(done)}.`);
        setTimeout(() => this.schedule(), 200);
      }
    }
    const agent = (id: string | null) => this.state.agents.find((x) => x.id === id);
    this.doctor = doctor.map((p) => finding(p, (id) => agent(id)?.name ?? null, agent(p.agentId) ? this.workOf(agent(p.agentId)!) : null, now));
    for (const id of this.ignored) if (!this.doctor.some((f) => f.id === id)) this.ignored.delete(id);
    this.emitDoctor();
  }

  /** Apply an automatic remedy. Returns what to tell the manager, or null. */
  private remedy(p: Problem, remedy: Remedy, now: number): string | null {
    const a = p.agentId ? this.state.agents.find((x) => x.id === p.agentId) : undefined;
    const rec = p.prNumber != null ? this.state.qa.find((q) => q.repoId === p.repoId && q.prNumber === p.prNumber) : undefined;
    const what = p.prNumber != null ? `PR #${p.prNumber}` : `#${p.issueNumber}`;
    const mins = Math.round((now - p.since) / 60_000);
    if (remedy === 'nudge') {
      const session = a && this.agentRt.get(a.id)?.session;
      if (!a || !session) return null;
      this.watch.nudged.set(p.key, now);
      try {
        session.send(nudgeText(now - p.since));
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        // It takes no message any more: the next remedy puts its task back in line.
        this.appendLog(a, [{ kind: 'system', text: `🩺 No sign of life for ${mins} minutes, and this session takes no nudge.` }]);
        return null;
      }
      this.appendLog(a, [{ kind: 'system', text: `🩺 No sign of life for ${mins} minutes: the office nudged them.` }]);
      return null;
    }
    this.watch.remedied.set(p.key, now);
    if (remedy === 'requeue' && a) {
      this.requeue(a, `the watchdog put ${what} back in line after ${mins} ${p.kind === 'quiet' ? 'quiet minutes and a nudge' : 'minutes setting up a desk'}`);
      return `put ${a.name}'s ${what} back in line (${p.kind === 'quiet' ? `quiet for ${mins} minutes, even after a nudge` : `stuck setting up a desk for ${mins} minutes`})`;
    }
    if (remedy === 'clear' && a) {
      this.requeue(a, `${what} is already ${this.workOf(a) === 'merged' ? 'merged' : 'closed'}`);
      return `cleared ${a.name}'s desk (${what} was finished)`;
    }
    if (remedy === 'retry-qa' && rec) {
      this.setQa(rec, { status: 'queued', qaAgentId: null });
      return `sent PR #${rec.prNumber} back to QA (nobody was testing it)`;
    }
    if (remedy === 'refix' && rec) {
      this.setQa(rec, { status: 'failed' });
      return `put PR #${rec.prNumber}'s fix back in line (nobody was on it)`;
    }
    return null;
  }

  /** Stop the agent if they're busy and put their work back in line, without a strike: an issue back on the board, a QA run or fix back in its PR's queue. */
  private requeue(a: PersistedAgent, why: string) {
    for (const q of this.state.qa) {
      if (q.qaAgentId === a.id && q.status === 'testing') this.setQa(q, { status: 'queued', qaAgentId: null });
      if (q.devAgentId === a.id && q.status === 'fixing') this.setQa(q, { status: 'failed' });
    }
    if (BUSY.includes(a.status)) this.stopForClosure(a, why);
    else this.dropTask(a, `↺ ${why[0].toUpperCase()}${why.slice(1)}. Cleared desk.`);
    this.save();
  }

  private doctorView(): DoctorFinding[] {
    return this.doctor.filter((f) => !this.ignored.has(f.id));
  }

  private emitDoctor() {
    const doctor = this.doctorView();
    const key = JSON.stringify(doctor);
    if (key === this.lastDoctor) return;
    this.lastDoctor = key;
    this.broadcast({ type: 'doctor', doctor });
  }

  /** The doctor's one-click fix (POST /api/doctor/fix): the console's own actions, for the finding they were offered on. */
  async doctorFix(id: unknown, fix: unknown) {
    const f = this.doctor.find((x) => x.id === id);
    if (!f) throw new HttpError(404, 'That finding is gone: the office may have sorted it out already.');
    if (!f.fixes.includes(fix as DoctorFix)) throw new HttpError(400, `"${String(fix)}" doesn't fix this one. Try ${f.fixes.join(' or ')}.`);
    const a = f.agentId ? this.state.agents.find((x) => x.id === f.agentId) : undefined;
    const rec = f.prNumber != null ? this.state.qa.find((q) => q.repoId === f.repoId && q.prNumber === f.prNumber) : undefined;
    const need = <T>(x: T | undefined, what: string): T => {
      if (!x) throw new HttpError(404, `${what} is gone: the office may have sorted it out already.`);
      return x;
    };
    if (fix === 'stop') this.stopAgent(need(a, 'That agent').id);
    else if (fix === 'clear') this.resetAgent(need(a, 'That agent').id);
    else if (fix === 'requeue') this.requeue(need(a, 'That agent'), 'the manager put the work back in line from the office doctor');
    else if (fix === 'retry-qa') {
      this.clearPrepStrikes(f.repoId, f.prNumber!);
      this.setQa(need(rec, `PR #${f.prNumber}'s QA record`), { status: 'queued', qaAgentId: null });
    } else if (fix === 'send-back') {
      const r = need(rec, `PR #${f.prNumber}'s QA record`);
      // A PR left "testing" or "fixing" with nobody on it goes back to a developer as it is; otherwise it's the console's Send back.
      if (r.status === 'testing' || r.status === 'fixing') this.setQa(r, { status: 'failed', qaAgentId: null });
      else await this.sendBackToDev(f.repoId, f.prNumber!);
    } else if (fix === 'close-issue') await this.closeIssueByManager(f.repoId, f.issueNumber!, f.prNumber ?? undefined);
    this.watchdogTick(false);
    setTimeout(() => this.schedule(), 200);
    return this.doctorView();
  }

  /** "Ignore" on a finding: hidden until it goes away (and shows again if it comes back). */
  doctorIgnore(id: unknown) {
    if (!this.doctor.some((f) => f.id === id)) throw new HttpError(404, 'That finding is gone already.');
    this.ignored.add(String(id));
    this.emitDoctor();
    return this.doctorView();
  }

  /**
   * The demo's scenarios (POST /api/doctor/demo). restart: an office restart that finds finished work and desks gone ·
   * stuck: a session goes quiet for 20 minutes · later: 10 more minutes pass for the stuck ones · unclosed: an issue
   * a merged PR resolved stays open · check: the watchdog looks now.
   */
  async demoDoctor(action: unknown): Promise<{ text: string; doctor: DoctorFinding[] }> {
    const dd = this.backend.demoDoctor;
    if (!dd) throw new HttpError(404, 'The office doctor can only be tried out in the demo office.');
    let text = 'The watchdog looked.';
    if (action === 'restart') text = await this.demoRestart(dd);
    else if (action === 'stuck') {
      const a = this.state.agents.find((x) => x.role !== 'ceo' && x.status === 'working' && !this.stalled.has(x.id) && this.agentRt.get(x.id)?.session && dd.stall(x.id));
      if (!a) throw new HttpError(409, 'Nobody is working right now. Wait for someone to start an issue, then try again.');
      this.stalled.add(a.id);
      this.activity.set(a.id, Date.now() - QUIET_MS - 60_000);
      this.watchdogTick();
      text = `${a.name} went quiet 21 minutes ago (pretend), and the watchdog nudged them.`;
    } else if (action === 'later') {
      const skip = NUDGE_WAIT_MS + 60_000;
      for (const id of this.stalled) {
        if (!this.state.agents.some((a) => a.id === id && a.status === 'working')) this.stalled.delete(id);
        else this.activity.set(id, (this.activity.get(id) ?? Date.now()) - skip);
      }
      for (const [key, at] of this.watch.nudged) if ([...this.stalled].some((id) => key.includes(`:${id}:`))) this.watch.nudged.set(key, at - skip);
      this.watchdogTick();
      text = 'Eleven more minutes passed for the stuck sessions.';
    } else if (action === 'unclosed') {
      const repo = this.state.repos[0];
      const made = repo && dd.unclosedMerge(repo.fullName, 15 * 60_000);
      if (!made) throw new HttpError(409, 'The first floor has no open issue to leave open.');
      await this.syncRepo(repo.id);
      this.watchdogTick();
      text = `PR #${made.pr} merged 15 minutes ago (pretend), but issue #${made.issue} is still open.`;
    } else if (action === 'check') this.watchdogTick();
    else throw new HttpError(400, 'action must be "restart", "stuck", "later", "unclosed" or "check"');
    return { text, doctor: this.doctorView() };
  }

  /**
   * The demo's restart, in place: of the people working, one's CLI keeps going (followed again), the others' sessions
   * end as if the office stopped and their desks are gone, and half of those finished their work on GitHub meanwhile.
   * Then the office reconciles as it does after a real restart.
   */
  private async demoRestart(dd: NonNullable<Backend['demoDoctor']>): Promise<string> {
    if (this.state.agents.some((a) => a.status === 'preparing')) throw new HttpError(409, 'Someone is still setting up a desk. Try again in a moment.');
    const busy = this.state.agents.filter((a) => a.role !== 'ceo' && a.status === 'working' && a.task && this.agentRt.get(a.id)?.session);
    if (busy.length < 2) throw new HttpError(409, 'Wait until at least two people are working, then try again.');
    const [keep, ...rest] = busy;
    rest.forEach((a, i) => {
      const repo = this.repo(a.repoId);
      dd.dropDesk(this.deskOf(a, repo));
      if (i % 2 === 0) {
        if (a.task === 'issue' && !a.prNumber && a.issueNumber) dd.finishQuietly(repo.fullName, 'issue', a.issueNumber);
        else if (a.prNumber) dd.finishQuietly(repo.fullName, 'pr', a.prNumber);
      }
      const rt = this.agentRt.get(a.id)!;
      const session = rt.session;
      rt.session = null;
      rt.currentTool = null;
      this.silenced.add(a.id);
      session?.stop();
      this.silenced.delete(a.id);
    });
    const restart = await this.reconcileRestart((a) => a === keep); // keep's session never stopped: nothing to reattach
    this.finishRestart(restart);
    setTimeout(() => this.schedule(), 500);
    return restartMessage(restart.counts) ?? 'Restarted: nothing to do.';
  }

  // ---------- progress: coins, decorations, achievements and careers (#210, #226) ----------

  /** Tell the ledger something happened; send on whatever it changed. emitAgents false: the caller emits them. */
  private ledger(ev: LedgerEvent, emitAgents = true) {
    this.fanout(applyLedger(this.state.progress, ev), emitAgents);
  }

  private fanout(fx: Effects, emitAgents = true) {
    if (!fx.changed) return;
    if (fx.reward) this.broadcast({ type: 'reward', reward: fx.reward });
    if (emitAgents) {
      for (const id of fx.careers) {
        const a = this.state.agents.find((x) => x.id === id);
        if (a) this.emitAgent(a);
      }
    }
    for (const u of fx.unlocked) {
      const def = achievementDef(u.id);
      if (!def) continue;
      this.postMessage('office', `🏆 Achievement unlocked: ${def.icon} ${def.name}. ${def.blurb} (${u.detail}). Its trophy is on the lobby's shelf.`);
      this.toast('success', `🏆 Achievement unlocked: ${def.icon} ${def.name}`);
    }
    if (fx.progress) this.broadcast({ type: 'progress', progress: this.progressView() });
    this.save();
  }

  private progressView(): ProgressView {
    return progressView(this.state.progress, this.state.repos.map((r) => r.id));
  }

  /** Who wrote a PR, as far as the office knows: its QA record's author, the one holding it, or the one its branch is named after. */
  private prAuthor(repo: PersistedRepo, pr: PullInfo): string | null {
    const devs = this.state.agents.filter((a) => a.repoId === repo.id && a.role !== 'ceo');
    const rec = this.state.qa.find((q) => q.repoId === repo.id && q.prNumber === pr.number);
    if (rec?.devAgentId && devs.some((a) => a.id === rec.devAgentId)) return rec.devAgentId;
    const holder = devs.find((a) => a.task !== 'qa' && (a.prNumber === pr.number || a.branch === pr.headRefName));
    if (holder) return holder.id;
    const m = /^swarm\/issue-\d+-(.+)$/i.exec(pr.headRefName);
    return m ? (devs.find((a) => slugify(a.name) === m[1].toLowerCase())?.id ?? null) : null;
  }

  /** The scheduler's beat: a new day for the ledger, and a full house when everyone on a floor is busy at once. */
  private progressTick() {
    const now = Date.now();
    this.ledger({ kind: 'tick', at: now });
    for (const r of this.state.repos) {
      const team = this.state.agents.filter((a) => a.repoId === r.id);
      if (team.length >= FULL_HOUSE && team.every((a) => BUSY.includes(a.status))) this.ledger({ kind: 'full-house', repoName: r.fullName, people: team.length, at: now });
    }
  }

  private command(r: CommandResult): ProgressView {
    if ('error' in r) throw new HttpError(409, r.error);
    this.fanout(r.effects);
    return this.progressView();
  }

  /** The lobby kiosk's Buy: a decoration for a floor, paid with its coins. It waits in the floor's decor box. */
  buyDecoration(repoId: string, item: unknown): ProgressView {
    return this.command(buyDecor(this.state.progress, this.repo(repoId).id, item));
  }

  /** Put a decoration in one of a floor's slots, move it to another, or (slot null) back in the floor's decor box. */
  placeDecoration(repoId: string, body: { item?: unknown; slot?: unknown; from?: unknown }): ProgressView {
    const repo = this.repo(repoId);
    const spot = (v: unknown) => (v === null || v === undefined ? null : typeof v === 'string' ? v : undefined);
    const slot = spot(body.slot);
    const from = spot(body.from);
    if (slot === undefined || from === undefined) throw new HttpError(400, 'slot and from are decoration spots (or null)');
    return this.command(placeDecor(this.state.progress, repo.id, repo.fullName, { item: body.item, slot, from }, Date.now()));
  }

  /** The player finished a coffee; `id` is the browser's own for it, so a retried report counts once. */
  drankCoffee(id: unknown) {
    if (typeof id !== 'string' || !/^[\w-]{4,80}$/.test(id)) throw new HttpError(400, 'A coffee needs an id');
    this.ledger({ kind: 'coffee', id, at: Date.now() });
    return { coffees: this.state.progress.coffees };
  }

  /** Demo only, for QA: coins for a floor (`coins`), or more time on the team (`tenure`, everyone without an agent id). */
  demoProgress(body: { action?: unknown; repoId?: unknown; coins?: unknown; agentId?: unknown; days?: unknown }): ProgressView {
    if (!this.backend.demo) throw new HttpError(403, 'Only the demo office hands out coins and tenure');
    if (body.action === 'coins') return this.command(grantCoins(this.state.progress, this.repo(String(body.repoId ?? '')).id, Number(body.coins)));
    if (body.action === 'tenure') {
      const agentId = typeof body.agentId === 'string' && body.agentId ? this.agent(body.agentId).id : undefined;
      return this.command(addTenure(this.state.progress, Number(body.days), agentId));
    }
    throw new HttpError(400, 'action is "coins" or "tenure"');
  }

  // ---------- the phone ----------

  private postMessage(from: PhoneMessage['from'], text: string, requestId?: string) {
    const clipped = from === 'manager' ? text.trim().slice(0, MESSAGE_MAX) : text.trim().slice(0, 6000);
    const m: PhoneMessage = { id: this.messageSeq++, from, text: clipped, at: Date.now(), ...(requestId ? { requestId } : {}) };
    const v = this.state.settings.voice;
    if (v.provider !== 'off' && speaks(m, v)) m.voice = v.provider; // what the phone's ▶ replays it with
    this.state.messages.push(m);
    if (this.state.messages.length > KEEP_MESSAGES) this.state.messages.splice(0, this.state.messages.length - KEEP_MESSAGES);
    this.broadcast({ type: 'message', message: m });
    this.save();
    // Proposals are notified as such (proposeHire, proposeLetGo).
    if (from === 'ceo' && !requestId) this.notifier.notify('ceoMessage', this.ceo().name, plainText(m.text), `${this.ceo().name}: ${plainText(m.text, 100)}`);
    return m;
  }

  /** The team's holiday greeting (shared/themes.ts) from the CEO, once a day while a theme is on. */
  private greet() {
    const text = dueGreeting(new Date(), this.state.settings.themes, this.state.settings.managerName || this.user || '', this.state.messages);
    if (text) this.postMessage('ceo', text);
  }

  // ---------- notifications ----------

  private notifyNeedsHuman(rec: QaRecord) {
    const repo = this.state.repos.find((r) => r.id === rec.repoId);
    const title = this.repoRt.get(rec.repoId)?.pulls.find((p) => p.number === rec.prNumber)?.title;
    const name = repo?.fullName.split('/')[1] ?? rec.repoId;
    this.notifier.notify('needsHuman', `PR #${rec.prNumber} needs you`, `${name}${title ? `: ${title}` : ''}. ${rec.stuckWhy ? `Stuck because ${rec.stuckWhy}.` : rec.summary ?? ''}`, `${name} #${rec.prNumber}${title ? ` ${title}` : ''}`);
  }

  private notifyMerge(repo: PersistedRepo, n: number, title: string) {
    const name = repo.fullName.split('/')[1];
    this.notifier.notify('merge', `Merged PR #${n}`, `${name}${title ? `: ${title}` : ''}`, `${name} #${n}${title ? ` ${title}` : ''}`);
  }

  /** Agents stuck in an error for STUCK_ERROR_MS: the manager hears once per error (checked every minute). */
  private notifyStuck() {
    const now = Date.now();
    for (const { agent: a, key } of stuckAgents(this.state.agents, now, this.toldStuck)) {
      this.toldStuck.add(key);
      const repo = this.state.repos.find((r) => r.id === a.repoId);
      const mins = Math.round((now - (a.endedAt ?? now)) / 60_000);
      this.notifier.notify('agentError', `${a.name} needs help`, `In an error for ${mins} minutes${repo ? ` on floor ${repo.floor}` : ''}: ${clip(a.lastError ?? 'their session failed', 200)}`, `${a.name}${repo ? ` (floor ${repo.floor})` : ''}`);
    }
    for (const key of this.toldStuck) if (!this.state.agents.some((a) => key === `${a.id}:${a.endedAt ?? 0}` && a.status === 'error')) this.toldStuck.delete(key);
  }

  markPhoneRead(at: number) {
    const t = Math.min(Number(at) || Date.now(), Date.now());
    if (t <= this.state.phoneReadAt) return;
    this.state.phoneReadAt = t;
    this.broadcast({ type: 'phoneRead', at: t });
    this.save();
  }

  // ---------- ping-pong ----------

  /**
   * A ping-pong game finished on `repoId`'s floor (the client plays it): onto that floor's leaderboard it goes.
   * `players` are 'player' (the manager) or agents on the floor, `score` their points in the same order.
   */
  recordPong(repoId: string, body: unknown) {
    this.repo(repoId);
    const game = parsePongResult(body);
    if ('error' in game) throw new HttpError(400, game.error);
    const [a, b] = game.players.map((id) => {
      if (id === PONG_PLAYER) return { id, name: this.state.settings.managerName.trim() || 'Manager' };
      const agent = this.state.agents.find((x) => x.id === id && x.repoId === repoId);
      if (!agent) throw new HttpError(400, `${id} doesn't work on this floor`);
      return { id, name: agent.name };
    });
    const board = recordGame(this.state.pong[repoId] ?? [], { players: [a, b], score: game.score, at: Date.now() });
    this.state.pong[repoId] = board;
    this.broadcast({ type: 'pong', repoId, board });
    this.save();
    return board;
  }

  // ---------- team changes ----------

  private addRequest(req: HireRequestView) {
    this.state.requests.push(req);
    const decided = this.state.requests.filter((r) => r.status !== 'pending');
    if (decided.length > KEEP_DECIDED_REQUESTS) {
      const drop = new Set(decided.slice(0, decided.length - KEEP_DECIDED_REQUESTS));
      this.state.requests = this.state.requests.filter((r) => !drop.has(r));
    }
    this.broadcast({ type: 'request', request: req });
    this.save();
  }

  private decide(req: HireRequestView, patch: Pick<HireRequestView, 'status' | 'note' | 'decidedBy'>) {
    Object.assign(req, patch, { decidedAt: Date.now() });
    this.broadcast({ type: 'request', request: req });
    this.save();
  }

  /** "Codex · gpt-6 · high": what an agent runs, where it isn't the office default ('' when it all is). */
  private setupLabel(x: { cli: AgentCli | ''; model: string; effort: EffortLevel | ''; host?: MachineHost | '' }) {
    return [x.cli ? cliLabel(x.cli) : '', x.model, x.effort ? `${x.effort} effort` : '', x.host === 'box' ? 'in the cloud' : ''].filter(Boolean).join(' · ');
  }

  /** A team change goes through: the new agent joins as set up here (the manager's changes win), or an agent leaves. */
  approveRequest(id: string, overrides: { name?: string; cli?: string; model?: string; effort?: string; host?: string; note?: string } = {}, by: 'manager' | 'auto' = 'manager') {
    const req = this.state.requests.find((r) => r.id === id);
    if (!req) throw new HttpError(404, 'That team change no longer exists');
    if (req.status !== 'pending') throw new HttpError(409, `That team change was already ${req.status}`);
    const repo = this.repo(req.repoId);
    // The manager's note (from the lobby card) reaches the CEO as managerNote, as a decline's does.
    const note = (overrides.note ?? '').trim().slice(0, 400);
    const quoted = note ? ` Your note: "${note}"` : '';
    if (req.kind === 'hire') {
      const name = overrides.name?.trim() || req.name;
      const agent = this.hireAgent(repo.id, {
        name,
        cli: overrides.cli ?? req.cli,
        host: overrides.host ?? req.host ?? '',
        strict: true,
        model: overrides.model ?? req.model,
        effort: overrides.effort ?? req.effort,
        look: name === req.name ? req.look : undefined,
        appearance: { color: req.color, hair: req.hair, skin: req.skin },
        // the request's id: the candidate waiting in the lobby was drawn from it, so they look the same at their desk
        id: req.id,
      });
      Object.assign(req, { agentId: agent.id, name: agent.name, cli: agent.cli, host: agent.host ?? 'local', model: agent.model, effort: agent.effort });
      this.decide(req, { status: 'approved', note, decidedBy: by });
      const setup = this.setupLabel(req);
      this.postMessage('office', by === 'auto' ? `🤖 ${agent.name} joined floor ${repo.floor}${setup ? ` (${setup})` : ''}.` : `✅ You hired ${agent.name} for floor ${repo.floor}${setup ? ` (${setup})` : ''}.${quoted}`, req.id);
      this.toast('success', `${agent.name} joined floor ${repo.floor}`);
      return;
    }
    const a = req.agentId ? this.state.agents.find((x) => x.id === req.agentId) : undefined;
    this.decide(req, { status: 'approved', note: a ? note : 'They had already left.', decidedBy: by });
    if (a) {
      try {
        this.fireAgent(a.id);
      } catch (err) {
        this.decide(req, { status: 'pending', note: '', decidedBy: null });
        throw err;
      }
    }
    this.postMessage('office', `👋 ${req.name} left floor ${repo.floor}${by === 'auto' ? '' : ' (you agreed)'}.${a ? quoted : ''}`, req.id);
  }

  rejectRequest(id: string, note = '') {
    const req = this.state.requests.find((r) => r.id === id);
    if (!req) throw new HttpError(404, 'That team change no longer exists');
    if (req.status !== 'pending') throw new HttpError(409, `That team change was already ${req.status}`);
    this.decide(req, { status: 'rejected', note: note.trim().slice(0, 400), decidedBy: 'manager' });
    const floor = this.state.repos.find((r) => r.id === req.repoId)?.floor;
    const what = req.kind === 'hire' ? `adding ${req.name} to floor ${floor ?? '?'}` : `letting ${req.name} go`;
    this.postMessage('office', `✋ You declined ${what}${req.note ? `: "${req.note}"` : '.'}`, req.id);
  }

  /**
   * With team changes applied straight away: new agents waiting in the lobby join (a floor that's full keeps them
   * waiting), and agents let go leave as soon as they aren't preparing or working. A floor's last agent never leaves.
   */
  private applyTeamChanges() {
    if (this.state.settings.scaling !== 'auto') return;
    for (const req of this.state.requests.filter((r) => r.status === 'pending')) {
      const a = req.agentId ? this.state.agents.find((x) => x.id === req.agentId) : undefined;
      if (req.kind === 'let-go' && a && BUSY.includes(a.status)) continue;
      if (req.kind === 'let-go' && a && this.state.agents.filter((x) => x.repoId === a.repoId).length <= 1) {
        this.decide(req, { status: 'rejected', note: `${a.name} is the floor's last agent.`, decidedBy: 'auto' });
        continue;
      }
      try {
        this.approveRequest(req.id, {}, 'auto');
      } catch (err) {
        console.warn(`team change for ${req.name} waits: ${oneLine(err)}`);
      }
    }
  }

  /** A floor's team as scale_team sees it: who's there, and the team changes waiting for the manager. */
  private teamNow(repo: PersistedRepo): TeamNow {
    const pending = this.state.requests.filter((q) => q.repoId === repo.id && q.status === 'pending');
    return {
      agents: this.state.agents.filter((a) => a.repoId === repo.id).map((a) => ({ id: a.id, desk: a.desk, free: this.isFree(a) || (!BUSY.includes(a.status) && !!this.cannotStart(a)) })), // one who can't start is idle too
      pendingHires: pending.filter((q) => q.kind === 'hire').sort((x, y) => x.createdAt - y.createdAt).map((q) => q.id),
      pendingLetGos: pending.filter((q) => q.kind === 'let-go' && q.agentId).map((q) => ({ id: q.id, agentId: q.agentId! })),
    };
  }

  private newHire(repo: PersistedRepo, reason: string, setup: Pick<HireRequestView, 'cli' | 'model' | 'effort'>): HireRequestView {
    const name = this.freeName();
    const req: HireRequestView = {
      id: crypto.randomUUID(),
      kind: 'hire',
      repoId: repo.id,
      agentId: null,
      name,
      reason,
      ...setup,
      look: lookFor(name),
      color: pick(SHIRTS),
      hair: pick(HAIR),
      skin: pick(SKIN),
      status: 'pending',
      note: '',
      createdAt: Date.now(),
      decidedAt: null,
      decidedBy: null,
    };
    this.addRequest(req);
    return req;
  }

  private newLetGo(a: PersistedAgent, reason: string): HireRequestView {
    const req: HireRequestView = {
      id: crypto.randomUUID(),
      kind: 'let-go',
      repoId: a.repoId,
      agentId: a.id,
      name: a.name,
      reason,
      cli: a.cli,
      model: a.model,
      effort: a.effort,
      look: a.look,
      color: a.color,
      hair: a.hair,
      skin: a.skin,
      status: 'pending',
      note: '',
      createdAt: Date.now(),
      decidedAt: null,
      decidedBy: null,
    };
    this.addRequest(req);
    return req;
  }

  /**
   * The CEO's scale_team (scalePlan does the arithmetic). With scaling on approve, new agents wait in the lobby and
   * let-gos are envelopes on desks until the manager decides; on auto, they go through at once, bar busy agents, who
   * leave when their task is over (leaveIfDue).
   */
  private scaleTeam(x: { floor: number; size: number; reason: string; cli?: string; model?: string; effort?: string }) {
    const repo = this.floorRepo(x.floor);
    const reason = String(x.reason ?? '').trim().slice(0, 600);
    if (!reason) throw new Error('Say why: the manager reads the reason.');
    const cli: AgentCli | '' = isCli(x.cli) ? x.cli : '';
    const max = this.state.settings.maxAgents;
    const team = this.teamNow(repo);
    const before = plannedSize(team);
    const plan = scalePlan(team, Number(x.size), max);
    const { defaultCli } = this.state.settings;
    const problem = cli ? this.namedTrouble(cli) : plan.hire ? this.cannotStart({ host: this.hostFor('', defaultCli, false), cli }) : null;
    if (problem) throw new Error(`${problem} You can use: ${this.clis.filter(({ id }) => !this.namedTrouble(id)).map(({ id }) => id).join(', ') || 'none'}.`);
    const counting = team.pendingHires.length + team.pendingLetGos.length ? ', counting the team changes waiting for the manager' : '';
    if (plan.size === before) return `Floor ${repo.floor} already has ${before} agent${before === 1 ? '' : 's'}${counting}${Number(x.size) > max ? ` (its most: ${max})` : ''}. Nothing changed.`;
    for (const id of [...plan.cancelHires, ...plan.cancelLetGos]) {
      const req = this.state.requests.find((r) => r.id === id);
      if (req) this.decide(req, { status: 'rejected', note: `${this.ceo().name} changed the plan.`, decidedBy: 'auto' });
    }
    const setup = { cli, model: String(x.model ?? '').trim(), effort: EFFORTS.includes(x.effort as EffortLevel) ? (x.effort as EffortLevel) : ('' as const) };
    const made = [...Array.from({ length: plan.hire }, () => this.newHire(repo, reason, setup)), ...plan.letGo.map((id) => this.newLetGo(this.agent(id), reason))];
    const capped = Number(x.size) > max ? ` (you asked for ${x.size}; its most is ${max})` : '';
    const names = (reqs: HireRequestView[]) => nameList(reqs.map((r) => r.name));
    if (this.state.settings.scaling === 'auto') {
      const now = made.filter((r) => r.kind === 'hire' || !BUSY.includes(this.agent(r.agentId!).status));
      this.applyTeamChanges();
      const joined = now.filter((r) => r.kind === 'hire');
      const left = now.filter((r) => r.kind === 'let-go');
      const later = made.filter((r) => !now.includes(r));
      const parts = [joined.length ? `${names(joined)} joined` : '', left.length ? `${names(left)} left` : '', later.length ? `${names(later)} will leave after their current task` : ''].filter(Boolean);
      return `Floor ${repo.floor} goes from ${before} to ${plan.size} agents${capped}: ${parts.join('; ') || 'withdrew the waiting changes'}.`;
    }
    const hires = made.filter((r) => r.kind === 'hire');
    const leaves = made.filter((r) => r.kind === 'let-go');
    const asks = [hires.length ? `add ${names(hires)}` : '', leaves.length ? `let ${names(leaves)} go` : ''].filter(Boolean).join(' and ');
    if (made.length) {
      const text = `📈 Floor ${repo.floor}: from ${before} to ${plan.size} agents? I'd ${asks}. ${reason}`;
      this.postMessage('ceo', hires.length ? `${text} ${hires.length === 1 ? `${hires[0].name} waits` : 'They wait'} in the lobby, where you can set them up before hiring.` : text, made.length === 1 ? made[0].id : undefined);
      this.notifier.notify('hire', `Floor ${repo.floor}: ${before} → ${plan.size} agents?`, `${this.ceo().name} would ${asks}. ${plainText(reason)}`, `floor ${repo.floor} team change`);
    }
    return `Floor ${repo.floor} goes from ${before} to ${plan.size} agents${capped} once the manager agrees: ${asks || 'withdrew the waiting changes'}.`;
  }

  /**
   * Demo only: the CEO grows or shrinks a floor by one right now (the demo office's Team tab on the phone and
   * __swarmHiring). It goes through scale_team: same checks, phone message and auto mode.
   */
  demoPropose(kind: unknown, floor?: unknown) {
    if (!this.backend.demo) throw new HttpError(404, 'Only the demo office makes up team changes');
    if (kind !== 'hire' && kind !== 'let-go') throw new HttpError(400, 'kind must be "hire" or "let-go"');
    const floors = [...this.state.repos].sort((x, y) => x.floor - y.floor).filter((r) => floor === undefined || floor === null || r.floor === Number(floor));
    if (!floors.length) throw new HttpError(404, floor === undefined || floor === null ? 'There are no floors yet' : `There is no floor ${floor}`);
    for (const r of floors) {
      const size = plannedSize(this.teamNow(r));
      const ready = this.repoRt.get(r.id)?.lastSync ? this.readyIssues(r).length : 0;
      if (kind === 'hire' ? size >= this.state.settings.maxAgents : size <= 1 || !this.available(r).length) continue;
      const reason =
        kind === 'hire'
          ? `${ready} issue${ready === 1 ? '' : 's'} could start, and ${this.available(r).length} of ${size} agents are free.`
          : `${this.available(r).length} of ${size} agents have nothing to do, and ${ready} issue${ready === 1 ? '' : 's'} could start.`;
      try {
        return { text: this.scaleTeam({ floor: r.floor, size: kind === 'hire' ? size + 1 : size - 1, reason }) };
      } catch (err) {
        throw new HttpError(409, (err as Error).message);
      }
    }
    throw new HttpError(409, kind === 'hire' ? 'Every floor already has its most agents' : 'No floor has an idle agent to let go');
  }

  // ---------- the CEO's office tools ----------

  private floorRepo(floor: number) {
    const r = this.state.repos.find((x) => x.floor === Number(floor));
    if (!r) throw new Error(`There is no floor ${floor}. Floors: ${this.state.repos.map((x) => `${x.floor} (${x.fullName})`).join(', ') || 'none'}.`);
    return r;
  }

  private agentByRef(ref: string) {
    const r = String(ref ?? '').trim().toLowerCase();
    const a = this.state.agents.find((x) => x.id === ref || x.name.toLowerCase() === r);
    if (!a) throw new Error(`No agent "${ref}". Use the ids from company_status.`);
    return a;
  }

  private agentDoing(a: PersistedAgent) {
    return !BUSY.includes(a.status) ? null : a.task === 'qa' ? `testing PR #${a.prNumber}` : a.task === 'fix' ? `fixing PR #${a.prNumber}` : `issue #${a.issueNumber}`;
  }

  /** What an agent runs, defaults resolved, for the CEO. */
  private agentSetup(agent: PersistedAgent) {
    const { settings } = this.state;
    const ceo = agent.role === 'ceo';
    const cli = ceo ? this.ceoCli(agent) : agent.cli || settings.defaultCli;
    return {
      codingAgent: cli,
      model: (ceo ? ceoModel(agent.model, cli, settings, CEO_MODEL) : this.modelFor(agent, cli)) || 'the coding agent default',
      effort: agent.effort || (ceo ? CEO_EFFORT : settings.defaultEffort),
    };
  }

  private companyStatus() {
    const s = this.state.settings;
    const ops = this.opsNow();
    const pending = this.state.requests.filter((r) => r.status === 'pending');
    const floors = [...this.state.repos]
      .sort((x, y) => x.floor - y.floor)
      .map((r) => {
        const rt = this.repoRt.get(r.id)!;
        const open = new Set(rt.issues.map((i) => i.number));
        const team = this.teamNow(r);
        const nums = ops.floors.find((f) => f.repoId === r.id);
        return {
          floor: r.floor,
          repo: r.fullName,
          description: r.description,
          clone: rt.cloneStatus === 'ready' ? this.backend.mainDir(r.fullName) : `(not available: clone ${rt.cloneStatus})`,
          brief: r.mission || null,
          profile: r.summary || null,
          qaBrief: r.qaBrief || null,
          preview: { command: r.preview.command, env: r.preview.env, status: this.previews.view(r).status },
          autoAssign: r.autoAssign,
          autoMerge: r.autoMerge,
          folderSync: rt.folderSync,
          team: { size: team.agents.length, max: s.maxAgents, free: this.available(r).length, pendingHires: team.pendingHires.length, pendingLetGos: team.pendingLetGos.length },
          throughput: {
            mergedLastHour: nums?.mergedHour ?? 0,
            mergedToday: nums?.mergedToday ?? 0,
            medianLeadMinutes: nums?.leadMs != null ? Math.round(nums.leadMs / 60_000) : null,
            qaPassRate: nums?.qaPass ?? null,
          },
          capacity: {
            issuesReadyToStart: this.readyIssues(r).length,
            ...floorCapacity({
              issues: rt.issues,
              inProgress: (n) => this.issueTaken(r, n),
              openPrs: rt.pulls.filter((p) => p.state === 'OPEN').map((p) => p.number),
              qa: this.state.qa.filter((q) => q.repoId === r.id),
            }),
          },
          agents: this.state.agents
            .filter((a) => a.repoId === r.id)
            .map((a) => ({ id: a.id, name: a.name, status: a.status, doing: this.agentDoing(a), ...this.agentSetup(a) })),
          backlog: rt.issues.map((i) => ({
            number: i.number,
            title: i.title,
            waitsFor: blockers(i.body, open),
            inProgress: this.issueTaken(r, i.number),
            ...(this.isHeld(r.id, i.number) ? { waitsForManager: 'its PR was closed; only the manager hands it out again' } : {}),
          })),
          pullRequests: rt.pulls
            .filter((p) => p.state === 'OPEN')
            .map((p) => {
              const q = this.state.qa.find((x) => x.repoId === r.id && x.prNumber === p.number);
              return { number: p.number, title: p.title, qa: q ? `${q.status}${q.round > 1 ? ` (round ${q.round})` : ''}` : 'not tested', merge: q?.mergeNote ?? null, checks: p.checks };
            }),
          mergedRecently: rt.pulls.filter((p) => p.state === 'MERGED').map((p) => `#${p.number} ${p.title}`),
        };
      });
    const req = (r: HireRequestView) => ({
      id: r.id,
      kind: r.kind,
      floor: this.state.repos.find((x) => x.id === r.repoId)?.floor ?? null,
      name: r.name,
      reason: r.reason,
      status: r.status,
      managerNote: r.note || null,
    });
    return JSON.stringify(
      {
        company: {
          ceo: this.ceo().name,
          scaling: s.scaling === 'auto' ? 'team changes apply straight away' : 'the manager approves every team change',
          maxAgentsPerFloor: s.maxAgents,
          sessionLimit: s.sessionLimit || 'none',
          sessionsRunning: this.running(),
          usage: usageLabel(this.usageNow(), Date.now()),
        },
        floors,
        pendingChanges: pending.map(req),
        recentDecisions: this.state.requests.filter((r) => r.status !== 'pending').slice(-10).map(req),
      },
      null,
      1,
    );
  }

  private agentDetail(x: { agent_id: string }) {
    const a = this.agentByRef(x.agent_id);
    const repo = this.state.repos.find((r) => r.id === a.repoId);
    return JSON.stringify(
      {
        id: a.id,
        name: a.name,
        floor: repo?.floor ?? null,
        ...(a.role === 'ceo' ? { role: 'CEO' } : {}),
        status: a.status,
        doing: this.agentDoing(a),
        issue: a.issueNumber ? { number: a.issueNumber, title: a.issueTitle } : null,
        pullRequest: a.prNumber ? { number: a.prNumber, url: a.prUrl } : null,
        ...this.agentSetup(a),
      },
      null,
      1,
    );
  }

  private setFloorProfile(x: { floor: number; summary?: string; qa_brief?: string; preview_command?: string; preview_env?: Record<string, string> }) {
    const r = this.floorRepo(x.floor);
    const preview = parsePreviewPatch(x.preview_command, x.preview_env);
    if (x.summary !== undefined) r.summary = String(x.summary).trim().slice(0, 140);
    if (x.qa_brief !== undefined) r.qaBrief = String(x.qa_brief).trim().slice(0, 2500);
    r.preview = { ...r.preview, ...preview };
    if (preview.command === null) void this.previews.refreshDefault(r);
    this.emitRepo(r);
    this.save();
    return `Saved floor ${r.floor}'s profile.`;
  }

  /** configure_agent: an agent's coding agent, model or effort, from their next task. */
  private configureAgent(x: { agent_id: string; cli?: string; model?: string; effort?: string }) {
    const a = this.agentByRef(x.agent_id);
    if (a.role === 'ceo') throw new Error("That's you: the manager sets the CEO up.");
    if (x.cli === undefined && x.model === undefined && x.effort === undefined) throw new Error('Nothing to change: pass cli, model, effort or a mix.');
    this.updateAgent(a.id, { cli: x.cli, model: x.model, effort: x.effort });
    const setup = this.setupLabel(a) || 'the office defaults';
    this.appendLog(a, [{ kind: 'system', text: `⚙️ ${this.ceo().name} set ${a.name} up with ${setup}.` }]);
    return `${a.name} runs ${setup} from their next task.`;
  }

  private async fileIssue(x: { floor: number; title: string; body: string }) {
    const repo = this.floorRepo(x.floor);
    if (!this.ceoAsked) throw new Error(NOT_ASKED);
    const jobIssues = this.ceoIssues; // GitHub may answer when the job is over and the next one counts its own
    jobIssues.check();
    const title = String(x.title ?? '').trim().slice(0, 120);
    if (!title) throw new Error('An issue needs a title.');
    const body = `${String(x.body ?? '').trim()}\n\n---\n_Filed by ${this.ceo().name}, the cubefarm CEO._`;
    const n = await this.backend.createIssue(repo.fullName, title, body);
    jobIssues.record(repo.id);
    if (jobIssues !== this.ceoIssues || !this.state.ceo.job) void this.syncRepo(repo.id); // the end of the job came too early to do it
    return `Filed #${n} on floor ${repo.floor}: ${title}.`;
  }

  /** Rewrite an open issue's "Depends on #N" line (see planDependencies for what is refused). */
  private async setDependencies(x: { floor: number; number: number; depends_on: number[] }) {
    const repo = this.floorRepo(x.floor);
    const issues = this.repoRt.get(repo.id)?.issues ?? [];
    const deps = (x.depends_on ?? []).map(Number);
    const asked = [Number(x.number), ...deps].filter((n) => !issues.some((i) => i.number === n));
    const states = new Map(await Promise.all([...new Set(asked)].map(async (n) => [n, await this.backend.issueState(repo.fullName, n).catch(() => null)] as const)));
    const plan = planDependencies({
      floor: repo.floor,
      number: Number(x.number),
      dependsOn: deps,
      issues,
      closed: (n) => states.get(n) === 'CLOSED',
      inProgress: this.issueTaken(repo, Number(x.number)),
    });
    if (plan.body !== null) {
      await this.backend.editIssue(repo.fullName, Number(x.number), { body: plan.body });
      await this.syncRepo(repo.id); // the scheduler sees the new order right away
    }
    return plan.summary;
  }

  /** Close an open issue as not planned, with the CEO's reason as its comment (see checkCloseIssue for what is refused). */
  private async closeIssue(x: { floor: number; number: number; reason: string }) {
    const repo = this.floorRepo(x.floor);
    const n = Number(x.number);
    const rt = this.repoRt.get(repo.id);
    const reason = String(x.reason ?? '').trim().slice(0, 1000);
    if (!reason) throw new HttpError(400, 'Say why the issue is closing: the reason is posted on it as a comment.');
    const state = rt?.issues.some((i) => i.number === n) ? 'OPEN' : await this.backend.issueState(repo.fullName, n).catch(() => null);
    checkCloseIssue({ floor: repo.floor, number: n, state, pulls: rt?.pulls ?? [] });
    await this.backend.closeIssue(repo.fullName, n, reason, 'not planned');
    this.postMessage('office', `🗂️ ${this.ceo().name} closed #${n} on floor ${repo.floor}: ${reason.split('\n')[0].slice(0, 200)}`);
    const stopped = this.learnIssueClosed(repo, n); // off the Kanban, out of the scheduler's queue, and whoever was on it stops
    await this.syncRepo(repo.id);
    return `Closed #${n} on floor ${repo.floor} as not planned.${stopped.length ? ` ${nameList(stopped)} stopped working on it.` : ''}`;
  }
}
