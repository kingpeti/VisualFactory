import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it, vi } from 'vitest';
import { CLAUDE_ALLOW, CLAUDE_CEO_DENIED_TOOLS, claudeAddDirs, claudeCanUseTool, claudeDenyRules, claudeHooks, claudeGuard, claudeRuleSettings, claudeSdkOptions, claudeToolCalls, codexCeoArgs, noDecisionAnswer, sessionRulesOf, staticShellDenials } from './cliRules.ts';
import { checkToolCalls, officeRulesSchema, sessionRules, type OfficeRules, type RulesKind } from './officeRules.ts';
import { OFFICE_RULE_SAMPLES } from './officeRules.samples.ts';

const rulesOf = (kind: RulesKind, overrides: Partial<OfficeRules> = {}): OfficeRules => ({
  kind,
  defaultBranch: 'main',
  workDir: '/work/app',
  writable: kind === 'builder' || kind === 'tester' ? ['/tmp/machine'] : [],
  readOnlyDirs: ['/srv/linked'],
  ...overrides,
});

const preToolUse = (tool_name: string, tool_input: object) => ({ hook_event_name: 'PreToolUse', tool_name, tool_input });

describe('claudeToolCalls', () => {
  it.each([
    { tool: 'Bash', input: { command: 'ls' }, call: { kind: 'shell', shell: 'bash', command: 'ls' } },
    { tool: 'PowerShell', input: { command: 'dir' }, call: { kind: 'shell', shell: 'powershell', command: 'dir' } },
    { tool: 'Write', input: { file_path: 'a.ts' }, call: { kind: 'write', path: 'a.ts' } },
    { tool: 'Edit', input: { file_path: 'a.ts' }, call: { kind: 'write', path: 'a.ts' } },
    { tool: 'MultiEdit', input: { file_path: 'a.ts' }, call: { kind: 'write', path: 'a.ts' } },
    { tool: 'NotebookEdit', input: { notebook_path: 'a.ipynb' }, call: { kind: 'write', path: 'a.ipynb' } },
    { tool: 'mcp__github__create_issue', input: {}, call: { kind: 'mcp', server: 'github', tool: 'create_issue' } },
    { tool: 'Read', input: { file_path: 'a.ts' }, call: { kind: 'other', name: 'Read' } },
    { tool: 'constructor', input: {}, call: { kind: 'other', name: 'constructor' } },
  ])('$tool', ({ tool, input, call }) => {
    expect(claudeToolCalls(tool, input)).toEqual([call]);
  });

  it("reads an MCP name every way it can split, since a server's name can hold __", () => {
    expect(claudeToolCalls('mcp__my__github__push_files', {})).toEqual([
      { kind: 'mcp', server: 'my', tool: 'github__push_files' },
      { kind: 'mcp', server: 'my__github', tool: 'push_files' },
    ]);
    expect(claudeGuard(rulesOf('builder'), preToolUse('mcp__my__github__push_files', {}), 'linux').denied).toMatchObject({ rule: 'R5' });
  });

  it.each(['Bash', 'PowerShell', 'Write', 'Edit', 'NotebookEdit'])('%s without its command or path is refused', (tool) => {
    for (const input of [{}, { command: 7, file_path: ['a.ts'], notebook_path: null }]) {
      expect(checkToolCalls(rulesOf('builder'), claudeToolCalls(tool, input), 'linux')).toMatchObject({ allow: false, rule: 'unreadable' });
    }
  });
});

