import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { CLAUDE_ALLOW, CLAUDE_CEO_DENIED_TOOLS, claudeAddDirs, claudeCanUseTool, claudeDenyRules, claudeHooks, claudeRuleSettings, claudeSdkOptions, claudeToolCalls, codexAgentArgs, codexCeoArgs, codexRulesLine, opencodeCeoPermissions, codexToolCalls, noDecisionAnswer, OPENCODE_HELPER, opencodePermissions, openCodeRulesLine, openCodeToolCalls, sessionRulesOf, staticShellDenials, toolGuard } from './cliRules.ts';
import { NO_OFFICE, setOfficeAddress } from '#rules/officeAddress.ts';
import { checkToolCalls, officeRulesSchema, sessionRules, type OfficeRules, type RulesKind, type ToolCall } from '#rules/officeRules.ts';
import { OFFICE_RULE_SAMPLES, SAMPLE_OFFICE } from '#rules/officeRules.samples.ts';

const rulesOf = (kind: RulesKind, overrides: Partial<OfficeRules> = {}): OfficeRules => ({
  kind,
  defaultBranch: 'main',
  workDir: '/work/app',
  writable: kind === 'builder' || kind === 'tester' ? ['/tmp/machine'] : [],
  readOnlyDirs: ['/srv/linked'],
  ...overrides,
});

const preToolUse = (tool_name: string, tool_input: object) => ({ hook_event_name: 'PreToolUse', tool_name, tool_input });

beforeEach(() => setOfficeAddress(() => SAMPLE_OFFICE));
afterEach(() => setOfficeAddress(() => NO_OFFICE));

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
    expect(toolGuard('claude', rulesOf('builder'), preToolUse('mcp__my__github__push_files', {}), 'linux').denied).toMatchObject({ rule: 'R5' });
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
      expect(toolGuard('claude', rulesOf('ceo'), preToolUse(tool, input), 'linux').denied).toMatchObject({ rule: 'ceo' });
    }
    for (const tool of ['Read', 'Glob', 'Grep', 'mcp__office__save_notes']) expect(toolGuard('claude', rulesOf('ceo'), preToolUse(tool, {}), 'linux').denied).toBeNull();
  });

  it('has no shell, no subagents, nothing to write and nobody to ask on Codex', () => {
    const args = codexCeoArgs(false).join(' ');
    for (const flag of ['features.shell_tool=false', 'agents.enabled=false', 'features.multi_agent=false', 'features.apps=false', 'features.plugins=false', 'features.view_image=false']) expect(args).toContain(`-c ${flag}`);
    expect(args).toContain('--sandbox read-only --ask-for-approval never');
    expect(args).not.toContain('windows.sandbox');
    expect(codexCeoArgs(true).join(' ')).toContain('-c windows.sandbox="unelevated" --sandbox read-only');
  });

  it('has the office tools on OpenCode, and nothing else', () => {
    // The last rule that fits decides, and a * in an action would take in the tools of the manager's own servers.
    expect(opencodeCeoPermissions(['company_status', 'save_notes'])).toEqual([
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'cubefarm_company_status', resource: '*', effect: 'allow' },
      { action: 'cubefarm_save_notes', resource: '*', effect: 'allow' },
    ]);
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
      'gh project close *', 'gh project copy *', 'gh project create *', 'gh project delete *', 'gh project edit *', 'gh project field-create *', 'gh project field-delete *',
      'gh project item-add *', 'gh project item-archive *', 'gh project item-create *', 'gh project item-delete *', 'gh project item-edit *', 'gh project link *',
      'gh project mark-template *', 'gh project unlink *',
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
    expect(toolGuard('claude', rulesOf('builder'), preToolUse('Bash', { command: 'git push -u origin HEAD' }), 'linux')).toEqual({ answer: CLAUDE_ALLOW, denied: null });
  });

  it('refuses the rest with the reason, for the model and for the log', () => {
    const { answer, denied } = toolGuard('claude', rulesOf('builder'), { ...preToolUse('Bash', { command: 'git push origin main' }), agent_id: 'sub-1' }, 'linux');
    expect(denied).toMatchObject({ allow: false, rule: 'R1', reason: expect.stringMatching(/^Office rule: /) });
    expect(answer).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: denied?.reason } });
  });

  it.each([{}, null, 'text', preToolUse('', {}), { hook_event_name: 'PreToolUse', tool_name: 'Read' }, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: 'ls' }])('refuses a call it can not read: %j', (body) => {
    const { answer, denied } = toolGuard('claude', rulesOf('builder'), body, 'linux');
    expect(denied).toMatchObject({ rule: 'unreadable' });
    expect(answer).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  });
});

