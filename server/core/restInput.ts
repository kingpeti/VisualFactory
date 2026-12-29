// REST request input (D-004): parse() and the zod schemas for the routes' bodies and queries.
// Server-only: zod in shared/ would ship to every browser, phones included.
import { z } from 'zod';
import { MAX_HOLD_PATH_LENGTH, MAX_HOLD_PATHS } from '#shared/holds.ts';
import { MESSAGE_MAX } from '#shared/message.ts';
import type { AgentCli, AgentLook, DoctorFix, EffortLevel } from '#shared/types.ts';
import { HttpError } from './httpError.ts';
import { debugLog } from './log.ts';

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The top-level keys of a plain-object input that the parsed plain-object output lacks; [] for anything else. */
export function droppedFields(input: unknown, output: unknown): string[] {
  if (!isPlainObject(input) || !isPlainObject(output)) return [];
  return Object.keys(input).filter((key) => !Object.hasOwn(output, key));
}

/** `value` as `schema` reads it; anything else is an HttpError(400) of `field: problem` parts joined with '; '. */
export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => ({ field: issue.path.join('.') || 'request', message: issue.message }));
    debugLog('rest', 'refused input', { fields: problems.map((problem) => problem.field) });
    throw new HttpError(400, problems.map((problem) => `${problem.field}: ${problem.message}`).join('; '));
  }
  const dropped = droppedFields(value, result.data);
  if (dropped.length) debugLog('rest', 'dropped unknown fields', { fields: dropped });
  return result.data;
}

/** A manager's message to an agent or the CEO. A generous cap here: Swarm refuses one over MESSAGE_MAX in its own words. */
export const messageBody = z.object({ text: z.string().max(MESSAGE_MAX * 2) });

/** A PR merge from the Kanban or the phone. Any other method would reach `gh pr merge` as a `--<method>` flag. */
export const mergeBody = z.object({ method: z.enum(['squash', 'merge', 'rebase']).default('squash') });

// ---------- an agent's setup ----------

