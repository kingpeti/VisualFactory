// The parts of a QA session's instructions that depend on the PR: what GitHub's checks say (QA doesn't re-run what
// they already cover) and, on a re-test, how much to look at again (what changed, not the whole plan). Pure, so the
// wording is tested.

import type { PrDetails } from '#repos/github.ts';

export interface QaPromptInput extends Pick<PrDetails, 'headSha' | 'checks' | 'checkNames' | 'failedChecks' | 'pendingChecks'> {
  round: number;
  fixReason: 'qa' | 'checks' | 'conflict' | 'manager' | null;
  /** The commit the previous round tested (null on a first round or for records from before commits were tracked). */
  lastTestedSha: string | null;
  summary: string | null; // last round's findings
  fixInstructions: string | null;
  defaultBranch: string;
}

export interface QaInstructions {
  /** One line for the prompt: what the checks say right now. */
  checks: string;
  /** Step 3 of "How to test". */
  testStep: string;
  /** The re-test paragraph for the prompt, '' on a first round. */
  retest: string;
}

export function qaInstructions(i: QaPromptInput): QaInstructions {
  return { checks: checksLine(i), testStep: testStep(i.checks !== 'none'), retest: retest(i) };
}

function checksLine(input: QaPromptInput): string {
  const names = (list: string[]) => list.join(', ') || 'unnamed';
  const state =
    input.checks === 'passing'
      ? `passing (${names(input.checkNames)})`
      : input.checks === 'failing'
        ? `failing: ${names(input.failedChecks)}${input.pendingChecks.length ? `; still running: ${input.pendingChecks.join(', ')}` : ''}`
        : input.checks === 'pending'
          ? `pending: ${names(input.pendingChecks)}`
          : 'none';
  // The branch can move between the office's look at GitHub and the checkout.
  return `GitHub checks on commit ${input.headSha.slice(0, 7)} (still pending for you if your HEAD is another one): ${state}`;
}

function testStep(hasChecks: boolean): string {
  return hasChecks
    ? "3. GitHub's checks run on this PR, and it merges only once they're green. Read .github/workflows to see what they cover and don't re-run that locally. Run only what you need to exercise the change (for example a build to start the app), anything the checks don't cover, or a failing check to reproduce it. A failing check is a finding: name it."
    : "3. Install dependencies if needed (e.g. npm install when node_modules is missing), then run the project's test suite, linters, type checks and build (whichever exist).";
}

function retest(input: QaPromptInput): string {
  // A retried session (it crashed or the office restarted) already recorded this head: there's no diff to go by.
  const since = input.lastTestedSha && input.lastTestedSha !== input.headSha ? input.lastTestedSha : null;
  const diff = since
    ? `(git diff ${since}..HEAD), plus a quick smoke test of the main flow. Don't repeat the full test plan for parts the change didn't touch.`
    : null;
  // A conflict fix only merged the base: the resolution, CI and the places where the two meet are what can break.
  if (input.fixReason === 'manager') {
    return `\nQA passed it before. The manager requested additional changes:\n${input.fixInstructions ?? ''}\nVerify the request and ${diff ? `test what changed since the last review ${diff}` : 're-check the feature and run a smoke test.'} The previous successful review is not a failure report.`;
  }
  if (input.fixReason === 'conflict') {
    // ^origin/<default> leaves out the base's own commits (and merges) that the merge brought in.
    const range = `${since}..HEAD ^origin/${input.defaultBranch}`;
    const merges = since ? ` (git log --merges ${range})` : '';
    // The same fix may push its own commits too (e.g. adapting to the base's new API): those are code QA never saw.
    const others = since ? ` Also review any other commits since then (git log --no-merges -p ${range}): they are code changes and get a full review.` : '';
    return `\nQA passed it before, but since then the branch was updated with ${input.defaultBranch} to resolve merge conflicts. Review the resolution with git show --remerge-diff on the merge commit(s)${merges}, check the GitHub checks line above for the new head, and smoke-test this PR's feature plus whatever the conflicting files touch.${others} Don't repeat the full test plan.`;
  }
  if (input.fixReason === 'checks') {
    return `\nQA passed it before, but since then the developer changed the code to fix failing GitHub checks. ${diff ? `Test what changed since QA passed it ${diff}` : 'Re-check everything.'}`;
  }
  if (input.round > 1 && input.summary) {
    return `\nThis is a re-test after fixes. Last round's findings:\n${input.summary}\n${input.fixInstructions ?? ''}\nCheck those first, then ${diff ? `test what changed since the last round ${diff}` : 're-check everything else.'}`;
  }
  return '';
}

/** The issues a PR closes, for QA's task: they can't look them up, so they hear of one the office couldn't read, and how many are other repositories' (`elsewhere`). */
export function linkedIssuesText(issues: { number: number; issue: { title: string; body: string } | null }[], elsewhere = 0): string {
  const unread = 'for you. Go by the PR description, and say so in your report.';
  return [
    ...issues.map(({ number, issue }) => (issue ? `\nLinked issue #${number}: ${issue.title}\n${issue.body.trim() || '(no description)'}` : `\nLinked issue #${number}: the office has no text of it ${unread}`)),
    ...(elsewhere ? [`\nIt also closes issues of other repositories (${elsewhere}): the office has no text of them ${unread}`] : []),
  ].join('\n');
}
