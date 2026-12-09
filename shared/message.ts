// How long a manager's message to the CEO or an agent can be (#37): the client refuses to send anything over it and
// keeps the draft, and the server rejects it outright, with the same words on both sides. No truncation.

/** The longest message the manager can send. */
export const MESSAGE_MAX = 60_000;

/** The longest note the manager can give with "request changes" on a PR QA passed. */
export const REQUEST_CHANGES_NOTE_MAX = 4000;

/** Why a message can't be sent, or null when it's fine. Checked before `.trim()`-ing the text for use. */
export function messageProblem(text: string): string | null {
  const t = text.trim();
  if (!t) return 'Empty message';
  if (t.length > MESSAGE_MAX) return `Message too long: ${t.length.toLocaleString('en-US')} characters, the limit is ${MESSAGE_MAX.toLocaleString('en-US')}`;
  return null;
}

/** Why a "request changes" note can't be sent, or null when it's fine: the server's rule (trimmed, 1 to the limit). */
export function requestChangesNoteProblem(note: string): string | null {
  const trimmed = note.trim();
  if (!trimmed) return 'Describe the changes you want';
  if (trimmed.length > REQUEST_CHANGES_NOTE_MAX) return `Note too long: ${trimmed.length.toLocaleString('en-US')} characters, the limit is ${REQUEST_CHANGES_NOTE_MAX.toLocaleString('en-US')}`;
  return null;
}
