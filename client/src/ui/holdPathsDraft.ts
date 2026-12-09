// The floor card's hold-paths box: what the manager is typing (`text`), what it last matched (`base`: the saved list
// it showed, or the text it sent on blur), the list the office has or was last sent (`sent`; null: unknown, so the
// next blur saves) and that list while the office hasn't confirmed it (`pending`). Saved lists arriving meanwhile are
// an earlier save's or another tab's, so they're ignored. A saved list replaces the text only if nobody typed since.

export interface HoldPathsDraft {
  text: string;
  base: string;
  sent: string | null;
  pending: string | null;
}

/** The box for the floor's saved hold paths (one per line). */
export function holdPathsDraft(saved: string): HoldPathsDraft {
  return { text: saved, base: saved, sent: saved, pending: null };
}

/** The box's text as the office saves it (parseHoldPaths): one trimmed pattern per line, no blanks or repeats. */
export function holdPathsOf(text: string): string[] {
  return [...new Set(text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
}

/** The box after the floor's saved hold paths change or arrive. */
export function holdPathsSynced(draft: HoldPathsDraft, saved: string): HoldPathsDraft {
  if (draft.pending !== null && saved !== draft.pending) return draft;
  if (draft.text === draft.base && draft.base !== saved) return holdPathsDraft(saved);
  return draft.sent === saved && draft.pending === null ? draft : { ...draft, sent: saved, pending: null };
}

/** The box when it loses focus, and the hold paths to save: null when the office has them or was just sent them. */
export function holdPathsBlurred(draft: HoldPathsDraft, text: string): { draft: HoldPathsDraft; save: string[] | null } {
  const holdPaths = holdPathsOf(text);
  const list = holdPaths.join('\n');
  if (list === draft.sent) return { draft: { ...draft, text, base: text }, save: null };
  return { draft: { text, base: text, sent: list, pending: list }, save: holdPaths };
}

/** The box once the office answered saving `list`: kept (a later saved list shows anything newer), or refused or
 * unreachable, so the next blur saves again. A newer save still on its way decides instead. */
export function holdPathsAnswered(draft: HoldPathsDraft, list: string, saved: boolean): HoldPathsDraft {
  if (draft.pending !== list) return draft;
  return saved ? { ...draft, pending: null } : { ...draft, sent: null, pending: null };
}