const CLI_IDS = ['claude', 'codex', 'opencode'] as const satisfies readonly AgentCli[];
const EFFORT_IDS = ['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly EffortLevel[];

/** A coding agent the office runs (server/agents/clis.ts CLIS; clis.test.ts keeps the two in step). */
export const cliChoice = z.enum(CLI_IDS);
export const effortChoice = z.enum(EFFORT_IDS);
export const lookChoice = z.enum(['feminine', 'masculine'] as const satisfies readonly AgentLook[]);
// '' means the office default. One enum, not a union with z.literal(''): that refusal reads only "Invalid input".
export const cliOrDefault = z.enum([...CLI_IDS, '']);
export const effortOrDefault = z.enum([...EFFORT_IDS, '']);
export const hostOrDefault = z.enum(['local', 'box', '']);

/**
 * A value that becomes one command-line argument: no whitespace, no control character (Windows ends the whole command
 * line at a NUL, dropping every argument after it) and no leading '-' a CLI would read as a flag.
 */
export const ARGV_WORD = /^(?:[^\s\p{Cc}-][^\s\p{Cc}]*)?$/u;
/** A model id, any provider's (D-001), so only its shape is checked; '' means the default. It reaches the CLI's argv. */
export const modelId = z.string().trim().max(200).regex(ARGV_WORD, 'a model id has no spaces or control characters and does not start with "-"');

/** A manager's note on a team change or an assignment. Generous: Swarm slices what it keeps. */
const note = z.string().max(10_000);

const agentSetup = {
  /** Swarm trims it to 24 characters. */
  name: z.string().max(200).optional(),
  cli: cliOrDefault.optional(),
  model: modelId.optional(),
  effort: effortOrDefault.optional(),
  host: hostOrDefault.optional(),
};

/** A new agent on a floor. An absent field is the office default, as '' is; a blank name draws a free one. */
export const hireBody = z.object({ ...agentSetup, look: lookChoice.optional() });

/**
 * An agent's own settings and look; a blank name keeps theirs. Swarm keeps the #hex checks on color and hair;
 * cleanStyle sanitizes style (null resets it).
 */
export const agentPatchBody = z.object({
  ...agentSetup,
  look: lookChoice.optional(),
  color: z.string().max(20).optional(),
  hair: z.string().max(20).optional(),
  style: z.unknown().optional(),
});

/** An issue the manager hands an agent. */
export const assignBody = z.object({ issueNumber: z.number().int().positive(), note: note.optional(), waitForDeps: z.boolean().optional() });

/** Taking a team change: a hire as the manager set them up (absent fields, and a blank name, keep the CEO's proposal). */
export const approveBody = z.object({ ...agentSetup, note: note.optional() });

/** Declining a team change. */
export const rejectBody = z.object({ note: note.optional() });

// ---------- the office's settings ----------

/** A person's or the company's name; Swarm trims and slices it to its own length. */
const shortName = z.string().max(200);
const scalingChoice = z.enum(['approve', 'auto']);

/**
 * A settings change; every field is optional. Swarm keeps the numbers' clamps and slices the names; the nested
 * sections stay unknown here for their own sanitizers (and the office URL's and the Box key's 400s).
 */
export const settingsBody = z.object({
  sessionLimit: z.number().optional(),
  maxAgents: z.number().optional(),
  ceoHeartbeatMin: z.number().optional(),
  tutorialStep: z.number().optional(),
  pacingSessions: z.number().optional(),
  trimIdleDesksMin: z.number().optional(),
  defaultCli: cliChoice.optional(),
  defaultEffort: effortChoice.optional(),
  runtime: z.enum(['terminal', 'sdk']).optional(),
  scaling: scalingChoice.optional(),
  /** '' goes back to the coding agent's own default. */
  defaultModel: modelId.optional(),
  managerName: shortName.optional(),
  companyName: shortName.optional(),
  dogName: shortName.optional(),
  /** Any folder path (drive letters, spaces, UNC): Swarm resolves it. */
  projectsDir: z.string().max(32_767).optional(),
  setupDone: z.boolean().optional(),
  autoUpdate: z.boolean().optional(),
  upstreamCheck: z.boolean().optional(),
  voice: z.unknown().optional(),
  themes: z.unknown().optional(),
  weather: z.unknown().optional(),
  worldEvents: z.unknown().optional(),
  listen: z.unknown().optional(),
  notify: z.unknown().optional(),
  cloud: z.unknown().optional(),
});

/** The setup wizard: who you are, the company, and your CEO. An absent field leaves that one as it is. */
export const setupBody = z.object({
  managerName: shortName.optional(),
  companyName: shortName.optional(),
  scaling: scalingChoice.optional(),
  ceoName: shortName.optional(),
  ceoLook: lookChoice.optional(),
  ceoColor: z.string().max(20).optional(),
});

// ---------- projects and floors ----------

/**
 * A repo id from the path. Repo ids contain a slash ("owner/name"), so they travel URL-encoded as a single segment, and
 * Express decodes a path parameter once: a second decode would read '%252F' as '/' and a stray '%' as a URIError.
 */
export function repoIdParam(param: unknown): string {
  return String(param);
}

/** A value that becomes a positional `gh` argument (a repo, a new repo's name, an owner), so never a flag. */
const ghName = z.string().trim().max(200).regex(ARGV_WORD, 'must not contain spaces or control characters or start with "-"');
/** A folder as Windows writes it too (drive letters, spaces, UNC); Swarm resolves it. 32 767 is Windows' longest path. */
const folderPath = z.string().min(1, 'choose a folder').max(32_767);
const visibility = z.enum(['private', 'public']).default('private');
/** A new repo's description. Generous: GitHub keeps what it keeps. */
const description = z.string().max(10_000);

/** What happens once a project moves in: the CEO's brief (Swarm keeps 4000 characters), and whether work starts on its own. */
const floorFields = {
  mission: z.string().max(10_000).optional(),
  autoAssign: z.boolean().optional(),
};

/** A GitHub repo to move in: owner/name, or anything else `gh repo view` takes, such as its URL. */
export const connectRepoBody = z.object({ fullName: ghName.min(1, 'enter the repo as owner/name'), ...floorFields });

/** One of your folders that is on GitHub already. */
export const connectFolderBody = z.object({ path: folderPath, ...floorFields });

/** One of your folders put on GitHub. A blank name is the folder's own; Swarm turns it into a repo name. */
export const publishFolderBody = z.object({ path: folderPath, name: z.string().max(200).optional(), visibility, description: description.optional(), ...floorFields });

/** A brand-new project. Swarm keeps its rule for project names; name and owner become `gh repo create`'s owner/name. */
export const createRepoBody = z.object({ name: ghName, description: description.optional(), visibility, owner: ghName.optional(), ...floorFields });

/** Whose repos the project picker lists; the owner is `gh repo list`'s positional. Absent or '' is your own. */
export const githubReposQuery = z.object({ owner: ghName.optional() });

/** The folder the project picker lists; absent or '' is the projects folder. */
export const foldersQuery = z.object({ dir: z.string().max(32_767).optional() });

/**
 * A floor's settings. Swarm keeps the per-floor limits: the hold-path rules, the #hex colour, the links to connected
 * floors, the text slices, and the preview command's and env's checks.
 */
export const repoPatchBody = z.object({
  holdPaths: z.array(z.string().max(MAX_HOLD_PATH_LENGTH * 2)).max(MAX_HOLD_PATHS * 2).optional(),
  /** The connection the tab saw: a save meant for an earlier floor under this name is a 409. */
  connection: z.string().max(100).optional(),
  autoAssign: z.boolean().optional(),
  autoMerge: z.boolean().optional(),
  browserTesting: z.boolean().optional(),
  color: z.string().max(20).optional(),
  links: z.array(z.string().max(200)).max(100).optional(),
  mission: z.string().max(10_000).optional(),
  summary: z.string().max(10_000).optional(),
  qaBrief: z.string().max(10_000).optional(),
  /** null goes back to the detected command. */
  previewCommand: z.string().max(4000).nullable().optional(),
  previewEnv: z.unknown().optional(),
});

/** A new issue on a floor's repo, handed straight to an agent if `assignTo` names one. A blank title is Swarm's 400. */
export const createIssueBody = z.object({
  title: z.string().max(1024),
  body: z.string().max(MESSAGE_MAX * 2).default(''),
  assignTo: z.string().max(200).optional(),
});

/** A brief the CEO plans the floor from, saved as its mission; absent plans from the mission it has. */
export const planBody = z.object({ mission: z.string().max(10_000).optional() });

// ---------- previews, QA and the phone ----------

const prNumber = z.number().int().positive();

/** The floor's app on the preview monitor, or (pr) one of its open PRs. */
export const previewBody = z.object({ pr: prNumber.nullable().optional() });

/** A PR preview in the PR theatre; `restart` starts it afresh when it is up already. */
export const prPreviewBody = z.object({ restart: z.boolean().optional() });

/** An open app viewer's heartbeat: the PR preview it has on screen (repoId null: none). */
export const watchBody = z.object({
  viewer: z.string().regex(/^[A-Za-z0-9-]{8,64}$/, 'must be an id of 8-64 letters, digits or dashes'),
  repoId: z.string().max(200).nullable().optional(),
  pr: prNumber.nullable().optional(),
});

/** Compare mode's synced scrolling: the floor's app (pr null) or a PR preview. */
export const previewSyncBody = z.object({ pr: prNumber.nullable().default(null) });

/** A PR sent to QA: to this agent, or (absent) to the next free one. */
export const qaBody = z.object({ agentId: z.string().max(200).optional() });

/** The phone is read up to `at` (Swarm caps it at now); absent is now. */
export const phoneReadBody = z.object({ at: z.number().optional() });

// ---------- secrets, notifications, the office update, usage and the doctor ----------

/** An API key pasted in Settings (ElevenLabs, Upstash Box); it goes in and never comes back out. */
export const keyBody = z.object({ key: z.string().max(400) });

/** A credential for cloud agents, pasted in Settings → Cloud agents. */
export const cloudTokenBody = z.object({ kind: z.enum(['github', 'anthropic', 'openai']), value: z.string().max(400) });

/** A chat app's settings (its url, and ntfy's token). parseWebhook owns the rules; an empty url removes them. */
export const webhookBody = z.record(z.string(), z.string().max(2000));

/** A test note on one channel; the notifier words an unknown one. */
export const notifyTestBody = z.object({ channel: z.string().max(40) });

/** This device's PushSubscription; checkSubscription owns its shape and words a missing one. */
export const pushDeviceBody = z.object({ subscription: z.unknown().optional() });

/** The device that stops getting push. */
export const pushRemoveBody = z.object({ endpoint: z.string().max(2048) });

/** Update now, or later. */
export const officeUpdateBody = z.object({ action: z.enum(['now', 'later']) });

/** The demo's usage warning or limit, on demand. */
export const usageSimulateBody = z.object({ kind: z.enum(['warning', 'limit']) });

const findingId = z.string().max(200);
const DOCTOR_FIXES = ['clear', 'stop', 'requeue', 'retry-qa', 'send-back', 'close-issue'] as const satisfies readonly DoctorFix[];

/** A doctor finding's one-click fix; Swarm checks the fix is one this finding offers. */
export const doctorFixBody = z.object({ id: findingId, fix: z.enum(DOCTOR_FIXES) });

/** Ignore on a doctor finding. */
export const doctorIgnoreBody = z.object({ id: findingId });

/** One of the demo's doctor scenarios. */
export const doctorDemoBody = z.object({ action: z.enum(['restart', 'stuck', 'later', 'unclosed', 'check']) });

/** The demo's made-up team change, on one floor or (absent) the first that can take it. */
export const demoProposalBody = z.object({ kind: z.enum(['hire', 'let-go']), floor: z.number().int().positive().nullable().optional() });

// ---------- ping-pong and office progression ----------

/** A finished ping-pong game; parsePongResult keeps the rules (two different players, to 11, won by 2). */
export const pongBody = z.object({ players: z.tuple([z.string().max(200), z.string().max(200)]), score: z.tuple([z.number(), z.number()]) });

const decorItem = z.string().max(40);
/** A decoration spot, or null for the floor's decor box. */
const decorSpot = z.string().max(80).nullable().optional();

/** A decoration bought at the lobby kiosk. */
export const decorBuyBody = z.object({ item: decorItem });

/** A decoration put in a slot, moved, or (slot null) put back in the box; Swarm checks the spots. */
export const decorPlaceBody = z.object({ item: decorItem, slot: decorSpot, from: decorSpot });

/** A coffee the player finished; the id is the browser's own, so a retried report counts once. */
export const coffeeBody = z.object({ id: z.string().max(80) });

/** Demo only, for QA: coins for a floor, or more time on the team (everyone without an agent id). */
export const demoProgressBody = z.discriminatedUnion('action', [
  z.object({ action: z.literal('coins'), repoId: z.string().max(200), coins: z.number() }),
  z.object({ action: z.literal('tenure'), days: z.number(), agentId: z.string().max(200).optional() }),
]);
