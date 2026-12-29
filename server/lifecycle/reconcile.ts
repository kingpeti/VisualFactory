// Startup reconciliation (#262). Before an office that restarted reattaches or schedules anything, every agent with a
// task is checked against GitHub and their desk: work that closed or merged while the office was down is cleared, a CLI
// the terminal keeper kept is followed again only if its desk is still there, and work that can't carry on goes back
// in line without a strike. A session started in a desk folder that's gone dies at once (Windows exit 267, "the
// directory name is invalid"), so no session ever starts without its desk (sessionStart).

export type WorkState = 'open' | 'closed' | 'merged' | 'unknown';

/** The work's state from GitHub's answers (null: not asked, or no answer). A merged PR wins; a closed issue or PR ends it. */
export function workState(issue: 'OPEN' | 'CLOSED' | null, pr: 'OPEN' | 'CLOSED' | 'MERGED' | null): WorkState {
  if (pr === 'MERGED') return 'merged';
  if (pr === 'CLOSED' || issue === 'CLOSED') return 'closed';
  if (pr === 'OPEN' || issue === 'OPEN') return 'open';
  return 'unknown';
}

export interface ReconcileAgent {
  role: string;
  /** Their status when the office stopped. */
  status: string;
  task: 'issue' | 'qa' | 'fix' | null;
  work: WorkState;
  deskExists: boolean;
  /** A CLI the terminal keeper kept working on this task (restartRecovery.ts followKeptCli). */
  cliAlive: boolean;
  /** Their session may be resumed (restartRecovery.ts resumesAfterRestart). */
  resumable: boolean;
  /** The office started from an older copy of its state (stateFile.ts), so their task may be done, or another by now. */
  recovered: boolean;
}

/**
 * none: nothing to do · clear: the work is finished, clear the desk · reattach: follow the CLI that kept working ·
 * resume: resume the session · requeue: clear the agent and put the work back in line, no strike · keep: leave as is.
 */
export type ReconcileStep = 'none' | 'clear' | 'reattach' | 'resume' | 'requeue' | 'keep';

const atWork = (agent: ReconcileAgent) => ['preparing', 'working'].includes(agent.status);

/** Open work named by an older copy of the state: only a CLI known to be on it goes on. A desk may hold a later task, and a message would resume the old one there. */
const recoveredStep = (agent: ReconcileAgent): ReconcileStep => (atWork(agent) && agent.deskExists && agent.cliAlive ? 'reattach' : 'requeue');

/** Done (waiting on QA) keeps its card: a fix sets up a desk of its own. A failed or stopped one whose desk is gone could only be picked up again from scratch. */
const waitingStep = (agent: ReconcileAgent): ReconcileStep => (agent.deskExists || ['done', 'idle'].includes(agent.status) ? 'keep' : 'requeue');

function workingStep(agent: ReconcileAgent): ReconcileStep {
  if (!agent.deskExists) return 'requeue';
  if (agent.cliAlive) return 'reattach';
  return agent.resumable ? 'resume' : 'requeue';
}

/** Who gives up the task they have left after the closed work was cleared. In a recovery everyone does: clearing a merged PR leaves its tester alone. */
export const givesUp = (step: ReconcileStep | undefined, recovered: boolean): boolean => step === 'requeue' || (recovered && step === 'clear');

/** What becomes of one agent after a restart. Work GitHub couldn't be asked about counts as still open. */
export function reconcileStep(agent: ReconcileAgent): ReconcileStep {
  if (agent.role === 'ceo' || !agent.task) return 'none';
  if (['closed', 'merged'].includes(agent.work)) return 'clear';
  if (agent.recovered) return recoveredStep(agent);
  return atWork(agent) ? workingStep(agent) : waitingStep(agent);
}

/**
 * Whether a session may start in `cwd` now. start: go ahead · prepare: set the desk up first. A CLI the office only
 * follows (reattach) or that's already at its prompt (typed) is running already, so it never waits for a desk.
 */
export function sessionStart(deskExists: boolean, mode: 'typed' | 'reattach' | null): 'start' | 'prepare' {
  return deskExists || mode !== null ? 'start' : 'prepare';
}

export interface RestartCounts {
  cleared: number;
  reattached: number;
  resumed: number;
  requeued: number;
}

const many = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

/** The one phone message after a restart, e.g. "↻ Restarted: cleared 7 finished tasks and reattached 2 live sessions." Null when nothing happened. */
export function restartMessage(c: RestartCounts): string | null {
  const parts = [
    c.cleared && `cleared ${many(c.cleared, 'finished task')}`,
    c.reattached && `reattached ${many(c.reattached, 'live session')}`,
    c.resumed && `resumed ${many(c.resumed, 'session')}`,
    c.requeued && `put ${many(c.requeued, 'task')} back in line`,
  ].filter((p): p is string => !!p);
  if (!parts.length) return null;
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
  return `↻ Restarted: ${list}.`;
}
