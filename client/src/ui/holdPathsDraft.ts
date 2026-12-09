// The floor card's hold-paths box: what the manager is typing (`text`) and what it last matched (`base`: the saved list
// it showed, or the text it sent on blur). A saved list arriving later replaces the text only if nobody typed since.

export interface HoldPathsDraft {
  text: string;
  base: string;
}

/** The box after the floor's saved hold paths (one per line) change or arrive. */
export function holdPathsSynced(draft: HoldPathsDraft, saved: string): HoldPathsDraft {
  return draft.text !== draft.base || draft.base === saved ? draft : { text: saved, base: saved };
}
