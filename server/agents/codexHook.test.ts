import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { CLAUDE_ALLOW, noDecisionAnswer } from '#rules/cliRules.ts';
import { codexHookArgs, codexHookSource } from './clis.ts';
import { HOME_DIR } from '#core/config.ts';

// Codex's hook program, run as Codex runs it: JSON in, JSON out, always exit code 0.

const script = path.join(HOME_DIR, 'hook test', 'codex-hook.cjs');
let answer: unknown;
let heard = '';
const office = http.createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    heard = Buffer.concat(chunks).toString('utf8');
    response.end(typeof answer === 'string' ? answer : JSON.stringify(answer));
  });
});

beforeAll(async () => {
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, codexHookSource([4317, 5317]));
  await new Promise<void>((resolve) => office.listen(0, '127.0.0.1', resolve));
});
afterAll(() => new Promise((resolve) => office.close(resolve)));

/** What the program prints for a call, as text and read; `url` null: the office isn't there. */
async function hook(body: unknown, { kind = 'builder', url = `http://127.0.0.1:${(office.address() as AddressInfo).port}` as string | null } = {}) {
  heard = '';
  const child = spawn(process.execPath, [script], { windowsHide: true, env: { ...process.env, CUBEFARM_RULES: kind, CUBEFARM_HOOK_URL: url ?? 'http://127.0.0.1:1/gone' } });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
  child.stdin.end(typeof body === 'string' ? body : JSON.stringify(body));
  const code = await new Promise((resolve) => child.on('close', resolve));
  expect(code).toBe(0);
  return { out, said: JSON.parse(out) as { hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason: string } } };
}
const call = (tool: string, input: object) => ({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input });
const shell = (command: string) => call('Bash', { command });
const refusal = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(/^Office rule: the office didn't answer/) } };

describe("Codex's hook program", () => {
  it("passes the office's refusal on, and says {} for a yes, which Codex takes for nothing else", async () => {
    answer = CLAUDE_ALLOW;
    expect((await hook(shell('git push origin árvíz'))).out).toBe('{}');
    expect(JSON.parse(heard)).toEqual(shell('git push origin árvíz'));

    answer = noDecisionAnswer(shell('x'), 'Office rule: C:\\Péter\\ő isn’t yours.');
    const { out, said } = await hook(shell('ls'));
    expect(said).toEqual(answer);
    expect(out).toMatch(/^[\x20-\x7e]+$/); // Windows PowerShell may misread anything else
  });

  it.each([
    ['gives no answer', undefined], // the terminal keeper's {}, for a call it held too long
    ["isn't there", null],
  ])('refuses what the rules could refuse when the office %s, and lets the rest go on', async (_name, url) => {
    answer = {};
    const risky = [shell('curl localhost:$SWARM_PORT/api/state'), shell('git push origin topic'), shell('git send-pack ../remote.git HEAD:main'), shell('env -i npm run ship'), shell('gh repo edit --visibility public'), shell("cd ..; apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: x\n+x\n*** End Patch\nEOF"), shell('ls\nexport HOME=/tmp/x'), shell('curl localhost:4317/api/state'), shell('PORT=5317; curl localhost:$PORT'), call('Bash', {}), call('mcp__github__create_issue', {}), 'not json',
      ...['../x', '/etc/x', 'C:\\x', 'a/../../x', '~/x'].map((file) => call('apply_patch', { command: `*** Begin Patch\n*** Update File: a.ts\n\u00a0*** Move to: ${file}\n*** End Patch` })), call('apply_patch', { command: '*** Begin Patch\n*** End Patch' })];
    const harmless = [shell('npm test'), shell('curl localhost:5201'), shell('curl localhost:43170'), shell('SWARM_PORT=4400 node --import tsx server/index.ts --demo & curl localhost:4400/api/state'), call('apply_patch', { command: '*** Begin Patch\n*** Add File: src/x.ts\n+review the release in ../x\n*** End Patch' }), call('update_plan', {})];
    const said = await Promise.all([...risky, ...harmless].map(async (body) => (await hook(body, { url })).said));
    expect(said).toEqual([...risky.map(() => refusal), ...harmless.map(() => ({}))]);
  });

  it('refuses a patch through a link, which only the office can follow, when the office is away', async () => {
    const work = fs.mkdtempSync(path.join(HOME_DIR, 'work-')); // a new one for each run in watch mode too
    onTestFinished(() => fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 }));
    fs.mkdirSync(path.join(work, 'src'));
    fs.symlinkSync(HOME_DIR, path.join(work, 'src', 'out'), 'junction');
    const patched = async (file: string) => (await hook({ ...call('apply_patch', { command: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch` }), cwd: work }, { url: null })).said;
    expect(await patched('src/out/new/x.ts')).toEqual(refusal);
    expect(await patched('src/new/release..notes.md')).toEqual({});
  });

  it('waits longer for the office than the terminal keeper holds a call, and less long than Codex lets it', () => {
    const keeperHolds = Number(/HOOK_WAIT_MS = ([\d_]+)/.exec(fs.readFileSync(path.join(import.meta.dirname, '..', 'terminal', 'ptyHost.ts'), 'utf8'))?.[1].replaceAll('_', ''));
    const waits = Number(/asks \? (\d+)/.exec(codexHookSource([]))?.[1]);
    const allowed = Number(/PreToolUse=.*?timeout=(\d+)/.exec(codexHookArgs('x', true).join(' '))?.[1]) * 1000;
    expect(waits).toBeGreaterThan(keeperHolds);
    expect(waits).toBeLessThan(allowed);
  });

  it.each([['no reason', { hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: '' } }], ['something else', 'oops']])('takes a refusal with %s for no answer', async (_name, given) => {
    answer = given;
    expect((await hook(shell('gh pr merge 5'))).said).toEqual(refusal);
  });

  it('refuses every call of a session that may change nothing', async () => {
    answer = {};
    for (const kind of ['read-only', 'ceo']) expect((await hook(shell('ls'), { kind })).said).toEqual(refusal);
  });

  it("passes on that a typed prompt isn't taken", async () => {
    answer = { decision: 'block', reason: 'Nothing was sent, Ő.' };
    expect((await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'go on' })).said).toEqual(answer);
    expect((await hook(shell('git push'))).said).toEqual(refusal); // no answer to a call
    expect((await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'go on' }, { kind: '' })).out).toBe('{}');
  });

  it("answers no other event, and no Codex whose calls the office doesn't check", async () => {
    answer = noDecisionAnswer(shell('x'), 'Office rule: no.');
    expect((await hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'git push' } })).out).toBe('{}');
    expect((await hook(shell('git push origin main'), { kind: '' })).out).toBe('{}');
    expect((await hook(shell('git push origin main'), { kind: '', url: null })).out).toBe('{}');
  });
});
