import { describe, expect, it } from 'vitest';
import { holdPathsSynced } from './holdPathsDraft';

describe('the hold-paths box', () => {
  it('keeps a line typed after a save when that save is acknowledged', () => {
    const sent = 'migrations/\n package.json';
    const typedMore = { text: `${sent}\n.github/**`, base: sent };
    expect(holdPathsSynced(typedMore, 'migrations/\npackage.json')).toBe(typedMore);
  });

  it('takes the normalized list when nothing was typed since the save', () => {
    const sent = 'migrations/\n package.json\n\nmigrations/';
    expect(holdPathsSynced({ text: sent, base: sent }, 'migrations/\npackage.json')).toEqual({ text: 'migrations/\npackage.json', base: 'migrations/\npackage.json' });
  });

  it("follows another tab's change while untouched", () => {
    expect(holdPathsSynced({ text: 'migrations/', base: 'migrations/' }, '.github/**')).toEqual({ text: '.github/**', base: '.github/**' });
  });
});
