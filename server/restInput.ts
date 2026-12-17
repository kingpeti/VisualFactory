// REST request input (D-004): parse() and the zod schemas for the routes' bodies and queries.
// Server-only: zod in shared/ would ship to every browser, phones included.
import { z } from 'zod';
import { MESSAGE_MAX } from '../shared/message.ts';
import type { AgentCli, AgentLook, EffortLevel } from '../shared/types.ts';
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

/** A coding agent the office runs (server/clis.ts CLIS; clis.test.ts keeps the two in step). */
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