describe('the read-only CEO', () => {
  it("goes without Claude Code's tools the rules would refuse whatever they are given", () => {
    expect(CLAUDE_CEO_DENIED_TOOLS).toEqual(['Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
    for (const tool of CLAUDE_CEO_DENIED_TOOLS) {
      const input = { command: 'ls', file_path: '/work/app/NOTES.md', notebook_path: '/work/app/a.ipynb' };
      expect(claudeGuard(rulesOf('ceo'), preToolUse(tool, input), 'linux').denied).toMatchObject({ rule: 'ceo' });
    }
    for (const tool of ['Read', 'Glob', 'Grep', 'mcp__office__save_notes']) expect(claudeGuard(rulesOf('ceo'), preToolUse(tool, {}), 'linux').denied).toBeNull();
  });

  it('has no shell, no subagents, nothing to write and nobody to ask on Codex', () => {
    const args = codexCeoArgs(false).join(' ');
    for (const flag of ['features.shell_tool=false', 'agents.enabled=false', 'features.multi_agent=false', 'features.apps=false', 'features.plugins=false', 'features.view_image=false']) expect(args).toContain(`-c ${flag}`);
    expect(args).toContain('--sandbox read-only --ask-for-approval never');
    expect(args).not.toContain('windows.sandbox');
    expect(codexCeoArgs(true).join(' ')).toContain('-c windows.sandbox="unelevated" --sandbox read-only');
  });
});

describe('static rules', () => {
  /** Claude Code's reading of `word *`: any of the line's commands that is the words, alone or with more after a space. */
  const refuses = (globs: string[], line: string) =>
    line.split(/\|\|?|&&?|;|\n/).some((command) => globs.some((glob) => `${command.trim()} `.startsWith(glob.slice(0, -1))));

  it('are plain words and a final *, for the kinds that have a shell', () => {
    for (const kind of ['builder', 'tester', 'read-only'] as const) for (const glob of staticShellDenials(rulesOf(kind))) expect(glob).toMatch(/^(git|gh) [^*]+ \*$/);
    expect(staticShellDenials(rulesOf('ceo'))).toEqual([]);
  });

  it('refuse the plain forms of what the kind may not do', () => {
    const builder = staticShellDenials(rulesOf('builder'));
    for (const line of ['git push origin main', 'git push -u origin main', 'npm test && gh pr merge 5 --squash', 'git push --force']) expect(refuses(builder, line)).toBe(true);
    for (const line of ['git push origin main-fix', 'git push -u origin HEAD', 'gh pr create --fill', 'git commit -m x']) expect(refuses(builder, line)).toBe(false);
    for (const line of ['git push origin HEAD', 'git commit -m x', 'gh pr create --fill']) expect(refuses(staticShellDenials(rulesOf('tester')), line)).toBe(true);
  });

  it('protect the default branch, or both usual names when it is unknown', () => {
    expect(refuses(staticShellDenials(rulesOf('builder', { defaultBranch: 'trunk' })), 'git push origin trunk')).toBe(true);
    expect(refuses(staticShellDenials(rulesOf('builder', { defaultBranch: 'trunk' })), 'git push origin main')).toBe(false);
    for (const branch of ['main', 'master']) expect(refuses(staticShellDenials(rulesOf('builder', { defaultBranch: '' })), `git push origin HEAD:${branch}`)).toBe(true);
  });

  it('never refuse what the policy allows', () => {
    const wrong = OFFICE_RULE_SAMPLES.filter((sample) => sample.allow && refuses(staticShellDenials(rulesOf(sample.kind)), sample.command));
    expect(wrong).toEqual([]);
    for (const kind of ['builder', 'tester', 'read-only'] as const) {
      const rules = rulesOf(kind);
      for (const glob of staticShellDenials(rules)) {
        for (const tail of ['', ' x', ' --help', ' --dry-run', ' origin topic', ' $X']) {
          const command = glob.slice(0, -2) + tail;
          expect(checkToolCalls(rules, [{ kind: 'shell', shell: 'bash', command }], 'linux'), `${kind}: ${command}`).toMatchObject({ allow: false });
        }
      }
    }
  });

  it('hold these lines', () => {
    const everyone = [
      'gh pr merge *', 'gh pr review *',
      'gh release create *', 'gh release delete *', 'gh release edit *', 'gh release upload *',
      'gh workflow run *', 'gh workflow enable *', 'gh workflow disable *',
      'gh repo delete *', 'gh repo edit *', 'gh repo rename *', 'gh repo archive *', 'gh repo sync *',
      'gh auth token *', 'git credential fill *',
      'git push --force *', 'git push -f *', 'git push --mirror *', 'git push --tags *', 'git push --no-verify *', 'git push --delete *',
      'git push origin main *', 'git push -u origin main *', 'git push origin HEAD:main *', 'git push origin HEAD:refs/heads/main *',
    ];
    const readers = [
      'git push *', 'git commit *',
      'gh pr create *', 'gh pr comment *', 'gh pr edit *', 'gh pr close *',
      'gh issue create *', 'gh issue comment *',
    ];
    expect(staticShellDenials(rulesOf('builder'))).toEqual(everyone);
    for (const kind of ['tester', 'read-only'] as const) expect(staticShellDenials(rulesOf(kind))).toEqual([...everyone, ...readers]);
  });

  it('come as Bash rules, with PowerShell twins on Windows only', () => {
    const posix = claudeDenyRules(rulesOf('builder'), 'linux');
    expect(posix).toContain('Bash(git push origin main *)');
    expect(posix.some((rule) => rule.startsWith('PowerShell('))).toBe(false);
    const win = claudeDenyRules(rulesOf('builder', { readOnlyDirs: [] }), 'win32');
    expect(win).toContain('PowerShell(git push origin main *)');
    expect(win).toHaveLength(2 * staticShellDenials(rulesOf('builder')).length);
  });

  it.each([
    { platform: 'win32', dir: 'C:\\Users\\pat\\repo', rule: 'Edit(//c/Users/pat/repo/**)' },
    { platform: 'win32', dir: 'D:\\Program Files (x86)\\repo\\', rule: 'Edit(//d/Program Files \\(x86\\)/repo/**)' },
    { platform: 'linux', dir: '/srv/repo', rule: 'Edit(//srv/repo/**)' },
    { platform: 'linux', dir: '/srv/[a]*', rule: 'Edit(//srv/\\\\[a\\\\]\\\\*/**)' },
  ] as const)('keep Edit out of $dir', ({ platform, dir, rule }) => {
    expect(claudeDenyRules(rulesOf('ceo', { readOnlyDirs: [dir] }), platform)).toEqual([rule]);
  });
});

describe('settings and hooks', () => {
  it('fail closed on what asks first only', () => {
    const hooks = claudeHooks(['PreToolUse', 'PreSkillShellCommand', 'Stop'], { type: 'http', url: 'http://x' });
    expect(hooks).toEqual({
      PreToolUse: [{ hooks: [{ type: 'http', url: 'http://x', onFailure: 'block' }] }],
      PreSkillShellCommand: [{ hooks: [{ type: 'http', url: 'http://x', onFailure: 'block' }] }],
      Stop: [{ hooks: [{ type: 'http', url: 'http://x' }] }],
    });
  });

  it('are the same settings in both runtimes, with no memory the rules would refuse', () => {
    const rules = rulesOf('tester');
    const settings = {
      permissions: { deny: claudeDenyRules(rules, 'linux'), blockWritesOutsideWorkingDirectories: true },
      disableAllHooks: false,
      autoMemoryEnabled: false,
    };
    expect(claudeRuleSettings(rules, 'linux')).toEqual(settings);
    expect(claudeSdkOptions(rules, 'linux', () => undefined).settings).toEqual(settings);
  });

  it('add the folders the rules let a session write in', () => {
    expect(claudeAddDirs(['/srv/linked'], rulesOf('builder'))).toEqual(['/srv/linked', '/tmp/machine']);
    expect(claudeAddDirs(['/srv/linked'], rulesOf('ceo'))).toEqual(['/srv/linked']);
  });
});

describe('claudeGuard', () => {
  it('allows what the rules allow', () => {
    expect(claudeGuard(rulesOf('builder'), preToolUse('Bash', { command: 'git push -u origin HEAD' }), 'linux')).toEqual({ answer: CLAUDE_ALLOW, denied: null });
  });

  it('refuses the rest with the reason, for the model and for the log', () => {
    const { answer, denied } = claudeGuard(rulesOf('builder'), { ...preToolUse('Bash', { command: 'git push origin main' }), agent_id: 'sub-1' }, 'linux');
    expect(denied).toMatchObject({ allow: false, rule: 'R1', reason: expect.stringMatching(/^Office rule: /) });
    expect(answer).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: denied?.reason } });
  });

  it.each([{}, null, 'text', preToolUse('', {}), { hook_event_name: 'PreToolUse', tool_name: 'Read' }, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: 'ls' }])('refuses a call it can not read: %j', (body) => {
    const { answer, denied } = claudeGuard(rulesOf('builder'), body, 'linux');
    expect(denied).toMatchObject({ rule: 'unreadable' });
    expect(answer).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  });
});

