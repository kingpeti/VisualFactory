import { describe, expect, it } from 'vitest';
import { sq } from './shellQuote.ts';

describe('sq', () => {
  it('makes one shell word of anything, quotes included', () => {
    expect(sq('plain')).toBe("'plain'");
    expect(sq("it's")).toBe(`'it'"'"'s'`);
    expect(sq('$(rm -rf /) `x` "y"')).toBe(`'$(rm -rf /) \`x\` "y"'`);
  });
});