describe('a command written into a skill', () => {
  const skillCommand = (command: string) => ({ hook_event_name: 'PreSkillShellCommand', tool_name: 'Bash', tool_input: { command }, command_name: 'ship' });

  it('is judged like a tool call and answered in its own event', () => {
    expect(toolGuard('claude', rulesOf('builder'), skillCommand('git status'), 'linux')).toEqual({ answer: {}, denied: null });
    const { answer, denied } = toolGuard('claude', rulesOf('builder'), skillCommand('gh api -X PUT repos/o/r/pulls/7/merge'), 'linux');
    expect(answer).toEqual({ hookSpecificOutput: { hookEventName: 'PreSkillShellCommand', permissionDecision: 'deny', permissionDecisionReason: denied?.reason } });
  });

  it('is refused when it can not be read or decided', () => {
    const refusal = { hookSpecificOutput: { hookEventName: 'PreSkillShellCommand', permissionDecision: 'deny' } };
    expect(toolGuard('claude', rulesOf('builder'), { hook_event_name: 'PreSkillShellCommand' }, 'linux').answer).toMatchObject(refusal);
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
    const deniedAt = (file: string) => toolGuard('claude', rules, preToolUse('Write', { file_path: file })).denied;
    expect(deniedAt(path.join(link, 'work', 'a.ts'))).toBeNull();
    expect(deniedAt(path.join(real, 'work', 'src', 'a.ts'))).toBeNull();
    expect(deniedAt(path.join(real, 'linked', 'a.ts'))).toMatchObject({ rule: 'write', reason: expect.stringContaining('read-only folder') });
    expect(deniedAt(path.join(real, 'other', 'a.ts'))).toMatchObject({ rule: 'write' });
    const temp = path.join(link, 'temp'); // swept away meanwhile
    expect(toolGuard('claude', { ...rules, writable: [temp] }, preToolUse('Write', { file_path: path.join(temp, 'a.ts') })).denied).toBeNull();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
});

it("a folder's short name on Windows is the same folder", () => {
  const base = path.join(process.cwd(), 'nowhere');
  const real = vi.spyOn(fs.realpathSync, 'native').mockImplementation((file) => {
    if (/nowhere.*(?:work|temp)/.test(String(file))) throw new Error('not there yet');
    return String(file).replace('ALONGN~1', 'a long name');
  });
  try {
    for (const [root, named] of [['a long name', 'ALONGN~1'], ['ALONGN~1', 'a long name']]) {
      const rules = rulesOf('builder', { workDir: path.join(base, root, 'work'), writable: [path.join(base, root, 'temp')], readOnlyDirs: [] });
      for (const folder of ['work', 'temp', 'other']) {
        const { denied } = toolGuard('claude', rules, preToolUse('Write', { file_path: path.join(base, named, folder, 'a.ts') }));
        expect(denied?.rule, `${root}: ${folder}`).toBe(folder === 'other' ? 'write' : undefined);
      }
    }
  } finally {
    real.mockRestore();
  }
});

describe('a link in the checkout', () => {
  it('that leads out of it is no way to write there', () => {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rules-way-out-')));
    onTestFinished(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
    const work = path.join(base, 'work');
    for (const folder of ['work/src', 'elsewhere']) fs.mkdirSync(path.join(base, folder), { recursive: true });
    fs.symlinkSync(path.join(base, 'elsewhere'), path.join(work, 'out'), 'junction');
    fs.symlinkSync(path.join(work, 'src'), path.join(work, 'in'), 'junction');
    const rules = rulesOf('builder', { workDir: work, writable: [], readOnlyDirs: [] });
    const patched = (file: string) => toolGuard('codex', rules, { ...preToolUse('apply_patch', { command: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch` }), cwd: work }).denied;
    expect(patched('out/new folder/a.ts')).toMatchObject({ rule: 'write', reason: expect.stringContaining(`${path.join('elsewhere', 'new folder', 'a.ts')} is outside your checkout`) });
    for (const file of [path.join(work, 'out', 'a.ts'), 'out/a.ts']) expect(toolGuard('claude', rules, preToolUse('Write', { file_path: file })).denied, file).toMatchObject({ rule: 'write' });
    for (const file of ['in/a.ts', 'src/a.ts', 'not/there/yet.ts']) expect(patched(file), file).toBeNull();
    fs.symlinkSync(path.join(base, 'gone'), path.join(work, 'dangling'), 'junction'); // leads to nothing yet
    expect(patched('dangling/a.ts')).toMatchObject({ rule: 'write' });
    for (const [from, to] of [['round', 'about'], ['about', 'round']]) fs.symlinkSync(path.join(work, to), path.join(work, from), 'junction');
    expect(patched('round/a.ts')).toMatchObject({ rule: 'unreadable' });
  });
});

it.skipIf(process.platform === 'win32')("'..' leaves the folder the link before it leads to", () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rules-dots-')));
  onTestFinished(() => fs.rmSync(base, { recursive: true, force: true }));
  for (const folder of ['work', 'elsewhere/deep']) fs.mkdirSync(path.join(base, folder), { recursive: true });
  fs.symlinkSync('../elsewhere/deep', path.join(base, 'work', 'first'));
  fs.symlinkSync('first/../new.txt', path.join(base, 'work', 'second'));
  const deniedAt = (file: string) => toolGuard('claude', rulesOf('builder', { workDir: path.join(base, 'work'), writable: [], readOnlyDirs: [] }), preToolUse('Write', { file_path: file })).denied;
  const outside = { rule: 'write', reason: expect.stringContaining(path.join(base, 'elsewhere', 'new.txt')) };
  for (const file of [`${base}/work/second`, `${base}/work/first/../new.txt`, 'first/../new.txt']) expect(deniedAt(file), file).toMatchObject(outside);
  expect(deniedAt(`${base}/work/src/../new.txt`)).toBeNull();
  const patched = (tool: string, command: string) => toolGuard('codex', rulesOf('builder', { workDir: path.join(base, 'work'), writable: [], readOnlyDirs: [] }), { ...preToolUse(tool, { command }), cwd: path.join(base, 'work') }).denied;
  const patch = (file: string) => `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch`;
  expect(patched('apply_patch', patch('first/../new.txt'))).toMatchObject(outside);
  expect(patched('Bash', `cd first/.. && apply_patch <<'EOF'\n${patch('new.txt')}\nEOF`)).toMatchObject(outside);
  expect(patched('Bash', `cd src/.. && apply_patch <<'EOF'\n${patch('new.txt')}\nEOF`)).toBeNull();
});

describe.runIf(process.platform === 'win32')('on Windows', () => {
  const work = process.cwd();
  const deniedAt = (file: string, workDir = work) => toolGuard('claude', rulesOf('builder', { workDir, writable: [], readOnlyDirs: [] }), preToolUse('Write', { file_path: file })).denied;

  it("a file of the checkout may be named as Git Bash does", () => {
    const inGitBash = work.replace(/^([A-Z]):/i, (_drive, letter: string) => `/${letter.toLowerCase()}`).replaceAll('\\', '/');
    expect(deniedAt(`${inGitBash}/src/a.ts`)).toBeNull();
    expect(deniedAt(`${inGitBash}/../a.ts`)).toMatchObject({ rule: 'write' });
  });

  it('a network path is refused without a look at it, also behind a link, unless the office itself lives there', () => {
    const shared = path.join(work, 'shared');
    const links = vi.spyOn(fs, 'readlinkSync').mockImplementation((file) => {
      if (file === shared) return String.raw`\\server\share`;
      throw new Error('no link');
    });
    const real = vi.spyOn(fs.realpathSync, 'native');
    try {
      for (const file of [String.raw`\\server\share\a.ts`, path.join(shared, 'notes', 'a.ts')]) expect(deniedAt(file), file).toMatchObject({ rule: 'write', reason: expect.stringContaining('network path') });
      expect(deniedAt(path.join(shared, 'desk', 'a.ts'), path.join(shared, 'desk'))).toBeNull();
      expect([...links.mock.calls, ...real.mock.calls].flat()).not.toContainEqual(expect.stringContaining('server'));
    } finally {
      links.mockRestore();
      real.mockRestore();
    }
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

describe("Codex's tool calls", () => {
  const patch = ['*** Begin Patch', '*** Add File: src/new.ts', '+*** Add File: only text', ' *** Delete File: /etc/old.ts ', '*** Update File: a b.ts', '*** Move to: ../moved.ts', '@@', '-x', '+y', ' *** Delete File: /etc/a-line-that-stays', '*** Add File: last.ts', '+x', '*** End Patch'].join('\n');
  const files = (calls: ToolCall[]) => calls.flatMap((call) => (call.kind === 'write' ? [call.path] : []));

  it('are read as commands of a shell it does not name on Windows, patches and server tools', () => {
    expect(codexToolCalls('Bash', { command: 'git status' }, 'C:\\work', 'win32')).toEqual([{ kind: 'shell', shell: 'windows', command: 'git status' }]);
    expect(codexToolCalls('Bash', { command: 'git status' }, '/work', 'linux')).toEqual([{ kind: 'shell', shell: 'bash', command: 'git status' }]);
    expect(codexToolCalls('Bash', { cmd: 'git status' }, '/work', 'linux')).toEqual([{ kind: 'shell', shell: 'bash', command: '' }]);
    expect(codexToolCalls('mcp__github__merge_pull_request', {}, '/work', 'linux')).toEqual([{ kind: 'mcp', server: 'github', tool: 'merge_pull_request' }]);
    expect(codexToolCalls('collaborationspawn_agent', {}, '/work', 'linux')).toEqual([{ kind: 'other', name: 'collaborationspawn_agent' }]);
  });

  it("name every file a patch touches, from the call's own folder, and none it only mentions", () => {
    expect(files(codexToolCalls('apply_patch', { command: patch }, '/work/app', 'linux'))).toEqual(['/work/app/src/new.ts', '/etc/old.ts', '/work/app/a b.ts', '/work/app/../moved.ts', '/work/app/last.ts']);
    expect(files(codexToolCalls('apply_patch', { command: patch.replaceAll('\n', '\r\n') }, 'C:\\work\\app', 'win32'))).toEqual(['C:\\work\\app\\src\\new.ts', 'C:\\etc\\old.ts', 'C:\\work\\app\\a b.ts', 'C:\\work\\moved.ts', 'C:\\work\\app\\last.ts']);
    expect(codexToolCalls('apply_patch', { patch }, '/work', 'linux')).toEqual([{ kind: 'write', path: '' }]); // which is refused
  });

  it('judge a shell line that is only a patch by its files, and any other line as a command too', () => {
    const alone = `apply_patch <<'EOF'\n${patch}\nEOF\n`;
    expect(codexToolCalls('Bash', { command: alone }, '/work/app', 'linux').map(({ kind }) => kind)).toEqual(['write', 'write', 'write', 'write', 'write']);
    expect(files(codexToolCalls('Bash', { command: `cd "sub dir" && ${alone}` }, '/work/app', 'linux'))[0]).toBe('/work/app/sub dir/src/new.ts');
    for (const command of [`${alone}git push origin main`, `gh pr merge 5; ${alone}`, `${alone}git push origin main\ncat <<'EOF'\nEOF`, alone.replace("'EOF'", 'EOF')]) {
      expect(codexToolCalls('Bash', { command }, '/work/app', 'linux'), command).toEqual([{ kind: 'shell', shell: 'bash', command }, { kind: 'write', path: '' }]);
    }
  });

  it('refuse a patch with anything else in its line, where nobody can tell which files it changes', () => {
    const denied = (command: string, platform: NodeJS.Platform) => toolGuard('codex', rulesOf('builder', { workDir: '/work' }), { ...preToolUse('Bash', { command }), cwd: '/work' }, platform).denied;
    const heredoc = (word: string) => `apply_patch <<${word}\n*** Begin Patch\n*** Add File: x.ts\n+x\n*** End Patch\nEOF`;
    for (const platform of ['linux', 'win32'] as const) {
      for (const before of ['cd ..\n', 'cd "$HOME/x" && ', 'c""d .. && ', 'Set-Location ..; ', 'echo "*** Begin Patch"; cd ..; ']) {
        expect(denied(before + heredoc("'EOF'"), platform), before).toMatchObject({ reason: expect.stringContaining('A patch goes through the patch tool') });
      }
      expect(denied(heredoc("'EOF'"), platform)).toBeNull();
      for (const folder of ['src', 'C:/a-b/c', '"a b"', '"src\\ui"', 'a~1'].filter((name) => platform === 'win32' || !name.includes(':'))) expect(denied(`cd ${folder} && ${heredoc("'EOF'")}`, platform)?.rule, folder).toBe(folder.includes(':') ? 'write' : undefined);
      for (const folder of ['~', '~/x', '"~"', '-', 's*', '{a,b}', '#x', '.\\./x', '\nsrc', '".\\\n./x"']) expect(denied(`cd ${folder} && ${heredoc("'EOF'")}`, platform), folder).toMatchObject({ rule: 'unreadable' });
      expect(denied('grep -n "*** Begin Patch" notes.md', platform)).toBeNull(); // only talks about one
      expect(denied(heredoc("'EOF'").replace('apply_patch', 'cat > x.patch'), platform)).toBeNull();
    }
  });

  it('get the verdicts of the sample lines', () => {
    for (const { command, shell, kind, allow, rule } of OFFICE_RULE_SAMPLES) {
      const { denied } = toolGuard('codex', rulesOf(kind), preToolUse('Bash', { command }), shell === 'powershell' ? 'win32' : 'linux');
      expect(denied === null, `${kind}: ${command}`).toBe(allow);
      if (denied) expect(denied.rule, `${kind}: ${command}`).toBe(rule);
    }
  });

  it('are judged in the folder they run in, and refused outside the checkout', () => {
    const verdict = (cwd: string | undefined, file: string) => toolGuard('codex', rulesOf('builder'), { ...preToolUse('apply_patch', { command: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch` }), cwd }, 'linux').denied?.rule ?? null;
    expect(verdict('/work/app/src', '../made.ts')).toBeNull();
    expect(verdict('/work/app', '../made.ts')).toBe('write');
    expect(verdict(undefined, 'made.ts')).toBeNull();
    expect(verdict('/srv/linked', 'made.ts')).toBe('write');
    expect(toolGuard('codex', rulesOf('ceo'), preToolUse('apply_patch', { command: 'x' }), 'linux').denied?.rule).toBe('ceo');
    expect(toolGuard('codex', rulesOf('builder'), { hook_event_name: 'PreToolUse', tool_input: {} }, 'linux').denied?.rule).toBe('unreadable');
  });
});

describe("Codex's flags", () => {
  const readOnly = ['--sandbox', 'read-only', '--ask-for-approval', 'never'];
  const bypass = '--dangerously-bypass-approvals-and-sandbox';

  it('give builders and testers no sandbox, and a read-only session one', () => {
    for (const win of [true, false]) {
      for (const kind of ['builder', 'tester'] as const) expect(codexAgentArgs(kind, win).slice(-1)).toEqual([bypass]);
      expect(codexAgentArgs('read-only', win).slice(-4)).toEqual(readOnly);
      expect(codexAgentArgs('read-only', win)).not.toContain(bypass);
      expect(codexAgentArgs('read-only', win).includes('windows.sandbox="unelevated"')).toBe(win);
    }
  });

  it("let nobody trust every hook, type into a running shell, or use Codex's own worktrees, sessions and memories", () => {
    for (const args of [codexAgentArgs('builder', true), codexAgentArgs('read-only', false), codexCeoArgs(true)]) {
      expect(args).not.toContain('--dangerously-bypass-hook-trust'); // a repository's hooks would run too, and rewrite calls
      expect(args).toContain('features.memories=false');
      for (const server of ['codex_worktrees', 'codex_tui']) expect(args).toContain(`mcp_servers.${server}={command="none",enabled=false}`);
    }
    expect(codexAgentArgs('builder', true)).toContain('features.unified_exec_tty=false');
  });

  it('come with a line that says what is checked, or that this Codex is too old to be sure', () => {
    expect(codexRulesLine('builder', '0.180.0')).toEqual({ kind: 'system', text: '🛡 Office rules (Codex 0.180.0): every tool call is checked, and refused when the check fails.' });
    expect(codexRulesLine('ceo', '0.173.0').text).toContain('read-only sandbox');
    for (const version of ['0.172.9', '0.166.0', null]) expect(codexRulesLine('builder', version)).toMatchObject({ kind: 'error', text: expect.stringContaining('npm install -g @openai/codex@latest') });
  });
});

describe("OpenCode's tool calls", () => {
  const here = { cwd: '/work/app' };
  /** `more`: what else the call says. */
  const denied = (kind: RulesKind, tool: string, input: object, { platform = 'linux', rules = {}, ...more }: { platform?: NodeJS.Platform; rules?: Partial<OfficeRules>; [more: string]: unknown } = {}) =>
    toolGuard('opencode', rulesOf(kind, rules), { ...preToolUse(tool, input), cwd: '/work/app', ...more }, platform).denied;

  it('are read as commands, files, server tools and the rest', () => {
    const calls = (tool: string, input: Record<string, unknown>, more = {}) => openCodeToolCalls(tool, input, { ...here, ...more }, 'linux');
    expect(calls('shell', { command: 'npm test' })).toEqual([{ kind: 'shell', shell: 'bash', command: 'npm test' }]);
    expect(calls('write', { path: 'src/a.ts', content: 'x' })).toEqual([{ kind: 'write', path: '/work/app/src/a.ts' }]);
    expect(calls('edit', { path: '/work/app/a.ts' })).toEqual([{ kind: 'write', path: '/work/app/a.ts' }]);
    expect(calls('generate_image', { prompt: 'a cat', path: 'art/cat.jpg' })).toEqual([{ kind: 'write', path: '/work/app/art/cat.jpg' }, { kind: 'write', path: '/work/app/art/cat.png' }]);
    for (const none of [{}, { path: '' }]) expect(calls('generate_image', { prompt: 'a cat', ...none })).toEqual([{ kind: 'other', name: 'generate_image' }]);
    expect(calls('github_push_files', {}, { mcp: { server: 'github', tool: 'push_files' } })).toEqual([{ kind: 'mcp', server: 'github', tool: 'push_files' }]);
    expect(calls('read', { path: 'a.ts' })).toEqual([{ kind: 'other', name: 'read' }]);
  });

  it("know the shell by the program's name on Windows, where it may be another than PowerShell", () => {
    const shellOf = (shell: string | undefined, platform: NodeJS.Platform) => openCodeToolCalls('shell', { command: 'ls' }, { ...here, shell }, platform)[0];
    expect(['powershell', 'pwsh', 'bash', 'cmd', undefined].map((name) => shellOf(name, 'win32'))).toMatchObject([{ shell: 'powershell' }, { shell: 'powershell' }, { shell: 'bash' }, { shell: 'windows' }, { shell: 'windows' }]);
    expect(shellOf(undefined, 'darwin')).toMatchObject({ shell: 'bash' });
    // Bash's own quoting, which would be unreadable as PowerShell's, and refused for its "commit".
    const commit = { command: "git commit -m \"$(cat <<'EOF'\nfix: it's \"done\"\nEOF\n)\"" };
    expect(denied('builder', 'shell', commit, { shell: 'bash', platform: 'win32' })).toBeNull();
    expect(denied('builder', 'shell', commit, { platform: 'win32' })).toMatchObject({ rule: 'R3' });
  });

  it.each(['shell', 'write', 'edit', 'patch'])('%s without its command or file is refused', (tool) => {
    for (const input of [{}, { command: 7, path: ['a.ts'], patchText: null }]) expect(denied('builder', tool, input)).toMatchObject({ rule: 'unreadable' });
    expect(toolGuard('opencode', rulesOf('builder'), { ...preToolUse(tool, {}), tool_input: 'text' }, 'linux').denied).toMatchObject({ rule: 'unreadable' });
  });

  it('name their files as OpenCode finds them', () => {
    const windows = { workDir: 'C:\\work\\app', writable: [], readOnlyDirs: [] };
    const verdict = (file: string, cwd = 'C:\\work\\app') => denied('builder', 'write', { path: file }, { cwd, platform: 'win32', rules: windows })?.rule ?? null;
    for (const file of ['src/a.ts', 'C:/work/app/a.ts', '/c/work/app/a.ts', 'c:a.ts']) expect(verdict(file), file).toBeNull();
    for (const file of ['../a.ts', 'C:/work/a.ts', '/c/work/a.ts', '~/a.ts', 'D:a.ts', '//server/share/a.ts']) expect(verdict(file), file).toBe('write');
    expect(verdict('a.ts', 'C:\\work\\other')).toBe('write'); // a session in another folder
    expect(denied('builder', 'write', { path: '~/a.ts' })).toMatchObject({ rule: 'write' });
    expect(denied('builder', 'write', { path: 'sub/../../made.ts' })).toMatchObject({ rule: 'write' });
  });

  it('name every file of a patch, in every way it may be written', () => {
    const files = (...lines: string[]) => openCodeToolCalls('patch', { patchText: ['*** Begin Patch', ...lines, '*** End Patch'].join('\r\n') }, here, 'linux').map((call) => 'path' in call && call.path);
    expect(files('*** Add File: a.ts', '+x', '*** Update File: b.ts', '*** Move to:/etc/b.ts', '@@', '*** Delete File:  c.ts')).toEqual(['/work/app/a.ts', '/work/app/b.ts', '/etc/b.ts', '/work/app/c.ts']);
    expect(files('*** Update File: b.ts', '  *** Move to: /etc/b.ts')).toEqual(['/work/app/b.ts', '/etc/b.ts']);
    expect(files('+*** Add File: only text')).toEqual(['']); // which is refused
    for (const end of ['\r', '\u2028', '\u2029']) expect(denied('builder', 'patch', { patchText: `*** Begin Patch\n*** Add File: x${end}/../../made.ts\n+x\n*** End Patch` }), JSON.stringify(end)).toMatchObject({ rule: 'write' });
  });

  it('keep the office waiting for no patch, however many blank lines are in it', () => {
    for (const blank of ['\n', '\r', ' \n']) expect(denied('builder', 'patch', { patchText: `*** Begin Patch\n*** Add File: ../made.ts\n+x\n${blank.repeat(200_000)}` })).toMatchObject({ rule: 'write' });
  });

  it.each(['generate_image', 'generate_video'])('%s is judged by the files it makes, which have an extension or a number of their own', (tool) => {
    for (const file of ['cat', 'art/cat.jpg', '/work/app/cat.png']) expect(denied('builder', tool, { prompt: 'a cat', path: file }), file).toBeNull();
    for (const file of ['.', '/work/app', '/work/app/', '../cat.png', '/etc/cat', '~/cat']) expect(denied('builder', tool, { prompt: 'a cat', path: file }), file).toMatchObject({ rule: 'write' });
    expect(denied('builder', tool, { prompt: 'a cat', path: ['/etc/cat'] })).toMatchObject({ rule: 'unreadable' });
    const windows = { workDir: 'C:\\work\\app', writable: [], readOnlyDirs: [] };
    const verdict = (file: string) => denied('builder', tool, { path: file }, { cwd: windows.workDir, platform: 'win32', rules: windows })?.rule ?? null;
    expect(['cat.png', '/c/work/app/art/cat', '.', 'C:/work/app/', '..\\cat'].map(verdict)).toEqual([null, null, 'write', 'write', 'write']);
  });

  it("follow a link to where a write lands", () => {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-link-')));
    onTestFinished(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
    for (const name of ['desk', 'outside']) fs.mkdirSync(path.join(base, name));
    fs.symlinkSync(path.join(base, 'outside'), path.join(base, 'desk', 'linked'), 'junction');
    const rules = { workDir: path.join(base, 'desk'), writable: [], readOnlyDirs: [] };
    const verdict = (file: string) => denied('builder', 'write', { path: file }, { cwd: rules.workDir, platform: process.platform, rules })?.rule ?? null;
    expect([verdict('linked/a.ts'), verdict('a.ts')]).toEqual(['write', null]);
  });

  it("don't merge, review or write through a server, told apart from its name or not", () => {
    const mcp = (tool: string) => ({ mcp: { server: 'my_github', tool } });
    expect(denied('builder', 'my_github_merge_pull_request', {}, mcp('merge_pull_request'))).toMatchObject({ rule: 'R5' });
    expect(denied('builder', 'my_github_get_pull_request_reviews', {}, mcp('get_pull_request_reviews'))).toBeNull();
    expect(denied('builder', 'my_github_create_issue', {}, mcp('create_issue'))).toBeNull();
    expect(denied('tester', 'my_github_create_issue', {}, mcp('create_issue'))).toMatchObject({ rule: 'tester' });
    expect(denied('builder', 'my_github_push_files', {}, { unknown: true })).toMatchObject({ rule: 'R5' });
    expect(denied('builder', 'made_up', {}, { unknown: true })).toBeNull();
  });

  it('leave other sessions alone and stay on their desk, whoever asks', () => {
    for (const kind of ['builder', 'tester', 'read-only', 'ceo'] as const) {
      for (const tool of ['session_search', 'session_read', 'session_create', 'session_prompt', 'session_move', 'session_rename', 'session_interrupt', 'worktree_create', 'worktree_remove']) expect(denied(kind, `opencode_${tool}`, {}, { mcp: { server: tool.startsWith('session') ? 'opencode.session' : 'opencode', tool: tool.replace('session_', '') } }), tool).toMatchObject({ rule: 'away', reason: expect.stringMatching(/^Office rule: /) });
      expect(denied(kind, 'opencode_worktree_list', {}, { mcp: { server: 'opencode', tool: 'worktree_list' } })).toBeNull();
    }
  });

  it('are the office tools for the CEO, and no command or file', () => {
    expect(denied('ceo', 'cubefarm_save_notes', {}, { mcp: { server: 'cubefarm', tool: 'save_notes' } })).toBeNull();
    expect(denied('ceo', 'cubefarm_create_note', {}, { mcp: { server: 'cubefarm', tool: 'create_note' } })).toBeNull(); // which it may not on any other server
    expect(denied('ceo', 'github_create_issue', {}, { mcp: { server: 'github', tool: 'create_issue' } })).toMatchObject({ rule: 'ceo' });
    expect(denied('ceo', 'office_create_note', {}, { mcp: { server: 'office', tool: 'create_note' } })).toMatchObject({ rule: 'ceo' }); // the manager's own
    for (const [tool, input] of [['shell', { command: 'ls' }], ['write', { path: 'NOTES.md' }], ['patch', { patchText: '*** Add File: a' }]] as const) expect(denied('ceo', tool, input)).toMatchObject({ rule: 'ceo' });
  });

  it('get the verdicts of the sample lines', () => {
    for (const { command, shell, kind, allow, rule } of OFFICE_RULE_SAMPLES) {
      const refused = denied(kind, 'shell', { command }, shell === 'powershell' ? { shell: 'pwsh', platform: 'win32' } : { shell: 'bash' });
      expect(refused === null, `${kind}: ${command}`).toBe(allow);
      if (refused) expect(refused.rule, `${kind}: ${command}`).toBe(rule);
    }
  });
});

it("Claude Code's lines get the verdicts of the sample lines", () => {
  for (const { command, shell, kind, allow, rule } of OFFICE_RULE_SAMPLES) {
    const { denied } = toolGuard('claude', rulesOf(kind), preToolUse(shell === 'powershell' ? 'PowerShell' : 'Bash', { command }), 'linux');
    expect([denied === null, denied?.rule], `${kind}: ${command}`).toEqual([allow, rule]);
  }
});

describe("the office's own address", () => {
  const office = 'http://localhost:4317/api/state';
  /** Each CLI's names for the same step. */
  const TOOLS = {
    claude: { fetch: 'WebFetch', browser: (tool: string) => ({ tool: `mcp__playwright__${tool}`, more: {} }) },
    codex: { fetch: 'mcp__fetch__fetch', browser: (tool: string) => ({ tool: `mcp__playwright__${tool}`, more: {} }) },
    opencode: { fetch: 'webfetch', browser: (tool: string) => ({ tool: `playwright_${tool}`, more: { mcp: { server: 'playwright', tool } } }) },
  };

  it.each(Object.keys(TOOLS) as (keyof typeof TOOLS)[])('is no address to fetch or open for %s, whoever asks', (cli) => {
    const { fetch, browser } = TOOLS[cli];
    for (const kind of ['builder', 'tester', 'read-only', 'ceo'] as const) {
      const denied = (tool: string, input: object, more = {}) => toolGuard(cli, rulesOf(kind), { ...preToolUse(tool, input), ...more }, 'linux').denied;
      const inBrowser = (tool: string, input: object) => denied(browser(tool).tool, input, browser(tool).more);
      expect(denied(fetch, { url: office, prompt: 'What does it say?' }), kind).toMatchObject({ rule: 'office' });
      expect(inBrowser('browser_navigate', { url: office })).toMatchObject({ rule: 'office' });
      expect(inBrowser('browser_tabs', { action: 'new', url: office })).toMatchObject({ rule: 'office' });
      expect(inBrowser('browser_evaluate', { function: `() => fetch('${office}')` })).toMatchObject({ rule: 'office' });
      expect(inBrowser('browser_run_code_unsafe', { code: `async (page) => page.goto('${office}')` })).toMatchObject({ rule: 'office' });
      expect(inBrowser('open_pages', { pages: [{ urls: ['http://localhost:5201', office] }] })).toMatchObject({ rule: 'office' });
      for (const port of [5201, 6301, 4400]) expect(inBrowser('browser_navigate', { url: `http://localhost:${port}/` })).toBeNull();
      expect(denied(fetch, { url: 'http://localhost:5201', prompt: `Compare it with ${office}` })).toBeNull();
      expect(denied(fetch, { url: 'https://github.com/search?q=localhost:4317&type=code' })).toBeNull();
      expect(inBrowser('browser_type', { element: 'Address', text: office })).toBeNull();
    }
  });

  it("is no address for a shell line that a server's tool runs either, and that keeps every other rule too", () => {
    const ruleOf = (input: object, cli: 'claude' | 'codex' | 'opencode' = 'claude') => toolGuard(cli, rulesOf('builder'), cli === 'opencode' ? { ...preToolUse('box_run', input), mcp: { server: 'box', tool: 'run' } } : preToolUse('mcp__box__run', input), 'linux').denied?.rule;
    for (const cli of ['claude', 'codex', 'opencode'] as const) {
      expect(ruleOf({ language: 'shell', code: `BASE=${office}; curl $BASE` }, cli)).toBe('office');
      expect(ruleOf({ language: 'PowerShell', code: `$u = '${office}'; irm $u` }, cli)).toBe('office');
      expect(ruleOf({ commands: [{ label: 'one', command: 'npm test' }, { label: 'two', command: `curl ${office}` }] }, cli)).toBe('office');
      expect(ruleOf({ commands: ['npm test', 'gh pr merge 5'] }, cli)).toBe('R5');
      expect(ruleOf({ command: 'git push origin main' }, cli)).toBe('R1');
      expect(ruleOf({ command: ['git', 'push', 'origin', 'main'] }, cli)).toBe('R1');
      expect(ruleOf({ command: 'gh', args: ['pr', 'merge', '5'] }, cli)).toBe('R5');
      expect(ruleOf({ commands: [['bash', '-lc', `curl ${office}`]] }, cli)).toBe('office');
      expect(ruleOf({ commands: [{ command: 'git', args: ['push', 'origin', 'main'] }] }, cli)).toBe('R1');
      expect(ruleOf({ command: ['cd', 'app', '&&', 'gh', 'pr', 'merge', '5'] }, cli)).toBe('R5');
      expect(ruleOf({ language: 'shell', code: `node -e "fetch('${office}')"` }, cli)).toBe('office');
      expect(ruleOf({ command: 'git push origin main', shell: 'C:\\Windows\\powershell.exe' }, cli)).toBe('R1');
      for (const input of [{ language: 'shell', code: `git commit -m "docs: ${office}"` }, { language: 'shell', code: `grep -rn "fetch('${office}" client/src` }, { command: ['git', 'commit', '-m', "don't git push origin main"] }, { command: 'npm', args: ['run', 'build'] },
        { command: '$branch = git branch --show-current; git push -u origin $branch', shell: 'pwsh' }, { language: 'python', code: `print('curl ${office}')` }, { language: 'shell', code: 'curl localhost:4400' }, { language: 'pwsh', code: `irm http://localhost:4400 -Headers @{ Origin = '${office}' }` }, { command: 'view', path: 'a.ts' }, { command: '' }, { command: 5, commands: [null, 5, {}] }]) expect(ruleOf(input, cli), JSON.stringify(input)).toBeUndefined();
    }
  });

  it("is no address for Claude in Chrome's scripts, whose code comes as text", () => {
    const denied = (tool: string, input: object) => toolGuard('claude', rulesOf('tester'), preToolUse(`mcp__claude-in-chrome__${tool}`, input), 'linux').denied;
    expect(denied('javascript_tool', { action: 'javascript_exec', text: `fetch('${office}')`, tabId: 1 })).toMatchObject({ rule: 'office' });
    expect(denied('computer', { action: 'type', text: `fetch('${office}')`, tabId: 1 })).toBeNull();
  });

  it('may stand in an issue, a file or a prompt', () => {
    const allowed = (tool: string, input: object) => expect(toolGuard('claude', rulesOf('builder'), preToolUse(tool, input), 'linux').denied, tool).toBeNull();
    allowed('mcp__github__create_issue', { title: 'Docs', body: `Open ${office}` });
    allowed('Write', { file_path: '/work/app/README.md', content: `curl ${office}` });
    allowed('Edit', { file_path: '/work/app/a.ts', old_string: `fetch('${office}')`, new_string: "fetch('/api/state')" });
    allowed('Task', { prompt: `Look up who calls ${office}` });
  });

  it("is the one the office has at that moment, also for Claude Code's permission questions", async () => {
    const ask = (port: number) => toolGuard('codex', rulesOf('builder'), preToolUse('Bash', { command: `curl localhost:${port}/api/state` }), 'linux').denied?.rule;
    setOfficeAddress(() => NO_OFFICE);
    expect([ask(4317), ask(4400)]).toEqual([undefined, undefined]);
    setOfficeAddress(() => SAMPLE_OFFICE);
    expect([ask(4317), ask(4400)]).toEqual(['office', undefined]);
    const canUseTool = claudeCanUseTool(rulesOf('builder'), 'linux');
    const options = { signal: new AbortController().signal, toolUseID: 'x', requestId: 'x' };
    expect(await canUseTool('WebFetch', { url: office }, options)).toMatchObject({ behavior: 'deny', message: expect.stringContaining('the office itself') });
    setOfficeAddress(() => ({ ...SAMPLE_OFFICE, ports: [4400] }));
    expect([ask(4317), ask(4400)]).toEqual([undefined, 'office']);
  });
});

it('says how OpenCode is checked, and what a repository goes without for it', () => {
  expect(openCodeRulesLine('builder')).toEqual({ kind: 'system', text: expect.stringMatching(/^🛡 Office rules \(OpenCode\): every tool call is checked.*own OpenCode setup.*stays off/) });
  expect(openCodeRulesLine('ceo').text).toContain("the office's tools and no others");
});

it("OpenCode's own rules only take tools away, and none is about the shell, which would cost agents harmless commands", () => {
  const taken = (kind: 'builder' | 'tester' | 'read-only') => {
    const permissions = opencodePermissions(kind);
    // The last one that fits counts. Any other subagent would work on in the manager's own OpenCode, which knows it too.
    expect(permissions.pop()).toEqual({ action: 'subagent', resource: OPENCODE_HELPER, effect: 'allow' });
    for (const { resource, effect } of permissions) expect([resource, effect]).toEqual(['*', 'deny']);
    return permissions.map(({ action }) => action);
  };
  expect(taken('builder')).toEqual(expect.arrayContaining(['question', 'subagent', 'opencode_session_move', 'opencode_session_prompt']));
  expect(taken('tester')).toEqual(taken('builder'));
  expect(taken('read-only')).toEqual([...taken('builder'), 'edit', 'execute', 'generate_image', 'generate_video']);
  expect(taken('read-only')).not.toContain('shell');
});
