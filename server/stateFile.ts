// The office's saved state (state.json, the demo's demo-state.json) at a start (#118). The last one the office started
// from is kept as a copy, for a file that is damaged (which is set aside then) or gone. Without a usable copy a missing
// file is a first run, and a damaged one stops the start: the first save would replace what may still be repaired.
import fs from 'node:fs/promises';
import { writeAtomic } from './journal.ts';
import { debugLog } from './log.ts';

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

/** What is wrong with a state file's text, or null once `take` has it. */
function problemOf(text: string, take: Take): string | null {
  if (!text.trim()) return 'it is empty';
  let loaded: unknown;
  try {
    loaded = JSON.parse(text.replace(/^\uFEFF/, '')); // Windows editors put a byte order mark in a file repaired by hand
  } catch {
    return `it is not whole JSON, ${Buffer.byteLength(text)} bytes`; // the parser's own message quotes the file: chats, preview env
  }
  if (!isState(loaded)) return 'it has no lists of floors and agents';
  try {
    take(loaded);
    return null;
  } catch (error) {
    return `loading it failed: ${error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error'}`;
  }
}

/** Copies a damaged file to a name of its own, on the disk before a save replaces the original. */
async function setAside(file: string): Promise<string> {
  const bytes = await fs.readFile(file);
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
  const copy = stateCopyFile(file);
  let text: string | null;
  try {
    text = await ifThere(() => fs.readFile(file, 'utf8'));
  } catch (error) {
    // It may be whole, so it isn't set aside and the copy isn't used.
    throw new StateFileError(
      `The office did not start: its saved state could not be read (${codeOf(error)}).\n  ${file}\n` +
        'Another program may have the file open, or you may not have the right to read it. Nothing was changed. Start the office again once it can be read.',
    );
  }
  const problem = text === null ? null : problemOf(text, take);
  if (text !== null && !problem) {
    debugLog('state', 'loaded', { from: 'state', bytes: Buffer.byteLength(text) });
    return { from: 'state', text };
  }

  const refusal = (why: string, wayOn: string) =>
    new StateFileError(`The office did not start: its saved state is ${problem ? `damaged (${problem})` : 'gone'}, and ${why}.\n  ${file}\nNothing was changed. ${wayOn}`);
  let saved: string | null;
  let copyAt = 0;
  try {
    saved = await ifThere(() => fs.readFile(copy, 'utf8'));
    if (saved !== null) copyAt = (await fs.stat(copy)).mtimeMs;
  } catch (error) {
    throw refusal(`its copy ${copy} could not be read (${codeOf(error)})`, 'The copy may be whole: close what holds it, then start the office again.');
  }
  const copyProblem = saved === null ? null : problemOf(saved, take);
  if (saved === null || copyProblem) {
    const toNew = 'Repair the file, or move it away to start a new, empty office.';
    if (problem) throw refusal(saved === null ? 'there is no copy of an earlier one' : `so is its copy ${copy} (${copyProblem})`, toNew);
    if (saved !== null) {
      // The manager moved the damaged file away, as told. The new office's next start replaces the copy.
      const aside = await setAside(copy).catch((error) => {
        throw refusal(`its damaged copy ${copy} could not be kept under another name (${codeOf(error)})`, 'Move the copy away to start a new, empty office.');
      });
      console.warn(`no saved state at ${file}, and its copy is damaged (${copyProblem}): starting a new office. The copy is kept as ${aside}`);
    }
    debugLog('state', 'loaded', { from: 'new' });
    return { from: 'new' };
  }
  let damaged: { problem: string; aside: string } | null = null;
  if (problem) {
    const aside = await setAside(file).catch((error) => {
      throw refusal(`it could not be copied aside first (${codeOf(error)})`, 'Its copy is whole: once the office can write to this folder it starts from that.');
    });
    damaged = { problem, aside };
  }
  debugLog('state', 'loaded', { from: 'copy', bytes: Buffer.byteLength(saved) });
  return { from: 'copy', copyAt, damaged };
}

/** Makes this text the copy. For once the office has started on it: until then the last copy is the one that works. */
export async function keepStateCopy(file: string, text: string): Promise<void> {
  const copy = stateCopyFile(file);
  await writeAtomic(copy, text, true).catch((error) => console.warn(`could not keep a copy of the saved state as ${copy} (${codeOf(error)})`));
}
