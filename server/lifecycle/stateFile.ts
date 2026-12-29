// The office's saved state (state.json, the demo's demo-state.json) at a start (#118). The last one the office started
// from is kept as a copy, for a file that is damaged (which is set aside then) or gone. Without a usable copy a missing
// file is a first run, and a damaged one stops the start: the first save would replace what may still be repaired.
import fs from 'node:fs/promises';
import { writeAtomic } from '#history/journal.ts';
import { debugLog } from '#core/log.ts';

/** The office must not start. The message is for the manager. */
export class StateFileError extends Error {}

/** The state the office last started from, renewed at the end of every start (keepStateCopy). */
export const stateCopyFile = (file: string) => `${file}.last-good`;

export type StateLoad =
  | { from: 'new' }
  | { from: 'state'; text: string }
  /** copyAt: when the copy was made. damaged: what was wrong with the file, and where it is kept; null when it was gone. */
  | { from: 'copy'; copyAt: number; damaged: { problem: string; aside: string } | null };

/** The caller's clean-up of what was read. It may throw (the file is damaged then), and may be called again with the copy. */
type Take = (loaded: Record<string, unknown>) => void;

interface Start {
  file: string;
  copy: string;
  take: Take;
}

const TRIES = 5;
const RETRY_MS = 200;
/** Virus scanners and backups lock a file for a moment (Windows). */
const LOCKED = ['EBUSY', 'EPERM', 'EACCES'];

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? 'unknown error';

