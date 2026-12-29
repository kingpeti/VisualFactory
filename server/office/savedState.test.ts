import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STATE_FILE } from '#core/config.ts';
import { createDemoBackend } from '#backend/demo.ts';
import { ADA_ID, heldPull, LINUS_ID, PIXEL_TODO, RESTARTED_AT, savedOffice, type SavedOffice, type SavedRow } from './savedOffice.samples.ts';
import { stateCopyFile } from '#lifecycle/stateFile.ts';
import { Swarm } from './swarm.ts';

// What an office that uses none of the later features keeps in state.json: a start and a save leave the file as it was,
// so an older version can still open it, and a key that a later version adds shows here, or in officeLoop.test.ts when it
// is added as agents work. Its fields are listed in savedOffice.samples.ts.

const TOP_LEVEL_KEYS = [
  'agents', 'ceo', 'held', 'messages', 'officeId', 'ops', 'phoneReadAt', 'pong', 'prLimits', 'progress', 'qa', 'repos', 'requests', 'settings',
];

let running: Swarm | null = null;

/** Starts an office on this state file (null: none yet, a first run) with the clock standing still. */
async function startFrom(state: Record<string, unknown> | null): Promise<Swarm> {
  for (const file of [STATE_FILE, stateCopyFile(STATE_FILE)]) await fs.rm(file, { force: true }); // a first run has neither
  await fs.mkdir(path.dirname(STATE_FILE), { recursive: true });
  if (state) await fs.writeFile(STATE_FILE, JSON.stringify(state));
  const backend = createDemoBackend();
  backend.demo = false; // a demo fills an empty office by itself, and writes itself a sample day
  backend.listPulls = async (fullName) => (fullName === PIXEL_TODO ? [heldPull()] : []);
  const swarm = new Swarm(backend);
  running = swarm;
  const internals = swarm as unknown as { schedule(): void; saveTerminals(all: boolean): Promise<void> };
  vi.spyOn(internals, 'schedule').mockImplementation(() => undefined); // vi.waitFor moves the clock a little
  // On shutdown it would wait for a timer, and the clock stands still: for any terminal an earlier run left in this folder.
  vi.spyOn(internals, 'saveTerminals').mockResolvedValue(undefined);
  await swarm.init();
  return swarm;
}

/** state.json as the office writes it now. */
async function saved(swarm: Swarm): Promise<SavedOffice> {
  await swarm.writeState();
  return JSON.parse(await fs.readFile(STATE_FILE, 'utf8')) as SavedOffice;
}

/** A row's keys and those of the objects in it: 'notify', 'notify.events', 'notify.events.hire'. */
const keysOf = (row: object): string[] =>
  Object.entries(row)
    .flatMap(([key, value]) => {
      const inside = value && typeof value === 'object' && !Array.isArray(value) ? keysOf(value) : [];
      return [key, ...inside.map((inner) => `${key}.${inner}`)];
    })
    .sort();
const without = (row: SavedRow, missing: string[]) => Object.fromEntries(Object.entries(row).filter(([key]) => !missing.includes(key)));

