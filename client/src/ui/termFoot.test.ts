import { describe, expect, it } from 'vitest';
import { termFoot, type TermState } from './termFoot';

const state = (patch: Partial<TermState> = {}): TermState => ({ connected: true, interactive: true, live: true, keys: true, focused: false, ...patch });

describe('termFoot', () => {
  it('says a CLI that takes no keys is still at work, focused, or shown in a tile', () => {
    for (const patch of [{}, { focused: true }, { interactive: false }]) expect(termFoot(state({ keys: false, ...patch }))).toMatch(/^Live · finishing a turn .* takes no typing/);
  });

  it('says where typing goes otherwise', () => {
    expect(termFoot(state())).toContain('click the terminal to type');
    expect(termFoot(state({ focused: true }))).toContain('Typing goes straight to the agent');
    expect(termFoot(state({ interactive: false }))).toContain('read-only here');
    expect(termFoot(state({ live: false, keys: false }))).toContain('a message below picks the session back up');
    expect(termFoot(state({ live: false, keys: false, interactive: false }))).toBe('Not running');
    expect(termFoot(state({ connected: false }))).toBe('Reconnecting…');
  });
});
