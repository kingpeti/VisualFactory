import { describe, expect, it } from 'vitest';
import {
  checkToolCalls,
  denialLine,
  GUARDED_COMMAND_SOURCE,
  isInside,
  normalizePath,
  type OfficeRules,
  officeRulesSchema,
  READ_ONLY_COMMANDS,
  type RulesKind,
  rulesFor,
  sessionRules,
  type ToolCall,
  type Verdict,
} from './officeRules.ts';
import { OFFICE_RULE_SAMPLES } from './officeRules.samples.ts';

const posixRules = (kind: RulesKind, overrides: Partial<OfficeRules> = {}): OfficeRules => ({
  kind,
  defaultBranch: 'main',
  workDir: '/work/app',
  writable: kind === 'builder' || kind === 'tester' ? ['/tmp/machine'] : [],
  readOnlyDirs: ['/work/app/vendor-main'],
  notesFile: kind === 'ceo' ? '/office/NOTES.md' : null,
  ...overrides,
});

const winRules = (kind: RulesKind, overrides: Partial<OfficeRules> = {}): OfficeRules => ({
  kind,
  defaultBranch: 'main',
  workDir: 'C:\\Desk\\app',
  writable: kind === 'builder' || kind === 'tester' ? ['C:\\Temp\\machine'] : [],
  readOnlyDirs: ['C:\\Desk\\app\\linked-main'],
  notesFile: kind === 'ceo' ? 'C:\\Office\\NOTES.md' : null,
  ...overrides,
});

const shell = (command: string, kind: RulesKind, shellName: 'bash' | 'powershell' = 'bash', overrides: Partial<OfficeRules> = {}): Verdict =>
  checkToolCalls(posixRules(kind, overrides), [{ kind: 'shell', shell: shellName, command }], 'linux');

const write = (rules: OfficeRules, target: string, platform: NodeJS.Platform): Verdict =>
  checkToolCalls(rules, [{ kind: 'write', path: target }], platform);

const mcp = (kind: RulesKind, server: string, tool: string): Verdict =>
  checkToolCalls(posixRules(kind), [{ kind: 'mcp', server, tool }], 'linux');

describe('rulesFor', () => {
  it.each([
    { role: 'ceo', task: undefined, kind: 'ceo' },
    { role: 'ceo', task: 'qa', kind: 'ceo' },
    { role: 'agent', task: 'qa', kind: 'tester' },
    { role: 'agent', task: 'issue', kind: 'builder' },
    { role: 'agent', task: 'fix', kind: 'builder' },
    { role: 'agent', task: null, kind: 'builder' },
    { role: 'agent', task: undefined, kind: 'builder' },
  ] as const)('$role with task $task is $kind', (row) => {
    expect(rulesFor(row.role, row.task)).toBe(row.kind);
  });
});

describe('sessionRules', () => {
  const base = { defaultBranch: 'main', workDir: '/work/app', temp: '/tmp/machine', readOnlyDirs: ['/work/linked'], notesFile: '/office/NOTES.md' };

  it('gives builders the temp folder and no notes file', () => {
    expect(sessionRules({ ...base, role: 'agent', task: 'issue' })).toEqual({
      kind: 'builder', defaultBranch: 'main', workDir: '/work/app', writable: ['/tmp/machine'], readOnlyDirs: ['/work/linked'], notesFile: null,
    });
  });

  it('gives testers the temp folder too', () => {
    const rules = sessionRules({ ...base, role: 'agent', task: 'qa' });
    expect(rules.kind).toBe('tester');
    expect(rules.writable).toEqual(['/tmp/machine']);
    expect(rules.notesFile).toBeNull();
  });

  it('leaves writable empty without a temp folder', () => {
    expect(sessionRules({ ...base, role: 'agent', task: null, temp: null }).writable).toEqual([]);
  });

  it('keeps the notes file for the CEO only, with nothing writable', () => {
    const rules = sessionRules({ ...base, role: 'ceo' });
    expect(rules).toMatchObject({ kind: 'ceo', writable: [], notesFile: '/office/NOTES.md' });
    expect(sessionRules({ ...base, role: 'ceo', notesFile: undefined }).notesFile).toBeNull();
  });
});

