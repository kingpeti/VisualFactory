import { describe, expect, it } from 'vitest';
import type { CliView } from '../../../shared/types';
import { cliChoices, defaultChoice } from './cliChoice';

const cli = (id: CliView['id'], view: Partial<CliView> = {}): CliView => ({ id, label: id, installed: true, version: '1.0.0', integrated: false, ...view });

describe('cliChoices', () => {
  it('puts those that can run first, and says why the others cannot', () => {
    const clis = [cli('opencode', { problem: 'OpenCode 1.19.6 is too old.' }), cli('codex', { installed: false, version: null }), cli('claude')];
    expect(cliChoices(clis)).toEqual([
      { id: 'claude', label: 'claude', disabled: false },
      { id: 'opencode', label: 'opencode (needs an update)', disabled: true, title: 'OpenCode 1.19.6 is too old.' },
      { id: 'codex', label: 'codex (not installed)', disabled: true },
    ]);
  });

  it("says so of the office's default too", () => {
    const clis = [cli('claude'), cli('opencode', { problem: 'OpenCode 1.19.6 is too old.' })];
    expect(defaultChoice(clis, 'claude')).toBe('claude (default)');
    expect(defaultChoice(clis, 'opencode')).toBe('opencode (needs an update) (default)');
    expect(defaultChoice([], 'opencode')).toBe('opencode (default)'); // not listed yet
  });

  it('keeps the order of those that can run', () => {
    expect(cliChoices([cli('claude'), cli('codex'), cli('opencode')]).map(({ id }) => id)).toEqual(['claude', 'codex', 'opencode']);
  });
});
