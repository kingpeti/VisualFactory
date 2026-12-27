// The office's saved state (state.json, the demo's demo-state.json) at a start (#118). Only a missing file is a first run.
// The last file the office started from is kept as a copy: when the file is damaged it is set aside and the copy loaded,
// and without a usable copy the office doesn't start, because its first save would replace what may still be repaired.
import fs from 'node:fs/promises';
import { writeAtomic } from './journal.ts';
import { debugLog } from './log.ts';

/** The office must not start. The message is for the manager. */
export class StateFileError extends Error {}

/** The state the office last started from, renewed at every start. */
export const stateCopyFile = (file: string) => `${file}.last-good`;

export type StateLoad =
  /** There was no file. earlier: the copy that was left, under a name no later start renews. */
  | { from: 'new'; earlier: string | null }
  /** keep: makes this file the copy. For once the office has started: until then the last one is the one that works. */
  | { from: 'state'; keep: () => Promise<void> }
  /** The file was damaged (problem) and is kept as `aside` too; copyAt: when the copy was made. */
  | { from: 'copy'; copyAt: number; aside: string; problem: string };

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

/** A name next to the file with the time in it: state.json.damaged-20261227-143830. */
function stamped(file: string, label: string): string {
  const now = new Date();
  const two = (part: number) => String(part).padStart(2, '0');
  const day = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`;
  return `${file}.${label}-${day}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

/** Copies a damaged file to a name of its own, on the disk before the office's first save replaces the original. */
async function setAside(file: string): Promise<string> {
  const bytes = await fs.readFile(file);
  const name = stamped(file, 'damaged');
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
 * Loads the office's state file through `take`, or its last good copy when the file is damaged. The damaged file stays
 * where it is too, until the office's first save: with the copy's text put there now, an office that stopped before that
 * save would start on it as on any other file, and take old work up. Throws a StateFileError when there is nothing to
 * start from, with nothing on disk changed.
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
  if (text === null) {
    // The file may be gone by mistake, and the new office's next start would put its own state in the copy's place.
    const name = stamped(file, 'earlier');
    const earlier = await ifThere(() => fs.rename(copy, name).then(() => name)).catch((error) => {
      throw new StateFileError(
        `The office did not start: it has no saved state, and the copy of an earlier one could not be renamed to keep it (${codeOf(error)}).\n  ${copy}\n` +
          `Nothing was changed. To go on with that office, save the copy as ${file}. To start a new one, move the copy away. Then start the office again.`,
      );
    });
    debugLog('state', 'loaded', { from: 'new', earlier });
    return { from: 'new', earlier };
  }

  const problem = problemOf(text, take);
  if (!problem) {
    debugLog('state', 'loaded', { from: 'state', bytes: Buffer.byteLength(text) });
    const keep = () => writeAtomic(copy, text, true).catch((error) => console.warn(`could not keep a copy of the saved state as ${copy} (${codeOf(error)})`));
    return { from: 'state', keep };
  }

  const refusal = (why: string, wayOn = 'Repair the file, or move it away to start a new, empty office.') =>
    new StateFileError(`The office did not start: its saved state is damaged (${problem}), and ${why}.\n  ${file}\nNothing was changed. ${wayOn}`);
  let saved: string | null;
  let copyAt = 0;
  try {
    saved = await ifThere(() => fs.readFile(copy, 'utf8'));
    if (saved !== null) copyAt = (await fs.stat(copy)).mtimeMs;
  } catch (error) {
    throw refusal(`its copy ${copy} could not be read (${codeOf(error)})`, 'The copy may be whole: close what holds it, then start the office again.');
  }
  if (saved === null) throw refusal('there is no copy of an earlier one');
  const copyProblem = problemOf(saved, take);
  if (copyProblem) throw refusal(`so is its copy ${copy} (${copyProblem})`);
  const aside = await setAside(file).catch((error) => {
    throw refusal(`it could not be copied aside first (${codeOf(error)})`, 'Its copy is whole: once the office can write to this folder it starts from that.');
  });
  debugLog('state', 'loaded', { from: 'copy', bytes: Buffer.byteLength(saved) });
  return { from: 'copy', copyAt, aside, problem };
}
