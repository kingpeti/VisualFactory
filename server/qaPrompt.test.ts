import { describe, expect, it } from 'vitest';
import { linkedIssuesText, qaInstructions, type QaPromptInput } from './qaPrompt.ts';

const OLD = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

const input = (i: Partial<QaPromptInput> = {}): QaPromptInput => ({
  headSha: HEAD,
  checks: 'passing',
  checkNames: ['check (ubuntu-latest)', 'e2e'],
  failedChecks: [],
  pendingChecks: [],
  round: 1,
  fixReason: null,
  lastTestedSha: null,
  summary: null,
  fixInstructions: null,
  defaultBranch: 'main',
  ...i,
});

const TODAYS_STEP = "3. Install dependencies if needed (e.g. npm install when node_modules is missing), then run the project's test suite, linters, type checks and build (whichever exist).";

describe('manager-requested refinement QA', () => {
  it('reviews the new request without calling the old successful review a failure', () => {
    const prompt = qaInstructions(input({ round: 2, fixReason: 'manager', lastTestedSha: OLD, summary: 'Everything passed.', fixInstructions: 'Use three cells.' })).retest;
    expect(prompt).toContain('QA passed it before');
    expect(prompt).toContain('Use three cells.');
    expect(prompt).toContain(`git diff ${OLD}..HEAD`);
    expect(prompt).not.toContain("Last round's findings:");
  });
});

describe('qaInstructions: GitHub checks', () => {
  it('passing: names them and says not to re-run what they cover', () => {
    const qa = qaInstructions(input());
    expect(qa.checks).toBe('GitHub checks on commit bbbbbbb (still pending for you if your HEAD is another one): passing (check (ubuntu-latest), e2e)');
    expect(qa.testStep).toContain("don't re-run that locally");
    expect(qa.testStep).not.toContain('test suite');
  });

  it('failing: lists the failing checks and asks for them as findings', () => {
    const qa = qaInstructions(input({ checks: 'failing', failedChecks: ['e2e', 'lint'] }));
    expect(qa.checks).toBe('GitHub checks on commit bbbbbbb (still pending for you if your HEAD is another one): failing: e2e, lint');
    expect(qa.testStep).toContain('A failing check is a finding');
  });

  it('failing while others still run: says which are still running', () => {
    expect(qaInstructions(input({ checks: 'failing', failedChecks: ['e2e'], pendingChecks: ['check (macos-latest)'] })).checks).toBe(
      'GitHub checks on commit bbbbbbb (still pending for you if your HEAD is another one): failing: e2e; still running: check (macos-latest)',
    );
  });

  it('pending: lists what is still running and still trusts the checks', () => {
    const qa = qaInstructions(input({ checks: 'pending', pendingChecks: ['check (macos-latest)'] }));
    expect(qa.checks).toBe('GitHub checks on commit bbbbbbb (still pending for you if your HEAD is another one): pending: check (macos-latest)');
    expect(qa.testStep).not.toBe(TODAYS_STEP);
  });

  it('no checks: keeps the full local run', () => {
    const qa = qaInstructions(input({ checks: 'none', checkNames: [] }));
    expect(qa.checks).toBe('GitHub checks on commit bbbbbbb (still pending for you if your HEAD is another one): none');
    expect(qa.testStep).toBe(TODAYS_STEP);
  });
});

