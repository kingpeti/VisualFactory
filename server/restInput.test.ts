import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DEFAULT_CLOUD } from '../shared/cloud.ts';
import type { AgentStyle } from '../shared/looks.ts';
import { MESSAGE_MAX } from '../shared/message.ts';
import { DEFAULT_NOTIFY } from '../shared/notify.ts';
import { DEFAULT_WEATHER, DEFAULT_WORLD_EVENTS } from '../shared/outside.ts';
import { DEFAULT_THEME_SETTINGS } from '../shared/themes.ts';
import { HttpError } from './httpError.ts';
import {
  agentPatchBody,
  approveBody,
  assignBody,
  cliChoice,
  cliOrDefault,
  cloudTokenBody,
  coffeeBody,
  connectFolderBody,
  connectRepoBody,
  createIssueBody,
  createRepoBody,
  decorBuyBody,
  decorPlaceBody,
  demoProgressBody,
  demoProposalBody,
  doctorDemoBody,
  doctorFixBody,
  doctorIgnoreBody,
  droppedFields,
  effortChoice,
  effortOrDefault,
  foldersQuery,
  githubReposQuery,
  hireBody,
  hostOrDefault,
  keyBody,
  mergeBody,
  messageBody,
  modelId,
  notifyTestBody,
  officeUpdateBody,
  parse,
  phoneReadBody,
  planBody,
  pongBody,
  prPreviewBody,
  previewBody,
  previewSyncBody,
  publishFolderBody,
  pushDeviceBody,
  pushRemoveBody,
  qaBody,
  rejectBody,
  repoIdParam,
  repoPatchBody,
  settingsBody,
  setupBody,
  usageSimulateBody,
  watchBody,
  webhookBody,
} from './restInput.ts';

/** The HttpError `run` throws, or a description of what happened instead. */
const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error instanceof HttpError ? { status: error.status, message: error.message } : 'not an HttpError';
  }
  return 'no error';
};

describe('parse', () => {
  it('returns what the schema outputs, defaults included', () => {
    expect(parse(z.object({ part: z.number().default(0), name: z.string() }), { name: 'Ada' })).toEqual({ part: 0, name: 'Ada' });
  });

  it('refuses a missing body as the request itself, with a 400 and not a TypeError', () => {
    expect(refusal(() => parse(z.object({ text: z.string() }), undefined))).toEqual({ status: 400, message: 'request: Invalid input: expected object, received undefined' });
  });

  it('refuses an array body', () => {
    expect(refusal(() => parse(z.object({ text: z.string() }), ['text']))).toEqual({ status: 400, message: 'request: Invalid input: expected object, received array' });
  });

  it("joins every field's problem with '; '", () => {
    expect(refusal(() => parse(z.object({ name: z.string(), count: z.number() }), {}))).toEqual({
      status: 400,
      message: 'name: Invalid input: expected string, received undefined; count: Invalid input: expected number, received undefined',
    });
  });

  it('names a nested field by its dotted path', () => {
    expect(refusal(() => parse(z.object({ outer: z.object({ inner: z.string() }) }), { outer: { inner: 1 } }))).toEqual({
      status: 400,
      message: 'outer.inner: Invalid input: expected string, received number',
    });
  });
});

describe('droppedFields', () => {
  it('lists the top-level keys a z.object dropped', () => {
    const input = { text: 'hi', extra: true };
    expect(droppedFields(input, messageBody.parse(input))).toEqual(['extra']);
  });

  it('does not report keys a default added', () => {
    const schema = z.object({ text: z.string(), part: z.number().default(0) });
    const input = { text: 'hi' };
    expect(droppedFields(input, schema.parse(input))).toEqual([]);
  });

  it('gives nothing for arrays, null and primitives', () => {
    expect(droppedFields(['a'], [])).toEqual([]);
    expect(droppedFields(null, {})).toEqual([]);
    expect(droppedFields('text', 'text')).toEqual([]);
    expect(droppedFields({ text: 'hi' }, 'hi')).toEqual([]);
  });
});