/** What the action answers, tried again while the file is locked; null when there is no such file. */
async function ifThere<T>(action: () => Promise<T>): Promise<T | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return null;
      if (attempt >= TRIES || !LOCKED.includes(codeOf(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }
}

/** Every version since the first has saved both lists. */
function isState(value: unknown): value is Record<string, unknown> {
  const state = value as { repos?: unknown; agents?: unknown } | null;
  return Array.isArray(state?.repos) && Array.isArray(state.agents);
}

/** What is wrong with a state file, or null once `take` has it. */
function problemOf(bytes: Buffer, take: Take): string | null {
  const text = bytes.toString('utf8');
  if (!text.trim()) return 'it is empty';
  let loaded: unknown;
  try {
    loaded = JSON.parse(text.replace(/^\uFEFF/, '')); // Windows editors put a byte order mark in a file repaired by hand
  } catch {
    return `it is not whole JSON, ${bytes.length} bytes`; // the parser's own message quotes the file: chats, preview env
  }
  if (!isState(loaded)) return 'it has no lists of floors and agents';
  try {
    take(loaded);
    return null;
  } catch (error) {
    return `loading it failed: ${error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error'}`;
  }
}

interface Damaged {
  bytes: Buffer;
  problem: string;
}

/** Reads a state file through `take`; null when there is none. */
async function read(file: string, take: Take): Promise<Damaged | { bytes: Buffer; problem: null } | null> {
  const bytes = await ifThere(() => fs.readFile(file));
  return bytes && { bytes, problem: problemOf(bytes, take) };
}

/** Keeps a damaged file's bytes under a name of their own, on the disk before a save replaces the original. */
async function setAside(file: string, bytes: Buffer): Promise<string> {
  const now = new Date();
  const two = (part: number) => String(part).padStart(2, '0');
  const day = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`;
  const name = `${file}.damaged-${day}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  for (let copy = 1; ; copy++) {
    const aside = copy === 1 ? name : `${name}-${copy}`;
    try {
      await fs.writeFile(aside, bytes, { flag: 'wx', flush: true });
      return aside;
    } catch (error) {
      if (codeOf(error) === 'EEXIST') continue;
      await fs.rm(aside, { force: true }).catch(() => undefined); // half written, on a full disk
      throw error;
    }
  }
}

/**
 * Loads the office's state file through `take`, or its last good copy when the file is damaged or gone. A damaged file
 * stays where it is too, until the office's first save: with the copy's text put there now, an office that stopped before
 * that save would start on it as on any other file, and take old work up. Throws a StateFileError when there is nothing
 * to start from, with nothing on disk changed. `take` may have been called for a new office too, with a damaged copy.
 */
export async function loadStateFile(file: string, take: Take): Promise<StateLoad> {
  const state = await read(file, take).catch((error) => {
    // It may be whole, so it isn't set aside and the copy isn't used.
    throw new StateFileError(
      `The office did not start: its saved state could not be read (${codeOf(error)}).\n  ${file}\n` +
        'Another program may have the file open, or you may not have the right to read it. Nothing was changed. Start the office again once it can be read.',
    );
  });
  if (state?.problem === null) {
    debugLog('state', 'loaded', { from: 'state', bytes: state.bytes.length });
    return { from: 'state', text: state.bytes.toString('utf8') };
  }
  const load = await loadCopy({ file, copy: stateCopyFile(file), take }, state);
  debugLog('state', 'loaded', { from: load.from });
  return load;
}

/** The start without a usable state file: it is damaged, or gone (null). */
async function loadCopy(start: Start, state: Damaged | null): Promise<StateLoad> {
  const saved = await read(start.copy, start.take).catch(unreadCopy(start, state));
  if (saved?.problem === null) return recovery(start, state);
  if (state) {
    const why = saved ? `so is its copy ${start.copy} (${saved.problem})` : 'there is no copy of an earlier one';
    throw refusal(start, state, { why, wayOn: 'Repair the file, or move it away to start a new, empty office.' });
  }
  if (saved) await keepDamagedCopy(start, saved);
  return { from: 'new' };
}

const refusal = ({ file }: Start, state: Damaged | null, { why, wayOn }: { why: string; wayOn: string }) =>
  new StateFileError(`The office did not start: its saved state is ${state ? `damaged (${state.problem})` : 'gone'}, and ${why}.\n  ${file}\nNothing was changed. ${wayOn}`);

const unreadCopy = (start: Start, state: Damaged | null) => (error: unknown): never => {
  throw refusal(start, state, {
    why: `its copy ${start.copy} could not be read (${codeOf(error)})`,
    wayOn: 'The copy may be whole: close what holds it, then start the office again.',
  });
};

/** The start from the copy, which `take` has. */
async function recovery(start: Start, state: Damaged | null): Promise<StateLoad> {
  const { mtimeMs: copyAt } = await fs.stat(start.copy).catch(unreadCopy(start, state));
  if (!state) return { from: 'copy', copyAt, damaged: null };
  const aside = await setAside(start.file, state.bytes).catch((error) => {
    throw refusal(start, state, {
      why: `it could not be copied aside first (${codeOf(error)})`,
      wayOn: 'Its copy is whole: once the office can write to this folder it starts from that.',
    });
  });
  return { from: 'copy', copyAt, damaged: { problem: state.problem, aside } };
}

/** The manager moved the damaged file away, as told. The new office's next start replaces the copy. */
async function keepDamagedCopy(start: Start, saved: Damaged) {
  const { file, copy } = start;
  const aside = await setAside(copy, saved.bytes).catch((error) => {
    throw refusal(start, null, {
      why: `its damaged copy ${copy} could not be kept under another name (${codeOf(error)})`,
      wayOn: 'Move the copy away to start a new, empty office.',
    });
  });
  console.warn(`no saved state at ${file}, and its copy is damaged (${saved.problem}): starting a new office. The copy is kept as ${aside}`);
}

/** Makes this text the copy. For once the office has started on it: until then the last copy is the one that works. */
export async function keepStateCopy(file: string, text: string): Promise<void> {
  const copy = stateCopyFile(file);
  await writeAtomic(copy, text, true).catch((error) => console.warn(`could not keep a copy of the saved state as ${copy} (${codeOf(error)})`));
}
