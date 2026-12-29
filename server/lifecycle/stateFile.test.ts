import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STATE_FILE } from '#core/config.ts';
import { createDemoBackend } from '#backend/demo.ts';
import { keepStateCopy, loadStateFile, stateCopyFile, StateFileError } from './stateFile.ts';
import { Swarm } from '#office/swarm.ts';

// The state file is written through one temp file: a save that starts while another is still writing (the debounced
// save, then shutdown or an office update) has to wait for it, or one of them renames a temp file that's gone.
// The longer limit is for slow disks: a save waits until it is on the disk.
describe('the state file', { timeout: 20_000 }, () => {
  it('survives saves that overlap', async () => {
    const swarm = new Swarm(createDemoBackend()) as unknown as { writeState(): Promise<void> };
    await expect(Promise.all(Array.from({ length: 8 }, () => swarm.writeState()))).resolves.toHaveLength(8);
    expect(JSON.parse(await fs.readFile(STATE_FILE, 'utf8'))).toHaveProperty('agents');
  });

  it('is on the disk before it takes the old one\u2019s place', async () => {
    const swarm = new Swarm(createDemoBackend());
    const written = vi.spyOn(fs, 'writeFile');
    await swarm.writeState();
    expect(written.mock.calls).toEqual([[`${STATE_FILE}.tmp`, expect.any(String), { flush: true }]]);
    written.mockRestore();
  });
});

