import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { boxVersions, ceoCliChoice, CLIS, CODEX_HOOK_EVENTS, codexFailure, codexHookArgs, codexHookCommand, codexHookTrust, codexServersOff, codexVersionProblem, conversationCli, CROSS_TURN_TOOLS, hookReviewKey, interruptions, launchArgs, localUrl, managerQuestion, nextSession, oneAtATime, screenSince, signedOutScreen, startupKey, trustKey, unwrapCmdShim, type LaunchContext } from './clis.ts';
import { READ_BYTES } from './ceoFiles.ts';
import { CLAUDE_CEO_DENIED_TOOLS, codexAgentArgs, codexCeoArgs, OPENCODE_HELPER, opencodeCeoPermissions, opencodePermissions } from '#rules/cliRules.ts';
import { sessionRules } from '#rules/officeRules.ts';
import { LOCAL_PROVIDERS } from '#shared/models.ts';
import { describeOfficeTool, describeTool, newScreenshots, screenshotFile, summariseResult } from './agentRunner.ts';
import { cliChoice } from '#core/restInput.ts';
import { versionAtLeast } from '#core/versions.ts';

const dir = path.join(os.tmpdir(), 'npm-global');

describe('unwrapCmdShim', () => {
  it('runs node on the script a node shim points at, keeping its node flags', () => {
    const shim = [
      '@ECHO off',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ')',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" --no-warnings=DEP0040 "%dp0%\\node_modules\\@acme\\cli\\bin\\cli.js" %*',
    ].join('\r\n');
    expect(unwrapCmdShim(path.join(dir, 'cli.cmd'), shim)).toEqual({ file: process.execPath, args: ['--no-warnings=DEP0040', path.join(dir, 'node_modules\\@acme\\cli\\bin\\cli.js')] });
  });

  it('runs the executable an exe shim points at', () => {
    const shim = '@ECHO off\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*\r\n';
    expect(unwrapCmdShim(path.join(dir, 'opencode.cmd'), shim)).toEqual({ file: path.join(dir, 'node_modules\\@opencode\\cli\\bin\\opencode.exe'), args: [] });
  });

  it('gives up on shims it does not recognise', () => {
    expect(unwrapCmdShim(path.join(dir, 'x.cmd'), '@echo off\r\necho hi\r\n')).toBeNull();
  });
});

describe('trustKey', () => {
  it("moves Claude Code's trust question off its default \"No, exit\", then confirms \"Yes\"", () => {
    const question = (selected: 'no' | 'yes') =>
      [
        'Accessing workspace:',
        'C:\\Users\\me\\.cubefarm\\workspaces\\me__app\\desks\\ada-01df',
        'Quick safety check: Is this a project you created or one you trust?',
        "Claude Code'll be able to read, edit, and execute files here.",
        selected === 'no' ? '❯ No, exit' : '  No, exit',
        selected === 'yes' ? '❯ Yes, I trust this folder' : '  Yes, I trust this folder',
        'Enter to confirm · Esc to cancel',
      ].join('\n');
    expect(trustKey(question('no'))).toBe('down');
    expect(trustKey(question('yes'))).toBe('enter');
  });

  it("confirms Codex's trust question, whose first option is yes", () => {
    const screen = ['> You are in C:\\desk', '  Do you trust the contents of this directory?', '› 1. Yes, continue', '  2. No, quit'].join('\n');
    expect(trustKey(screen)).toBe('enter');
  });

  it("reads Claude Code's selection, not a previous Codex session's prompt above the question", () => {
    const screen = [
      '› Ask Codex to do anything',
      '── Codex session ended ──',
      'Accessing workspace:',
      'Quick safety check: Is this a project you created or one you trust?',
      '❯ No, exit',
      '  Yes, I trust this folder',
    ].join('\n');
    expect(trustKey(screen)).toBe('down');
  });

  it('reads the last trust question when an earlier one is still on screen', () => {
    const question = (selected: 'no' | 'yes') =>
      [
        'Quick safety check: Is this a project you created or one you trust?',
        selected === 'no' ? '❯ No, exit' : '  No, exit',
        selected === 'yes' ? '❯ Yes, I trust this folder' : '  Yes, I trust this folder',
      ].join('\n');
    expect(trustKey([question('no'), '(the office restarted)', question('yes')].join('\n'))).toBe('enter');
  });

  it('leaves every other screen alone', () => {
    expect(trustKey('❯ Try "refactor <filepath>"')).toBeNull();
  });
});

describe('managerQuestion', () => {
  it("names the questions about a resumed session that are the manager's to answer", () => {
    const idle = [
      'Resume this conversation?',
      'This conversation has been inactive for 2 hours and is 180k tokens long.',
      'Resuming it will use about 12% of your 5-hour usage limit.',
      'Your unsent message will still be there after you answer.',
    ].join('\n');
    expect(managerQuestion(idle)).toBe('idle resume');
    expect(managerQuestion('This session belongs to another account, so nothing was sent. Send a message to choose which account to use.')).toBe('other account');
    expect(managerQuestion('❯ Fix the failing test')).toBeNull();
  });
});

describe('hookReviewKey', () => {
  const review = (selected: 1 | 3) =>
    ['  Hooks need review', '  5 hooks are new or changed.', `${selected === 1 ? '›' : ' '} 1. Review hooks`, '  2. Trust all and continue', `${selected === 3 ? '›' : ' '} 3. Continue without trusting (hooks won't run)`].join('\n');

  it("goes on without the office's hooks, leaving trust to the manager", () => {
    expect(hookReviewKey(review(1))).toBe('down');
    expect(hookReviewKey(review(3))).toBe('enter');
    expect(hookReviewKey('› Ask Codex to do anything')).toBeNull();
  });
});