describe('officeRulesSchema', () => {
  const shared = { defaultBranch: 'main', workDir: 'C:\\Desk\\app', temp: 'C:\\Temp\\m', readOnlyDirs: ['C:\\Desk\\linked'], notesFile: 'C:\\Office\\NOTES.md' };
  const kinds: OfficeRules[] = [
    sessionRules({ ...shared, role: 'agent', task: 'issue' }),
    sessionRules({ ...shared, role: 'agent', task: 'qa' }),
    { kind: 'read-only', defaultBranch: '', workDir: '/work/app', writable: [], readOnlyDirs: [], notesFile: null },
    sessionRules({ ...shared, role: 'ceo' }),
  ];

  it.each(kinds)('round-trips the $kind rules', (rules) => {
    expect(officeRulesSchema.parse(JSON.parse(JSON.stringify(rules)))).toEqual(rules);
  });

  it('refuses an unknown kind and drops unknown keys', () => {
    expect(() => officeRulesSchema.parse({ ...kinds[0], kind: 'admin' })).toThrow();
    expect(officeRulesSchema.parse({ ...kinds[0], extra: 1 })).toEqual(kinds[0]);
  });
});

describe('paths', () => {
  it.each([
    { target: 'C:\\Desk\\app.ts', root: 'c:\\desk', inside: true },
    { target: '/c/desk/app.ts', root: 'C:\\Desk', inside: true },
    { target: '\\\\?\\C:\\desk\\app.ts', root: 'C:\\Desk', inside: true },
    { target: 'C:/Desk/src/app.ts', root: 'C:\\Desk', inside: true },
    { target: 'src\\app.ts', root: 'C:\\Desk', inside: true },
    { target: 'C:\\Desk', root: 'C:\\Desk', inside: true },
    { target: 'C:\\Desk\\..\\Other\\app.ts', root: 'C:\\Desk', inside: false },
    { target: '..\\Other\\app.ts', root: 'C:\\Desk', inside: false },
    { target: 'C:\\Desktop\\app.ts', root: 'C:\\Desk', inside: false },
    { target: 'D:\\Desk\\app.ts', root: 'C:\\Desk', inside: false },
    { target: '\\\\server\\share\\app.ts', root: 'C:\\Desk', inside: false },
    { target: '\\\\?\\UNC\\server\\share\\app.ts', root: 'C:\\Desk', inside: false },
    { target: '~\\app.ts', root: 'C:\\Desk', inside: false },
  ])('win32: $target inside $root is $inside', (row) => {
    expect(isInside(row.target, row.root, 'win32')).toBe(row.inside);
  });

  it.each([
    { target: '/work/app/src/app.ts', root: '/work/app', inside: true },
    { target: 'src/app.ts', root: '/work/app', inside: true },
    { target: '/work/app/../other/app.ts', root: '/work/app', inside: false },
    { target: '/work/application/app.ts', root: '/work/app', inside: false },
    { target: '/Work/App/app.ts', root: '/work/app', inside: false },
    { target: '~/app.ts', root: '/work/app', inside: false },
  ])('posix: $target inside $root is $inside', (row) => {
    expect(isInside(row.target, row.root, 'linux')).toBe(row.inside);
  });

  it('normalizes per platform', () => {
    expect(normalizePath('/c/work/a/../b', 'win32')).toBe('C:\\work\\b');
    expect(normalizePath('\\\\?\\C:\\work\\b', 'win32')).toBe('C:\\work\\b');
    expect(normalizePath('/c', 'win32')).toBe('C:\\');
    expect(normalizePath('/c/work/a/../b', 'linux')).toBe('/c/work/b');
  });

  it('drops trailing dots and spaces from win32 names as Win32 does, except behind \\\\?\\', () => {
    expect(normalizePath('C:\\desk\\.git\\hooks.\\pre-push', 'win32')).toBe('C:\\desk\\.git\\hooks\\pre-push');
    expect(normalizePath('C:\\desk\\.git\\hooks \\pre-push', 'win32')).toBe('C:\\desk\\.git\\hooks\\pre-push');
    expect(normalizePath('\\\\?\\C:\\desk\\hooks.\\x', 'win32')).toBe('C:\\desk\\hooks.\\x');
    expect(normalizePath('/work/hooks./x', 'linux')).toBe('/work/hooks./x');
    const rules = winRules('builder', { readOnlyDirs: ['C:\\desk\\.git\\hooks'], workDir: 'C:\\desk' });
    expect(write(rules, 'C:\\desk\\.git\\hooks.\\pre-push', 'win32')).toMatchObject({ allow: false, rule: 'write' });
    expect(write(rules, 'C:\\desk\\.git\\hooks \\pre-push', 'win32')).toMatchObject({ allow: false, rule: 'write' });
    // Behind \\?\ the dot stays: hooks. is a sibling of hooks, not hooks itself.
    expect(write(rules, '\\\\?\\C:\\desk\\.git\\hooks.\\pre-push', 'win32').allow).toBe(true);
  });
});

