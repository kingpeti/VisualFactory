// REST request input (D-004): parse() and the zod schemas for the routes' bodies and queries.
// Server-only: zod in shared/ would ship to every browser, phones included.
import { z } from 'zod';
import { MESSAGE_MAX } from '../shared/message.ts';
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
