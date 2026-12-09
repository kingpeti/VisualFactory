// What the manager typed into "Request changes", by floor and PR (`<repoId>#<pr>`), kept until the office takes it, so
// a refusal, a cancel or a closed panel never loses it. Module-wide, so every board and the review panel share it.

export const changeDrafts = new Map<string, string>();

/**
 * Sends the PR's drafted note (trimmed); the draft is forgotten only once `send` succeeds, and only if nobody edited it
 * meanwhile (another board can reopen the dialog while this request is out).
 */
export async function sendChangeDraft(draftKey: string, send: (note: string) => Promise<unknown>): Promise<void> {
  const draft = changeDrafts.get(draftKey) ?? '';
  await send(draft.trim());
  if (changeDrafts.get(draftKey) === draft) changeDrafts.delete(draftKey);
}
