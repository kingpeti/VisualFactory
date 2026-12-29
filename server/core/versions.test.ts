import { describe, expect, it } from 'vitest';
import { parseVersion, versionAtLeast } from './versions.ts';

describe('parseVersion', () => {
  it.each([
    { text: 'git version 2.56.1.windows.1', version: [2, 56, 1] },
    { text: 'git version 2.54', version: [2, 54, 0] },
    { text: 'codex-cli 0.166.0', version: [0, 166, 0] },
    { text: 'opencode v2.4.4', version: [2, 4, 4] },
    { text: 'opencode v2.5.1 (demo)', version: [2, 5, 1] },
    { text: 'git version', version: null },
    { text: '', version: null },
  ])('reads $text', ({ text, version }) => {
    expect(parseVersion(text)).toEqual(version);
  });
});

describe('versionAtLeast', () => {
  it.each([
    { text: 'git version 2.56.1.windows.1', floor: '2.54.0', passes: true },
    { text: 'git version 2.54.0', floor: '2.54.0', passes: true },
    { text: 'git version 2.53.0', floor: '2.54.0', passes: false },
    { text: 'git version 2.100.0', floor: '2.54.0', passes: true }, // numbers, not text
    { text: 'git version 3.0.0', floor: '2.54.0', passes: true },
    { text: '1.99.99', floor: '2.0.0', passes: false },
    { text: 'demo', floor: '99.0.0', passes: true },
    { text: 'git version', floor: '2.54.0', passes: false },
    { text: null, floor: '0.0.0', passes: false },
  ])('$text >= $floor: $passes', ({ text, floor, passes }) => {
    expect(versionAtLeast(text, floor)).toBe(passes);
  });
});