// What an office does with these answers is in stateRecovery.test.ts.
describe('loadStateFile', () => {
  const GOOD = JSON.stringify({ repos: [{ id: 'demo-co/pixel-todo' }], agents: [], chat: 'the newest one' });
  const EARLIER = JSON.stringify({ repos: [], agents: [], chat: 'an earlier one' });
  const PRIVATE = 'sk-private-key';
  /** Every way a file can be damaged, with what the manager is told. */
  const DAMAGED: [string, string, string][] = [
    ['empty', '', 'it is empty'],
    ['blank', ' \n', 'it is empty'],
    ['cut off', `{"repos":[{"env":"${PRIVATE}`, 'it is not whole JSON, 32 bytes'],
    ['full of NUL bytes', '\0'.repeat(64), 'it is not whole JSON, 64 bytes'],
    ['null', 'null', 'it has no lists of floors and agents'],
    ['a list', '[]', 'it has no lists of floors and agents'],
    ['without floors and agents', '{}', 'it has no lists of floors and agents'],
    ['without agents', '{"repos":[]}', 'it has no lists of floors and agents'],
    ['without floors', '{"agents":[]}', 'it has no lists of floors and agents'],
  ];

  let folder: string;
  let file: string;
  let warnings: string[];

  /** Everything in the folder, by name. */
  const onDisk = async () => Object.fromEntries(await Promise.all((await fs.readdir(folder)).map(async (name) => [name, await fs.readFile(path.join(folder, name), 'utf8')] as const)));
  const write = async (state: string | null, copy: string | null = null) => {
    if (state !== null) await fs.writeFile(file, state);
    if (copy !== null) await fs.writeFile(stateCopyFile(file), copy);
  };
  /** Loads the file, noting each text the clean-up was given by its chat. */
  const load = (trips: (loaded: Record<string, unknown>) => void = () => undefined) => {
    const taken: unknown[] = [];
    const result = loadStateFile(file, (loaded) => {
      taken.push(loaded.chat);
      trips(loaded);
    });
    return { result, taken };
  };
  /** The office must not start, and says why; everything on disk is as it was. */
  const refuses = async (...says: string[]) => {
    const before = await onDisk();
    const { result } = load();
    const error: Error = await result.then(() => Promise.reject(new Error('it started')), (refusal: Error) => refusal);
    expect(error).toBeInstanceOf(StateFileError);
    for (const text of [file, 'Nothing was changed', ...says]) expect(error.message).toContain(text);
    expect(error.message).not.toContain(PRIVATE);
    expect(await onDisk()).toEqual(before);
    return error.message;
  };
  const failing = (code: string) => Object.assign(new Error(`${code}: made up`), { code });
  /** Makes reads of this file fail with the code, as often as given. */
  const lock = (locked: string, times: number, code = 'EBUSY') => {
    const read = fs.readFile;
    let left = times;
    return vi.spyOn(fs, 'readFile').mockImplementation((async (...args: Parameters<typeof read>) => {
      if (args[0] === locked && left-- > 0) throw failing(code);
      return read(...args);
    }) as typeof read);
  };

  beforeEach(async () => {
    folder = await fs.mkdtemp(path.join(os.tmpdir(), 'state file ')); // a space, as in many Windows user names
    file = path.join(folder, 'state.json');
    warnings = [];
    vi.spyOn(console, 'warn').mockImplementation((...parts) => void warnings.push(parts.join(' ')));
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fs.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('starts a new office when there is no file, and writes nothing', async () => {
    const { result, taken } = load();
    expect(await result).toEqual({ from: 'new' });
    expect(taken).toEqual([]);
    expect(await onDisk()).toEqual({});
  });

  it('loads the copy when the file is gone', async () => {
    await write(null, EARLIER);
    await fs.utimes(stateCopyFile(file), new Date(5000), new Date(5000));
    const { result, taken } = load();
    expect(await result).toEqual({ from: 'copy', copyAt: 5000, damaged: null });
    expect(taken).toEqual(['an earlier one']);
    expect(await onDisk()).toEqual({ 'state.json.last-good': EARLIER });
  });

  // What the refusal below tells the manager to do for a new office: move the damaged file away.
  it('starts a new office when the file is gone and the copy is damaged, which is kept under another name', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 0, 2, 3, 4, 5) });
    await write(null, '{"repos":[');
    expect(await load().result).toEqual({ from: 'new' });
    const kept = 'state.json.last-good.damaged-20260102-030405';
    expect(await onDisk()).toEqual({ 'state.json.last-good': '{"repos":[', [kept]: '{"repos":[' });
    expect(warnings).toEqual([expect.stringContaining(path.join(folder, kept))]);
  });

  it('changes nothing when the copy goes away while the office starts from it', async () => {
    await write('{"repos":[', EARLIER);
    vi.spyOn(fs, 'stat').mockRejectedValue(failing('ENOENT'));
    await refuses(stateCopyFile(file), 'ENOENT');
  });

  // An antivirus scan may lock the file right after it was read.
  it('keeps the bytes it read of a damaged file, without reading it again', async () => {
    await write('{"repos":[', EARLIER);
    const read = fs.readFile;
    let reads = 0;
    vi.spyOn(fs, 'readFile').mockImplementation((async (...args: Parameters<typeof read>) => {
      if (args[0] === file && ++reads > 1) throw failing('EBUSY');
      return read(...args);
    }) as typeof read);
    const loaded = await load().result;
    expect(loaded).toMatchObject({ from: 'copy', damaged: { problem: expect.stringContaining('10 bytes') } });
    vi.restoreAllMocks();
    expect(Object.values(await onDisk())).toEqual(expect.arrayContaining(['{"repos":[', EARLIER]));
    expect(Object.keys(await onDisk())).toHaveLength(3);
  });

  it('refuses to start a new office when that damaged copy cannot be kept', async () => {
    await write(null, '{"repos":[');
    vi.spyOn(fs, 'writeFile').mockRejectedValue(failing('EACCES'));
    await refuses(stateCopyFile(file), 'EACCES', 'Move the copy away');
  });

  it('refuses when the file is gone and the copy cannot be read', async () => {
    await write(null, EARLIER);
    lock(stateCopyFile(file), 1, 'EIO');
    const error: Error = await load().result.then(() => Promise.reject(new Error('it started')), (refusal: Error) => refusal);
    expect(error).toBeInstanceOf(StateFileError);
    for (const text of ['is gone', 'could not be read (EIO)', 'The copy may be whole']) expect(error.message).toContain(text);
  });

  it('gives the text of a good file, and makes it the copy only when it is told to, once the office runs', async () => {
    await write(GOOD, EARLIER);
    const { result, taken } = load();
    expect(await result).toEqual({ from: 'state', text: GOOD });
    expect(taken).toEqual(['the newest one']);
    expect(await onDisk()).toEqual({ 'state.json': GOOD, 'state.json.last-good': EARLIER });
    await keepStateCopy(file, GOOD);
    expect(await onDisk()).toEqual({ 'state.json': GOOD, 'state.json.last-good': GOOD });
  });

  it("has the copy on the disk before it takes the old one's place", async () => {
    await write(GOOD);
    const written = vi.spyOn(fs, 'writeFile');
    await keepStateCopy(file, GOOD);
    expect(written.mock.calls).toEqual([[`${stateCopyFile(file)}.tmp`, GOOD, { flush: true }]]);
  });

  it('reads a file an editor saved with a byte order mark', async () => {
    await write(`\uFEFF${GOOD}`);
    const { result, taken } = load();
    expect(await result).toMatchObject({ from: 'state' });
    expect(taken).toEqual(['the newest one']);
  });

  it('goes on though the copy cannot be written', async () => {
    await write(GOOD, EARLIER);
    vi.spyOn(fs, 'writeFile').mockRejectedValue(failing('ENOSPC'));
    await keepStateCopy(file, GOOD);
    expect(warnings).toEqual([expect.stringMatching(/copy of the saved state .*last-good \(ENOSPC\)/)]);
    expect(await onDisk()).toEqual({ 'state.json': GOOD, 'state.json.last-good': EARLIER });
  });

  it.each(DAMAGED)('refuses a file that is %s when there is no copy', async (_what, text, problem) => {
    await write(text);
    await refuses(problem, 'there is no copy', 'Repair the file, or move it away');
  });

  it.each(DAMAGED)('loads the copy when the file is %s, and keeps the damaged one twice', async (_what, text, problem) => {
    await write(text, EARLIER);
    await fs.utimes(stateCopyFile(file), new Date(5000), new Date(5000));
    const { result, taken } = load();
    const from = await result;
    expect(from).toEqual({ from: 'copy', copyAt: 5000, damaged: { problem, aside: expect.stringMatching(/state\.json\.damaged-\d{8}-\d{6}$/) } });
    expect(taken).toEqual(['an earlier one']);
    const aside = path.basename(from.from === 'copy' && from.damaged ? from.damaged.aside : 'none');
    expect(await onDisk()).toEqual({ 'state.json': text, 'state.json.last-good': EARLIER, [aside]: text });
  });

  it('counts a file the clean-up trips over as damaged, and gives the clean-up the copy', async () => {
    await write(GOOD, EARLIER);
    const { result, taken } = load((loaded) => {
      if (loaded.chat === 'the newest one') throw new TypeError('no floor');
    });
    expect(await result).toMatchObject({ from: 'copy', damaged: { problem: 'loading it failed: TypeError: no floor' } });
    expect(taken).toEqual(['the newest one', 'an earlier one']);
  });

  it('sets aside a second damaged file of the same second under another name', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 0, 2, 3, 4, 5) });
    for (const text of ['first', 'second', 'third']) {
      await write(text, EARLIER);
      await load().result;
    }
    expect(await onDisk()).toMatchObject({
      'state.json.damaged-20260102-030405': 'first',
      'state.json.damaged-20260102-030405-2': 'second',
      'state.json.damaged-20260102-030405-3': 'third',
    });
  });

  it('refuses when the copy is damaged too', async () => {
    await write('', '{"repos":[');
    await refuses('it is empty', stateCopyFile(file), 'it is not whole JSON, 10 bytes');
  });

  it('refuses when the clean-up trips over both', async () => {
    await write(GOOD, EARLIER);
    const before = await onDisk();
    await expect(load(() => { throw new RangeError('no'); }).result).rejects.toThrow(StateFileError);
    expect(await onDisk()).toEqual(before);
  });

  it('keeps every byte of the damaged file, on the disk before the office saves', async () => {
    const bytes = Buffer.from([0x7b, 0xff, 0xfe, 0x00, 0xc3, 0x28]); // not text
    await fs.writeFile(file, bytes);
    await fs.writeFile(stateCopyFile(file), EARLIER);
    const written = vi.spyOn(fs, 'writeFile');
    const from = await load().result;
    const aside = from.from === 'copy' && from.damaged ? from.damaged.aside : 'none';
    expect(await fs.readFile(aside)).toEqual(bytes);
    expect(written.mock.calls).toEqual([[aside, bytes, { flag: 'wx', flush: true }]]);
  });

  // Moving the file away, as for one without a copy, would give up an office that can still come back.
  it('refuses when the damaged file cannot be set aside, and says that the copy is whole', async () => {
    await write('', EARLIER);
    const writeFile = fs.writeFile;
    vi.spyOn(fs, 'writeFile').mockImplementation(async (target) => {
      await writeFile(target as string, 'half of it');
      throw failing('ENOSPC');
    });
    expect(await refuses('it is empty', 'copied aside', 'ENOSPC', 'Its copy is whole')).not.toContain('move it away');
  });

  it('waits for a file that is locked for a moment', async () => {
    await write(GOOD);
    const read = lock(file, 2);
    const began = Date.now();
    expect(await load().result).toMatchObject({ from: 'state' });
    expect(read).toHaveBeenCalledTimes(3);
    expect(Date.now() - began).toBeGreaterThan(350); // two waits of 200 ms
  });

  // Whole, for all the office knows: neither the copy nor a name of its own.
  it.each([['EBUSY', 5], ['EPERM', 5], ['EACCES', 5], ['EIO', 1]])('refuses a file it cannot read (%s), though there is a copy', async (code, tries) => {
    await write(GOOD, EARLIER);
    const read = lock(file, 5, code);
    const { result, taken } = load();
    const error: Error = await result.then(() => Promise.reject(new Error('it started')), (refusal: Error) => refusal);
    expect(error).toBeInstanceOf(StateFileError);
    expect(error.message).toContain(`could not be read (${code})`);
    expect(error.message).toContain(file);
    expect(read).toHaveBeenCalledTimes(tries);
    expect(taken).toEqual([]);
    vi.restoreAllMocks();
    expect(await onDisk()).toEqual({ 'state.json': GOOD, 'state.json.last-good': EARLIER });
  });

  it('refuses a damaged file whose copy cannot be read', async () => {
    await write('', EARLIER);
    lock(stateCopyFile(file), 1, 'EIO');
    const error: Error = await load().result.then(() => Promise.reject(new Error('it started')), (refusal: Error) => refusal);
    expect(error).toBeInstanceOf(StateFileError);
    for (const text of ['could not be read (EIO)', 'it is empty', 'The copy may be whole']) expect(error.message).toContain(text);
    expect(error.message).not.toContain('move it away');
  });
});
