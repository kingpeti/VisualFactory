import { describe, expect, it } from 'vitest';
import { checkRunOf, jsonLines, otherIssues, ownIssues, readTwice } from './github.ts';

describe('jsonLines', () => {
  it('keeps a path with a newline in it whole', () => {
    const paths = ['src/App.tsx', 'db/migrations/first\nsecond.sql', 'docs/say "hi".md', 'café\\notes.md'];
    const out = `${paths.map((path) => JSON.stringify(path)).join('\r\n')}\n`;
    expect(jsonLines(out)).toEqual(paths);
  });

  it('has nothing for no output', () => {
    expect(jsonLines('')).toEqual([]);
  });
});

describe('readTwice', () => {
  it('tries a failed read once more', async () => {
    let calls = 0;
    const read = async () => {
      calls++;
      if (calls === 1) throw new Error('gh pr list -R failed: timed out after 60 s');
      return [1, 2];
    };
    await expect(readTwice(read, 0)).resolves.toEqual([1, 2]);
    expect(calls).toBe(2);
  });

  it('gives up with the second error', async () => {
    let calls = 0;
    const read = async () => {
      calls++;
      throw new Error(`failure ${calls}`);
    };
    await expect(readTwice(read, 0)).rejects.toThrow('failure 2');
    expect(calls).toBe(2);
  });
});

describe('ownIssues', () => {
  it("leaves out issues of other repositories, whose numbers are other issues' here", () => {
    const issue = (repository: string, number: number) => ({ number, url: `https://github.com/${repository}/issues/${number}` });
    expect(ownIssues('https://github.com/acme/app/pull/7', [issue('acme/app', 12), issue('acme/lib', 5), issue('acme/app-two', 6)])).toEqual([12]);
    expect(ownIssues('https://github.com/acme/app/pull/7', null)).toEqual([]);
    expect(otherIssues('https://github.com/acme/app/pull/7', [issue('acme/app', 12), issue('acme/lib', 5), issue('acme/app-two', 6)])).toEqual(['acme/lib#5', 'acme/app-two#6']);
    expect(otherIssues('https://github.com/acme/app/pull/7', null)).toEqual([]);
  });
});

describe('checkRunOf', () => {
  const run = (startedAt: string, completedAt: string | undefined, status = 'COMPLETED') => ({ name: 'build', status, conclusion: completedAt ? 'SUCCESS' : '', startedAt, completedAt });

  it('times the check runs from the first start to the last finish', () => {
    expect(checkRunOf([run('2026-10-04T17:38:00Z', '2026-10-04T17:38:42Z'), run('2026-10-04T17:38:08Z', '2026-10-04T17:41:01Z')])).toEqual({
      ms: (3 * 60 + 1) * 1000,
      doneAt: Date.parse('2026-10-04T17:41:01Z'),
    });
  });

  it('has nothing while a check still runs, without times, or without checks', () => {
    expect(checkRunOf([run('2026-10-04T17:38:00Z', '2026-10-04T17:38:42Z'), run('2026-10-04T17:38:08Z', undefined, 'IN_PROGRESS')])).toBeNull();
    expect(checkRunOf([{ context: 'Vercel', state: 'SUCCESS' }])).toBeNull();
    expect(checkRunOf([])).toBeNull();
    expect(checkRunOf(null)).toBeNull();
  });
});
