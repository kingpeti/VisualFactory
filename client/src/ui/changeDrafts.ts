// What the manager typed into "Request changes", by floor and PR (`<repoId>#<pr>`), kept until the office takes it, so
// a refusal, a cancel or a closed panel never loses it. Module-wide, so every board and the review panel share it.

export const changeDrafts = new Map<string, string>();

/** Sends the PR's drafted note (trimmed); the draft is forgotten only once `send` succeeds. */
export async function sendChangeDraft(draftKey: string, send: (note: string) => Promise<unknown>): Promise<void> {
  await send((changeDrafts.get(draftKey) ?? '').trim());
  changeDrafts.delete(draftKey);
}
