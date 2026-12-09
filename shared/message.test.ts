import { describe, expect, it } from 'vitest';
import { MESSAGE_MAX, messageProblem, REQUEST_CHANGES_NOTE_MAX, requestChangesNoteProblem } from './message.ts';

describe('messageProblem', () => {
  it('refuses an empty or whitespace-only message', () => {
    expect(messageProblem('')).toBe('Empty message');
    expect(messageProblem('   \n\t  ')).toBe('Empty message');
  });

  it('takes a single character', () => {
    expect(messageProblem('x')).toBeNull();
  });

  it('takes exactly the limit', () => {
    expect(messageProblem('x'.repeat(MESSAGE_MAX))).toBeNull();
  });

  it('refuses one character over the limit', () => {
    expect(messageProblem('x'.repeat(MESSAGE_MAX + 1))).toBe('Message too long: 60,001 characters, the limit is 60,000');
  });

  it("doesn't count padding whitespace toward the limit", () => {
    expect(messageProblem(`  ${'x'.repeat(MESSAGE_MAX)}  `)).toBeNull();
    expect(messageProblem(`  ${'x'.repeat(MESSAGE_MAX + 1)}  `)).toBe('Message too long: 60,001 characters, the limit is 60,000');
  });
});

describe('requestChangesNoteProblem', () => {
  it('refuses a blank note', () => {
    expect(requestChangesNoteProblem('')).toBe('Describe the changes you want');
    expect(requestChangesNoteProblem(' \n\t ')).toBe('Describe the changes you want');
  });

  it('takes exactly the limit, padding aside', () => {
    expect(requestChangesNoteProblem(`  ${'x'.repeat(REQUEST_CHANGES_NOTE_MAX)}\n`)).toBeNull();
  });

  it('refuses one character over the limit', () => {
    expect(requestChangesNoteProblem('x'.repeat(REQUEST_CHANGES_NOTE_MAX + 1))).toBe('Note too long: 4,001 characters, the limit is 4,000');
  });

  it('takes a multi-line note, counting its line breaks', () => {
    expect(requestChangesNoteProblem('Use three columns\n\n- on wide screens\n- keep the footer')).toBeNull();
    const lines = `${'x'.repeat(REQUEST_CHANGES_NOTE_MAX / 2)}\n${'x'.repeat(REQUEST_CHANGES_NOTE_MAX / 2)}`;
    expect(requestChangesNoteProblem(lines)).toBe('Note too long: 4,001 characters, the limit is 4,000');
  });
});