describe('messageBody', () => {
  it('lets a message just over MESSAGE_MAX through, for Swarm to refuse in its own words', () => {
    const text = 'x'.repeat(MESSAGE_MAX + 1);
    expect(parse(messageBody, { text })).toEqual({ text });
  });

  it('refuses a message over twice MESSAGE_MAX', () => {
    expect(refusal(() => parse(messageBody, { text: 'x'.repeat(MESSAGE_MAX * 2 + 1) }))).toMatchObject({ status: 400 });
  });

  it('refuses a body without text', () => {
    expect(refusal(() => parse(messageBody, {}))).toEqual({ status: 400, message: 'text: Invalid input: expected string, received undefined' });
  });
});

describe('mergeBody', () => {
  it('squashes by default', () => {
    expect(parse(mergeBody, {})).toEqual({ method: 'squash' });
  });

  it.each(['squash', 'merge', 'rebase'])('passes %s', (method) => {
    expect(parse(mergeBody, { method })).toEqual({ method });
  });

  // Each of these once reached `gh pr merge` as `--<method>`.
  it.each(['admin', 'auto', 'disable-auto', 'body-file=x', 'squash --admin', 5, null])('refuses %j', (method) => {
    expect(refusal(() => parse(mergeBody, { method }))).toEqual({ status: 400, message: 'method: Invalid option: expected one of "squash"|"merge"|"rebase"' });
  });
});

describe("an agent's setup vocabulary", () => {
  it("takes '' as the office default only in the default variants", () => {
    expect(parse(cliOrDefault, '')).toBe('');
    expect(parse(effortOrDefault, '')).toBe('');
    expect(parse(hostOrDefault, '')).toBe('');
    expect(refusal(() => parse(cliChoice, ''))).toMatchObject({ status: 400 });
    expect(refusal(() => parse(effortChoice, ''))).toMatchObject({ status: 400 });
  });

  it('refuses an unknown coding agent with the options it takes', () => {
    expect(refusal(() => parse(cliChoice, 'bash'))).toEqual({ status: 400, message: 'request: Invalid option: expected one of "claude"|"codex"|"opencode"' });
    expect(refusal(() => parse(cliOrDefault, 'bash'))).toEqual({ status: 400, message: 'request: Invalid option: expected one of "claude"|"codex"|"opencode"|""' });
  });

  it.each(['', 'ollama/qwen3:8b', 'claude-sonnet-4-5[1m]', 'gpt-5.1-codex', 'claude-opus-5-5'])('passes the model id %j', (model) => {
    expect(parse(modelId, model)).toBe(model);
  });

  it('trims a model id', () => {
    expect(parse(modelId, ' x ')).toBe('x');
  });

  // Each would reach the CLI's command line as a flag or as more than one argument. A NUL ends a Windows command line,
  // dropping every argument after the model (the office's hooks and tool bans among them).
  it.each(['--yolo', '-m', 'a b', 'a\tb', 'x'.repeat(201), 'claude-opus-5-5\u0000', 'a\u0000b', 'a\u001bb', 'a\u007fb', '\u0000-x'])('refuses the model id %j', (model) => {
    expect(refusal(() => parse(modelId, model))).toMatchObject({ status: 400 });
  });

  it('says why a model id is refused', () => {
    expect(refusal(() => parse(modelId, '--yolo'))).toEqual({ status: 400, message: 'request: a model id has no spaces or control characters and does not start with "-"' });
  });
});

describe('hireBody', () => {
  it("passes the floor console's hire and an empty one", () => {
    const hire = { cli: 'codex', model: 'gpt-5.1-codex', effort: 'high', name: 'Ada' };
    expect(parse(hireBody, hire)).toEqual(hire);
    expect(parse(hireBody, { cli: '', model: '', effort: '' })).toEqual({ cli: '', model: '', effort: '' });
    expect(parse(hireBody, {})).toEqual({});
  });

  it('refuses a name that is not a string, which was ignored for a free name', () => {
    expect(refusal(() => parse(hireBody, { name: 5 }))).toEqual({ status: 400, message: 'name: Invalid input: expected string, received number' });
  });

  it.each([
    [{ look: 'robot' }, 'look'],
    [{ cli: 'bash' }, 'cli'],
    [{ host: 'cloud' }, 'host'],
    [{ model: '--yolo' }, 'model'],
  ])('refuses %j', (body, field) => {
    expect(refusal(() => parse(hireBody, body))).toMatchObject({ status: 400, message: expect.stringMatching(new RegExp(`^${field}: `)) });
  });

  it('drops a key it does not know', () => {
    expect(parse(hireBody, { name: 'Ada', strict: false })).toEqual({ name: 'Ada' });
  });
});

