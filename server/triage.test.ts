import { describe, expect, it } from 'vitest';
import { checkQaRetry, checkTriageTarget, MAX_TRIAGES, triageStep } from './triage.ts';

describe('triageStep', () => {
  it('sends the first and second needs-human to the CEO, the third to the manager', () => {
    expect(triageStep({ kind: 'stuck', triages: 0 })).toEqual({ do: 'triage' });
    expect(triageStep({ kind: 'stuck', triages: 1 })).toEqual({ do: 'triage' });
    expect(triageStep({ kind: 'stuck', triages: MAX_TRIAGES })).toEqual({ do: 'escalate', note: 'The CEO already looked at it 2 times.' });
  });

  it('hands an escalation to the manager with the CEO’s reason', () => {
    expect(triageStep({ kind: 'escalate', reason: ' Needs a product call on the API shape. ' })).toEqual({ do: 'escalate', note: 'Needs a product call on the API shape.' });
    expect(triageStep({ kind: 'escalate', reason: '  ' })).toEqual({ do: 'escalate', note: null });
  });

  it('escalates a triage that ended without action, and leaves one that acted alone', () => {
    expect(triageStep({ kind: 'ended', acted: false })).toEqual({ do: 'escalate', note: 'The CEO looked at it but took no action.' });
    expect(triageStep({ kind: 'ended', acted: true })).toEqual({ do: 'nothing' });
  });
});

describe('checkTriageTarget', () => {
  const ok = { jobFloor: 2, floor: 2, pr: 12, pull: { state: 'OPEN' }, status: 'needs-human' as const };

  it('lets a triage job act on a stuck PR on its own floor', () => {
    expect(() => checkTriageTarget(ok)).not.toThrow();
  });

  it('refuses outside a triage job', () => {
    expect(() => checkTriageTarget({ ...ok, jobFloor: null })).toThrow(expect.objectContaining({ status: 409 }));
  });

  it('refuses another floor’s PR and unknown PRs with 404', () => {
    expect(() => checkTriageTarget({ ...ok, floor: 3 })).toThrow(expect.objectContaining({ status: 404, message: "This triage is for floor 2: PR #12 on floor 3 isn't yours to change." }));
    expect(() => checkTriageTarget({ ...ok, pull: undefined })).toThrow(expect.objectContaining({ status: 404 }));
  });

  it('refuses closed and merged PRs with 409', () => {
    expect(() => checkTriageTarget({ ...ok, pull: { state: 'CLOSED' } })).toThrow(expect.objectContaining({ status: 409, message: 'PR #12 is closed, so there is nothing to decide.' }));
    expect(() => checkTriageTarget({ ...ok, pull: { state: 'MERGED' } })).toThrow(expect.objectContaining({ status: 409 }));
  });

  it('refuses a PR that is not waiting on a decision', () => {
    expect(() => checkTriageTarget({ ...ok, status: 'testing' })).toThrow(expect.objectContaining({ status: 409, message: "PR #12 isn't stuck: it is testing." }));
    expect(() => checkTriageTarget({ ...ok, status: undefined })).toThrow(expect.objectContaining({ status: 409 }));
  });
});

describe('checkQaRetry', () => {
  const requested = { prNumber: 12, fixReason: 'manager', requestedSha: 'abc1234' };

  it("refuses to send the commit the manager asked to change back to QA, or one it can't tell apart", () => {
    const message = 'PR #12 waits for changes the manager requested; only the manager can send it to QA unchanged.';
    expect(() => checkQaRetry(requested, 'abc1234')).toThrow(expect.objectContaining({ status: 409, message }));
    expect(() => checkQaRetry({ ...requested, requestedSha: null }, 'def5678')).toThrow(expect.objectContaining({ status: 409 }));
  });

  it("asks to try again when GitHub couldn't say which commit the PR is on", () => {
    expect(() => checkQaRetry(requested, null)).toThrow(expect.objectContaining({ status: 502, message: expect.stringContaining('try again') }));
  });

  it('lets QA test new commits, and PRs without a manager request', () => {
    expect(() => checkQaRetry(requested, 'def5678')).not.toThrow();
    expect(() => checkQaRetry({ ...requested, fixReason: 'qa' }, 'abc1234')).not.toThrow();
  });
});
