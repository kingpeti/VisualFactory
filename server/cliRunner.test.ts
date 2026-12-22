import { describe, expect, it } from 'vitest';
import { handleHook, idleGuard, lostConversation, resumableSession } from './cliRunner.ts';
import { sessionRules } from './officeRules.ts';

describe('resumableSession', () => {
  const onDisk = (files: string[]) => (file: string) => files.includes(file);
  const hook = { hook_event_name: 'PreToolUse', session_id: 'abc', transcript_path: 'abc.jsonl' };

  it("keeps the session once Claude Code's conversation file exists", () => {
    expect(resumableSession(hook, onDisk(['abc.jsonl']))).toBe('abc');
  });

  it("doesn't keep it while the file isn't written yet (SessionStart, UserPromptSubmit)", () => {
    expect(resumableSession({ ...hook, hook_event_name: 'UserPromptSubmit' }, onDisk([]))).toBeNull();
  });

  it("doesn't keep it from a call with no transcript path (the status line) or no session", () => {
    expect(resumableSession({ hook_event_name: 'StatusLine', session_id: 'abc' }, () => true)).toBeNull();
    expect(resumableSession({ hook_event_name: 'Stop', transcript_path: 'abc.jsonl' }, () => true)).toBeNull();
  });
});

describe('lostConversation', () => {
  it("spots Claude Code's message for a resume with nothing to resume", () => {
    expect(lostConversation('\n No conversation found with session ID: 6cc74c7e-0c81-4bff-a140-cc8307c1d11b\n')).toBe(true);
  });

  it('ignores other screens', () => {
    expect(lostConversation('Claude Code v2.1.280\n❯ ')).toBe(false);
  });
});

describe('a hook without a session', () => {
  it('refuses a tool call and lets any other event go on', () => {
    expect(handleHook('no-such-token', { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    for (const body of [{ hook_event_name: 'Stop' }, {}, null, []]) expect(handleHook('no-such-token', body)).toEqual({});
  });
});

describe('idleGuard', () => {
  const rules = sessionRules({ role: 'agent', task: 'issue', defaultBranch: 'main', workDir: process.cwd(), temp: null, readOnlyDirs: [] });
  const push = (branch: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `git push origin ${branch}` } });
  const decision = (permissionDecision: string) => ({ hookSpecificOutput: { permissionDecision } });

  it("checks a waiting CLI's calls by its last session's rules", () => {
    expect(idleGuard(true, rules, push('main'))).toMatchObject({ answer: decision('deny'), refusal: expect.stringContaining("agents don't push to main") });
    expect(idleGuard(true, rules, push('topic'))).toMatchObject({ answer: decision('allow'), refusal: null });
  });

  it('refuses every call while it has no rules', () => {
    expect(idleGuard(true, undefined, push('topic'))).toMatchObject({ answer: decision('deny'), refusal: expect.stringMatching(/^Office rule: /) });
  });

  it("approves as before where the answer doesn't decide (Codex, a Box)", () => {
    expect(idleGuard(false, undefined, push('main'))).toMatchObject({ answer: decision('allow'), refusal: null });
  });
});