describe('startupKey', () => {
  it('answers the hooks review before a trust question still on screen above it, never trusting all hooks', () => {
    const screen = (selected: 2 | 3) => [
      'Do you trust the contents of this directory?',
      '› 1. Yes, continue',
      '  2. No, quit',
      '  Hooks need review',
      '  1. Review hooks',
      `${selected === 2 ? '›' : ' '} 2. Trust all and continue`,
      `${selected === 3 ? '›' : ' '} 3. Continue without trusting (hooks won't run)`,
    ].join('\n');
    expect(trustKey(screen(2))).toBe('enter'); // the live menu's "Trust all" reads as a yes to trustKey alone
    expect(startupKey(screen(2))).toBe('down');
    expect(startupKey(screen(3))).toBe('enter');
  });

  it('answers a trust question below a hooks review left on screen', () => {
    const screen = (selected: 'no' | 'yes') => [
      '  Hooks need review',
      '  1. Review hooks',
      '  2. Trust all and continue',
      "› 3. Continue without trusting (hooks won't run)",
      'Quick safety check: Is this a project you created or one you trust?',
      selected === 'no' ? '❯ No, exit' : '  No, exit',
      selected === 'yes' ? '❯ Yes, I trust this folder' : '  Yes, I trust this folder',
    ].join('\n');
    expect(hookReviewKey(screen('yes'))).toBeNull();
    expect(startupKey(screen('yes'))).toBe('enter');
    expect(startupKey(screen('no'))).toBe('down');
  });

  it('answers a trust question when there is no hooks review', () => {
    expect(startupKey(['Quick safety check: Is this a project you created or one you trust?', '❯ No, exit', '  Yes, I trust this folder'].join('\n'))).toBe('down');
    expect(startupKey('❯ Try "refactor <filepath>"')).toBeNull();
  });

  describe("Claude Code's question about a folder it was started with (2.1.326 and later)", () => {
    const floor = 'C:\\Users\\me\\My Projects\\a-rather-long-repository\\main';
    /** Text in rows of at most `width` (a terminal's columns less the question's border), broken at spaces, long words cut. */
    const inRows = (text: string, width: number) => {
      const rows: string[] = [];
      let row = '';
      for (const word of text.split(' ')) {
        for (const part of word.match(new RegExp(`.{1,${width}}`, 'g')) ?? []) {
          if (row && row.length + 1 + part.length > width) {
            rows.push(row);
            row = part;
          } else row = row ? `${row} ${part}` : part;
        }
      }
      return [...rows, row];
    };
    // As 2.1.345 draws it: the title, the folder as given, a note when the folder is inside a repository, the question,
    // each wrapped to the terminal's width.
    const question = (selected: 'no' | 'yes', { folder = floor, title = 'Adding a new directory:', note = '', width = 118 } = {}) =>
      [
        ...[title, folder, note, "This session hasn't worked here before. Is this a directory you created or one you trust?", "Claude Code'll be able to read, edit, and execute files here. Your answer holds for this session.", 'Security guide']
          .filter(Boolean)
          .flatMap((line) => inRows(line, width)),
        selected === 'no' ? '❯ No, exit' : '  No, exit',
        selected === 'yes' ? '❯ Yes, add it' : '  Yes, add it',
        ...inRows('enter to confirm · esc to exit', width),
      ].join('\n');
    const note = 'This directory is part of the repository at C:\\Users\\me\\My Projects. Trusting it trusts that whole repository, including its other worktrees and subdirectories.';

    it("adds the office's own folder", () => {
      expect(startupKey(question('no'), [floor])).toBe('down');
      expect(startupKey(question('yes'), [floor])).toBe('enter');
      expect(startupKey(question('yes', { note }), [floor])).toBe('enter');
      expect(startupKey(question('no').replace('No, exit', 'No, start without it'), [floor])).toBe('down');
      expect(trustKey(question('no'))).toBeNull();
    });

    it('takes only the folder exactly as given, and only the question’s own options', () => {
      expect(startupKey(question('no', { folder: floor.replace('My Projects', 'MyProjects') }), [floor])).toBeNull();
      expect(startupKey(question('no', { folder: floor.replace('a-rather', 'a- rather') }), [floor])).toBeNull();
      expect(startupKey(question('no', { folder: floor.toUpperCase() }), [floor])).toBeNull();
      // Another question's selection below it (say a question drawn under one left on screen) gets no key.
      const below = ['Moving to a new directory:', floor, "This session hasn't worked here before.", '❯ No, stay put', '  Yes, move here'];
      expect(startupKey([question('no'), ...below].join('\n'), [floor])).toBeNull();
      expect(startupKey(question('no').replace('❯ No, exit', '❯ No, exit and stay'), [floor])).toBeNull();
    });

    it('finds the question in the rows a narrow terminal breaks it into, down to the 20 columns a viewer can set', () => {
      for (const width of [38, 22, 18]) {
        expect(question('no', { width }).split('\n').length).toBeGreaterThan(question('no').split('\n').length);
        expect(startupKey(question('no', { width }), [floor])).toBe('down');
        expect(startupKey(question('yes', { width, note }), [floor])).toBe('enter');
        expect(startupKey(question('no', { width, folder: 'C:\\Users\\me\\.ssh' }), [floor])).toBeNull();
      }
    });

    it('leaves any other folder, and the same question about moving the session or using a worktree, to the manager', () => {
      expect(startupKey(question('no'))).toBeNull();
      expect(startupKey(question('no', { folder: 'C:\\Users\\me\\.ssh' }), [floor])).toBeNull();
      expect(startupKey(question('no', { folder: `${floor}\\..\\..` }), [floor])).toBeNull();
      expect(startupKey(question('no', { title: 'Moving to a new directory:' }), [floor])).toBeNull();
      expect(startupKey(question('no', { title: 'Claude Code wants to use a worktree of:' }), [floor])).toBeNull();
      // Not through a trust question still on screen above it either.
      const trust = ['Quick safety check: Is this a project you created or one you trust?', '❯ No, exit', '  Yes, I trust this folder'];
      expect(startupKey([...trust, question('no', { folder: 'C:\\Users\\me\\.ssh' })].join('\n'), [floor])).toBeNull();
    });

    it("answers only below the office's note for this session, also when a narrow terminal breaks the note into rows", () => {
      const header = '── Claude Code · Morgan · Reviewing the company ──';
      const stale = [question('no'), '── Claude Code session ended ──'].join('\n');
      expect(startupKey(screenSince([stale, header, '(starting)'].join('\n'), header), [floor])).toBeNull();
      expect(startupKey(screenSince([stale, header, question('yes')].join('\n'), header), [floor])).toBe('enter');
      // In rows, without the space at the end of one.
      const rows = ['── Claude Code · Morgan ·', 'Reviewing the comp', 'any ──'];
      expect(startupKey(screenSince([stale, ...rows, '(starting)'].join('\n'), header), [floor])).toBeNull();
      // Once the note has scrolled away, so has everything above it.
      expect(startupKey(screenSince(question('no'), header), [floor])).toBe('down');
    });
  });
});