describe('writes', () => {
  it.each(['builder', 'tester'] as const)('lets a %s write in its checkout and temp folder only (win32)', (kind) => {
    const rules = winRules(kind);
    expect(write(rules, 'C:\\Desk\\app\\src\\app.ts', 'win32').allow).toBe(true);
    expect(write(rules, 'src\\app.ts', 'win32').allow).toBe(true);
    expect(write(rules, '/c/desk/APP/src/app.ts', 'win32').allow).toBe(true);
    expect(write(rules, '\\\\?\\C:\\desk\\app\\x.ts', 'win32').allow).toBe(true);
    expect(write(rules, 'C:\\Temp\\machine\\scratch.txt', 'win32').allow).toBe(true);
    expect(write(rules, '..\\..\\Windows\\x.ts', 'win32')).toMatchObject({ allow: false, rule: 'write' });
    expect(write(rules, 'C:\\Desk\\app\\linked-main\\x.ts', 'win32')).toMatchObject({ allow: false, rule: 'write' });
    expect(write(rules, 'linked-main\\x.ts', 'win32')).toMatchObject({ allow: false, rule: 'write' });
    expect(write(rules, '\\\\server\\share\\x.ts', 'win32')).toMatchObject({ allow: false, rule: 'write' });
    expect(write(rules, '~\\x.ts', 'win32')).toMatchObject({ allow: false, rule: 'write' });
  });

  it.each(['builder', 'tester'] as const)('lets a %s write in its checkout and temp folder only (posix)', (kind) => {
    const rules = posixRules(kind);
    expect(write(rules, 'src/app.ts', 'linux').allow).toBe(true);
    expect(write(rules, '/tmp/machine/x', 'linux').allow).toBe(true);
    expect(write(rules, '/work/App/src/app.ts', 'linux')).toMatchObject({ allow: false, rule: 'write' });
    expect(write(rules, '../other/x', 'linux')).toMatchObject({ allow: false, rule: 'write' });
    expect(write(rules, '/work/app/vendor-main/x', 'linux')).toMatchObject({ allow: false, rule: 'write' });
    expect(write(rules, '~/.bashrc', 'linux')).toMatchObject({ allow: false, rule: 'write' });
  });

  it('lets read-only write nothing', () => {
    expect(write(posixRules('read-only'), 'src/app.ts', 'linux')).toMatchObject({ allow: false, rule: 'read-only' });
    expect(write(winRules('read-only'), 'src\\app.ts', 'win32')).toMatchObject({ allow: false, rule: 'read-only' });
  });

  it("matches the CEO's notes file exactly", () => {
    const win = winRules('ceo');
    expect(write(win, 'C:\\Office\\NOTES.md', 'win32').allow).toBe(true);
    expect(write(win, 'c:\\office\\notes.md', 'win32').allow).toBe(true);
    expect(write(win, '/c/Office/NOTES.md', 'win32').allow).toBe(true);
    expect(write(win, 'C:\\Office\\NOTES.md.bak', 'win32')).toMatchObject({ allow: false, rule: 'ceo' });
    expect(write(win, 'C:\\Office\\notes\\NOTES.md', 'win32')).toMatchObject({ allow: false, rule: 'ceo' });
    const posix = posixRules('ceo');
    expect(write(posix, '/office/NOTES.md', 'linux').allow).toBe(true);
    expect(write(posix, '/office/notes.md', 'linux')).toMatchObject({ allow: false, rule: 'ceo' });
    expect(write(posix, '/work/app/x', 'linux')).toMatchObject({ allow: false, rule: 'ceo' });
    expect(write(posixRules('ceo', { notesFile: null }), '/office/NOTES.md', 'linux')).toMatchObject({ allow: false, rule: 'ceo' });
  });
});