describe('agentPatchBody', () => {
  it('passes a look as an AgentStyle and null, which resets it', () => {
    const style: AgentStyle = { hair: 'bun', hairColor: '#3b2a1a', outfit: 'hoodie' };
    expect(parse(agentPatchBody, { style })).toEqual({ style });
    expect(parse(agentPatchBody, { style: null })).toEqual({ style: null });
  });

  it('passes the settings and looks the panels change', () => {
    const patch = { name: 'Bo', cli: 'claude', model: 'claude-opus-5-5', effort: '', host: 'local', look: 'feminine', color: '#ff0000', hair: '#000000' };
    expect(parse(agentPatchBody, patch)).toEqual(patch);
  });

  it('refuses a number name, which was a 500, a model flag and an unknown look', () => {
    expect(refusal(() => parse(agentPatchBody, { name: 5 }))).toEqual({ status: 400, message: 'name: Invalid input: expected string, received number' });
    expect(refusal(() => parse(agentPatchBody, { model: '--yolo' }))).toMatchObject({ status: 400 });
    expect(refusal(() => parse(agentPatchBody, { look: 'robot' }))).toMatchObject({ status: 400 });
  });
});

describe('assignBody', () => {
  it('passes an issue number, with or without a note and waiting for its dependencies', () => {
    expect(parse(assignBody, { issueNumber: 3 })).toEqual({ issueNumber: 3 });
    const full = { issueNumber: 3, note: 'start with the tests', waitForDeps: true };
    expect(parse(assignBody, full)).toEqual(full);
  });

  it('refuses a missing body as the request, which was a 500', () => {
    expect(refusal(() => parse(assignBody, undefined))).toEqual({ status: 400, message: 'request: Invalid input: expected object, received undefined' });
  });

  it.each([0, -1, 1.5, '3', null])('refuses the issue number %j', (issueNumber) => {
    expect(refusal(() => parse(assignBody, { issueNumber }))).toMatchObject({ status: 400, message: expect.stringMatching(/^issueNumber: /) });
  });
});

describe('approveBody and rejectBody', () => {
  it("passes the lobby card's and the phone's approvals", () => {
    const setup = { name: 'Ada', cli: 'claude', model: 'claude-opus-5-5', effort: 'medium', host: '' };
    expect(parse(approveBody, { ...setup, note: 'welcome' })).toEqual({ ...setup, note: 'welcome' });
    expect(parse(approveBody, setup)).toEqual(setup);
    expect(parse(approveBody, {})).toEqual({});
  });

  it('lets a note over the 400 characters Swarm keeps through, for it to slice', () => {
    const note = 'x'.repeat(401);
    expect(parse(approveBody, { note })).toEqual({ note });
    expect(parse(rejectBody, { note })).toEqual({ note });
  });

  it('refuses a coding agent or a model it does not take', () => {
    expect(refusal(() => parse(approveBody, { cli: 'bash' }))).toMatchObject({ status: 400 });
    expect(refusal(() => parse(approveBody, { model: '-m' }))).toMatchObject({ status: 400 });
  });

  it('passes an empty decline and drops a key it does not know', () => {
    expect(parse(rejectBody, {})).toEqual({});
    expect(parse(rejectBody, { note: 'not yet', by: 'auto' })).toEqual({ note: 'not yet' });
  });
});

