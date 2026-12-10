// Merge holds: PRs that wait for the manager even on a floor with auto-merge on. A floor's hold paths are glob-style
// patterns (`**` any depth, `*` and `?` within one path segment); a PR is held when a changed file matches one, or
// when it carries the swarm:hold label. Pure, for the server's merge loop, its validation and the tests.

import { HOLD_LABEL } from './issues.ts';

/** Most hold patterns a floor keeps, and the longest one. */
export const MAX_HOLD_PATHS = 50;
export const MAX_HOLD_PATH_LENGTH = 200;

/** GitHub lists at most this many of a PR's changed files: a list that long may be cut short, so it can't clear a hold. */
export const PR_FILES_MAX = 3000;

/**
 * A pattern as a test over forward-slash paths. Like .gitignore: a pattern without a slash matches at any depth
 * (`*.sql`), a leading slash anchors it to the repo root, and a pattern also matches everything under a folder it names
 * (`migrations`, `server/payments/`). Not a RegExp: patterns come from the manager and names from PRs, and a regex of
 * many stars (`*a*a*a*a*a*a*a*a*a*a*b`) backtracks for minutes on a 40-character name; this takes pattern length times
 * name length at most.
 */
export function holdPattern(pattern: string): (file: string) => boolean {
  let body = pattern.trim().replace(/\\/g, '/');
  const anchored = body.startsWith('/') || body.replace(/\/+$/, '').includes('/');
  body = body.replace(/^\/+/, '').replace(/\/+$/, '');
  // A literal character, or a wildcard: `?`, `*`, `**`, or `**/` (zero or more folders) and then `.*/`, its loop.
  const tokens: string[] = anchored ? [] : ['**/', '.*/'];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '*' && body[i + 1] === '*') {
      i++;
      if (body[i + 1] === '/') {
        i++;
        tokens.push('**/', '.*/');
      } else tokens.push('**');
    } else tokens.push(body[i]);
  }
  // The name is read once, keeping the set of positions in the tokens it may have reached. These buffers are shared by
  // every call (calls never overlap): the step each position was last entered at, and the live positions before and
  // after the current character.
  const end = tokens.length;
  const entered = new Int32Array(end + 1);
  let states = new Int32Array(end + 1);
  let next = new Int32Array(end + 1);
  let count = 0;
  let step = 0;
  // Adds the position and those it reaches without reading a character: past `*` and `**`, into or past `**/`.
  const enter = (from: number) => {
    for (let state = from; entered[state] !== step; state++) {
      entered[state] = step;
      next[count++] = state;
      const token = tokens[state];
      if (token === '**/') {
        enter(state + 1);
        state++;
      } else if (token !== '*' && token !== '**') return;
    }
  };
  return (name) => {
    entered.fill(0);
    step = 1;
    count = 0;
    enter(0);
    for (let i = 0; i < name.length && count; i++) {
      const char = name[i];
      if (char === '/' && entered[end] === step) return true; // everything under a folder the pattern names
      [states, next] = [next, states];
      const live = count;
      count = 0;
      step++;
      for (let index = 0; index < live; index++) {
        const state = states[index];
        const token = tokens[state];
        switch (token) {
          case '**/':
            break; // only passed through by enter
          case '.*/':
            enter(state);
            if (char === '/') enter(state + 1);
            break;
          case '**':
            enter(state);
            break;
          case '*':
            if (char !== '/') enter(state);
            break;
          case '?':
            if (char !== '/') enter(state + 1);
            break;
          default:
            if (char === token) enter(state + 1);
        }
      }
    }
    return entered[end] === step;
  };
}

/** True when the path (repo-relative) matches the pattern. */
export function matchesHold(pattern: string, file: string): boolean {
  return holdPattern(pattern)(file.replace(/\\/g, '/').replace(/^\/+/, ''));
}

/**
 * Why a PR waits for the manager, or null when it may merge itself: the label, else the first changed file that
 * matches a pattern. files: null when they aren't known (only asked for when there are patterns). A list of
 * PR_FILES_MAX paths or more (renames count both paths) may be incomplete, so it holds the PR.
 */
export function holdReason(labels: readonly string[] | undefined, files: readonly string[] | null, patterns: readonly string[]): string | null {
  if (labels?.some((label) => label.toLowerCase() === HOLD_LABEL)) return `label ${HOLD_LABEL}`;
  if (!files || !patterns.length) return null;
  if (files.length >= PR_FILES_MAX) return `${PR_FILES_MAX}+ changed files, too many to check`;
  const matchers = patterns.map(holdPattern);
  return files.find((file) => matchers.some((matches) => matches(file.replace(/\\/g, '/').replace(/^\/+/, '')))) ?? null;
}

/** A floor's hold paths from a request body: trimmed, repeats dropped. Throws a message on bad input. */
export function parseHoldPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v.trim())) throw new Error('holdPaths must be an array of non-empty path patterns');
  const paths = [...new Set(value.map((v: string) => v.trim()))];
  if (paths.length > MAX_HOLD_PATHS) throw new Error(`At most ${MAX_HOLD_PATHS} hold paths per floor`);
  const long = paths.find((p) => p.length > MAX_HOLD_PATH_LENGTH);
  if (long) throw new Error(`Hold path too long (max ${MAX_HOLD_PATH_LENGTH} characters): ${long.slice(0, 40)}…`);
  return paths;
}

/** A floor's hold-paths stamp (`holdPathsAt`) when its list is saved, the floor is connected or the office starts:
 * after `previous` and no earlier than now, so it's newer than any list a tab saw before (a save lost in a crash, a
 * floor disconnected under the same name), and the tab's hold-paths box takes it. */
export function nextHoldPathsAt(previous = 0, now = Date.now()): number {
  return Math.max(now, previous + 1);
}
