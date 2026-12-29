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
  UNREADABLE_LINE_LIMIT,
  type Verdict,
} from './officeRules.ts';
import { OFFICE_RULE_SAMPLES, SAMPLE_OFFICE } from './officeRules.samples.ts';

const posixRules = (kind: RulesKind, overrides: Partial<OfficeRules> = {}): OfficeRules => ({
  kind,
  defaultBranch: 'main',
  workDir: '/work/app',
  writable: kind === 'builder' || kind === 'tester' ? ['/tmp/machine'] : [],
  readOnlyDirs: ['/work/app/vendor-main'],
  ...overrides,
});

const winRules = (kind: RulesKind, overrides: Partial<OfficeRules> = {}): OfficeRules => ({
  kind,
  defaultBranch: 'main',
  workDir: 'C:\\Desk\\app',
  writable: kind === 'builder' || kind === 'tester' ? ['C:\\Temp\\machine'] : [],
  readOnlyDirs: ['C:\\Desk\\app\\linked-main'],
  ...overrides,
});

const shell = (command: string, kind: RulesKind, shellName: 'bash' | 'powershell' | 'windows' = 'bash', overrides: Partial<OfficeRules> = {}): Verdict =>
  checkToolCalls(posixRules(kind, overrides), [{ kind: 'shell', shell: shellName, command }], 'linux', SAMPLE_OFFICE);

const write = (rules: OfficeRules, target: string, platform: NodeJS.Platform): Verdict =>
  checkToolCalls(rules, [{ kind: 'write', path: target }], platform);

const mcp = (kind: RulesKind, server: string, tool: string): Verdict =>
  checkToolCalls(posixRules(kind), [{ kind: 'mcp', server, tool }], 'linux');

const web = (kind: RulesKind, text: string, code = false, office = SAMPLE_OFFICE): Verdict => checkToolCalls(posixRules(kind), [{ kind: 'web', text, code }], 'linux', office);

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
  const base = { defaultBranch: 'main', workDir: '/work/app', temp: '/tmp/machine', readOnlyDirs: ['/work/linked'] };

  it('gives builders the temp folder', () => {
    expect(sessionRules({ ...base, role: 'agent', task: 'issue' })).toEqual({
      kind: 'builder', defaultBranch: 'main', workDir: '/work/app', writable: ['/tmp/machine'], readOnlyDirs: ['/work/linked'],
    });
  });

  it('gives testers the temp folder too', () => {
    const rules = sessionRules({ ...base, role: 'agent', task: 'qa' });
    expect(rules.kind).toBe('tester');
    expect(rules.writable).toEqual(['/tmp/machine']);
  });

  it('leaves writable empty without a temp folder', () => {
    expect(sessionRules({ ...base, role: 'agent', task: null, temp: null }).writable).toEqual([]);
  });

  it('gives the CEO nothing writable', () => {
    expect(sessionRules({ ...base, role: 'ceo' })).toMatchObject({ kind: 'ceo', writable: [] });
  });
});