describe('settingsBody', () => {
  // What the client sends: the floor console's office settings and defaults (consoleSections.tsx), the Settings tabs,
  // the mic, the project picker, the setup wizard and the tutorial, and the e2e specs' PATCHes.
  it.each([
    { autoUpdate: true },
    { upstreamCheck: false },
    { ceoHeartbeatMin: 30 },
    { companyName: 'Acme' },
    { defaultCli: 'codex' },
    { defaultEffort: 'xhigh' },
    { defaultModel: 'gpt-5.1-codex' },
    { defaultModel: '' },
    { dogName: 'Rex' },
    { managerName: 'Sam' },
    { maxAgents: 6 },
    { pacingSessions: 3 },
    { projectsDir: '/home/me/projects' },
    { runtime: 'terminal' },
    { runtime: 'sdk' },
    { scaling: 'approve' },
    { scaling: 'auto' },
    { sessionLimit: 0 },
    { trimIdleDesksMin: 120 },
    { tutorialStep: 0 },
    { tutorialStep: -1 },
    { setupDone: true, tutorialStep: 0 },
    // The Settings tabs send their whole section with the change merged in.
    { cloud: { ...DEFAULT_CLOUD, machineKind: 'box' } },
    { notify: { ...DEFAULT_NOTIFY, officeUrl: 'https://office.example.ts.net' } },
    { weather: { ...DEFAULT_WEATHER, mode: 'real', city: 'Lisbon' } },
    { worldEvents: { ...DEFAULT_WORLD_EVENTS, calm: true } },
    { themes: { ...DEFAULT_THEME_SETTINGS, birthday: { month: 7, day: 14 } } },
    { voice: { provider: 'elevenlabs', voiceId: 'demoVoiceAvery00001', voiceName: 'Avery' } },
    { voice: { provider: 'off' } },
    { listen: { provider: 'browser', autoSend: false, handsFree: true } },
  ])('passes %j', (patch) => {
    expect(parse(settingsBody, patch)).toEqual(patch);
  });

  it('trims the default model', () => {
    expect(parse(settingsBody, { defaultModel: ' gpt-5 ' })).toEqual({ defaultModel: 'gpt-5' });
  });

  // Literal inputs, never resolved here: Swarm resolves the path.
  it.each(['C:\\Users\\Me\\My Projects', '\\\\server\\share\\projects'])('passes the projects folder %j unchanged', (projectsDir) => {
    expect(parse(settingsBody, { projectsDir })).toEqual({ projectsDir });
  });

  it.each([
    [{ defaultEffort: 'bogus' }, 'defaultEffort'],
    [{ maxAgents: 'x' }, 'maxAgents'],
    [{ maxAgents: null }, 'maxAgents'],
    [{ defaultCli: '' }, 'defaultCli'],
    [{ defaultModel: '--x' }, 'defaultModel'],
    [{ runtime: 'docker' }, 'runtime'],
    [{ setupDone: 'yes' }, 'setupDone'],
    [{ managerName: 5 }, 'managerName'],
  ])('refuses %j', (patch, field) => {
    expect(refusal(() => parse(settingsBody, patch))).toMatchObject({ status: 400, message: expect.stringMatching(new RegExp(`^${field}: `)) });
  });

  it('passes {} and drops a top-level key it does not know', () => {
    expect(parse(settingsBody, {})).toEqual({});
    expect(parse(settingsBody, { companyName: 'Acme', isAdmin: true })).toEqual({ companyName: 'Acme' });
  });
});

describe('setupBody', () => {
  it("passes the setup wizard's answers and an empty body", () => {
    const answers = { managerName: 'Sam', companyName: 'Acme', scaling: 'approve', ceoName: 'Morgan', ceoLook: 'feminine', ceoColor: '#4a90d9' };
    expect(parse(setupBody, answers)).toEqual(answers);
    expect(parse(setupBody, {})).toEqual({});
  });

  it.each([
    [{ ceoLook: 'robot' }, 'ceoLook'],
    [{ scaling: 'sometimes' }, 'scaling'],
  ])('refuses %j', (body, field) => {
    expect(refusal(() => parse(setupBody, body))).toMatchObject({ status: 400, message: expect.stringMatching(new RegExp(`^${field}: `)) });
  });
});

const windowsFolder = 'C:\\Users\\Me\\My Projects\\app';
const uncFolder = '\\\\nas\\Shared Projects\\app';
const missingBody = { status: 400, message: 'request: Invalid input: expected object, received undefined' };
const refusedField = (field: string) => ({ status: 400, message: expect.stringMatching(new RegExp(`^${field}: `)) });