/** The sample as a start leaves it: the hold paths' stamp is new at every start, and the merge note is written again. */
function afterStart(): SavedOffice {
  const state = savedOffice();
  for (const floor of state.repos) floor.holdPathsAt = RESTARTED_AT;
  state.qa[0].mergeNote = null;
  return state;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: RESTARTED_AT });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(async () => {
  await running?.shutdown();
  running = null;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// The longer limit is for slow disks: a start makes dozens of disk calls, one after the other.
describe('state.json', { timeout: 20_000 }, () => {
  it('is the same after a start and a save, but for the hold paths stamp and the merge note', async () => {
    const swarm = await startFrom(savedOffice());
    expect(await saved(swarm)).toEqual(afterStart());
  });

  it('has the same keys for an office that opens, connects a floor and hires an agent today', async () => {
    const swarm = await startFrom(null);
    await swarm.connectRepo(PIXEL_TODO);
    swarm.hireAgent(PIXEL_TODO, { name: 'Grace' });
    await vi.waitFor(() => expect(swarm.snapshot().qa).toHaveLength(1)); // its first sync found #7
    const today = await saved(swarm);
    const sample = savedOffice();
    const [, linus, ceo] = sample.agents;
    expect(Object.keys(today).sort()).toEqual(TOP_LEVEL_KEYS);
    expect(keysOf(today.settings)).toEqual(keysOf(sample.settings));
    expect(today.repos.map(keysOf)).toEqual([keysOf(sample.repos[1])]); // the floor without a preview env of its own
    expect(today.agents.map((agent) => agent.name)).toEqual(['Morgan', 'Ada', 'Grace']);
    // Three keys come later: boxCli and devSessionCli with the office's next start, shots with QA's first report.
    expect(today.agents.map(keysOf)).toEqual([ceo, linus, linus].map((agent) => keysOf(without(agent, ['boxCli']))));
    expect(keysOf(today.qa[0])).toEqual(keysOf(without(sample.qa[0], ['devSessionCli', 'shots'])));
  });

  it('keeps fields it does not know on settings, floors, agents and QA records, and drops an unknown top-level key', async () => {
    const newer = savedOffice();
    const unknown = { laterField: { kept: [1, 'two'] } };
    for (const row of [newer.settings, newer.repos[0], newer.agents[0], newer.qa[0]]) Object.assign(row, unknown);
    newer.laterList = [{ id: 'one' }]; // init() copies a fixed list of keys: an older version loses what a later one added here

    const expected = afterStart();
    for (const row of [expected.settings, expected.repos[0], expected.agents[0], expected.qa[0]]) Object.assign(row, unknown);
    expect(await saved(await startFrom(newer))).toEqual(expected);
  });

  it('opens a file from the first version, which had only settings, repos, agents and qa', async () => {
    const { settings, repos, agents, qa } = savedOffice();
    const { managerName, companyName, projectsDir } = settings;
    // What rows got since then, and the value a start gives it: Ada's and #7's conversation is one of Claude Code's.
    const laterOnFloors = {
      autoMerge: true, holdPaths: [], holdPathsAt: RESTARTED_AT, connection: `added ${repos[0].addedAt}`, links: [], localPath: null,
      mission: '', summary: '', qaBrief: '', preview: { command: null, env: {} },
    };
    const laterOnAgents = { machine: null, boxCli: null, effort: '', look: 'feminine', style: null, task: null, cli: '', sessionCli: 'claude' };
    const laterInQa = {
      testedSha: null, passedSha: null, fixReason: null, mergeFixes: 0, retests: 0, pendingSince: null, mergeRetryAt: null, alerted: false,
      preQa: null, noChangeSha: null, devSessionCli: 'claude', rerunSha: null, rerunAt: null, qaChecks: null, stuckWhy: null, triages: 0,
      escalated: false,
    };
    const firstFloors = repos.map((floor) => without(floor, Object.keys(laterOnFloors)));
    const firstAgents = agents.map((agent) => without(agent, [...Object.keys(laterOnAgents), 'unsaved']));
    // Queued: one that passed would go back to QA at once, as nothing says which commit passed.
    const firstRecord = { ...without(qa[0], [...Object.keys(laterInQa), 'heldFor', 'shots']), status: 'queued', mergeNote: null };

    const office = await saved(await startFrom({ settings: { managerName, companyName, projectsDir }, repos: firstFloors, agents: firstAgents, qa: [firstRecord] }));
    expect(Object.keys(office).sort()).toEqual(TOP_LEVEL_KEYS);
    expect(office.settings).toEqual(settings); // the sample's other settings are the defaults, with the set-up done
    expect(office.repos).toEqual(firstFloors.map((floor) => ({ ...floor, ...laterOnFloors })));
    expect(office.agents.map((agent) => agent.id)).toEqual([ADA_ID, LINUS_ID, 'ceo']);
    expect(office.agents[0]).toEqual({ ...firstAgents[0], ...laterOnAgents });
    expect(office.qa).toEqual([{ ...firstRecord, ...laterInQa }]);
    expect(office).toMatchObject({ requests: [], messages: [], phoneReadAt: 0, held: [], pong: {} });
  });
});