describe('officeRulesSchema', () => {
  const shared = { defaultBranch: 'main', workDir: 'C:\\Desk\\app', temp: 'C:\\Temp\\m', readOnlyDirs: ['C:\\Desk\\linked'] };
  const kinds: OfficeRules[] = [
    sessionRules({ ...shared, role: 'agent', task: 'issue' }),
    sessionRules({ ...shared, role: 'agent', task: 'qa' }),
    { kind: 'read-only', defaultBranch: '', workDir: '/work/app', writable: [], readOnlyDirs: [] },
    sessionRules({ ...shared, role: 'ceo' }),
  ];

  it('takes the rules saved with a CLI while the CEO still had a notes file of its own', () => {
    const [, , , ceo] = kinds;
    expect(officeRulesSchema.parse({ ...ceo, notesFile: 'C:\\Office\\NOTES.md' })).toEqual(ceo);
  });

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

  it('lets the CEO write nothing, their notes included', () => {
    for (const target of ['C:\\Desk\\app\\NOTES.md', 'NOTES.md', 'C:\\Temp\\machine\\x', '']) expect(write(winRules('ceo'), target, 'win32')).toMatchObject({ allow: false, rule: 'ceo' });
    const denied = write(posixRules('ceo'), '/work/app/NOTES.md', 'linux');
    expect(denied).toMatchObject({ allow: false, rule: 'ceo', reason: expect.stringContaining('mcp__office__save_notes') });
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

describe('variables the git guard sets or removes (D34)', () => {
  const variables = [
    'GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_SSH_VARIANT', 'SSH_AUTH_SOCK', 'SSH_ASKPASS', 'GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE',
    'GH_PROMPT_DISABLED', 'GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'VSCODE_GIT_ASKPASS_NODE',
    'VSCODE_GIT_ASKPASS_MAIN', 'VSCODE_GIT_IPC_HANDLE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM',
  ];
  const changes = (name: string) => [
    { command: `${name}=x git push origin HEAD`, shell: 'bash' },
    { command: `export ${name}=x`, shell: 'bash' },
    { command: `env -u ${name} git fetch`, shell: 'bash' },
    { command: `unset ${name}`, shell: 'bash' },
    { command: `$env:${name} = 'x'`, shell: 'powershell' },
    { command: `Remove-Item Env:${name}`, shell: 'powershell' },
  ] as const;

  it.each(variables.flatMap(changes))('refuses $shell: $command', (row) => {
    for (const kind of ['builder', 'tester', 'read-only'] as const) {
      expect(shell(row.command, kind, row.shell)).toMatchObject({ allow: false, rule: 'R3' });
    }
  });

  it.each(variables)('refuses to set %s in a line it cannot read', (name) => {
    expect(shell(`eval "${name}=x git fetch"`, 'builder')).toMatchObject({ allow: false, rule: 'R3' });
    expect(shell(`iex "$x"; $env:${name.toLowerCase()} = 'x'`, 'tester', 'powershell')).toMatchObject({ allow: false, rule: 'tester' });
  });

  it.each(variables)('lets %s be read', (name) => {
    expect(shell(`test -n "$${name}" && echo "\${${name}:-none}"`, 'builder')).toEqual({ allow: true });
    expect(shell(`Write-Output $env:${name}; Get-Item Env:${name}`, 'tester', 'powershell')).toEqual({ allow: true });
  });

  it.each(['FOO', 'MY_GH_HOST', 'GIT_SSHX', 'SSH_AUTH_SOCKET', 'VSCODE_GIT_ASK'].flatMap(changes))('allows $shell: $command', (row) => {
    expect(shell(row.command, 'builder', row.shell)).toEqual({ allow: true });
  });

  it('allows an unrelated variable in a line it cannot read', () => {
    expect(shell('eval "MY_GH_HOST=x npm test"', 'builder')).toEqual({ allow: true });
  });

  it.each([
    ['export GIT_TERMINAL_PROMPT=0; for i in {1..3}; do git fetch origin && break; done', 'bash'], ['export GIT_TERMINAL_PROMPT=0; git fetch; files=(a b)', 'bash'],
    ['export GH_PROMPT_DISABLED="1"; prs=(1 2); gh pr list', 'bash'], ["files=(a b); git fetch; export GCM_INTERACTIVE='never'", 'bash'],
    ["$env:GIT_TERMINAL_PROMPT = '0'; for ($i = 0; $i -lt 3; $i++) { git fetch origin }", 'powershell'], ['files=(a); GIT_TERMINAL_PROMPT=0', 'bash'],
    ['switch ($x) { 1 {$env:GH_PROMPT_DISABLED=1} }; gh pr list', 'powershell'],
  ] as const)("allows the office's own settings in a line it cannot read: %s", (command, shellName) => {
    for (const kind of ['builder', 'tester'] as const) expect(shell(command, kind, shellName)).toEqual({ allow: true });
  });

  it.each([
    'files=(a); GIT_TERMINAL_PROMPT=1 git fetch', 'files=(a); GIT_TERMINAL_PROMPT=01 git fetch', 'files=(a); GCM_INTERACTIVE=always git fetch',
    'files=(a); GH_PROMPT_DISABLED= gh pr list', 'files=(a); unset GIT_TERMINAL_PROMPT; git fetch', 'files=(a); GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=x git fetch',
  ])('refuses other values there: %s', (command) => {
    expect(shell(command, 'builder')).toMatchObject({ allow: false, rule: 'R3' });
  });
});

describe('words that become several', () => {
  const reasonOf = (command: string, kind: RulesKind, shellName: 'bash' | 'powershell' = 'bash'): string => {
    const verdict = shell(command, kind, shellName);
    return verdict.allow ? 'allowed' : verdict.reason;
  };

  it('says which value to quote', () => {
    expect(reasonOf('git -C $D status', 'builder')).toContain('$D isn\'t quoted, so it can become several words');
    expect(reasonOf('git -C $D status', 'builder')).toContain('Put double quotes around it ("$D") instead.');
    expect(reasonOf('gh api repos/$OWNER/$REPO/pulls', 'tester')).toContain('Put double quotes around each ("$OWNER", "$REPO") instead.');
    expect(reasonOf('git commit -m $MSG', 'builder')).toContain('Put double quotes around it ("$MSG") instead, or put file and ref names after --.');
  });

  // Each value the denial names, replaced by the form it gives.
  it.each([
    ['git -C $D status', 'bash'], ['git --git-dir=$D/.git --work-tree=$D status', 'bash'], ['gh api repos/$OWNER/$REPO/pulls --jq $FILTER', 'bash'],
    ['gh api repos/o/r/pulls/88/reviews --jq \'.[] | select(.user.login=="\'$ME\'")\'', 'bash'],
    ['gh api repos/o/r/pulls --jq \'.[] as $x | select($x.head.ref=="\'$BRANCH\'")\'', 'bash'],
    ['gh api x --jq \'.check_runs[] | select(.conclusion=="failure" and .head_sha=="\'$SHA\'") | .name\'', 'bash'],
    ['gh api repos/kingpeti/VisualFactory/commits/$HEAD_SHA/check-runs?per_page=100&filter=latest'.replace('&', '%26'), 'bash'],
    ['git commit -m \'fix: "\'$NAME\'" is kept\'', 'bash'], ['git clone $URL $DIR', 'bash'], ['gh api repos/o/r/commits/$(git rev-parse HEAD)', 'bash'],
    ['git push origin \x60git rev-parse HEAD\x60:refs/heads/x', 'bash'], ['timeout $T git status', 'bash'], ['env A=$X B=$Y gh pr view 7', 'bash'],
    ['gh pr -R $R view 7', 'bash'], ['$dir = Get-Location; git -C $dir status', 'powershell'], ['git -C (Get-Location) status', 'powershell'],
    ['git -C $repo.Path status', 'powershell'], ['$n = ls; gh api $n', 'powershell'],
  ] as const)('allows what its denial suggests: %s', (command, shellName) => {
    const [, names, forms] = /^Office rule: (.*?) (?:isn't|aren't) quoted.*\((".*")\) instead/s.exec(reasonOf(command, 'builder', shellName)) ?? [];
    expect(names).toBeDefined();
    const quoted = forms.split(', ');
    const start = command.search(/\b(?:git|gh|timeout|env) /);
    const followed = names.split(', ').reduce((line, name, index) => line.replaceAll(name, () => quoted[index]), command.slice(start));
    expect(shell(command.slice(0, start) + followed, 'builder', shellName), followed).toEqual({ allow: true });
  });

  it('gives a way out that works where quotes do not', () => {
    for (const [command, shellName] of [
      ['git -C "$@" status', 'bash'], ['git -C @dirs status', 'powershell'], ['cmd /c "for %i in (a b) do git -C %i status"', 'powershell'],
      ['ls | xargs git commit -m x', 'bash'], ['git push origin HEAD "--no-$X"', 'bash'], ['git "--$X" status', 'bash'],
    ] as const) {
      expect(reasonOf(command, 'builder', shellName)).toMatch(/Write the (?:words|option) out instead/);
      expect(reasonOf(command, 'builder', shellName)).not.toContain('Quote it');
    }
  });

  it('allows what its denials suggest', () => {
    for (const command of [
      'git -C "$D" status', 'git --git-dir="$D" status', 'gh api "repos/o/r/pulls/$N"', 'git commit -m "$MSG"',
      'git commit -m x -- $FILES', 'git push origin -- $BRANCH', 'ls | xargs git commit -m x --', 'gh pr -R "$R" view 7',
      'env "A=$X" git commit -m x', 'timeout "$T" git status',
    ]) expect(shell(command, 'builder'), command).toEqual({ allow: true });
    for (const command of ['git -C "$dir" status', 'git -C "$(Get-Location)" status', 'git -C "$($repo.Path)" status']) {
      expect(shell(command, 'builder', 'powershell'), command).toEqual({ allow: true });
    }
  });

  it('names a long value by its start', () => {
    const reason = reasonOf(`git commit -m $(printf '%s' '${'x'.repeat(500)}')`, 'builder');
    expect(reason).toContain("$(printf '%s' 'xxx");
    expect(reason.length).toBeLessThan(400);
  });

  it('keeps the rule a command is refused by anyway', () => {
    expect(shell('git push origin $B', 'tester')).toMatchObject({ rule: 'tester' });
    expect(shell('git -C $D push origin main', 'builder')).toMatchObject({ rule: 'R1' });
    expect(shell('git -C $D status', 'read-only')).toMatchObject({ rule: 'read-only' });
    expect(shell('gh $GROUP merge 7', 'builder')).toMatchObject({ rule: 'R5' });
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

it('keeps every kind in its own session and on its desk', () => {
  for (const kind of ['builder', 'tester', 'read-only', 'ceo'] as const) {
    expect(checkToolCalls(posixRules(kind), [{ kind: 'away', name: 'session_move' }], 'linux')).toMatchObject({ allow: false, rule: 'away', reason: expect.stringMatching(/^Office rule: session_move reaches other sessions/) });
  }
});

describe('MCP', () => {
  it("allows the office tools for the CEO, who has them, and takes a server of that name for anybody else's own", () => {
    expect(mcp('ceo', 'office', 'create_issue').allow).toBe(true);
    for (const kind of ['builder', 'tester', 'read-only'] as const) expect(mcp(kind, 'office', 'merge_pull_request')).toMatchObject({ allow: false, rule: 'R5' });
    expect(mcp('builder', 'office', 'read_document').allow).toBe(true);
  });

  it.each(['builder', 'tester', 'read-only', 'ceo'] as const)('denies GitHub merges for %s', (kind) => {
    expect(mcp(kind, 'github', 'merge_pull_request')).toMatchObject({ allow: false, rule: 'R5' });
    expect(mcp(kind, 'github', 'create_pull_request_review')).toMatchObject({ allow: false, rule: 'R5' });
    expect(mcp(kind, 'github', 'push_files')).toMatchObject({ allow: false, rule: 'R5' });
    expect(mcp(kind, 'github', 'create_or_update_file')).toMatchObject({ allow: false, rule: 'R5' });
    expect(mcp(kind, 'github', 'delete_file')).toMatchObject({ allow: false, rule: 'R5' });
    for (const tool of ['get_issue', 'get_pull_request_reviews', 'list_pull_request_review_comments']) expect(mcp(kind, 'github', tool).allow, tool).toBe(true);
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
  it.each(['', '  \n'])('refuse a call that names no command or file (%j)', (empty) => {
    for (const kind of ['builder', 'tester', 'read-only', 'ceo'] as const) {
      expect(shell(empty, kind)).toMatchObject({ allow: false });
      expect(write(posixRules(kind), empty, 'linux')).toMatchObject({ allow: false });
    }
  });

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
      mcp('builder', 'github', 'projects_write'),
      ...(['builder', 'tester', 'read-only', 'ceo'] as const).map((kind) => web(kind, 'http://localhost:4317/')),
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
    'case x in x) HOME=/tmp/x git p;; esac', 'coproc HOME=/tmp/x git p', 'if HOME=/tmp/x git p; then :; fi; eval :',
    '! HOME=/tmp/x git p; eval :', 'time HOME=/tmp/x git p; eval :', 'env --debug HOME=/tmp/x git p; eval :',
    'env -- HOME=/tmp/x git p; eval :', 'export -- HOME=/tmp/x; git p; eval :', 'bash -lc "HOME=/tmp/x git p"; eval :',
    "bash -c $'HOME=/tmp/x git p'; eval :", 'x=`HOME=/tmp/x git p`; eval :', 'set -a; : ${XDG_CONFIG_HOME:=/tmp/x}; git p; eval :',
    'cmd /c "set/p HOME=<x.txt&& git p"', "Set-Item Env:/HOME C:\\x; git p; iex x", "Set-Item Environment::HOME 'C:\\x'; git p; iex x",
    'Rename-Item Env:FOO -NewName HOME; git p; iex x', "$psi.EnvironmentVariables['HOME'] = 'C:\\x'; [Diagnostics.Process]::Start($psi)",
    "$psi.Environment['USERPROFILE'] = 'C:\\x'; [Diagnostics.Process]::Start($psi)",
    `eval 'unset "HOME"'`, `eval "env -u 'HOME' git p"`, `eval "read -r 'HOME' < f"`, `eval "printf -v 'HOME' %s x"`,
    // More than 8 prefix words match rather than pass; values are read as bash reads them.
    'A=1 B=1 C=1 D=1 E=1 F=1 G=1 H=1 I=1 J=1 HOME=/x git p; eval :', 'env -i -i -i -i -i -i -i -i -i HOME=/x git p; eval :',
    'unset a b c d e f g h i HOME; eval :', 'env a b c d e f g h i -u HOME git p; eval :', 'read -r a b c d e f g h i HOME < f; eval :',
    "A='x y' HOME=/z git p; eval :", 'A=$(id)x HOME=/z git p; eval :', 'A=${X:-(} HOME=/z git p; eval :', ': ${HOME:=/tmp/e}; eval x',
    // Quoted option values, brace expansion, redirects and option values before the name, any parameter order.
    `read -r -d ';' HOME < f; git q; eval "$Y"`, 'read -p "Dir (x): " HOME < f; git q; eval "$Y"', 'env -C "$(pwd)" -u HOME git q; eval "$Y"',
    'export {HOME=/tmp/h,A=1}; git q; eval "$Y"', 'env {A=1,HOME=/tmp/h} git q; eval "$Y"', '</dev/null HOME=/tmp/h git q; eval "$Y"',
    '2>&1 HOME=/x git p; eval :', 'env -u FOO HOME=/tmp/h git q; eval "$Y"', 'sudo -u root HOME=/x git p; eval :',
    'export HOME"=/tmp/h"; git q; eval "$Y"', "Start-Process git -ArgumentList q -Environment @{HOME='C:\\x'}",
    "$p = @{FilePath='git'; Environment=@{HOME='x'}}; Start-Process @p", 'Rename-Item -NewName HOME -Path Env:XFAKE; git q; iex $y',
    'rni Env:XFAKE -Force -N HOME; git q; iex $y', "$psi.Environment.HOME = 'x'; [Diagnostics.Process]::Start($psi)",
    'echo x\\\\; HOME=/x git p; eval :', 'A=$(date +%s) HOME=/x git p; eval :', 'A="$(git rev-parse HEAD)" HOME=/x git p; eval :',
    // Line continuations, ANSI-C and nested expansions, descriptor redirects, quoted or .exe names, env -S, shells by name.
    '. ./x; A=1 \\\nHOME=/x git p', '. ./x; \\\nHOME=/x git p', '. ./x; env \\\nHOME=/x git p', '. ./x; unset \\\nHOME; git p',
    ". ./x; A=$'\\'' HOME=/x git p", '. ./x; A=${X:-${Y}} HOME=/x git p', '. ./x; A=${X:- } HOME=/x git p',
    ". ./x; A=$(printf '%s\\n' x) HOME=/x git p", '. ./x; A=`echo a b`c HOME=/x git p', '. ./x; {fd}>/dev/null HOME=/x git p',
    '. ./x; 2>|/dev/null HOME=/x git p', '. ./x; "env" HOME=/x git p', '. ./x; env.exe HOME=/x git p', ". ./x; env -S'HOME=/x git p'",
    ". ./x; env -i --split-string 'HOME=/x git p'", "bash -o pipefail -c 'HOME=/x git p'; eval :", "bash -c -x 'HOME=/x; git p'; eval :",
    // wait -p, arithmetic and cmd's attached switch.
    '. ./x; sleep 1 & P=$!; wait -p HOME $P; git p', '. ./x; (( HOME = 5 )); git p', '. ./x; let "HOME += 1"; git p', 'set /aHOME=5& call %X%',
    // PowerShell: bound parameters, multiple assignment, foreach, New-Item, Start-Process with a variable, .NET keys.
    "iex '$null'; Set-Item -Path:Env:HOME -Value:C:\\x; git p", "iex '$null'; $env:HOME, $null = 'C:\\x', 0; git p",
    "iex '$null'; foreach ($env:HOME in 'C:\\x') { git p }", "iex '$null'; New-Item -Path Env: -Name HOME -Value C:\\x -Force; git p",
    'Start-Process git -ArgumentList q -Environment $envs; iex x', '$psi.Environment[$k] = "x"; [Diagnostics.Process]::Start($psi)',
    '$psi.Environment.Remove("USERPROFILE"); [Diagnostics.Process]::Start($psi)', '$psi.Environment.Clear(); [Diagnostics.Process]::Start($psi)',
    // Computed shells, quoted option values, option clusters, abbreviations, here-strings.
    "$SHELL -c 'HOME=/x git p'", "\"$SHELL\" -c 'A=1 HOME=/x git p'", "$(command -v bash) -c 'HOME=/x git p'",
    ". ./x; bash -o \"pipefail\" -c 'HOME=/x git p'", ". ./x; bash -ce 'HOME=/x git p'", ". ./x; env --sp='HOME=/x git p'",
    "bash <<< 'HOME=/x git p'",
    // `--` and redirects among a command's words, continuations straight after a command name.
    '. ./x; unset -- HOME; git p', '. ./x; env 2>/dev/null -u HOME git p', '. ./x; read -r <fk HOME; git p',
    '. ./x; printf 2>/dev/null -v HOME /x; git p', '. ./x; export\\\n HOME=/x; git p', '. ./x; let\\\n HOME=5; git p',
    '. ./x; for HOME \\\nin /x; do git p; done', '. ./x; (( \\HOME = 5 )); git p', '. ./x; let ++HOME; git p',
    ". ./x; let 'HOME=5'; git p", '. ./x; let "x = 1, HOME = 5"; git p',
    // PowerShell: computed Env: names, hashtables with a guarded key, more assignment targets, `start`, continuations.
    'Set-Item -Path "Env:$($kv.Key)" -Value $kv.Value; git p', "Start-Process git -Environment @{ PORT = '1'; HOME = 'C:\\x' }",
    "Start-Process git -Environment @{\n  PORT = '1'\n  HOME = 'C:\\x'\n}", "$p = @{ FilePath = 'git'; Environment = @{ HOME = 'x' } }",
    "$env:HOME, $a[0] = 'C:\\x', 0", "$env:HOME, [string[]]$a = 'C:\\x', 0", '$p = start git -Environment $vars -PassThru',
    // A value cmd pastes into git's options, subcommand or config key.
    'git config --file %V% x', 'git config --% --file %V% x', 'cmd /c "git config --global %K% x"', 'git config set --file=%V% x',
    'git config core.%K% x', 'git -C %D% status', 'git --git-dir=%D% log', 'git --no-pager -C x %ARGS%', 'C:\\git\\bin\\git.exe --% %ARGS%',
    'git -C a config -f b --type path %K:~0,4% x', 'cd x && "git" -C %D:a=b% status',
    "New-Item -Path Env: `\n  -Name HOME -Value C:\\x", 'set/aHOME=5& git p',
  ])('matches %s', (line) => {
    expect(guarded.test(line)).toBe(true);
  });

  it.each([
    'eval "npm test"', 'eval "git status"', 'eval "pushd x"', 'eval "gh pr view"', 'eval "cat $HOME/.npmrc"',
    "$appData = [Environment]::GetFolderPath('ApplicationData'); Get-ChildItem (Join-Path $appData 'npm')",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8; $appData = $env:APPDATA; Get-ChildItem "$appData\\npm"',
    'ls "$(dirname "$(command -v node)")"; echo "HOME=$HOME"', 'for ((i = 0; i < 3; i++)); do docker run --rm -e HOME=/tmp node:24 node -v; done',
    "find . -name '*.sh' -exec grep -n 'HOME=' {} +",
    `for v in HOME USERPROFILE HOMEDRIVE HOMEPATH APPDATA; do printf '%s=%s\\n' "$v" "\${!v}"; done`,
    'for page in home settings; do case $page in home) url=/;; *) url=/$page;; esac; curl -s "http://localhost:6301$url"; done',
    `"HOME=$env:HOME"; "USERPROFILE=$env:USERPROFILE"; [Environment]::GetFolderPath('UserProfile')`,
    "Invoke-RestMethod -Method Post -Uri http://localhost:6301/api/prefs -Body (@{home='dashboard'} | ConvertTo-Json)",
    'while IFS= read -r line; do case "$line" in *TODO*) echo "$line";; esac; done < home.md', 'source .env && npx vitest run -u home',
    "[Environment]::GetEnvironmentVariables(); [System.Environment]::GetFolderPath('UserProfile')",
    `printf 'USER=%s HOME=%s\\n' "$USER" "$HOME"; eval :`, "@{ home = 'x' } | ConvertTo-Json; iex x",
    // Options, a .env file and the end of $(..) start no command; Env: needs a drive of its own; .environment reads.
    '. "$NVM_DIR/nvm.sh" && docker run --rm --user $(id -u):$(id -g) -e HOME=/tmp -w /app node:20 npm test',
    'source .env && echo "node $(node -v) HOME=$HOME APPDATA=$APPDATA"', 'source .env && docker run \\\n  --rm -e HOME=/tmp \\\n  node:20 npm test',
    '$p = Start-Process npm -ArgumentList "test" -PassThru -Wait; Write-Host "exit $($p.ExitCode) HOME=$HOME"',
    'source .env && docker run --rm --env-file .env --rm -e HOME=/tmp node:20 npm test',
    'eval "$(fnm env)" && docker run --rm -v "$PWD/.env:/home/node/app/.env" app', 'source .env && rsync -avz dist/ preview-env:/home/app/',
    'source .env && jq ".containerDefinitions[0].environment[]" task.json', '$cfg = Get-Content app.json | ConvertFrom-Json; $cfg.environment["NODE_ENV"]',
    'source .env\nunset NODE_OPTIONS\nnpx vitest run -t "home page"', `trap 'echo "unset done, going home"' EXIT; npm test`,
    'source .env && echo -en "\\x1b[1mhome\\n"', 'source .env && go run . -env staging', 'ENVIRONMENT=prod npm start; eval :',
    'echo x\\; HOME=/x; eval :',
    // $env: paths aren't the Env: drive, echo's and grep's -en aren't -Environment, another tool's -c isn't a shell's.
    'Rename-Item -Path "$env:USERPROFILE\\Desktop\\a.txt" -NewName b.txt', 'Rename-Item "$env:TEMP\\home\\x.log" y.log',
    'ni -ItemType Directory -Path "$env:USERPROFILE\\home" -Force; iex x', "echo -en $'\\033[32mok\\033[0m\\n'",
    'source .env && grep -En $PATTERN src/*.ts', 'xcopy src %TEMP%\\src-backup /c /s /e /i /y /h /r /k /q /d',
    'source .env && git -C /c/w log --since=1.week --until=now --author=me --no-merges --first-parent --reverse --date=iso -n 100',
    'source .env && curl -c /tmp/cj -b /tmp/cj -s -S -f -L -X POST -H "Accept: application/json" -o /tmp/o.json http://localhost:4399/a',
    // .NET environment writes of other keys.
    '$psi = [Diagnostics.ProcessStartInfo]::new("node"); $psi.Environment["NODE_ENV"] = "test"; [Diagnostics.Process]::Start($psi)',
    '$psi.EnvironmentVariables["CI"] = "1"; $psi.Environment.Add("NODE_ENV", "test"); [Diagnostics.Process]::Start($psi)',
    'source .env && docker run \\\n  --rm -e HOME=/tmp node:20 npm test',
    // Reads of guarded names in grouping or arithmetic, and prose after let.
    '((Get-Item $env:USERPROFILE).CreationTime)', "[IO.File]::Exists((Join-Path $env:USERPROFILE '.npmrc'))",
    "source .env && python -c \"print((os.environ['USERPROFILE']))\"", 'let n=$(ls ~/AppData/Roaming/npm | wc -l); echo $n',
    "let free=$(df -k /home | tail -1 | awk '{print $4}')", 'eval "$(fnm env)" && git log --oneline --grep "let users pick a home page"',
    'eval "$(fnm env)" && node -e "let home = require(\'os\').homedir(); console.log(home)"',
    'Start-Process -FilePath dotnet -ArgumentList "run -env $stage" -NoNewWindow',
    // Other keys, other lists, npm's start, another tool's -c, a redirect's target, a harmless here-string.
    "Start-Process npm -ArgumentList 'run','dev' -Environment @{ NODE_ENV = 'development'; PORT = '6302' }",
    "Get-ChildItem $env:APPDATA, $env:LOCALAPPDATA -Include *.json | Select-Object FullName, @{n='KB';e={1}}",
    'source .env && npm start & echo -en $BANNER', 'source .env && $CURL -c /tmp/cj -b /tmp/cj -s -S -f -L -X POST -o /tmp/o http://localhost:4399/a',
    'source .env && read -r line < home.md', "bash <<< 'npm test'",
    // A pasted value elsewhere, and % that names no variable.
    'cd %DIR% && git status', 'git add %F%', 'git checkout %B%', 'git config user.name %N%', 'git config --global --type path user.name %N%',
    'source .env && git log --format=%h%x09%s', 'git --no-pager log --% --format=%h%x09%s', 'git config --get format.pretty; echo %h%x09%s',
    'source .env && git -C "$dir" status; date +%Y%m%d', 'digit -C %D% x', 'legit.sh --dir %D%', '%GIT% -C x status',
  ])('passes %s', (line) => {
    expect(guarded.test(line)).toBe(false);
  });

  it('refuses a line at the length cap unread', () => {
    expect(guarded.test('x'.repeat(UNREADABLE_LINE_LIMIT - 1))).toBe(false);
    expect(guarded.test('x'.repeat(UNREADABLE_LINE_LIMIT))).toBe(true);
    expect(shell(`source .env && node -e "${'x'.repeat(UNREADABLE_LINE_LIMIT)}"`, 'builder')).toMatchObject({ allow: false, rule: 'R3' });
  });

  it('stays fast on lines up to the length cap', () => {
    const started = performance.now();
    for (const unit of [
      ' -c', 'x=env ', 'for ', 'env ', 'read ', 'printf ', 'unset ', ' ;', 'ren env:a ', 'a.', ' \\', 'a=1;', '!a=1', ';a=${', ';a="\\"',
      'x=set/p ', 'env/', `${'A=1 '.repeat(9)}; `, '-``', '-$()', '-$(())', 'a=$()', '-`x`', 'a=`x`', '\n', ' \n\n', 'read "x ',
      'unset "a ', 'env -C "x ', '-en @', '.Environment[', '{a,', ')a=1 ', '$(id) ', '-u x ', '2>&1 ', 'a=1\\;', 'a=1\\\\;', '\\',
      'read x\\ ', ";A='\"\\'\"", '\\\n', ' \\\n', '((', 'let ', 'bash -x ', 'env -S', 'start -en ', 'ni env: ', '${ ', "$'",
      '/c /c +sh ', ',`ni', ' env\\\n', 'let a ', ' -Environment @{ a; ', 'env 2>a ', 'read <a b ', '$env:A, $b', '\\set/a', '$set/a',
      'git ', 'git -C ', ' -C', 'git -C x ', 'git config -f ', 'git config -f x ', 'git -x%', 'git %a', '% git -C %', 'git config --file=% ', 'GIT_TERMINAL_PROMPT ', 'GIT_TERMINAL_PROMPT= ', 'GCM_INTERACTIVE="never', 'git\\\n -a ',
    ]) {
      guarded.test(`eval : ; echo${unit.repeat(UNREADABLE_LINE_LIMIT)}`.slice(0, UNREADABLE_LINE_LIMIT - 1));
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('GraphQL queries', () => {
  it('reads -f=query= as gh does and strips an unclosed string in linear time', () => {
    expect(shell(`gh api graphql -f=query='mutation { mergePullRequest(input: {}) { clientMutationId } }'`, 'builder')).toMatchObject({ rule: 'R5' });
    expect(shell(`gh api graphql -if=query='mutation { addComment(input: {}) { clientMutationId } }'`, 'tester')).toMatchObject({ allow: false });
    expect(shell('gh api graphql -F=query=@q.graphql', 'builder')).toMatchObject({ rule: 'R5' });
    const started = performance.now();
    expect(shell(`gh api graphql -f query='{ a(x: "${'\\"'.repeat(20_000)} ) }'`, 'tester').allow).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('a Windows line whose shell nobody told', () => {
  const windows = (command: string, kind: RulesKind = 'builder') => shell(command, kind, 'windows');

  it('is refused for what PowerShell or bash would run', () => {
    expect(windows('git push origin main')).toMatchObject({ rule: 'R1' });
    expect(windows('if ($?) { git push origin main }')).toMatchObject({ rule: 'R1' });
    for (const command of ['GH_PROMPT_DISABLED=1 gh pr merge 5', 'test -f x && (gh pr merge 5)', 'for pr in 5 6; do gh pr merge $pr; done']) {
      expect(windows(command), command).toMatchObject({ allow: false });
    }
    expect(shell('GH_PROMPT_DISABLED=1 gh pr merge 5', 'builder', 'powershell').allow).toBe(true); // what only bash gives away
    expect(windows('X=1 git commit -m x', 'tester')).toMatchObject({ rule: 'tester' });
    // What else is in a line with a here-string or a carried-on command is still read as bash too.
    for (const command of ["X=1 gh pr merge 5 # @'\n", ...["'x@'", "' @'", '" @\'"', "ok # @'"].map((text) => `echo ${text}\nX=1 gh pr merge 5\n'@'`), "echo @'\nfix\n'@\nX=1 gh pr merge 5", 'X=1 gh pr merge 5 `\n  --squash']) {
      expect(windows(command), command).toMatchObject({ rule: 'R5' });
    }
  });

  it("isn't refused for how another shell would read what only PowerShell has", () => {
    for (const command of [
      'git commit -m $message',
      'git -C $env:REPO status',
      'gh api repos/$owner/$repo/pulls',
      'git log --format="%h %an %s" -5',
      "git commit -m 'add a -n flag | git push --force & co'",
      "git commit -m @'\nfix: don't stop\n\ngit push --force dropped it, so it isn't used\n'@",
      "git commit -m \"it's\" -m @'\nit doesn't\n\ngit push --force\n'@",
      "# don't squash\ngit commit -m @'\nit doesn't\n\ngit push --force\n'@",
      'gh pr create --title Docs --body @"\r\nIt\'s this:\r\n\r\ngh pr merge 5\r\n"@',
      "gh api --method POST `\n  /repos/acme/todo/issues/42/comments `\n  -f body='Done'",
      'gh api graphql -F n=57 -f query="query(`$n: Int!) { viewer { login } }"',
    ]) {
      expect(windows(command), command).toEqual({ allow: true });
    }
  });

  it('takes no time that grows with the square of its length', () => {
    for (const line of [`<#\n${"@'\n".repeat(60_000)}#>\necho ok`, `echo ok # ${"@'`\"".repeat(60_000)}`]) {
      const start = performance.now();
      const { allow } = windows(line);
      expect(performance.now() - start, line.slice(0, 20)).toBeLessThan(2_000); // the first took 10 seconds and more
      expect(allow, line.slice(0, 20)).toBe(true);
    }
  });

  it('gets the verdict of PowerShell for every line of its own', () => {
    for (const { command, kind, allow } of OFFICE_RULE_SAMPLES.filter((row) => row.shell === 'powershell')) expect(windows(command, kind).allow, `${kind}: ${command}`).toBe(allow);
  });
});

describe("the office's own address", () => {
  it('is refused to every kind, with what to do instead and no more than the host', () => {
    expect(web('builder', 'http://localhost:4317/api/hooks/secret?x=secret')).toEqual({ allow: false, rule: 'office', reason: "Office rule: agents don't call the office itself (localhost:4317): merges, approvals and messages are the manager's, and an app or demo office you start has a port of its own. Say what you need in your final message instead." });
    expect(web('tester', 'http://localhost:4317')).toMatchObject({ rule: 'office', reason: expect.stringContaining('Put what you found in your QA verdict instead.') });
    expect(web('ceo', 'http://localhost:4317')).toMatchObject({ rule: 'office', reason: expect.stringContaining('Use the office tools') });
    expect(web('tester', 'http://localhost:4317/preview/6301/about')).toEqual({ allow: false, rule: 'office', reason: "Office rule: localhost:4317 is the office's own address, also for a preview. Open the preview at http://localhost:6301/about instead." });
  });

  it('counts in code for a page only where it asks for it, and not at all without an office', () => {
    expect(web('tester', "() => fetch('http://localhost:4317/api/state')", true)).toMatchObject({ rule: 'office' });
    expect(web('tester', "() => document.title + ' http://localhost:4317'", true)).toEqual({ allow: true });
    expect(web('tester', 'http://localhost:6301/')).toEqual({ allow: true });
    expect(checkToolCalls(posixRules('builder'), [{ kind: 'web', text: 'http://localhost:4317', code: false }, { kind: 'shell', shell: 'bash', command: 'curl localhost:4317' }], 'linux')).toEqual({ allow: true });
  });

  it('comes after the reason a line is refused for anyway', () => {
    expect(shell('git push origin main && curl localhost:4317', 'builder')).toMatchObject({ rule: 'R1' });
    expect(shell('eval "git push"; curl localhost:4317', 'builder')).toMatchObject({ rule: 'R3' });
    expect(shell('case $x in a) curl localhost:4317;; esac', 'builder')).toMatchObject({ rule: 'office' });
  });
});

it('GitHub project boards are read, not changed, through an MCP server', () => {
  for (const kind of ['builder', 'tester', 'read-only', 'ceo'] as const) {
    for (const tool of ['projects_write', 'update_project_item', 'add_project_item', 'delete_project_item', 'create_project']) expect(mcp(kind, 'github', tool), tool).toMatchObject({ rule: 'R6', reason: expect.stringContaining('project boards') });
    for (const tool of ['projects_get', 'projects_list', 'list_project_items', 'get_project']) expect(mcp(kind, 'github', tool), tool).toEqual({ allow: true });
  }
  expect(mcp('builder', 'github', 'create_projection')).toEqual({ allow: true });
  // Other servers' projects are no boards, but by GitHub's own names one is.
  for (const server of ['linear', 'neon']) for (const tool of ['create_project', 'update_project', 'delete_project']) expect(mcp('builder', server, tool), server).toEqual({ allow: true });
  expect(mcp('builder', 'gh', 'update_project_item')).toMatchObject({ rule: 'R6' });
});

describe('denialLine', () => {
  it("draws a denial like cliRunner's error lines", () => {
    expect(denialLine('Office rule: no.')).toBe('  ⎿ ⛔ Office rule: no.');
  });
});