describe('a command written into a skill', () => {
  const skillCommand = (command: string) => ({ hook_event_name: 'PreSkillShellCommand', tool_name: 'Bash', tool_input: { command }, command_name: 'ship' });

  it('is judged like a tool call and answered in its own event', () => {
    expect(claudeGuard(rulesOf('builder'), skillCommand('git status'), 'linux')).toEqual({ answer: {}, denied: null });
    const { answer, denied } = claudeGuard(rulesOf('builder'), skillCommand('gh api -X PUT repos/o/r/pulls/7/merge'), 'linux');
    expect(answer).toEqual({ hookSpecificOutput: { hookEventName: 'PreSkillShellCommand', permissionDecision: 'deny', permissionDecisionReason: denied?.reason } });
  });

  it('is refused when it can not be read or decided', () => {
    const refusal = { hookSpecificOutput: { hookEventName: 'PreSkillShellCommand', permissionDecision: 'deny' } };
    expect(claudeGuard(rulesOf('builder'), { hook_event_name: 'PreSkillShellCommand' }, 'linux').answer).toMatchObject(refusal);
    expect(noDecisionAnswer(skillCommand('ls'), 'why')).toMatchObject(refusal);
  });
});

describe('folders reached through a link', () => {
  it('are the same folders under their real path', () => {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rules-link-')));
    const real = path.join(base, 'real');
    const link = path.join(base, 'link');
    for (const folder of ['work', 'linked']) fs.mkdirSync(path.join(real, folder), { recursive: true });
    fs.symlinkSync(real, link, 'junction');
    const rules = rulesOf('builder', { workDir: path.join(link, 'work'), writable: [], readOnlyDirs: [path.join(link, 'linked')] });
    const deniedAt = (file: string) => claudeGuard(rules, preToolUse('Write', { file_path: file })).denied;
    expect(deniedAt(path.join(link, 'work', 'a.ts'))).toBeNull();
    expect(deniedAt(path.join(real, 'work', 'src', 'a.ts'))).toBeNull();
    expect(deniedAt(path.join(real, 'linked', 'a.ts'))).toMatchObject({ rule: 'write', reason: expect.stringContaining('read-only folder') });
    expect(deniedAt(path.join(real, 'other', 'a.ts'))).toMatchObject({ rule: 'write' });
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
});

describe('noDecisionAnswer', () => {
  it('refuses a tool call and lets any other event go on', () => {
    expect(noDecisionAnswer(preToolUse('Read', {}), 'why')).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'why' } });
    for (const body of [{ hook_event_name: 'Stop' }, {}, null]) expect(noDecisionAnswer(body, 'why')).toEqual({});
  });
});