describe('qaInstructions: re-tests', () => {
  const failedRound = { round: 2, fixReason: 'qa' as const, summary: 'The toolbar overflows on phones.', fixInstructions: 'Let it wrap.' };

  it('says nothing extra on a first round', () => {
    expect(qaInstructions(input()).retest).toBe('');
  });

  it('round 2 with the last tested commit: last findings, then the diff since then, no full re-check', () => {
    const retest = qaInstructions(input({ ...failedRound, lastTestedSha: OLD })).retest;
    expect(retest).toContain('The toolbar overflows on phones.');
    expect(retest).toContain('Let it wrap.');
    expect(retest).toContain('Check those first');
    expect(retest).toContain(`git diff ${OLD}..HEAD`);
    expect(retest).toContain('quick smoke test of the main flow');
    expect(retest).not.toMatch(/re-check everything/i);
  });

  it('round 2 without the last tested commit: keeps the full re-check', () => {
    expect(qaInstructions(input({ ...failedRound, lastTestedSha: null })).retest).toBe(
      "\nThis is a re-test after fixes. Last round's findings:\nThe toolbar overflows on phones.\nLet it wrap.\nCheck those first, then re-check everything else.",
    );
  });

  it('a retried session whose head was already recorded: keeps the full re-check', () => {
    const retest = qaInstructions(input({ ...failedRound, lastTestedSha: HEAD })).retest;
    expect(retest).not.toContain('git diff');
    expect(retest).toContain('re-check everything else');
  });

  it('a checks fix: tests what changed since QA passed it', () => {
    const retest = qaInstructions(input({ round: 3, fixReason: 'checks', lastTestedSha: OLD })).retest;
    expect(retest).toContain('fix failing GitHub checks');
    expect(retest).toContain(`git diff ${OLD}..HEAD`);
    expect(retest).not.toMatch(/re-check everything/i);
  });

  it('a checks fix without the last tested commit: keeps the full re-check', () => {
    expect(qaInstructions(input({ round: 3, fixReason: 'checks' })).retest).toBe(
      '\nQA passed it before, but since then the developer changed the code to fix failing GitHub checks. Re-check everything.',
    );
  });

  it('a conflict fix: a lighter re-check of the merge, CI and the feature', () => {
    const retest = qaInstructions(input({ round: 3, fixReason: 'conflict', lastTestedSha: OLD, defaultBranch: 'develop' })).retest;
    expect(retest).toContain('updated with develop to resolve merge conflicts');
    expect(retest).toContain(`git show --remerge-diff on the merge commit(s) (git log --merges ${OLD}..HEAD ^origin/develop)`);
    expect(retest).toContain('check the GitHub checks line above for the new head');
    expect(retest).toContain("smoke-test this PR's feature plus whatever the conflicting files touch");
    expect(retest).not.toContain('Re-check everything');
    expect(qaInstructions(input({ round: 3, fixReason: 'conflict' })).retest).toContain('on the merge commit(s), check the');
  });

  it('never sends a session without a GitHub login to GitHub', () => {
    for (const fixReason of ['qa', 'checks', 'conflict', 'manager', null] as const) {
      for (const lastTestedSha of [OLD, null]) {
        for (const checks of ['passing', 'failing', 'pending', 'none'] as const) {
          const { checks: checksLine, testStep, retest } = qaInstructions(input({ round: 2, fixReason, lastTestedSha, checks }));
          expect([checksLine, testStep, retest].join('\n')).not.toMatch(/\bgh |confirm GitHub/);
        }
      }
    }
  });

  it("a conflict fix: the fix's own non-merge commits get a full review", () => {
    const retest = qaInstructions(input({ round: 3, fixReason: 'conflict', lastTestedSha: OLD })).retest;
    // The base's own commits came in through the merge and are already on the default branch.
    expect(retest).toContain(`Also review any other commits since then (git log --no-merges -p ${OLD}..HEAD ^origin/main): they are code changes and get a full review.`);
    expect(qaInstructions(input({ round: 3, fixReason: 'conflict' })).retest).not.toContain('--no-merges'); // no last pass to go from
  });
});

describe('linkedIssuesText', () => {
  it('quotes every issue, and names one the office could not read', () => {
    expect(linkedIssuesText([])).toBe('');
    expect(linkedIssuesText([
      { number: 7, issue: { title: 'Add a login page', body: ' With a form. ' } },
      { number: 8, issue: { title: 'Say why it failed', body: '' } },
      { number: 9, issue: null },
    ])).toBe(`
Linked issue #7: Add a login page
With a form.

Linked issue #8: Say why it failed
(no description)

Linked issue #9: the office has no text of it for you. Go by the PR description, and say so in your report.`);
  });
});