describe('interruptions', () => {
  it('counts the lines where a CLI says it interrupted a turn', () => {
    expect(interruptions(['● Bash(sleep 4)', '  ⎿  Interrupted · What should Claude do instead?', '❯ '].join('\n'))).toBe(1);
    expect(interruptions('■ Conversation interrupted - tell the model what to do differently.\n› ')).toBe(1);
    expect(interruptions('● done\n❯ ')).toBe(0);
  });
});

describe('codexFailure', () => {
  const screen = (...rows: string[]) => ['› Review the company.', '', ...rows, '', '› Ask Codex to do anything', '', '  GPT-6-Sol medium · ~\\ceo      ⚠ 2 warnings · f2 to view', ''].join('\n');

  it('reads why a turn failed, once Codex is back at its prompt', () => {
    expect(codexFailure(screen('• Hook failed', '  └ hook exited with code 1', '', "■ The 'gpt-9' model is not supported.", ''))).toBe("The 'gpt-9' model is not supported.");
    expect(codexFailure(screen('■ You’ve hit your usage limit. Visit', 'https://chatgpt.com/settings/usage or try again later.', ''))).toBe('You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage or try again later.');
  });

  it('reads it when Codex also switched models, and when a policy stopped the turn', () => {
    expect(codexFailure(screen('■ You’ve hit your usage limit.', '', '• Automatically switched to GPT-6-Luna low due to usage limits.', ''))).toBe('You’ve hit your usage limit.');
    expect(codexFailure(screen("ⓘ This content can't be shown", "  If you're doing authorized work, see the help page.", ''))).toBe("This content can't be shown If you're doing authorized work, see the help page.");
  });

  it('finds none in a turn that goes on, or ended well', () => {
    expect(codexFailure(screen('■ That command is not available while a task runs.', '', '• Read the README', ''))).toBeNull();
    expect(codexFailure(screen('• All done.', ''))).toBeNull();
    expect(codexFailure(screen('• Working (12s • esc to interrupt)', ''))).toBeNull();
    expect(codexFailure(screen('  ■ in an answer', ''))).toBeNull();
    expect(codexFailure('')).toBeNull();
    // an earlier turn's error, with the next prompt below it
    expect(codexFailure(screen('■ The model is at capacity.', '', '› Try again.', '', '• Working (3s • esc to interrupt)', ''))).toBeNull();
    expect(codexFailure(screen('■ The model is at capacity.', '', '› Try again.', ''))).toBeNull();
  });
});

describe('signedOutScreen', () => {
  it("spots a CLI saying its login is gone, in each CLI's own words", () => {
    expect(signedOutScreen('⎿  API Error: 401 · Login expired · Please run /login')).toBe(true);
    expect(signedOutScreen('Not logged in · Please run /login')).toBe(true);
    expect(signedOutScreen('OAuth token revoked · Please run /login')).toBe(true);
    expect(signedOutScreen('Failed to authenticate: OAuth session expired and could not be refreshed')).toBe(true);
    expect(signedOutScreen('■ Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.')).toBe(true);
    expect(signedOutScreen("Not signed in. Please run 'codex login' to sign in with ChatGPT")).toBe(true);
  });

  it('leaves ordinary failures alone', () => {
    expect(signedOutScreen('● The tests fail: expected 401 from /api/login, got 200\n❯ ')).toBe(false);
    expect(signedOutScreen('Claude Code exited with code 1 before finishing.')).toBe(false);
  });
});

describe('codexVersionProblem', () => {
  it('names a Codex too old to run with the office, and lets any other start', () => {
    expect(codexVersionProblem('codex-cli 0.128.1')).toMatch(/^Codex 0\.128\.1 is too old .* 0\.130\.0 or later\. Run npm install -g @openai\/codex@latest\.$/);
    for (const line of ['codex-cli 0.130.0', 'codex-cli 0.166.0', 'codex-cli 1.0.0', 'nonsense', null]) expect(codexVersionProblem(line), String(line)).toBeNull();
  });
});

