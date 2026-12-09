import { describe, expect, it } from 'vitest';
import { holdPattern, holdReason, matchesHold, MAX_HOLD_PATHS, nextHoldPathsAt, parseHoldPaths, PR_FILES_MAX } from './holds.ts';

/** The regular expression holdPattern used to build, kept here to check the matcher that replaced it. */
function regexHoldPattern(pattern: string): RegExp {
  let body = pattern.trim().replace(/\\/g, '/');
  const anchored = body.startsWith('/') || body.replace(/\/+$/, '').includes('/');
  body = body.replace(/^\/+/, '').replace(/\/+$/, '');
  let source = '';
  for (let i = 0; i < body.length; i++) {
    const char = body[i];
    if (char === '*' && body[i + 1] === '*') {
      i++;
      if (body[i + 1] === '/') {
        i++;
        source += '(?:.*/)?';
      } else source += '.*';
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${source}(?:/.*)?$`);
}

/** Every string of up to maxLength characters from the alphabet. */
function allStrings(alphabet: readonly string[], maxLength: number): string[] {
  const all = [''];
  let level = [''];
  for (let length = 1; length <= maxLength; length++) {
    level = level.flatMap((prefix) => alphabet.map((char) => prefix + char));
    all.push(...level);
  }
  return all;
}

describe('holdPattern', () => {
  it('agrees with the regular expression it replaced', () => {
    const patterns = [
      ...allStrings(['a', '/', '*', '?'], 5),
      ...['src/**/*.ts', '**/migrations/**', ' /README.md ', 'server\\payments\\', '.github/**', 'a/**/b/**/c', '***/a', '/**', '?*?/', 'a+b(1)[x]{2}$^|.ts'],
    ];
    const names = [
      ...allStrings(['a', '.', '/'], 5),
      ...['src/app.ts', 'src/deep/er/app.ts', 'db/migrations/0007.sql', 'README.md', 'docs/README.md', 'server/payments/x.ts', '.github/workflows/ci.yml', 'a/x/b/y/z/c', 'a+b(1)[x]{2}$^|.ts'],
    ];
    const mismatches: string[] = [];
    for (const pattern of patterns) {
      const regex = regexHoldPattern(pattern);
      const matches = holdPattern(pattern);
      for (const name of names) if (matches(name) !== regex.test(name)) mismatches.push(`${JSON.stringify(pattern)} on ${JSON.stringify(name)}`);
    }
    expect(mismatches.slice(0, 20)).toEqual([]);
  });

  it('stays fast on a pattern that backtracks as a regular expression', () => {
    const started = performance.now();
    expect(matchesHold('*a*a*a*a*a*a*a*a*a*a*b', 'a'.repeat(40))).toBe(false);
    expect(matchesHold('**a**a**a**a**a**a**a**a**a**a**b', 'a'.repeat(40))).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('reads a line break in a name like any other character', () => {
    expect(matchesHold('*.sql', 'odd\nfolder/schema.sql')).toBe(true);
    expect(matchesHold('db/**', 'db/odd\nname.sql')).toBe(true);
  });
});

describe('matchesHold', () => {
  it('matches a name without a slash at any depth', () => {
    expect(matchesHold('package.json', 'package.json')).toBe(true);
    expect(matchesHold('package.json', 'apps/web/package.json')).toBe(true);
    expect(matchesHold('*.sql', 'db/migrations/0007_add_index.sql')).toBe(true);
    expect(matchesHold('*.sql', 'db/schema.sqlite')).toBe(false);
  });

  it('anchors a pattern with a slash to the repo root, and covers what is under a folder', () => {
    expect(matchesHold('migrations/', 'migrations/001.sql')).toBe(true);
    expect(matchesHold('server/payments', 'server/payments/stripe.ts')).toBe(true);
    expect(matchesHold('server/payments', 'lib/server/payments/stripe.ts')).toBe(false);
    expect(matchesHold('/README.md', 'README.md')).toBe(true);
    expect(matchesHold('/README.md', 'docs/README.md')).toBe(false);
  });

  it('keeps * and ? within one folder, and lets ** cross folders', () => {
    expect(matchesHold('src/*.ts', 'src/a.ts')).toBe(true);
    expect(matchesHold('src/*.ts', 'src/deep/a.ts')).toBe(false);
    expect(matchesHold('src/**/*.ts', 'src/a.ts')).toBe(true);
    expect(matchesHold('src/**/*.ts', 'src/deep/er/a.ts')).toBe(true);
    expect(matchesHold('.github/**', '.github/workflows/ci.yml')).toBe(true);
    expect(matchesHold('v?.txt', 'v1.txt')).toBe(true);
    expect(matchesHold('v?.txt', 'v10.txt')).toBe(false);
  });

  it('treats regex characters literally and accepts Windows separators', () => {
    expect(matchesHold('a+b(1).ts', 'a+b(1).ts')).toBe(true);
    expect(matchesHold('a.ts', 'abts')).toBe(false);
    expect(matchesHold('server\\payments', 'server\\payments\\x.ts')).toBe(true);
  });
});

describe('holdReason', () => {
  const files = ['src/app.ts', 'db/migrations/0007.sql', 'package.json'];

  it('holds a labelled PR, whatever it changes', () => {
    expect(holdReason(['bug', 'swarm:hold'], null, [])).toBe('label swarm:hold');
    expect(holdReason(['SWARM:HOLD'], files, ['nothing/'])).toBe('label swarm:hold');
  });

  it('names the first changed file that matches a pattern', () => {
    expect(holdReason([], files, ['package.json', 'migrations/', '**/migrations/**'])).toBe('db/migrations/0007.sql');
  });

  it('holds a PR whose file list GitHub may have cut short', () => {
    const many = [...Array(PR_FILES_MAX).keys()].map((index) => `src/${index}.ts`);
    expect(holdReason([], many, ['infra/'])).toBe(`${PR_FILES_MAX}+ changed files, too many to check`);
    expect(holdReason([], many.slice(1), ['infra/'])).toBeNull();
  });

  it('lets everything else merge', () => {
    expect(holdReason([], files, ['infra/'])).toBeNull();
    expect(holdReason(undefined, files, [])).toBeNull();
    expect(holdReason(['bug'], null, ['infra/'])).toBeNull();
  });
});

describe('parseHoldPaths', () => {
  it('trims and drops repeats', () => {
    expect(parseHoldPaths([' migrations/ ', 'migrations/', '*.sql'])).toEqual(['migrations/', '*.sql']);
  });

  it('refuses anything but a list of non-empty strings within the limits', () => {
    expect(() => parseHoldPaths('migrations/')).toThrow(/array/);
    expect(() => parseHoldPaths(['ok', 3])).toThrow(/array/);
    expect(() => parseHoldPaths(['ok', '  '])).toThrow(/non-empty/);
    expect(() => parseHoldPaths(Array.from({ length: MAX_HOLD_PATHS + 1 }, (_, i) => `p${i}`))).toThrow(/At most/);
    expect(() => parseHoldPaths(['x'.repeat(201)])).toThrow(/too long/);
    expect(parseHoldPaths([])).toEqual([]);
  });
});

describe('nextHoldPathsAt', () => {
  it('stamps after the previous stamp and no earlier than now, even when the clock is behind it', () => {
    expect(nextHoldPathsAt(undefined, 1000)).toBe(1000);
    expect(nextHoldPathsAt(1000, 1000)).toBe(1001);
    expect(nextHoldPathsAt(5000, 1000)).toBe(5001);
  });
});