describe('connectRepoBody', () => {
  it("passes the project picker's repo with the floor's brief", () => {
    const body = { fullName: 'acme/app', mission: 'A todo app', autoAssign: true };
    expect(parse(connectRepoBody, body)).toEqual(body);
  });

  it('passes a repo URL, which gh takes too, and trims the repo', () => {
    expect(parse(connectRepoBody, { fullName: 'https://github.com/acme/app' })).toEqual({ fullName: 'https://github.com/acme/app' });
    expect(parse(connectRepoBody, { fullName: ' acme/app ' })).toEqual({ fullName: 'acme/app' });
  });

  it.each(['--help', '-R', 'a b', 'acme/app\u0000'])('refuses %j: a flag, a space or a control character', (fullName) => {
    expect(refusal(() => parse(connectRepoBody, { fullName }))).toEqual({ status: 400, message: 'fullName: must not contain spaces or control characters or start with "-"' });
  });

  it.each(['', '  '])('refuses the blank repo %j', (fullName) => {
    expect(refusal(() => parse(connectRepoBody, { fullName }))).toEqual({ status: 400, message: 'fullName: enter the repo as owner/name' });
  });

  it('refuses a missing body, which was a 500', () => {
    expect(refusal(() => parse(connectRepoBody, undefined))).toEqual(missingBody);
  });

  it.each([
    [{ fullName: 'acme/app', autoAssign: 'yes' }, 'autoAssign'],
    [{ fullName: 'acme/app', mission: 5 }, 'mission'],
    [{ fullName: 5 }, 'fullName'],
  ])('refuses %j', (body, field) => {
    expect(refusal(() => parse(connectRepoBody, body))).toMatchObject(refusedField(field));
  });
});

describe('connectFolderBody and publishFolderBody', () => {
  it.each([windowsFolder, uncFolder])('passes the folder %j as it is', (path) => {
    expect(parse(connectFolderBody, { path, mission: '', autoAssign: false })).toEqual({ path, mission: '', autoAssign: false });
    expect(parse(publishFolderBody, { path, visibility: 'private', mission: 'x', autoAssign: true })).toEqual({ path, visibility: 'private', mission: 'x', autoAssign: true });
  });

  it("leaves a publish's name to Swarm's sanitizer", () => {
    expect(parse(publishFolderBody, { path: windowsFolder, name: ' My App! ', description: 'A todo app' })).toEqual({
      path: windowsFolder,
      name: ' My App! ',
      visibility: 'private',
      description: 'A todo app',
    });
  });

  it('refuses a blank or missing folder', () => {
    expect(refusal(() => parse(connectFolderBody, { path: '' }))).toEqual({ status: 400, message: 'path: choose a folder' });
    expect(refusal(() => parse(publishFolderBody, {}))).toMatchObject(refusedField('path'));
    expect(refusal(() => parse(connectFolderBody, undefined))).toEqual(missingBody);
  });

  it('refuses a visibility other than private or public, which was silently private', () => {
    expect(refusal(() => parse(publishFolderBody, { path: windowsFolder, visibility: 'internal' }))).toMatchObject(refusedField('visibility'));
  });
});

describe('createRepoBody', () => {
  it("passes the project picker's new project, private by default", () => {
    const body = { name: 'pixel-todo', description: 'A todo app', visibility: 'public', mission: 'A todo app', autoAssign: true };
    expect(parse(createRepoBody, body)).toEqual(body);
    expect(parse(createRepoBody, { name: 'pixel-todo', description: '' })).toEqual({ name: 'pixel-todo', description: '', visibility: 'private' });
  });

  it('passes an organisation as the owner', () => {
    expect(parse(createRepoBody, { name: 'pixel-todo', owner: 'my-org' })).toEqual({ name: 'pixel-todo', owner: 'my-org', visibility: 'private' });
  });

  it.each([
    [{ name: '--clone' }, 'name'],
    [{ name: 'pixel-todo', owner: '-x' }, 'owner'],
    [{ name: 'pixel-todo', owner: 'my org' }, 'owner'],
    [{ name: 'pixel-todo', visibility: 'internal' }, 'visibility'],
    [{ description: 'no name' }, 'name'],
  ])('refuses %j', (body, field) => {
    expect(refusal(() => parse(createRepoBody, body))).toMatchObject(refusedField(field));
  });
});

