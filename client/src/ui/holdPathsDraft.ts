// The floor card's hold-paths box: what the manager is typing (`text`), what it last matched (`base`: the saved list
// it showed, or the text it last saved), the office's newest list (`office`), the list on its way (`saving`), the
// newest one waiting for it (`queued`) and the newest list the office reported meanwhile (`heard`). One save at a time,
// so the office takes them in order and an older list can't land after a newer one. A list the office hasn't taken (on
// its way, queued or refused: `failed`) stays in the box; otherwise a saved list replaces the text if nobody typed since.

export interface HoldPathsDraft {
  text: string;
  base: string;
  office: string;
  saving: string | null;
  queued: string | null;
  failed: boolean;
  heard: string | null;
}

/** The box for the floor's saved hold paths (one per line). */
export function holdPathsDraft(saved: string): HoldPathsDraft {
  return { text: saved, base: saved, office: saved, saving: null, queued: null, failed: false, heard: null };
}

/** The box's text as the office saves it (parseHoldPaths): one trimmed pattern per line, no blanks or repeats. */
export function holdPathsOf(text: string): string[] {
  return [...new Set(text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
}

/** The box after the floor's saved hold paths change or arrive. */
export function holdPathsSynced(draft: HoldPathsDraft, saved: string): HoldPathsDraft {
  // A refused list the office has after all (the save got there, its answer didn't) is no longer unsaved.
  const failed = draft.failed && holdPathsOf(draft.base).join('\n') !== saved;
  if (draft.saving === null && !failed && draft.text === draft.base) return holdPathsDraft(saved);
  return { ...draft, office: saved, failed, heard: draft.saving === null ? null : saved };
}

/** The box when it loses focus, and the hold paths to save now: null when the office has them, or when a save is on
 * its way (the list then waits in `queued`). */
export function holdPathsBlurred(draft: HoldPathsDraft): { draft: HoldPathsDraft; save: string[] | null } {
  const list = holdPathsOf(draft.text).join('\n');
  const blurred = { ...draft, base: draft.text };
  if (draft.saving !== null) return { draft: { ...blurred, queued: list === draft.saving ? null : list }, save: null };
  if (list === draft.office) return { draft: { ...blurred, failed: false }, save: null };
  return { draft: { ...blurred, saving: list, heard: null }, save: holdPathsOf(list) };
}

/** The box once the office answered saving `list`, and the queued hold paths to save next. Refused or unreachable, the
 * list stays unsaved (`failed`) until a later save goes through or the office reports it. */
export function holdPathsAnswered(draft: HoldPathsDraft, list: string, saved: boolean): { draft: HoldPathsDraft; save: string[] | null } {
  if (draft.saving !== list) return { draft, save: null };
  if (draft.queued !== null) return { draft: { ...draft, saving: draft.queued, queued: null, heard: null }, save: holdPathsOf(draft.queued) };
  if (!saved && draft.heard !== list) return { draft: { ...draft, saving: null, failed: true, heard: null }, save: null };
  // The office has ours, unless it reported another list meanwhile; if ours landed after that one, ours is reported next.
  const office = draft.heard ?? list;
  const done = { ...draft, office, saving: null, failed: false, heard: null };
  return { draft: draft.text === draft.base ? { ...done, text: office, base: office } : done, save: null };
}