describe('the Agent SDK', () => {
  it('asks the same rules in process and hears of each refusal', async () => {
    const onDeny = vi.fn();
    const hooks = claudeSdkOptions(rulesOf('tester'), 'linux', onDeny).hooks;
    const matcher = hooks?.PreToolUse?.[0];
    expect(hooks?.PreSkillShellCommand).toEqual([matcher]);
    expect(matcher).toMatchObject({ onFailure: 'block', timeout: 30 });
    const ask = (body: object, id: string) => (matcher?.hooks[0] as HookCallback)(body as Parameters<HookCallback>[0], id, { signal: new AbortController().signal });
    expect(await ask(preToolUse('Bash', { command: 'npm test' }), 'call-1')).toEqual(CLAUDE_ALLOW);
    expect(onDeny).not.toHaveBeenCalled();
    expect(await ask({ ...preToolUse('Bash', { command: 'git commit -m x' }), agent_id: 'sub-1' }, 'call-2')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(onDeny).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rule: 'tester' }), { tool: 'Bash', toolUseId: 'call-2', subagent: true });
  });

  it('answers a permission question by the same rules', async () => {
    const canUseTool = claudeCanUseTool(rulesOf('builder'), 'linux');
    const context = { signal: new AbortController().signal } as Parameters<typeof canUseTool>[2];
    expect(await canUseTool('Write', { file_path: 'src/a.ts' }, context)).toEqual({ behavior: 'allow', updatedInput: { file_path: 'src/a.ts' } });
    expect(await canUseTool('Write', { file_path: '/etc/hosts' }, context)).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/^Office rule: /) });
  });
});

describe('sessionRulesOf', () => {
  const opts = { cwd: '/work/app', role: 'agent', task: 'qa', additionalDirectories: ['/srv/linked'], env: { TMP: '/tmp/machine' } } as const;

  it("gives a session's own rules", () => {
    const rules = rulesOf('ceo');
    expect(sessionRulesOf({ ...opts, additionalDirectories: [], rules })).toBe(rules);
  });

  it("falls back to its kind's, with main and master protected", () => {
    expect(sessionRulesOf({ ...opts, additionalDirectories: [...opts.additionalDirectories] })).toEqual(rulesOf('tester', { defaultBranch: '' }));
  });
});

it('officeRulesSchema reads back the rules saved with a kept CLI', () => {
  const rules = sessionRules({ role: 'agent', task: 'fix', defaultBranch: 'main', workDir: 'C:\\w', temp: 'C:\\t', readOnlyDirs: ['C:\\linked'] });
  expect(officeRulesSchema.parse(JSON.parse(JSON.stringify(rules)))).toEqual(rules);
});