describe('githubReposQuery and foldersQuery', () => {
  it('passes an owner, a blank one and none', () => {
    expect(parse(githubReposQuery, { owner: 'my-org' })).toEqual({ owner: 'my-org' });
    expect(parse(githubReposQuery, { owner: '' })).toEqual({ owner: '' });
    expect(parse(githubReposQuery, {})).toEqual({});
  });

  it.each(['-x', 'a b'])('refuses the owner %j', (owner) => {
    expect(refusal(() => parse(githubReposQuery, { owner }))).toMatchObject(refusedField('owner'));
  });

  it.each([windowsFolder, uncFolder])('passes the folder %j as it is', (dir) => {
    expect(parse(foldersQuery, { dir })).toEqual({ dir });
  });

  it('refuses a repeated key, which the query parser makes an array', () => {
    expect(refusal(() => parse(githubReposQuery, { owner: ['a', 'b'] }))).toMatchObject(refusedField('owner'));
    expect(refusal(() => parse(foldersQuery, { dir: ['a', 'b'] }))).toMatchObject(refusedField('dir'));
  });
});

describe('repoIdParam', () => {
  // Express has decoded the segment once: what is left is the id. '%252F' arrives as 'owner%2Fname', not as a slash.
  it.each(['acme/app', 'owner%2Fname', 'a%zz', '100%'])('returns %j as it is', (param) => {
    expect(repoIdParam(param)).toBe(param);
  });
});

describe('repoPatchBody', () => {
  it.each([
    { holdPaths: ['.env*', 'migrations/**'], connection: 'added 1765000000000' },
    { previewCommand: null, previewEnv: {} },
    { previewCommand: 'npm run dev', previewEnv: { PORT: '3000' } },
    { mission: 'A todo app' },
    { summary: 'Todo app · React + Vite' },
    { qaBrief: 'Add a todo, tick it, reload.' },
    { links: ['acme/api'] },
    { color: '#4a90d9' },
    { autoAssign: true },
    { autoMerge: false },
    { browserTesting: true },
  ])('passes the client patch %j', (patch) => {
    expect(parse(repoPatchBody, patch)).toEqual(patch);
  });

  it.each([
    [{ links: 'x' }, 'links'],
    [{ links: [5] }, 'links.0'],
    [{ previewCommand: 5 }, 'previewCommand'],
    [{ autoMerge: 'yes' }, 'autoMerge'],
    [{ holdPaths: '.env*' }, 'holdPaths'],
    [{ color: 5 }, 'color'],
  ])('refuses %j', (patch, field) => {
    expect(refusal(() => parse(repoPatchBody, patch))).toMatchObject(refusedField(field));
  });

  it('passes {} and drops a key it does not know, which it used to pass on', () => {
    expect(parse(repoPatchBody, {})).toEqual({});
    expect(parse(repoPatchBody, { autoMerge: true, isAdmin: true })).toEqual({ autoMerge: true });
  });
});

describe('createIssueBody and planBody', () => {
  it("passes the e2e typing spec's issue, and a body defaults to ''", () => {
    const issue = { title: 'Tidy the footer', body: 'Something to type.', assignTo: '69d6376a-eb99-48f4-8285-388b5f747931' };
    expect(parse(createIssueBody, issue)).toEqual(issue);
    expect(parse(createIssueBody, { title: 'Tidy the footer' })).toEqual({ title: 'Tidy the footer', body: '' });
  });

  it('refuses a missing title, no request body at all, and an issue body over MESSAGE_MAX * 2', () => {
    expect(refusal(() => parse(createIssueBody, { body: 'x' }))).toMatchObject(refusedField('title'));
    expect(refusal(() => parse(createIssueBody, undefined))).toEqual(missingBody);
    expect(refusal(() => parse(createIssueBody, { title: 'x', body: 'x'.repeat(MESSAGE_MAX * 2 + 1) }))).toMatchObject(refusedField('body'));
  });

  it('passes a brief or none, and refuses a brief that is not text', () => {
    expect(parse(planBody, {})).toEqual({});
    expect(parse(planBody, { mission: 'x' })).toEqual({ mission: 'x' });
    expect(refusal(() => parse(planBody, { mission: 5 }))).toMatchObject(refusedField('mission'));
  });
});