describe('codexHookTrust', () => {
  let folder: string;
  beforeAll(() => void (folder = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-trust-'))));
  afterAll(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  const hook = (event: string, source = 'sessionFlags') => ({ key: `C:\\<session-flags>\\config.toml:${event}`, eventName: event, source, currentHash: `sha256:${event}` });
  const listed = (...hooks: object[]) => `answer({ id: 2, result: { data: [{ cwd: 'x', hooks: ${JSON.stringify(hooks)} }] } });`;
  /** A `codex app-server` that says who it is, then does `rest` when asked for the hooks. */
  const ask = (rest: string, args: string[] = []) => {
    const script = path.join(folder, 'codex.cjs');
    fs.writeFileSync(script, `
      const answer = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
      require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method } = JSON.parse(line);
        if (method === 'initialize') answer({ id, result: { userAgent: 'cubefarm/0.180.0 (Windows 10.0.19045; x86_64)' } });
        if (method !== 'hooks/list') return;
        ${rest}
      });`);
    return codexHookTrust({ file: process.execPath, args: [script] }, args, folder);
  };

  it("trusts the office's own hooks by the names and hashes Codex gives them, and no others", async () => {
    const { version, args } = await ask(`answer({ method: 'note' }); ${listed(hook('preToolUse'), hook('postToolUse'), hook('theirs', 'project'), hook('mine', 'user'))}`);
    expect(version).toBe('0.180.0');
    expect(args).toEqual(['-c', 'hooks.state={"C:\\\\<session-flags>\\\\config.toml:preToolUse"={enabled=true,trusted_hash="sha256:preToolUse"},"C:\\\\<session-flags>\\\\config.toml:postToolUse"={enabled=true,trusted_hash="sha256:postToolUse"}}']);
  });

  it('asks with the flags of the session', async () => {
    const { args } = await ask(listed(hook('preToolUse')).replace('"sha256:preToolUse"', 'process.argv.slice(2).join(" ")'), ['-c', 'hooks.x=1']);
    expect(args[1]).toContain('trusted_hash="-c hooks.x=1 app-server"');
  });

  it.each([
    ['a Codex too old to say', "answer({ id: 2, error: { message: 'unknown method' } });", 'unknown method'],
    ['one without a hook before a tool call', listed(hook('postToolUse')), 'no hook before a tool call'],
    ["one that has only somebody else's", listed(hook('preToolUse', 'user')), 'no hook before a tool call'],
    ['an answer that is something else', "answer({ id: 2, result: {} });", "can't be read"],
    ['one that gives up', 'process.exit(3);', 'exited with code 3'],
  ])('fails for %s', async (_name, rest, why) => {
    await expect(ask(rest)).rejects.toThrow(why);
  });

  it('stops one that never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const started = path.join(folder, 'started');
      const asked = ask(`require('fs').writeFileSync(${JSON.stringify(started)}, String(process.pid)); setInterval(() => undefined, 1000);`).catch((error: Error) => error.message);
      while (!fs.existsSync(started) || !fs.readFileSync(started, 'utf8')) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await asked).toContain('it never answered');
      const gone = () => {
        try {
          return !process.kill(Number(fs.readFileSync(started, 'utf8')), 0);
        } catch {
          return true;
        }
      };
      while (!gone()) await new Promise((resolve) => setImmediate(resolve));
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails when it can't be started", async () => {
    await expect(codexHookTrust({ file: path.join(folder, 'none.exe'), args: [] }, [], folder)).rejects.toThrow("it didn't say how it runs the office's hooks");
  });
});

describe('launchArgs', () => {
  const ctx = (patch: Partial<LaunchContext> = {}): LaunchContext => ({
    prompt: '--looks like a flag',
    systemAppend: 'You are Ada.',
    model: '',
    effort: 'medium',
    sessionId: '11111111-1111-1111-1111-111111111111',
    name: 'Ada · #1',
    role: 'agent',
    additionalDirectories: [],
    files: { settings: 'settings.json', mcp: null, system: 'instructions.md' },
    notify: { script: 'notify.cjs', url: 'http://127.0.0.1:1/api/hooks/t' },
    codexHook: 'codex-hook.cjs',
    plugin: 'file:///plugin',
    browser: null,
    office: null,
    rules: sessionRules({ role: 'agent', task: 'issue', defaultBranch: 'main', workDir: '/work/app', temp: '/tmp/machine', readOnlyDirs: [] }),
    ...patch,
  });
  it('starts Claude Code on a chosen session id, with the prompt after --', () => {
    const { args } = launchArgs('claude', ctx());
    expect(args.slice(0, 2)).toEqual(['--session-id', '11111111-1111-1111-1111-111111111111']);
    expect(args.slice(-2)).toEqual(['--', '--looks like a flag']);
    // the manager's own setup loads: no limiting its setting sources or MCP servers
    expect(args).not.toContain('--setting-sources');
    expect(args).not.toContain('--strict-mcp-config');
    expect(args).not.toContain('--mcp-config');
  });

  it("resumes Claude Code sessions, and gives the CEO the office's tools and nothing that runs or writes", () => {
    const { args } = launchArgs('claude', ctx({ resumeId: 'abc', role: 'ceo', files: { settings: 's', mcp: 'mcp.json', system: 'i' } }));
    expect(args.slice(0, 2)).toEqual(['--resume', 'abc']);
    expect(args).toContain('--mcp-config');
    expect(args.slice(args.indexOf('--disallowedTools'), args.indexOf('--'))).toEqual(['--disallowedTools', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'ExitWorktree', ...CROSS_TURN_TOOLS, ...CLAUDE_CEO_DENIED_TOOLS]);
    expect(args).toContain('--strict-mcp-config');
    expect(args.slice(args.indexOf('--allowedTools'), args.indexOf('--disallowedTools'))).toEqual(['--allowedTools', 'Glob', 'Grep']);
  });

  it('keeps tools that wait across turns away from Claude Code, but not background shells', () => {
    const { args } = launchArgs('claude', ctx());
    expect(CROSS_TURN_TOOLS).toEqual(['Monitor', 'ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger']);
    expect(args.slice(args.indexOf('--disallowedTools'), args.indexOf('--'))).toEqual(['--disallowedTools', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'ExitWorktree', ...CROSS_TURN_TOOLS]);
    for (const cli of ['codex', 'opencode'] as const) expect(launchArgs(cli, ctx()).args.some((a) => a.includes('Monitor') || a.includes('ScheduleWakeup'))).toBe(false);
  });

  it('lets Claude Code work in the linked floors and the temp folder its rules allow', () => {
    const { args } = launchArgs('claude', ctx({ additionalDirectories: ['/srv/linked'] }));
    expect(args.filter((_arg, index) => args[index - 1] === '--add-dir')).toEqual(['/srv/linked', '/tmp/machine']);
  });

  it("runs Codex without its sandbox or approvals, and resumes Codex's thread", () => {
    const fresh = launchArgs('codex', ctx()).args;
    expect(fresh).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(fresh).not.toContain('--sandbox');
    expect(fresh.slice(-2)).toEqual(['--', '--looks like a flag']);
    const resumed = launchArgs('codex', ctx({ resumeId: 'thread-1' })).args;
    expect(resumed[0]).toBe('resume');
    expect(resumed.slice(-2)).toEqual(['thread-1', '--looks like a flag']);
    expect(resumed).toContain('--dangerously-bypass-approvals-and-sandbox');
  });

  it('runs a Codex CEO read-only, on the office tools', () => {
    const office = { url: 'http://127.0.0.1:1/api/mcp/t', tools: ['company_status'] };
    const readOnly = codexCeoArgs(process.platform === 'win32');
    for (const patch of [{}, { resumeId: 'thread-1' }, { model: 'ollama/gpt-oss:20b' }]) {
      const { args } = launchArgs('codex', ctx({ role: 'ceo', office, ...patch }));
      const at = args.indexOf(readOnly[1]) - 1;
      expect(args.slice(at, at + readOnly.length)).toEqual(readOnly);
      expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
      expect(args).toContain('mcp_servers.office={url="http://127.0.0.1:1/api/mcp/t",default_tools_approval_mode="approve"}');
    }
    expect(launchArgs('codex', ctx({ role: 'ceo', office, model: 'ollama/gpt-oss:20b' })).args.join(' ')).toContain('--oss --local-provider ollama -m gpt-oss:20b');
    expect(launchArgs('codex', ctx({ role: 'ceo', office, posix: true })).args).not.toContain('windows.sandbox="unelevated"');
    expect(launchArgs('codex', ctx()).args.join(' ')).not.toContain('mcp_servers.office');
  });

  it("gives Codex the office's hooks, with the office's address in its environment", () => {
    const { args, env } = launchArgs('codex', ctx());
    const hooks = args.filter((a) => a.startsWith('hooks.'));
    expect(hooks.map((h) => h.slice(6, h.indexOf('=')))).toEqual(CODEX_HOOK_EVENTS);
    expect(hooks[0]).toContain('type="command"');
    expect(env.CUBEFARM_HOOK_URL).toBe('http://127.0.0.1:1/api/hooks/t');
  });

  it('has the office check every call of a Codex here, whatever a repository says, and none in a Box yet', () => {
    const guarded = (args: string[]) => args.filter((arg) => arg.includes('onFailure="block"'));
    const here = launchArgs('codex', ctx());
    const command = codexHookCommand(process.execPath, 'codex-hook.cjs');
    expect(here.args.join(' ')).toContain(codexHookArgs(command, true).join(' ')); // the very flags Codex is asked about
    expect(here.args).toContain('features.hooks=true');
    expect(guarded(here.args)).toEqual([expect.stringMatching(/^hooks\.PreToolUse=.*timeout=120,onFailure="block"/)]);
    expect(here.args.join(' ')).toContain(codexAgentArgs('builder', process.platform === 'win32').join(' '));
    expect(here.env.CUBEFARM_RULES).toBe('builder');

    const box = launchArgs('codex', ctx({ posix: true, node: 'node' }));
    expect(guarded(box.args)).toEqual([]);
    expect(box.args).not.toContain('features.hooks=true');
    expect(box.args.at(-3)).toBe('--dangerously-bypass-approvals-and-sandbox');
    expect(box.env).toEqual({ CUBEFARM_HOOK_URL: 'http://127.0.0.1:1/api/hooks/t' });
  });

  it('runs the hook program with a command that never starts with a quote on Windows', () => {
    expect(codexHookCommand('C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\A B\\.cubefarm\\bin\\codex-hook.cjs', true)).toBe('node "C:\\Users\\A B\\.cubefarm\\bin\\codex-hook.cjs"');
    expect(codexHookCommand('/usr/bin/node', "/home/o'neil/.cubefarm/bin/codex-hook.cjs", false)).toBe(`'/usr/bin/node' '/home/o'"'"'neil/.cubefarm/bin/codex-hook.cjs'`);
  });

  const openCode = (patch: Partial<LaunchContext> = {}) => {
    const { args, env } = launchArgs('opencode', ctx(patch));
    return { args, env, config: JSON.parse(env.OPENCODE_CONFIG_CONTENT) };
  };

  it('starts OpenCode on a server of its own, on a chosen session id, with the prompt in one piece', () => {
    vi.stubEnv('OPENCODE_FLAGS', undefined); // yours would be passed on
    expect(openCode().args).toEqual(['--standalone', '--auto', '--session', '11111111-1111-1111-1111-111111111111', '--prompt=--looks like a flag']);
    expect(openCode().config.plugins).toEqual([{ package: 'file:///plugin', options: { sessionID: '11111111-1111-1111-1111-111111111111', notifyUrl: 'http://127.0.0.1:1/api/hooks/t', agent: 'cubefarm', helper: OPENCODE_HELPER, kind: 'builder', permissions: opencodePermissions('builder') } }]);
    expect(openCode().config.instructions).toEqual(['instructions.md']);
  });

  it("leaves an OpenCode without the office's plugin nobody who may do anything", () => {
    const { config } = openCode();
    expect(config).toMatchObject({ default_agent: 'cubefarm', agents: { build: { mode: 'primary', hidden: false, permissions: [{ action: '*', resource: '*', effect: 'deny' }] } } });
    expect(Object.keys(config.agents)).toEqual(['build']); // the office's own agent comes with the plugin
  });

  it.each(['tester', 'read-only', 'ceo'] as const)("tells OpenCode's plugin that it is a %s, and takes the tools of one away", (kind) => {
    const { config } = openCode({ role: kind === 'ceo' ? 'ceo' : 'agent', rules: { ...ctx().rules, kind } });
    expect(config.plugins[0].options.kind).toBe(kind);
    const permissions = kind === 'ceo' ? opencodeCeoPermissions([]) : opencodePermissions(kind);
    expect(config.permissions).toEqual(permissions);
    expect(config.plugins[0].options.permissions).toEqual(permissions); // for the session itself, which outranks the config
  });

  it("switches a repository's OpenCode setup off, but reads its instructions and skills", () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-project-'));
    onTestFinished(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
    const project = () => openCode({ rules: { ...ctx().rules, workDir: folder } });
    expect(project().env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('1');
    expect(project().config).toMatchObject({ instructions: ['instructions.md'], skills: [] });
    for (const name of ['.claude/skills', '.opencode/skills', '.opencode/plugins']) fs.mkdirSync(path.join(folder, name), { recursive: true });
    fs.writeFileSync(path.join(folder, 'CLAUDE.md'), 'x');
    expect(project().config).toMatchObject({ instructions: ['instructions.md', path.join(folder, 'CLAUDE.md')], skills: [path.join(folder, '.claude', 'skills'), path.join(folder, '.opencode', 'skills')] }); // the last one counts
    fs.writeFileSync(path.join(folder, 'AGENTS.md'), 'x');
    expect(project().config.instructions).toEqual(['instructions.md', path.join(folder, 'AGENTS.md')]); // as OpenCode reads them
  });

  it("switches off what OpenCode's scripts and other computers could do unasked, whatever else the manager switched on", () => {
    vi.stubEnv('OPENCODE_FLAGS', 'all,artifacts');
    onTestFinished(() => void vi.unstubAllEnvs());
    expect(openCode().env.OPENCODE_FLAGS).toBe('all,artifacts,-full_codemode,-codemode_agents,-machines');
    expect(openCode().config.plugins[0].options.flags).toBe('all,artifacts'); // for what a command starts
  });

  it('runs an OpenCode CEO read-only, on the office tools', () => {
    const office = { url: 'http://127.0.0.1:1/api/mcp/t', tools: ['company_status', 'save_notes'] };
    const { config } = openCode({ role: 'ceo', office });
    expect(config.mcp.servers).toEqual({ cubefarm: { type: 'remote', url: office.url, oauth: false, codemode: false, protocol: 'legacy' } });
    expect(config.permissions).toEqual(opencodeCeoPermissions(office.tools));
    expect(config.plugins[0].options.permissions).toEqual(config.permissions); // for the session, whose rules come after everybody's
    for (const most of [config.tool_output.max_bytes, config.tool_output.max_lines]) expect(most).toBeGreaterThan(READ_BYTES); // a file of empty lines
    expect(openCode().config).not.toHaveProperty('tool_output');
    expect(openCode().config.permissions).toEqual(opencodePermissions('builder'));
  });

  it("leaves a resumed session's prompt to the OpenCode plugin, for the terminal UI picks another model with it", () => {
    const { args, config } = openCode({ resumeId: '11111111-1111-1111-1111-111111111111' });
    expect(args).toEqual(['--standalone', '--auto', '--session', '11111111-1111-1111-1111-111111111111']);
    expect(config.plugins[0].options.prompt).toBe('--looks like a flag');
  });

  it('lets OpenCode run without stopping to ask, updating itself, or sending what the manager has open', () => {
    const { config, env } = openCode();
    expect(config.permissions).toContainEqual({ action: 'question', resource: '*', effect: 'deny' });
    expect(config.automations).toBe(false);
    expect(env).toMatchObject({ OPENCODE_CONFIG_CONTENT: expect.any(String), OPENCODE_CLI_CONFIG_CONTENT: '{"prompt":{"editor":false}}', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_FREE_MODELS: '1' });
  });

  it("keeps OpenCode off the free models it hosts, unless the agent's model is one", () => {
    expect(openCode({ model: 'opencode/some-free' }).env).not.toHaveProperty('OPENCODE_DISABLE_FREE_MODELS');
    expect(openCode({ model: '' }).env).toHaveProperty('OPENCODE_DISABLE_FREE_MODELS', '1');
  });

  it("names an agent's model wherever OpenCode looks for one, and none it couldn't read", () => {
    const { config } = openCode({ model: 'openrouter/z-ai/glm-5#high' });
    expect(config.model).toBe('openrouter/z-ai/glm-5#high');
    expect(config.plugins[0].options.model).toEqual({ providerID: 'openrouter', id: 'z-ai/glm-5', variant: 'high' });
    for (const model of ['', 'gpt-5.5', '/glm', 'openrouter/']) {
      const without = openCode({ model }).config;
      expect([without.model, without.plugins[0].options.model]).toEqual([undefined, undefined]);
    }
  });

  it('keeps OpenCode from filling in a variable or a file that a prompt mentions', () => {
    const prompt = 'Why does {env:GH_TOKEN} or {file:~/.ssh/id_rsa} end up in the config? {"env":1}';
    const { config, env } = openCode({ resumeId: 's', prompt });
    expect(env.OPENCODE_CONFIG_CONTENT).not.toMatch(/\{(env|file):/);
    expect(config.plugins[0].options.prompt).toBe(prompt);
  });

  it('runs Codex on a local model through its own --oss, or a provider of the office\'s', () => {
    const args = (model: string) => launchArgs('codex', ctx({ model })).args;
    expect(args('gpt-5.5').join(' ')).toContain('-m gpt-5.5');
    expect(args('gpt-5.5')).not.toContain('--oss');
    expect(args('ollama/gpt-oss:20b').join(' ')).toContain('--oss --local-provider ollama -m gpt-oss:20b');
    const llama = args('llamacpp/default');
    expect(llama).not.toContain('--oss');
    expect(llama).toContain('model_providers.cubefarm-llamacpp={name="llama.cpp",base_url="http://127.0.0.1:8080/v1",wire_api="responses"}');
    expect(llama).toContain('model_provider="cubefarm-llamacpp"');
    expect(llama.slice(llama.indexOf('-m'), llama.indexOf('-m') + 2)).toEqual(['-m', 'default']);
  });

  it('gives OpenCode the local server a model runs on', () => {
    const { config } = openCode({ model: 'llama.cpp/qwen/coder' });
    expect(config.model).toBe('llamacpp/qwen/coder');
    expect(config.providers).toEqual({
      llamacpp: {
        name: 'llama.cpp',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: 'http://127.0.0.1:8080/v1' },
        models: { 'qwen/coder': { modelID: 'qwen/coder', capabilities: { tools: true, input: ['text'], output: ['text'] } } },
      },
    });
    expect(openCode({ model: 'ollama/gpt-oss:20b#high' }).config.providers.ollama.models).toEqual({ 'gpt-oss:20b': expect.objectContaining({ modelID: 'gpt-oss:20b' }) });
    expect(openCode({ model: 'ollama/qwen3-coder' }).config.providers).toHaveProperty('ollama'); // it finds those itself, but too late for the first prompt
    expect(openCode({ model: 'anthropic/claude-opus-5-5' }).config.providers).toBeUndefined();
  });
});

describe('codexServersOff', () => {
  const codex = { file: 'node', args: ['codex.js'] };

  it("switches off every MCP server of the manager's own, whatever its name", async () => {
    const exec = vi.fn(async () => JSON.stringify([{ name: 'context-mode', enabled: true, transport: { type: 'stdio' } }, { name: 'my "own".server', enabled: false }]));
    expect(await codexServersOff(codex, '/ceo', exec)).toEqual(['-c', 'mcp_servers={"context-mode"={enabled=false},"my \\"own\\".server"={enabled=false}}']);
    expect(exec).toHaveBeenCalledWith('node', ['codex.js', '-c', 'features.plugins=false', 'mcp', 'list', '--json'], { cwd: '/ceo', timeoutMs: 20_000 });
    expect(await codexServersOff(codex, '/ceo', async () => '[]\n')).toEqual([]);
  });

  it('gives up when Codex does not say which there are', async () => {
    for (const answer of ['No MCP servers configured yet.', '{}', '[{"id":"x"}]']) await expect(codexServersOff(codex, '/ceo', async () => answer)).rejects.toThrow();
    await expect(codexServersOff(codex, '/ceo', async () => Promise.reject(new Error('exit 2')))).rejects.toThrow('exit 2');
    await expect(codexServersOff(codex, '/ceo', async () => '[{"name":"office"}]')).rejects.toThrow('another name');
  });
});

describe('nextSession', () => {
  const worker = { role: 'agent', cli: '', sessionCli: null } as const;
  const ceo = { role: 'ceo', cli: 'codex', sessionCli: 'claude' } as const;

  it("runs an agent's own pick or the office's default, and the CEO's own pick only", () => {
    expect(nextSession(worker, { defaultCli: 'codex', inTerminal: true, keep: false })).toEqual({ cli: 'codex', dropped: null });
    expect(nextSession({ ...worker, cli: 'opencode' }, { defaultCli: 'codex', inTerminal: true, keep: false }).cli).toBe('opencode');
    expect(nextSession({ ...ceo, cli: '' }, { defaultCli: 'codex', inTerminal: true, keep: false }).cli).toBe('claude');
    expect(nextSession({ ...ceo, cli: 'opencode' }, { defaultCli: 'codex', inTerminal: true, resume: 'abc', keep: false })).toEqual({ cli: 'opencode', dropped: 'claude' });
  });

  it('goes on with a conversation of the same coding agent, or of one nobody noted', () => {
    expect(nextSession({ ...ceo, sessionCli: 'codex' }, { defaultCli: 'claude', inTerminal: true, resume: 'thread', keep: false })).toEqual({ cli: 'codex', resume: 'thread', dropped: null });
    expect(nextSession(worker, { defaultCli: 'claude', inTerminal: true, resume: 'old', keep: false })).toEqual({ cli: 'claude', resume: 'old', dropped: null });
  });

  it('begins a new one after a change of coding agent', () => {
    expect(nextSession(ceo, { defaultCli: 'claude', inTerminal: true, resume: 'abc', keep: false })).toEqual({ cli: 'codex', dropped: 'claude' });
    expect(nextSession({ ...worker, sessionCli: 'claude' }, { defaultCli: 'codex', inTerminal: true, resume: 'abc', keep: false })).toEqual({ cli: 'codex', dropped: 'claude' });
    expect(nextSession(ceo, { defaultCli: 'claude', inTerminal: true, keep: false })).toEqual({ cli: 'codex', dropped: null }); // there was none to go on with
  });

  it('keeps the coding agent of a conversation that has to go on', () => {
    expect(nextSession({ ...worker, sessionCli: 'claude' }, { defaultCli: 'codex', inTerminal: true, resume: 'abc', keep: true })).toEqual({ cli: 'claude', resume: 'abc', dropped: null });
    expect(nextSession(worker, { defaultCli: 'codex', inTerminal: true, keep: true }).cli).toBe('codex');
  });

  it('is Claude Code without a terminal, which goes on with its own conversations only', () => {
    for (const keep of [false, true]) {
      expect(nextSession({ ...worker, cli: 'codex', sessionCli: 'claude' }, { defaultCli: 'codex', inTerminal: false, resume: 'abc', keep })).toEqual({ cli: 'claude', resume: 'abc', dropped: null });
      expect(nextSession({ ...worker, sessionCli: 'codex' }, { defaultCli: 'codex', inTerminal: false, resume: 'thread', keep })).toEqual({ cli: 'claude', dropped: 'codex' });
    }
  });
});

describe('ceoCliChoice', () => {
  const fine = () => null;

  it('takes any of the three, Claude Code when none is picked', () => {
    for (const cli of ['claude', 'codex', 'opencode']) expect(ceoCliChoice(cli, fine)).toEqual({ cli });
    expect(ceoCliChoice('', fine)).toEqual({ cli: 'claude' });
  });

  it('says why another one, or one that cannot start here, is refused', () => {
    expect(ceoCliChoice('gemini', fine)).toEqual({ refusal: 'Unknown coding agent: gemini.' });
    expect(ceoCliChoice('codex', (cli) => `${cli} isn't here.`)).toEqual({ refusal: "codex isn't here." });
  });
});

describe('localUrl', () => {
  it('takes a local server\'s address from the environment when set', () => {
    const ollama = LOCAL_PROVIDERS[0];
    expect(localUrl(ollama, {})).toBe('http://127.0.0.1:11434/v1');
    expect(localUrl(ollama, { CUBEFARM_OLLAMA_URL: ' http://gpu-box:11434/v1 ' })).toBe('http://gpu-box:11434/v1');
  });
});

describe('conversationCli', () => {
  it("tells the coding agents' conversation ids apart", () => {
    expect(conversationCli('0b8f4a52-6c1d-4e7a-9f30-2d5c8b7a1e64')).toBe('claude');
    expect(conversationCli('0193b2c4-5d6e-7f80-9a1b-2c3d4e5f6071')).toBe('codex');
    expect(conversationCli('ses_5f2a')).toBe('opencode');
  });
});

describe('oneAtATime', () => {
  it("runs a thread's archive and unarchive in order, other threads alongside, past a step that fails", async () => {
    const steps = oneAtATime();
    const done: string[] = [];
    let release!: () => void;
    const exited = new Promise<void>((r) => (release = r));
    const archive = steps('a', async () => {
      await exited;
      done.push('archive a');
      throw new Error('already archived');
    });
    const unarchive = steps('a', async () => void done.push('unarchive a'));
    await steps('b', async () => void done.push('archive b'));
    expect(done).toEqual(['archive b']);
    release();
    await expect(archive).resolves.toBeUndefined();
    await unarchive;
    expect(done).toEqual(['archive b', 'archive a', 'unarchive a']);
  });
});

describe('screenshotFile', () => {
  it("reads a Playwright screenshot that was saved to a file instead of returned inline", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-shot-'));
    fs.mkdirSync(path.join(cwd, '.playwright-mcp'));
    fs.writeFileSync(path.join(cwd, '.playwright-mcp', 'pr16-375.png'), 'png-bytes');
    const shot = screenshotFile(cwd, '### Result\n- [Screenshot of viewport](.playwright-mcp/pr16-375.png)');
    expect(shot?.mime).toBe('image/png');
    expect(shot?.data.toString()).toBe('png-bytes');
    expect(screenshotFile(cwd, '### Result\n- no link here')).toBeNull();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
});

describe("Codex's file edits in the log", () => {
  it('names the files an apply_patch touches, and says when it worked', () => {
    const patch = '*** Begin Patch\n*** Add File: notes.txt\n+hi\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch';
    expect(describeTool(dir, 'apply_patch', { command: patch })).toBe('Edit add notes.txt, src/app.ts');
    expect(summariseResult(dir, 'apply_patch', 'Exit code: 0\nOutput:\nSuccess. Updated the following files:\nA notes.txt')).toEqual([{ kind: 'result', text: '  ⎿ Updated' }]);
    expect(summariseResult(dir, 'apply_patch', 'error: patch did not apply')[0].text).toContain('patch did not apply');
  });
});

describe("the CEO's office tools in the log", () => {
  it('says what each one asks for', () => {
    expect(describeOfficeTool('scale_team', { floor: 2, size: 5, reason: 'Six issues ready, two agents free' })).toBe('📈 scale_team floor 2 → 5: Six issues ready, two agents free');
    expect(describeOfficeTool('configure_agent', { agent_id: 'ada', cli: 'codex', model: '' })).toBe('⚙️ configure_agent ada: codex');
    expect(describeOfficeTool('set_dependencies', { floor: 1, number: 7, depends_on: [3, 4] })).toBe('🔗 set_dependencies #7 → floor 1 · depends on #3, #4');
    expect(describeOfficeTool('set_dependencies', { floor: 1, number: 7, depends_on: [] })).toBe('🔗 set_dependencies #7 → floor 1 · depends on nothing');
    expect(describeOfficeTool('file_issue', { floor: 1, title: 'Dark mode', body: 'x' })).toBe('📝 file_issue "Dark mode" → floor 1');
    expect(describeOfficeTool('list_directory', { path: 'C:\\clones\\app' })).toBe('📂 list_directory C:\\clones\\app');
    expect(describeOfficeTool('read_file', { path: 'NOTES.md' })).toBe('📄 read_file NOTES.md');
    expect(describeOfficeTool('read_file', { path: 'NOTES.md', offset: 32768 })).toBe('📄 read_file NOTES.md from 32768');
    expect(describeOfficeTool('save_notes', { content: 'Hired Ada.' })).toBe('🗒️ save_notes (10 characters)');
  });
});

describe('newScreenshots', () => {
  it("picks up the images a browser saved, oldest first, once they're written and only once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-browser-'));
    // The clock is the files' own mtime, not Date.now(): on a slow CI runner over a second passed between writing them
    // and the first look, so they already counted as finished.
    const written = Date.parse('2026-09-29T10:00:02Z');
    const later = written + 5000;
    for (const name of ['page-2026-09-29T10-00-02-000Z.jpeg', 'page-2026-09-29T10-00-01-000Z.png', 'page-2026-09-29T10-00-00-000Z.yml']) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, 'x');
      fs.utimesSync(file, new Date(written), new Date(written));
    }
    const seen = new Set<string>();
    expect(newScreenshots(dir, seen, written)).toEqual([]); // just written: may still be in progress
    const found = newScreenshots(dir, seen, later);
    expect(found.map((s) => [s.name, s.mime])).toEqual([
      ['page-2026-09-29T10-00-01-000Z.png', 'image/png'],
      ['page-2026-09-29T10-00-02-000Z.jpeg', 'image/jpeg'],
    ]);
    seen.add(found[0].name);
    expect(newScreenshots(dir, seen, later).map((s) => s.name)).toEqual(['page-2026-09-29T10-00-02-000Z.jpeg']);
    expect(newScreenshots(path.join(dir, 'missing'), seen, later)).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('boxVersions', () => {
  it("pins cloud agents' Claude Code and Playwright MCP to the office's own versions", () => {
    const versions = boxVersions();
    expect(versions.claude).toMatch(/^\d+\.\d+\.\d+/);
    expect(versions.playwrightMcp).toMatch(/^\d+\.\d+\.\d+/);
    expect(versions.codex).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('pins the Agent SDK exactly, to a Claude Code with fail-closed hooks (2.1.319 or later)', () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> };
    expect(pkg.dependencies['@anthropic-ai/claude-agent-sdk']).toMatch(/^\d+\.\d+\.\d+$/);
    expect(versionAtLeast(boxVersions().claude, '2.1.319')).toBe(true);
  });
});

describe('CLIS', () => {
  it("are the coding agents REST's cliChoice takes, so adding one updates both", () => {
    expect([...cliChoice.options].sort()).toEqual(CLIS.map((cli) => cli.id).sort());
  });
});