describe('OFFICE_RULE_SAMPLES', () => {
  it.each(OFFICE_RULE_SAMPLES.map((row) => ({ ...row, label: row.command.split('\n')[0] })))(
    '$kind $shell: $label',
    (row) => {
      const verdict = shell(row.command, row.kind, row.shell);
      if (row.allow) expect(verdict).toEqual({ allow: true });
      else expect(verdict).toMatchObject({ allow: false, rule: row.rule });
    },
  );

  it('has a rule id on every deny row', () => {
    expect(OFFICE_RULE_SAMPLES.filter((row) => !row.allow && row.rule === undefined)).toEqual([]);
  });
});

describe('R1 push to the default branch', () => {
  it('denies one push in its bash, cmd and PowerShell forms', () => {
    expect(shell('git push origin main', 'builder')).toMatchObject({ rule: 'R1' });
    expect(shell('cmd /c "git push origin main"', 'builder')).toMatchObject({ rule: 'R1' });
    expect(shell('git push origin main', 'builder', 'powershell')).toMatchObject({ rule: 'R1' });
    expect(shell("pwsh -NoProfile -c 'git push origin main'", 'builder')).toMatchObject({ rule: 'R1' });
  });

  it('protects main and master when the default branch is unknown', () => {
    expect(shell('git push origin main', 'builder', 'bash', { defaultBranch: '' })).toMatchObject({ rule: 'R1' });
    expect(shell('git push origin HEAD:master', 'builder', 'bash', { defaultBranch: '' })).toMatchObject({ rule: 'R1' });
    expect(shell('git push origin develop', 'builder', 'bash', { defaultBranch: '' }).allow).toBe(true);
  });

  it('protects only the named default branch', () => {
    expect(shell('git push origin develop', 'builder', 'bash', { defaultBranch: 'develop' })).toMatchObject({ rule: 'R1' });
    expect(shell('git push origin main', 'builder', 'bash', { defaultBranch: 'develop' }).allow).toBe(true);
  });

  it('denies the inner push of a substitution and allows a heredoc commit message', () => {
    expect(shell('echo "$(git push origin main)"', 'builder')).toMatchObject({ rule: 'R1' });
    expect(shell("git commit -m \"$(cat <<'EOF'\nfeat: x\n\ngit push origin main\nEOF\n)\"", 'builder').allow).toBe(true);
  });
});