describe('the preview, QA and phone bodies', () => {
  it('passes what api.ts sends', () => {
    expect(parse(previewBody, {})).toEqual({});
    expect(parse(previewBody, { pr: 3 })).toEqual({ pr: 3 });
    expect(parse(prPreviewBody, { restart: false })).toEqual({ restart: false });
    expect(parse(watchBody, { viewer: 'tab-1a2b3c4d', repoId: null, pr: null })).toEqual({ viewer: 'tab-1a2b3c4d', repoId: null, pr: null });
    expect(parse(watchBody, { viewer: 'tab-1a2b3c4d', repoId: 'demo-co/pixel-todo', pr: 7 })).toEqual({ viewer: 'tab-1a2b3c4d', repoId: 'demo-co/pixel-todo', pr: 7 });
    expect(parse(previewSyncBody, { pr: null })).toEqual({ pr: null });
    expect(parse(previewSyncBody, {})).toEqual({ pr: null });
    expect(parse(qaBody, {})).toEqual({});
    expect(parse(qaBody, { agentId: 'agent-1' })).toEqual({ agentId: 'agent-1' });
    expect(parse(phoneReadBody, { at: 1_765_000_000_000 })).toEqual({ at: 1_765_000_000_000 });
  });

  it.each([0, -1, 1.5, '5'])('refuses PR number %j on every route that takes one', (pr) => {
    expect(refusal(() => parse(previewBody, { pr }))).toMatchObject(refusedField('pr'));
    expect(refusal(() => parse(watchBody, { viewer: 'tab-1a2b3c4d', repoId: 'demo-co/pixel-todo', pr }))).toMatchObject(refusedField('pr'));
    expect(refusal(() => parse(previewSyncBody, { pr }))).toMatchObject(refusedField('pr'));
  });

  it.each(['short', 'has space!!', undefined])('refuses viewer %j with the words the route used', (viewer) => {
    const expected = viewer === undefined ? refusedField('viewer') : { status: 400, message: 'viewer: must be an id of 8-64 letters, digits or dashes' };
    expect(refusal(() => parse(watchBody, { viewer }))).toMatchObject(expected);
  });

  it("refuses restart 'yes' and at 'now'", () => {
    expect(refusal(() => parse(prPreviewBody, { restart: 'yes' }))).toMatchObject(refusedField('restart'));
    expect(refusal(() => parse(phoneReadBody, { at: 'now' }))).toMatchObject(refusedField('at'));
  });
});

