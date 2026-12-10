// The floor card's hold-paths box: what the manager is typing (`text`), what it last matched (`base`: the saved list
// it showed, or the text it last saved), the office's newest list and when the office saved it (`office`, `at`: the
// floor's holdPathsAt, so a list older than one the box has seen is ignored, whichever way it arrives), the list on
// its way (`saving`) and the newest one waiting for it (`queued`). One save at a time, so the office takes them in
// order. A list the office hasn't taken (on its way, queued or refused: `failed`) stays in the box; otherwise a newer
// saved list replaces the text if nobody typed since.

import type { RepoView } from '../../../shared/types';

export interface HoldPathsDraft {
  text: string;
  base: string;
  office: string;
  at: number;
  saving: string | null;
  queued: string | null;
  failed: boolean;
}

/** The floor's hold paths as the office reports them: one per line, and when they were saved. */
export interface SavedHoldPaths {
  list: string;
  at: number;
}

/** A floor's hold paths as its view (an update or a save's answer) reports them. */
export function savedHoldPathsOf(repo: Pick<RepoView, 'holdPaths' | 'holdPathsAt'>): SavedHoldPaths {
  return { list: (repo.holdPaths ?? []).join('\n'), at: repo.holdPathsAt ?? 0 };
}

/** The box for the floor's saved hold paths. */
export function holdPathsDraft(saved: string, at = 0): HoldPathsDraft {
  return { text: saved, base: saved, office: saved, at, saving: null, queued: null, failed: false };
}

/** The box's text as the office saves it (parseHoldPaths): one trimmed pattern per line, no blanks or repeats. */
export function holdPathsOf(text: string): string[] {
  return [...new Set(text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
}

/** The box after the floor's saved hold paths change or arrive (`fresh`: in the live office's snapshot, which is the
 * office as it is now, even one restarted after the clock stepped back and stamping lower than the box has seen). */
export function holdPathsSynced(draft: HoldPathsDraft, { list, at }: SavedHoldPaths, fresh = false): HoldPathsDraft {
  if (!fresh && at < draft.at) return draft; // sent before a list the box already has: a newer one is in its place
  // A refused list the office has after all (the save got there, its answer didn't) is no longer unsaved.
  const failed = draft.failed && holdPathsOf(draft.base).join('\n') !== list;
  if (draft.saving === null && !failed && draft.text === draft.base) return holdPathsDraft(list, at);
  return { ...draft, office: list, at, failed };
}

/** Which box is a floor's: one per connection of the floor, so a floor connected again under the same name (even unseen,
 * during a time-lapse or a dropped connection) doesn't inherit the old floor's unsaved list. */
export function holdDraftKey(repo: Pick<RepoView, 'id' | 'connection'>): string {
  return `${repo.id} ${repo.connection ?? ''}`;
}

/** The boxes after the live office's floors change (`fresh`: its snapshot): a disconnected floor's box goes, the
 * others take their floor's list. The same object when nothing changed. */
export function holdDraftsSynced(
  drafts: Record<string, HoldPathsDraft>,
  repos: Pick<RepoView, 'id' | 'connection' | 'holdPaths' | 'holdPathsAt'>[],
  fresh = false,
): Record<string, HoldPathsDraft> {
  const next: Record<string, HoldPathsDraft> = {};
  let changed = false;
  for (const [key, draft] of Object.entries(drafts)) {
    const repo = repos.find((candidate) => holdDraftKey(candidate) === key);
    if (!repo) {
      changed = true;
      continue;
    }
    const saved = savedHoldPathsOf(repo);
    next[key] = saved.list === draft.office && saved.at === draft.at ? draft : holdPathsSynced(draft, saved, fresh);
    if (next[key] !== draft) changed = true;
  }
  return changed ? next : drafts;
}

/** The box when it loses focus, and the hold paths to save now: null when the office has them, or when a save is on
 * its way (the list then waits in `queued`). */
export function holdPathsBlurred(draft: HoldPathsDraft): { draft: HoldPathsDraft; save: string[] | null } {
  const list = holdPathsOf(draft.text).join('\n');
  const blurred = { ...draft, base: draft.text };
  if (draft.saving !== null) return { draft: { ...blurred, queued: list === draft.saving ? null : list }, save: null };
  if (list === draft.office) return { draft: { ...blurred, failed: false }, save: null };
  return { draft: { ...blurred, saving: list }, save: holdPathsOf(list) };
}

/** The box when it loses focus while the tab doesn't have the live office (a dropped connection, a time-lapse just
 * left): a list that would go out, now or after the save on its way, is held back, marked unsaved (`failed`), and a
 * blur once the office is back sends it. */
export function holdPathsHeldBack(draft: HoldPathsDraft): HoldPathsDraft {
  const { draft: blurred, save } = holdPathsBlurred(draft);
  const behindSave = draft.saving !== null && holdPathsOf(draft.text).join('\n') !== draft.saving;
  // A list queued before it is replaced by it: it doesn't go out either.
  return save || behindSave ? { ...draft, base: draft.text, queued: null, failed: true } : blurred;
}

/** The box once the office answered saving `list` (`saved`: its hold paths in the answer; null when it refused or
 * couldn't be reached), and the queued hold paths to save next. A refused or held-back list (`base`) stays unsaved
 * (`failed`) until a save of it goes through or the office reports it. */
export function holdPathsAnswered(draft: HoldPathsDraft, list: string, saved: SavedHoldPaths | null): { draft: HoldPathsDraft; save: string[] | null } {
  if (draft.saving !== list) return { draft, save: null };
  const known = saved && saved.at >= draft.at ? { ...draft, office: saved.list, at: saved.at } : draft;
  if (draft.queued !== null) return { draft: { ...known, saving: draft.queued, queued: null }, save: holdPathsOf(draft.queued) };
  if (!saved && draft.office !== list) return { draft: { ...draft, saving: null, failed: holdPathsOf(draft.base).join('\n') !== draft.office }, save: null };
  const failed = draft.failed && holdPathsOf(draft.base).join('\n') !== list;
  const done = { ...known, saving: null, failed };
  return { draft: draft.text === draft.base && !failed ? { ...done, text: done.office, base: done.office } : done, save: null };
}