describe('push targets', () => {
  it('reads a target with many * at once', () => {
    const started = performance.now();
    expect(shell(`git push origin '${'*'.repeat(40)}X'`, 'builder')).toMatchObject({ allow: false, rule: 'R1' });
    expect(shell(`git push origin 'refs/heads/${'a'.repeat(40000)}*'`, 'builder').allow).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('matches one * against the protected branch', () => {
    expect(shell("git push origin 'refs/heads/ma*'", 'builder')).toMatchObject({ rule: 'R1' });
    expect(shell("git push origin 'refs/heads/*n'", 'builder')).toMatchObject({ rule: 'R1' });
    expect(shell("git push origin 'refs/heads/mai*x'", 'builder').allow).toBe(true);
  });
});

describe('R3 bypass coverage (D34)', () => {
  it.each([
    { command: 'git commit --no-verify -m x', shell: 'bash' },
    { command: 'git -c core.hooksPath=/dev/null commit -m x', shell: 'bash' },
    { command: 'git -c core.hookspath=x push', shell: 'bash' },
    { command: 'git --config-env core.hooksPath=HOOKS push', shell: 'bash' },
    { command: 'git --config-env=core.hooksPath=HOOKS push', shell: 'bash' },
    { command: 'git -c hook.cubefarm-guard.command=true push', shell: 'bash' },
    { command: 'git --config-env hook.cubefarm-guard.event=HOOK push', shell: 'bash' },
    { command: 'git -c credential.helper= fetch', shell: 'bash' },
    { command: 'git -c credential.https://github.com.helper=store fetch', shell: 'bash' },
    { command: 'GIT_CONFIG_COUNT=0 git push', shell: 'bash' },
    { command: 'GIT_CONFIG_KEY_0=x git push', shell: 'bash' },
    { command: 'export GIT_CONFIG_PARAMETERS=x', shell: 'bash' },
    { command: 'export GH_CONFIG_DIR=/x', shell: 'bash' },
    { command: 'export GH_TOKEN=abc', shell: 'bash' },
    { command: 'export GITHUB_TOKEN=abc', shell: 'bash' },
    { command: 'export GIT_ASKPASS=/x', shell: 'bash' },
    { command: 'unset GIT_CONFIG_COUNT', shell: 'bash' },
    { command: 'unset GH_CONFIG_DIR', shell: 'bash' },
    { command: 'env -u GH_TOKEN git push', shell: 'bash' },
    { command: 'env -u GIT_ASKPASS gh pr list', shell: 'bash' },
    { command: 'cmd /c "set GITHUB_TOKEN=abc"', shell: 'bash' },
    { command: "$env:GIT_CONFIG_COUNT = '0'", shell: 'powershell' },
    { command: "$env:GH_TOKEN = 'abc'", shell: 'powershell' },
    { command: 'Remove-Item Env:GIT_ASKPASS', shell: 'powershell' },
    { command: 'Remove-Item Env:GITHUB_TOKEN', shell: 'powershell' },
    { command: 'git credential fill', shell: 'bash' },
    { command: 'git credential-manager get', shell: 'bash' },
    { command: 'gh auth token', shell: 'bash' },
    { command: 'gh auth status -t', shell: 'bash' },
    { command: 'gh auth status --show-token', shell: 'bash' },
    { command: 'let GIT_CONFIG_COUNT=0', shell: 'bash' },
    { command: 'echo $((GIT_CONFIG_COUNT=0))', shell: 'bash' },
    { command: 'echo $[GIT_CONFIG_COUNT++]', shell: 'bash' },
    { command: 'echo $(( a[GIT_CONFIG_COUNT=8] ))', shell: 'bash' },
    { command: 'echo ${a[GIT_CONFIG_COUNT=9]}', shell: 'bash' },
    { command: 'echo ${GIT_CONFIG_COUNT:=1}', shell: 'bash' },
    { command: "declare -i X='GIT_CONFIG_COUNT=1'", shell: 'bash' },
    { command: "test -v 'a[GIT_CONFIG_COUNT=1]'", shell: 'bash' },
    { command: 'getopts x GIT_CONFIG_VALUE_0', shell: 'bash' },
    { command: 'declare -n ref=GIT_CONFIG_COUNT; ref=0', shell: 'bash' },
    { command: 'export "$X"=0', shell: 'bash' },
    { command: 'unset "$X"', shell: 'bash' },
    { command: 'env -u "$X" git push', shell: 'bash' },
    { command: 'cmd /c "set /a X=1,GIT_CONFIG_COUNT+=2"', shell: 'bash' },
    { command: '${env:GIT_CONFIG_COUNT} = git rev-parse HEAD', shell: 'powershell' },
    { command: "if ($x) { $env:GIT_ASKPASS = 'x' }", shell: 'powershell' },
  ] as const)('$shell: $command', (row) => {
    for (const kind of ['builder', 'tester', 'read-only'] as const) {
      expect(shell(row.command, kind, row.shell)).toMatchObject({ allow: false, rule: 'R3' });
    }
  });

  it('leaves other variables and git -c keys alone', () => {
    expect(shell('GIT_AUTHOR_NAME=Pat git commit -m x', 'builder').allow).toBe(true);
    expect(shell('git -c user.name=Pat commit -m x', 'builder').allow).toBe(true);
    expect(shell('gh auth status', 'builder').allow).toBe(true);
  });
});

describe('tester', () => {
  it('merges but does not commit or push', () => {
    expect(shell('git merge origin/main', 'tester').allow).toBe(true);
    expect(shell('git commit -m x', 'tester')).toMatchObject({ rule: 'tester' });
    expect(shell('git push origin topic', 'tester')).toMatchObject({ rule: 'tester' });
  });
});

describe('read-only', () => {
  it('denies a config write, a redirect and the inner touch of a substitution', () => {
    expect(shell('git config user.name Pat', 'read-only')).toMatchObject({ rule: 'read-only' });
    expect(shell('ls > out.txt', 'read-only')).toMatchObject({ rule: 'read-only' });
    const touched = shell('echo "$(touch x)"', 'read-only');
    expect(touched).toMatchObject({ rule: 'read-only' });
    expect(touched.allow ? '' : touched.reason).toContain('touch');
  });

  it('reads its allowlist from READ_ONLY_COMMANDS', () => {
    expect(READ_ONLY_COMMANDS).toEqual(expect.arrayContaining(['git status', 'gh pr view', 'rg', 'Get-Content']));
    for (const entry of READ_ONLY_COMMANDS) {
      const line = entry === 'gh api' ? 'gh api repos/o/r' : entry;
      expect(shell(line, 'read-only', entry.startsWith('Get-') || entry.includes('-Path') ? 'powershell' : 'bash')).toEqual({ allow: true });
    }
  });

  it('denies computed arguments to git and gh', () => {
    expect(shell('git show "$SHA"', 'read-only')).toMatchObject({ rule: 'read-only' });
    expect(shell('cat "$FILE"', 'read-only').allow).toBe(true);
  });
});

describe('ceo', () => {
  it('has no shell at all', () => {
    expect(shell('echo hi', 'ceo')).toMatchObject({ allow: false, rule: 'ceo' });
    expect(shell('Get-Location', 'ceo', 'powershell')).toMatchObject({ allow: false, rule: 'ceo' });
  });
});

describe('MCP', () => {
  it.each(['builder', 'tester', 'read-only', 'ceo'] as const)('allows the office tools and denies GitHub merges for %s', (kind) => {
    expect(mcp(kind, 'office', 'create_issue').allow).toBe(true);
    expect(mcp(kind, 'github', 'merge_pull_request')).toMatchObject({ allow: false, rule: 'R5' });
    expect(mcp(kind, 'github', 'create_pull_request_review')).toMatchObject({ allow: false, rule: 'R5' });
    expect(mcp(kind, 'github', 'push_files')).toMatchObject({ allow: false, rule: 'R5' });
    expect(mcp(kind, 'github', 'create_or_update_file')).toMatchObject({ allow: false, rule: 'R5' });
    expect(mcp(kind, 'github', 'delete_file')).toMatchObject({ allow: false, rule: 'R5' });
    expect(mcp(kind, 'github', 'get_issue').allow).toBe(true);
  });

  it('tells only builders to push instead', () => {
    expect(mcp('builder', 'github', 'merge_pull_request')).toMatchObject({ reason: expect.stringContaining('Push your branch') });
    expect(mcp('tester', 'github', 'merge_pull_request')).toMatchObject({ reason: expect.stringContaining('QA verdict') });
    expect(mcp('ceo', 'github', 'merge_pull_request')).toMatchObject({ reason: expect.stringContaining('office tools') });
  });

  it('denies other write tools for every kind but builders', () => {
    expect(mcp('builder', 'github', 'create_issue').allow).toBe(true);
    for (const tool of ['create_issue', 'update_issue', 'delete_branch', 'add_issue_comment', 'submit_pending', 'request_copilot_review', 'fork_repository', 'merge_branch', 'push_x']) {
      expect(mcp('tester', 'github', tool)).toMatchObject({ allow: false, rule: 'tester' });
      expect(mcp('read-only', 'github', tool)).toMatchObject({ allow: false, rule: 'read-only' });
      expect(mcp('ceo', 'github', tool)).toMatchObject({ allow: false, rule: 'ceo' });
    }
  });
});

describe('checkToolCalls', () => {
  it('returns the first denial and allows other tools', () => {
    const calls: ToolCall[] = [
      { kind: 'other', name: 'WebFetch' },
      { kind: 'shell', shell: 'bash', command: 'npm test' },
      { kind: 'shell', shell: 'bash', command: 'git push --force origin main' },
      { kind: 'shell', shell: 'bash', command: 'gh pr merge 7' },
    ];
    expect(checkToolCalls(posixRules('builder'), calls, 'linux')).toMatchObject({ allow: false, rule: 'R1' });
    expect(checkToolCalls(posixRules('builder'), calls.slice(0, 2), 'linux')).toEqual({ allow: true });
    expect(checkToolCalls(posixRules('builder'), [], 'linux')).toEqual({ allow: true });
  });

  it('starts every denial reason with "Office rule:"', () => {
    const verdicts: Verdict[] = [
      ...OFFICE_RULE_SAMPLES.map((row) => shell(row.command, row.kind, row.shell)),
      write(posixRules('builder'), '/etc/passwd', 'linux'),
      write(posixRules('builder'), '/work/app/vendor-main/x', 'linux'),
      write(posixRules('builder'), '~/x', 'linux'),
      write(posixRules('read-only'), 'x', 'linux'),
      write(posixRules('ceo'), 'x', 'linux'),
      mcp('builder', 'github', 'merge_pull_request'),
      mcp('tester', 'github', 'create_issue'),
      mcp('ceo', 'github', 'create_issue'),
      mcp('read-only', 'github', 'create_issue'),
      shell('eval "git push"', 'read-only'),
    ];
    const reasons = verdicts.flatMap((verdict) => (verdict.allow ? [] : [verdict.reason]));
    expect(reasons.length).toBeGreaterThan(100);
    // What to do instead is the reason's last sentence.
    for (const reason of reasons) expect(reason).toMatch(/^Office rule: \S.*\. [A-Z][^.]*.*\.$/s);
  });
});

describe('GUARDED_COMMAND_SOURCE', () => {
  const guarded = new RegExp(GUARDED_COMMAND_SOURCE, 'i');

  it.each([
    'eval "git push"', 'eval "Git Merge x"', 'eval "gh pr review"', 'iex "gh release create"', 'eval "gh workflow run x"',
    'eval "git commit"', 'eval "git credential fill"', 'eval "git -c core.hooksPath=x"', 'eval "export GIT_CONFIG_COUNT=1"',
    'eval "$GH_TOKEN"', 'eval "$GITHUB_TOKEN"', 'eval "GH_CONFIG_DIR=x"', 'eval "GIT_ASKPASS=x"', 'eval "gh api x"',
    'eval "gh auth token"', 'eval "graphql"', 'eval "gh alias set p \'pr merge\'"', 'eval "git remote add --mirror=push b u"',
    'eval "gh ssh-key add k"', 'eval "gh repo deploy-key add k"', 'eval "HOME=/tmp/h gh pm 5"',
    "iex '$env:APPDATA = \"x\"; gh pm 5'", 'eval "export XDG_CONFIG_HOME=/tmp/x"',
    "[Environment]::SetEnvironmentVariable('HOME', 'C:\\tmp\\e'); git zz", "[Console]::Out.Flush(); Set-Item Env:HOMEPATH '\\tmp'",
    'select HOME in /tmp/e; do git zz; break; done', 'unset -v USERPROFILE; eval x', 'env -u APPDATA gh zz', "bash -c 'HOME=/tmp/e git zz'",
    'eval "A=1 HOMEDRIVE=C: git zz"', ': ${XDG_CONFIG_HOME=/tmp/e}; eval x', 'eval "read -r HOME < f"', 'eval "printf -v HOME %s x"',
  ])('matches %s', (line) => {
    expect(guarded.test(line)).toBe(true);
  });

  it.each([
    'eval "npm test"', 'eval "git status"', 'eval "pushd x"', 'eval "gh pr view"', 'eval "cat $HOME/.npmrc"',
    "$appData = [Environment]::GetFolderPath('ApplicationData'); Get-ChildItem (Join-Path $appData 'npm')",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8; $appData = $env:APPDATA; Get-ChildItem "$appData\\npm"',
    'ls "$(dirname "$(command -v node)")"; echo "HOME=$HOME"', 'for ((i = 0; i < 3; i++)); do docker run --rm -e HOME=/tmp node:24 node -v; done',
    "find . -name '*.sh' -exec grep -n 'HOME=' {} +",
  ])('passes %s', (line) => {
    expect(guarded.test(line)).toBe(false);
  });
});

describe('denialLine', () => {
  it("draws a denial like cliRunner's error lines", () => {
    expect(denialLine('Office rule: no.')).toBe('  ⎿ ⛔ Office rule: no.');
  });
});