describe('the key, notification, update, usage, doctor and demo team bodies', () => {
  it('passes what api.ts sends', () => {
    expect(parse(keyBody, { key: 'sk-test' })).toEqual({ key: 'sk-test' });
    expect(parse(cloudTokenBody, { kind: 'github', value: 'ghp-test' })).toEqual({ kind: 'github', value: 'ghp-test' });
    expect(parse(webhookBody, { url: 'https://ntfy.sh/my-office-a8f3', token: 'tk_abcdefgh' })).toEqual({ url: 'https://ntfy.sh/my-office-a8f3', token: 'tk_abcdefgh' });
    expect(parse(notifyTestBody, { channel: 'ntfy' })).toEqual({ channel: 'ntfy' });
    const subscription = { endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } };
    expect(parse(pushDeviceBody, { subscription })).toEqual({ subscription });
    expect(parse(pushDeviceBody, {})).toEqual({});
    expect(parse(pushRemoveBody, { endpoint: subscription.endpoint })).toEqual({ endpoint: subscription.endpoint });
    expect(parse(officeUpdateBody, { action: 'now' })).toEqual({ action: 'now' });
    expect(parse(usageSimulateBody, { kind: 'limit' })).toEqual({ kind: 'limit' });
    expect(parse(doctorFixBody, { id: 'stuck:agent-1', fix: 'requeue' })).toEqual({ id: 'stuck:agent-1', fix: 'requeue' });
    expect(parse(doctorIgnoreBody, { id: 'stuck:agent-1' })).toEqual({ id: 'stuck:agent-1' });
    for (const action of ['restart', 'stuck', 'later', 'unclosed', 'check']) expect(parse(doctorDemoBody, { action })).toEqual({ action });
    expect(parse(demoProposalBody, { kind: 'hire' })).toEqual({ kind: 'hire' });
    expect(parse(demoProposalBody, { kind: 'let-go', floor: 2 })).toEqual({ kind: 'let-go', floor: 2 });
  });

  it('refuses a webhook value that is not text', () => {
    expect(refusal(() => parse(webhookBody, { url: 5 }))).toMatchObject(refusedField('url'));
  });

  it.each<[string, z.ZodType, unknown, string]>([
    ['office update action', officeUpdateBody, { action: 'soon' }, 'action'],
    ['usage kind', usageSimulateBody, { kind: 'boom' }, 'kind'],
    ['doctor fix', doctorFixBody, { id: 'stuck:agent-1', fix: 'reboot' }, 'fix'],
    ['doctor demo action', doctorDemoBody, { action: 'explode' }, 'action'],
    ['demo proposal floor', demoProposalBody, { kind: 'hire', floor: 0 }, 'floor'],
    ['cloud token kind', cloudTokenBody, { kind: 'gitlab', value: 'x' }, 'kind'],
  ])('refuses an unknown %s', (_name, schema, body, field) => {
    expect(refusal(() => parse(schema, body))).toMatchObject(refusedField(field));
  });

  it('refuses no request body at all where a field is required', () => {
    const required: z.ZodType[] = [notifyTestBody, pushRemoveBody, officeUpdateBody, usageSimulateBody, doctorFixBody, doctorIgnoreBody, doctorDemoBody, demoProposalBody, keyBody];
    for (const schema of required) expect(refusal(() => parse(schema, undefined))).toEqual(missingBody);
  });
});

describe('the ping-pong and progression bodies', () => {
  it('passes what api.ts sends', () => {
    const game = { players: ['player', 'agent-1'], score: [11, 9] };
    expect(parse(pongBody, game)).toEqual(game);
    expect(parse(decorBuyBody, { item: 'plant' })).toEqual({ item: 'plant' });
    expect(parse(decorPlaceBody, { item: 'plant', slot: null, from: null })).toEqual({ item: 'plant', slot: null, from: null });
    expect(parse(coffeeBody, { id: 'coffee-1a2b' })).toEqual({ id: 'coffee-1a2b' });
    expect(parse(demoProgressBody, { action: 'coins', repoId: 'demo-co/pixel-todo', coins: 50 })).toEqual({ action: 'coins', repoId: 'demo-co/pixel-todo', coins: 50 });
    expect(parse(demoProgressBody, { action: 'tenure', days: 30 })).toEqual({ action: 'tenure', days: 30 });
    expect(parse(demoProgressBody, { action: 'tenure', days: 30, agentId: 'agent-1' })).toEqual({ action: 'tenure', days: 30, agentId: 'agent-1' });
  });

  it("drops the other action's fields from a demo progress body", () => {
    expect(parse(demoProgressBody, { action: 'coins', repoId: 'demo-co/pixel-todo', coins: 50, days: 30 })).toEqual({ action: 'coins', repoId: 'demo-co/pixel-todo', coins: 50 });
  });

  it.each<[string, z.ZodType, unknown, string]>([
    ['one player', pongBody, { players: ['a'], score: [11, 9] }, 'players'],
    ['a score that is text', pongBody, { players: ['a', 'b'], score: ['11', 9] }, 'score.0'],
    ['a slot that is a number', decorPlaceBody, { item: 'plant', slot: 5, from: null }, 'slot'],
    ['an unknown progress action', demoProgressBody, { action: 'gold' }, 'action'],
    ['coins that are text', demoProgressBody, { action: 'coins', repoId: 'demo-co/pixel-todo', coins: '5' }, 'coins'],
  ])('refuses %s', (_name, schema, body, field) => {
    expect(refusal(() => parse(schema, body))).toMatchObject(refusedField(field));
  });
});
