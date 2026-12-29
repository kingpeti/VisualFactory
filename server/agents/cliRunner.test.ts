import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { handleHook, idleGuard, lostConversation, promptFile, resumableSession } from './cliRunner.ts';
import { sessionRules } from '#rules/officeRules.ts';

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

describe('promptFile', () => {
  const token = '5a1c0b52-1f7e-4f0a-9f5e-0d2f8f6c1b11';

  it("puts an agent's long prompt with the session's other files", () => {
    expect(promptFile('agent', 'C:\\desk', `C:\\home\\sessions\\${token}`, path.win32)).toBe(`C:\\home\\sessions\\${token}\\task.md`);
    expect(promptFile('agent', '/desk', `/home/sessions/${token}`, path.posix)).toBe(`/home/sessions/${token}/task.md`);
  });

  it("puts the CEO's in their own folder, without the session's token in its name", () => {
    for (const [cwd, pathApi] of [['C:\\home\\ceo', path.win32], ['/home/ceo', path.posix]] as const) {
      const file = promptFile('ceo', cwd, pathApi.join(cwd, '..', 'sessions', token), pathApi);
      expect(pathApi.dirname(file)).toBe(cwd);
      expect(pathApi.basename(file)).toMatch(/^task-[0-9a-f-]{36}\.md$/);
      expect(file).not.toContain(token);
    }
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
    expect(idleGuard('claude', rules, push('main'))).toMatchObject({ answer: decision('deny'), refusal: expect.stringContaining("agents don't push to main") });
    expect(idleGuard('claude', rules, push('topic'))).toMatchObject({ answer: decision('allow'), refusal: null });
  });

  it('refuses every call while it has no rules', () => {
    expect(idleGuard('claude', undefined, push('topic'))).toMatchObject({ answer: decision('deny'), refusal: expect.stringMatching(/^Office rule: /) });
  });

  it("approves as before where the answer doesn't decide (OpenCode, a Box)", () => {
    expect(idleGuard(null, undefined, push('main'))).toMatchObject({ answer: decision('allow'), refusal: null });
  });
});
