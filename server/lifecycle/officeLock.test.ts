import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  claimOffice,
  lockEpochs,
  lockVerdict,
  officeLockDir,
  parseOfficeLock,
  pidAlive,
  readMachine,
  refusalMessage,
  type ClaimDeps,
  type ClaimStep,
  type MachineDeps,
  type OfficeClaim,
  type OfficeInfo,
  type OfficeLock,
  type PartialLock,
  type VerdictInput,
} from './officeLock.ts';

const OURS = 'PC-1 win32 0f1e2d3c-aaaa';
const OTHER = 'PC-2 win32 9a8b7c6d-bbbb';
const HOUR_S = 60 * 60;

const lock = (over: Partial<OfficeLock> = {}): OfficeLock => ({
  pid: 4242,
  port: 4400,
  host: '127.0.0.1',
  demo: false,
  version: '1.2.3',
  app: path.resolve('cubefarm-app'),
  startedAt: Date.UTC(2026, 11, 16, 9, 30),
  uptime: 5000,
  machine: OURS,
  token: 'token-1',
  ...over,
});

const input = (over: Partial<VerdictInput> = {}): VerdictInput => ({
  ageMs: 60_000,
  selfPid: 1000,
  alive: () => true,
  graceMs: 10_000,
  uptime: 6000,
  machine: OURS,
  ...over,
});
const dead = () => false;

const failing = (code: string) => () => {
  throw Object.assign(new Error(`kill ${code}`), { code });
};

describe('pidAlive', () => {
  it('is true when the signal goes through, sending signal 0', () => {
    const kill = vi.fn(() => true);
    expect(pidAlive(42, kill)).toBe(true);
    expect(kill).toHaveBeenCalledWith(42, 0);
  });

  it('is false only for ESRCH and fails closed on anything else', () => {
    expect(pidAlive(42, failing('ESRCH'))).toBe(false);
    expect(pidAlive(42, failing('EPERM'))).toBe(true);
    expect(pidAlive(42, failing('EINVAL'))).toBe(true);
  });

  it('finds this process with the default kill', () => {
    expect(pidAlive(process.pid)).toBe(true);
  });
});

describe('parseOfficeLock', () => {
  it('gives null for text that is not a lock', () => {
    for (const text of ['', '{', '{"pid":"x"}', '{"pid":0}', '7', 'null', '[1]']) expect(parseOfficeLock(text)).toBeNull();
  });

  it('gives a PartialLock for another version format', () => {
    expect(parseOfficeLock('{"pid":7}')).toStrictEqual({ pid: 7, machine: null });
    const { uptime, ...withoutUptime } = lock();
    expect(uptime).toBe(5000);
    expect(parseOfficeLock(JSON.stringify(withoutUptime))).toStrictEqual({ pid: 4242, machine: OURS });
    expect(parseOfficeLock('{"pid":7,"machine":"","released":"yes"}')).toStrictEqual({ pid: 7, machine: null });
  });

  it('keeps released when it is literally true, and judges that released', () => {
    const parsed = parseOfficeLock('{"pid":7,"machine":{},"released":true}');
    expect(parsed).toStrictEqual({ pid: 7, machine: null, released: true });
    expect(lockVerdict(parsed, input())).toBe('released');
  });

  it('parses a full lock with and without released, and with machine null', () => {
    expect(parseOfficeLock(JSON.stringify(lock()))).toStrictEqual(lock());
    expect(parseOfficeLock(JSON.stringify(lock({ released: true })))).toStrictEqual(lock({ released: true }));
    expect(parseOfficeLock(JSON.stringify(lock({ released: false })))).toStrictEqual(lock({ released: false }));
    expect(parseOfficeLock(JSON.stringify(lock({ machine: null })))).toStrictEqual(lock({ machine: null }));
  });

  it('drops unknown keys and refuses out-of-range fields to a PartialLock', () => {
    expect(parseOfficeLock(JSON.stringify({ ...lock(), extra: 1 }))).toStrictEqual(lock());
    expect(parseOfficeLock(JSON.stringify(lock({ port: 70_000 })))).toStrictEqual({ pid: 4242, machine: OURS });
    expect(parseOfficeLock(JSON.stringify(lock({ uptime: -1 })))).toStrictEqual({ pid: 4242, machine: OURS });
    expect(parseOfficeLock(JSON.stringify(lock({ token: '' })))).toStrictEqual({ pid: 4242, machine: OURS });
  });
});

describe('lockEpochs', () => {
  it('keeps positive integers without leading zeros, highest first', () => {
    expect(lockEpochs(['3', '10', '1.abc.tmp', '01', '0', '.DS_Store'])).toEqual([10, 3]);
    expect(lockEpochs([])).toEqual([]);
  });

  it('puts the lock folder inside the home', () => {
    expect(officeLockDir(path.join('some', 'home'))).toBe(path.join('some', 'home', 'office.lock'));
  });
});

describe('lockVerdict', () => {
  it('waits for an unparsable file while it is young and calls it stale once old', () => {
    expect(lockVerdict(null, input({ ageMs: 500 }))).toBe('starting');
    expect(lockVerdict(null, input({ ageMs: 10_000 }))).toBe('stale');
    expect(lockVerdict(null, input({ ageMs: 60_000 }))).toBe('stale');
  });

  it('calls a released lock released over a live pid and from another machine', () => {
    expect(lockVerdict(lock({ released: true }), input())).toBe('released');
    expect(lockVerdict(lock({ released: true, machine: OTHER }), input())).toBe('released');
    expect(lockVerdict({ pid: 7, machine: null, released: true }, input())).toBe('released');
  });

  it('holds a lock on our machine while its pid runs and is not ours', () => {
    const alive = vi.fn((pid: number) => pid === 4242);
    expect(lockVerdict(lock(), input({ alive }))).toBe('held');
    expect(alive).toHaveBeenCalledWith(4242);
    expect(lockVerdict(lock(), input({ alive: dead }))).toBe('stale');
    expect(lockVerdict(lock({ pid: 1000 }), input({ selfPid: 1000 }))).toBe('stale');
    expect(lockVerdict(lock({ released: false }), input())).toBe('held');
  });

  it('holds a lock from another machine or an unidentified one even with a dead pid', () => {
    expect(lockVerdict(lock({ machine: OTHER }), input({ alive: dead }))).toBe('held');
    expect(lockVerdict(lock({ machine: null }), input({ alive: dead }))).toBe('held');
    expect(lockVerdict(lock(), input({ alive: dead, machine: null }))).toBe('held');
    expect(lockVerdict(lock({ machine: null }), input({ alive: dead, machine: null }))).toBe('held');
  });

  it('tells machines apart by OS id and pid namespace, not by hostname and platform alone', () => {
    const sameNameOtherId = 'PC-1 win32 ffffffff-cccc';
    expect(lockVerdict(lock({ machine: sameNameOtherId, uptime: 9000 }), input({ alive: dead }))).toBe('held');
    const host = 'box linux 1234abcd pid:[4026531836]';
    const container = 'box linux 1234abcd pid:[4026532999]';
    expect(lockVerdict(lock({ machine: container }), input({ alive: dead, machine: host }))).toBe('held');
    expect(lockVerdict(lock({ machine: host }), input({ alive: dead, machine: host }))).toBe('stale');
  });

  it('judges a PartialLock on our machine by its pid only, never by age', () => {
    const partial: PartialLock = { pid: 4242, machine: OURS };
    expect(lockVerdict(partial, input({ ageMs: 30 * 24 * HOUR_S * 1000 }))).toBe('held');
    expect(lockVerdict(partial, input({ alive: dead }))).toBe('stale');
    expect(lockVerdict({ pid: 1000, machine: OURS }, input({ selfPid: 1000 }))).toBe('stale');
    expect(lockVerdict({ pid: 7, machine: null }, input({ alive: dead }))).toBe('held');
  });

  it('calls a lock claimed at an uptime more than 2 s above ours stale, whatever its pid says', () => {
    expect(lockVerdict(lock({ uptime: 6003 }), input({ uptime: 6000 }))).toBe('stale');
    expect(lockVerdict(lock({ uptime: 6001 }), input({ uptime: 6000 }))).toBe('held');
    expect(lockVerdict(lock({ uptime: 6002 }), input({ uptime: 6000 }))).toBe('held');
  });

  it('keeps a live office held across a forward clock step', () => {
    const now = Date.UTC(2026, 11, 16, 12);
    const uptime = 6000;
    const stepped = lock({ uptime: 1000, startedAt: now - uptime * 1000 - HOUR_S * 1000 });
    expect(lockVerdict(stepped, input({ uptime }))).toBe('held');
  });
});

describe('refusalMessage', () => {
  const home = path.join('rel', 'home');
  const dir = officeLockDir(home);
  const advice = `Stop it, or start this one with its own SWARM_HOME. If no office is running there, delete the folder ${path.resolve(dir)}.`;

  it('names the holder, its address and the folder to delete', () => {
    const message = refusalMessage(lock({ host: '0.0.0.0', demo: true }), home, dir, OURS);
    expect(message).toBe(
      `Another office is using ${path.resolve(home)}: http://127.0.0.1:4400 (pid 4242, started 2026-12-16T09:30:00.000Z, demo, from ${path.resolve('cubefarm-app')}). ${advice}`,
    );
  });

  it('brackets IPv6, leaves out demo for a real office and the URL for port 0', () => {
    expect(refusalMessage(lock({ host: '::1' }), home, dir, OURS)).toContain(': http://[::1]:4400 (pid 4242, started');
    expect(refusalMessage(lock(), home, dir, OURS)).not.toContain('demo');
    const portless = refusalMessage(lock({ port: 0 }), home, dir, OURS);
    expect(portless).not.toContain('http://');
    expect(portless).toContain(`using ${path.resolve(home)} (pid 4242, started`);
  });

  it('names another machine by its hostname, never its OS id', () => {
    const message = refusalMessage(lock({ machine: OTHER }), home, dir, OURS);
    expect(message).toContain('(pid 4242 on PC-2, started');
    expect(message).not.toContain('9a8b7c6d');
  });

  it('says when the machine only changed its name, or cannot be identified', () => {
    const renamed = refusalMessage(lock({ machine: 'OLD-NAME win32 0f1e2d3c-aaaa' }), home, dir, OURS);
    expect(renamed).toContain('(pid 4242 on this machine under its earlier name OLD-NAME, started');
    expect(renamed).not.toContain('0f1e2d3c');
    expect(refusalMessage(lock({ machine: null }), home, dir, OURS)).toContain('(pid 4242 on an unidentified machine, started');
    expect(refusalMessage(lock(), home, dir, null)).toContain('(pid 4242 on an unidentified machine, started');
  });

  it('words a PartialLock and a starting office with the same advice', () => {
    expect(refusalMessage({ pid: 7, machine: OURS }, home, dir, OURS)).toBe(`Another office (pid 7) is using ${path.resolve(home)}. ${advice}`);
    expect(refusalMessage({ pid: 7, machine: null }, home, dir, OURS)).toBe(
      `Another office (pid 7 on an unidentified machine) is using ${path.resolve(home)}. ${advice}`,
    );
    expect(refusalMessage(null, home, dir, OURS)).toBe(`Another office is starting on ${path.resolve(home)}. ${advice}`);
  });

  it('leaves out a start time that is not a date', () => {
    expect(refusalMessage(lock({ startedAt: 1e20 }), home, dir, OURS)).toContain('(pid 4242, from ');
  });
});

describe('readMachine', () => {
  const REG_OUTPUT =
    '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    4c4c4544-0042-3510-8051-b4c04f4b4e32\r\n\r\n';
  const IOREG_OUTPUT =
    '+-o J314sAP  <class IOPlatformExpertDevice, id 0x100000215, registered, matched, active, busy 0 (0 ms), retain 39>\n' +
    '  {\n    "IOPlatformSerialNumber" = "C02ABC"\n    "IOPlatformUUID" = "A1B2C3D4-E5F6-1234-ABCD-0123456789AB"\n  }\n';
  const NAMESPACE = 'pid:[4026531836]';
  const missing = () => Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
  const files = (contents: Record<string, string>) => (file: string) => (file in contents ? Promise.resolve(contents[file]) : missing());
  const linux = { platform: 'linux' as const, hostname: () => 'box', readlink: async () => `${NAMESPACE}\n` };

  it('reads the MachineGuid on Windows through reg, in the 64-bit view', async () => {
    const run = vi.fn<MachineDeps['run']>(async () => REG_OUTPUT);
    expect(await readMachine({ run, platform: 'win32', hostname: () => 'PC-1' })).toBe('PC-1 win32 4c4c4544-0042-3510-8051-b4c04f4b4e32');
    expect(run).toHaveBeenCalledWith('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'], expect.anything());
  });

  it('reads the IOPlatformUUID on macOS through ioreg', async () => {
    const run = vi.fn<MachineDeps['run']>(async () => IOREG_OUTPUT);
    expect(await readMachine({ run, platform: 'darwin', hostname: () => 'mac' })).toBe('mac darwin A1B2C3D4-E5F6-1234-ABCD-0123456789AB');
    expect(run).toHaveBeenCalledWith('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], expect.anything());
  });

  it('reads /etc/machine-id on Linux, trimmed, followed by the pid namespace', async () => {
    const machine = await readMachine({ ...linux, readFile: files({ '/etc/machine-id': '0123abcd\n' }) });
    expect(machine).toBe(`box linux 0123abcd ${NAMESPACE}`);
  });

  it('falls back to the dbus machine id when /etc/machine-id is missing, uninitialized or empty', async () => {
    const firsts: Array<Record<string, string>> = [{}, { '/etc/machine-id': 'uninitialized\n' }, { '/etc/machine-id': ' \n' }];
    for (const first of firsts) {
      const readFile = files({ ...first, '/var/lib/dbus/machine-id': 'feed1234\n' });
      expect(await readMachine({ ...linux, readFile })).toBe(`box linux feed1234 ${NAMESPACE}`);
    }
  });

  it('gives null for an uninitialized or empty id, an unreadable namespace, an error or another platform', async () => {
    expect(await readMachine({ ...linux, readFile: files({ '/etc/machine-id': 'uninitialized\n' }) })).toBeNull();
    expect(await readMachine({ ...linux, readFile: files({ '/etc/machine-id': '', '/var/lib/dbus/machine-id': '\n' }) })).toBeNull();
    expect(await readMachine({ ...linux, readFile: files({ '/etc/machine-id': '0123abcd' }), readlink: missing })).toBeNull();
    expect(await readMachine({ ...linux, readFile: files({ '/etc/machine-id': '0123abcd' }), readlink: async () => '' })).toBeNull();
    const emptyGuid = '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    \r\n\r\nEnd of search\r\n';
    expect(await readMachine({ platform: 'win32', run: async () => emptyGuid })).toBeNull();
    expect(await readMachine({ platform: 'darwin', run: async () => '"IOPlatformUUID" = ""' })).toBeNull();
    const failing = async (): Promise<string> => {
      throw new Error('reg failed');
    };
    expect(await readMachine({ platform: 'win32', run: failing })).toBeNull();
    expect(await readMachine({ platform: 'freebsd' })).toBeNull();
  });

  // On Linux only CI's runner must have one: containers often have no machine id, and null is then the intended answer.
  const hasRealId = ['win32', 'darwin'].includes(process.platform) || (process.platform === 'linux' && Boolean(process.env.CI));
  it.runIf(hasRealId)('reads a real machine id on this platform', async () => {
    const machine = await readMachine();
    expect(machine).not.toBeNull();
    expect(machine?.startsWith(`${os.hostname()} ${process.platform} `)).toBe(true);
  });
});

// ---------- claimOffice: real files in a temp folder ----------

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const failWith = (code: string) => Object.assign(new Error(`fake ${code}`), { code });

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = () => settle();
  });
  return { promise, resolve };
}

/** A checkpoint that records each `<step> <epoch>` it meets and pauses the first time it meets one of `stops`. */
function gate(...stops: string[]) {
  const hits: string[] = [];
  const arrivals = new Map(stops.map((stop) => [stop, deferred()] as const));
  const resumes = new Map(stops.map((stop) => [stop, deferred()] as const));
  const checkpoint = async (step: ClaimStep, epoch: number): Promise<void> => {
    const hit = `${step} ${epoch}`;
    const first = !hits.includes(hit);
    hits.push(hit);
    const resume = resumes.get(hit);
    if (!first || !resume) return;
    arrivals.get(hit)?.resolve();
    await resume.promise;
  };
  return {
    hits,
    checkpoint,
    reached: (stop: string) => arrivals.get(stop)?.promise ?? Promise.reject(new Error(`no stop at ${stop}`)),
    resume: (stop: string) => resumes.get(stop)?.resolve(),
  };
}

/** Waits by the clock, not by a number of ticks: 100 000 of those are over in 0.1 s, sooner than a busy disk may answer. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 4_000;
  while (performance.now() < deadline) {
    if (condition()) return;
    await tick();
  }
  throw new Error(`timed out waiting until ${what}`);
}

/** Whether a folder can be deleted while a process holds a file in it open (libuv's POSIX delete on NTFS, any POSIX system). */
async function probeOpenDelete(): Promise<boolean> {
  const probe = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'officelock-probe-'));
  const folder = path.join(probe, 'office.lock');
  await fs.promises.mkdir(folder);
  const fd = fs.openSync(path.join(folder, '1'), 'wx');
  try {
    await fs.promises.rm(folder, { recursive: true, force: true });
    return !fs.existsSync(folder);
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
    await fs.promises.rm(probe, { recursive: true, force: true, maxRetries: 10 });
  }
}

/** Whether the temp volume takes hard links (FAT32 and exFAT don't, and the claim falls back to wx there). */
async function probeHardLinks(): Promise<boolean> {
  const probe = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'officelock-probe-'));
  try {
    const file = path.join(probe, 'file');
    await fs.promises.writeFile(file, '');
    return await fs.promises.link(file, path.join(probe, 'link')).then(
      () => true,
      () => false,
    );
  } finally {
    await fs.promises.rm(probe, { recursive: true, force: true, maxRetries: 10 });
  }
}

/** Kills `child` and its tree the way a crash would: no chance to release. */
function killTree(child: ChildProcess): Promise<void> {
  if (process.platform !== 'win32') {
    child.kill('SIGKILL');
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => (error ? reject(error) : resolve()));
  });
}

function releaseOf(result: OfficeClaim): () => void {
  if (!result.ok) throw new Error(`the claim was refused: ${result.message}`);
  return result.release;
}

function heldOf(result: OfficeClaim): Extract<OfficeClaim, { ok: true }> {
  if (!result.ok) throw new Error(`the claim was refused: ${result.message}`);
  return result;
}

describe('claimOffice', () => {
  const MACHINE = 'test-host linux 0123abcd pid:[4026531836]';
  const DEAD_PID = 999_001;
  // Claimants and holders here are pids 1001-1009, alive to each other; DEAD_PID never runs.
  const HOLDER_PID = 1009;
  const aliveHere = (pid: number) => pid > 1000 && pid < 1010;
  const HOUR_MS = 60 * 60 * 1000;
  const OPEN_DELETE = '(where a file a process holds open can be deleted)';
  const HARD_LINKS = '(where the temp volume has hard links)';
  const noLink: ClaimDeps['link'] = async () => {
    throw failWith('EPERM');
  };

  let root = '';
  let deletesOpenFiles = false;
  let hasHardLinks = false;
  let tokens = 0;
  const releases: Array<() => void> = [];

  beforeAll(async () => {
    deletesOpenFiles = await probeOpenDelete();
    hasHardLinks = await probeHardLinks();
  });

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'officelock-'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    for (const release of releases.splice(0)) release();
    vi.restoreAllMocks();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10 });
  });

  const info = (pid: number): OfficeInfo => ({
    port: pid + 3000,
    host: '127.0.0.1',
    demo: true,
    version: '0.0.0-test',
    app: path.resolve('cubefarm-app'),
  });

  /** A claim as test pid `pid` with a fast sleep; a claim that holds is released after the test. */
  async function claimAs(pid: number, home: string, over: Partial<ClaimDeps> = {}, office: OfficeInfo = info(pid)): Promise<OfficeClaim> {
    const result = await claimOffice(home, office, {
      pid,
      alive: aliveHere,
      uptime: () => 1000,
      machine: async () => MACHINE,
      token: () => `token-${pid}-${++tokens}`,
      sleep: tick,
      graceMs: 1000,
      boundMs: 10_000,
      stepMs: 1,
      ...over,
    });
    if (result.ok) releases.push(result.release);
    return result;
  }

  const storedLock = (over: Partial<OfficeLock> = {}): OfficeLock => ({
    pid: DEAD_PID,
    port: 4999,
    host: '127.0.0.1',
    demo: true,
    version: '0.0.0-old',
    app: path.resolve('cubefarm-app'),
    startedAt: Date.now() - 60_000,
    uptime: 500,
    machine: MACHINE,
    token: 'token-stored',
    ...over,
  });

  async function writeEpoch(home: string, name: number | string, content: OfficeLock | string): Promise<string> {
    const dir = officeLockDir(home);
    await fs.promises.mkdir(dir, { recursive: true });
    const file = path.join(dir, String(name));
    await fs.promises.writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
  }

  const readEpoch = (home: string, epoch: number) => fs.promises.readFile(path.join(officeLockDir(home), String(epoch)), 'utf8');
  const listing = async (home: string) => (await fs.promises.readdir(officeLockDir(home))).sort();
  const removeLockFolder = (home: string) => fs.promises.rm(officeLockDir(home), { recursive: true, force: true, maxRetries: 10 });

  async function age(file: string): Promise<void> {
    const past = new Date(Date.now() - 60_000);
    await fs.promises.utimes(file, past, past);
  }

  it('claims an empty home as office.lock/1 with our pid and token', async () => {
    const result = await claimAs(1001, root);
    expect(result).toMatchObject({ ok: true, tookOver: null });
    expect(await listing(root)).toEqual(['1']);
    expect(parseOfficeLock(await readEpoch(root, 1))).toMatchObject({
      pid: 1001,
      port: 4001,
      demo: true,
      uptime: 1000,
      machine: MACHINE,
      token: expect.stringMatching(/^token-1001-/),
    });
  });

  it('marks the lock released on release, and a second release is a no-op', async () => {
    const release = releaseOf(await claimAs(1001, root));
    release();
    const released = parseOfficeLock(await readEpoch(root, 1));
    expect(released).toMatchObject({ pid: 1001, released: true, token: expect.stringMatching(/^token-1001-/) });
    await fs.promises.writeFile(path.join(officeLockDir(root), '1'), 'changed by hand');
    release();
    expect(await readEpoch(root, 1)).toBe('changed by hand');
    expect(console.warn).not.toHaveBeenCalled();
  });

  it(`leaves a file that replaced ours alone on release, after the folder was deleted ${OPEN_DELETE}`, async (context) => {
    context.skip(!deletesOpenFiles, 'this platform cannot delete a file a process holds open');
    const release = releaseOf(await claimAs(1001, root));
    await removeLockFolder(root);
    expect(await claimAs(1002, root)).toMatchObject({ ok: true });
    const bytes = await readEpoch(root, 1);
    expect(() => release()).not.toThrow();
    expect(await readEpoch(root, 1)).toBe(bytes);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('publishes the bound port of a port-0 office through its handle, keeping its pid and token', async () => {
    const office = heldOf(await claimAs(1001, root, {}, { ...info(1001), port: 0 }));
    const claimed = parseOfficeLock(await readEpoch(root, 1));
    expect(claimed).toMatchObject({ pid: 1001, port: 0 });
    office.publishPort(54_321);
    expect(parseOfficeLock(await readEpoch(root, 1))).toEqual({ ...claimed, port: 54_321 });
    expect(await listing(root)).toEqual(['1']);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('names the published port in a second claim refusal, where port 0 gave no URL', async () => {
    const office = heldOf(await claimAs(1001, root, {}, { ...info(1001), port: 0 }));
    const before = await claimAs(1002, root);
    expect(before).toMatchObject({ ok: false, holder: { pid: 1001, port: 0 } });
    expect(before.ok ? '' : before.message).not.toContain('http://');
    office.publishPort(54_321);
    const after = await claimAs(1002, root);
    expect(after).toMatchObject({ ok: false, holder: { pid: 1001, port: 54_321 } });
    expect(after.ok ? '' : after.message).toContain('http://127.0.0.1:54321 (pid 1001');
  });

  it('keeps the published port when it releases', async () => {
    const office = heldOf(await claimAs(1001, root, {}, { ...info(1001), port: 0 }));
    office.publishPort(54_321);
    office.release();
    expect(parseOfficeLock(await readEpoch(root, 1))).toMatchObject({ pid: 1001, port: 54_321, released: true });
  });

  it('keeps a complete lock when publishPort fails to write, so a later claim past grace is still refused', async () => {
    const office = heldOf(await claimAs(1001, root, {}, { ...info(1001), port: 0 }));
    const claimed = await readEpoch(root, 1);
    vi.spyOn(fs, 'writeSync').mockImplementationOnce(() => {
      throw failWith('ENOSPC');
    });
    office.publishPort(54_321);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('could not write port 54321'));
    expect(await readEpoch(root, 1)).toBe(claimed);
    const later = await claimAs(1002, root, { now: () => Date.now() + 60_000 });
    expect(later).toMatchObject({ ok: false, holder: { pid: 1001, port: 0 } });
  });

  it('puts the complete lock back when publishPort fails part way, so a later claim past grace is still refused', async () => {
    const office = heldOf(await claimAs(1001, root, {}, { ...info(1001), port: 0 }));
    const claimed = await readEpoch(root, 1);
    const realWriteSync = fs.writeSync.bind(fs) as (fd: number, buffer: Buffer, offset: number, length: number, position: number) => number;
    const halfThenFail = vi.spyOn(fs, 'writeSync');
    halfThenFail.mockImplementationOnce(((fd: number, buffer: Buffer, offset: number, length: number, position: number) =>
      realWriteSync(fd, buffer, offset, Math.floor(length / 2), position)) as typeof fs.writeSync);
    halfThenFail.mockImplementationOnce(() => {
      throw failWith('ENOSPC');
    });
    office.publishPort(54_321);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('could not write port 54321'));
    expect(await readEpoch(root, 1)).toBe(claimed);
    const later = await claimAs(1002, root, { now: () => Date.now() + 60_000 });
    expect(later).toMatchObject({ ok: false, holder: { pid: 1001, port: 0 } });
    office.publishPort(54_322);
    expect(parseOfficeLock(await readEpoch(root, 1))).toMatchObject({ pid: 1001, port: 54_322 });
  });

  it('throws, so the office stops, when publishPort fails part way and putting the lock back fails too', async () => {
    const office = heldOf(await claimAs(1001, root, {}, { ...info(1001), port: 0 }));
    const claimed = await readEpoch(root, 1);
    const published = JSON.stringify({ ...JSON.parse(claimed), port: 54_321 });
    // The write stops inside the new port, so what follows it is the old lock's rest: `"port":54"host":...`.
    const cut = published.indexOf('54321') + 2;
    const realWriteSync = fs.writeSync.bind(fs) as (fd: number, buffer: Buffer, offset: number, length: number, position: number) => number;
    const failing = vi.spyOn(fs, 'writeSync');
    failing.mockImplementationOnce(((fd: number, buffer: Buffer, offset: number, _length: number, position: number) =>
      realWriteSync(fd, buffer, offset, cut, position)) as typeof fs.writeSync);
    failing.mockImplementationOnce(() => {
      throw failWith('ENOSPC');
    });
    failing.mockImplementationOnce(() => {
      throw failWith('EIO');
    });
    expect(() => office.publishPort(54_321)).toThrow(/could not write port 54321 into .*ENOSPC.*putting the lock back failed too.*EIO/);
    expect(console.warn).not.toHaveBeenCalled();
    // What the disk kept: the start of the new lock over the old one, which doesn't parse.
    expect(await readEpoch(root, 1)).toBe(published.slice(0, cut) + claimed.slice(cut));
    expect(parseOfficeLock(await readEpoch(root, 1))).toBeNull();
    // The office stopping releases on 'exit', which writes a complete lock again once the disk takes it.
    office.release();
    expect(parseOfficeLock(await readEpoch(root, 1))).toMatchObject({ pid: 1001, port: 54_321, released: true });
  });

  it('leaves the file alone on publishPort with the port it has, and after release', async () => {
    const office = heldOf(await claimAs(1001, root));
    const file = path.join(officeLockDir(root), '1');
    await fs.promises.writeFile(file, 'changed by hand');
    office.publishPort(4001);
    expect(await readEpoch(root, 1)).toBe('changed by hand');
    office.release();
    const released = await readEpoch(root, 1);
    expect(parseOfficeLock(released)).toMatchObject({ pid: 1001, port: 4001, released: true });
    expect(() => office.publishPort(54_321)).not.toThrow();
    expect(await readEpoch(root, 1)).toBe(released);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it(`leaves a file that replaced ours alone on publishPort, after the folder was deleted ${OPEN_DELETE}`, async (context) => {
    context.skip(!deletesOpenFiles, 'this platform cannot delete a file a process holds open');
    const office = heldOf(await claimAs(1001, root, {}, { ...info(1001), port: 0 }));
    await removeLockFolder(root);
    expect(await claimAs(1002, root)).toMatchObject({ ok: true });
    const bytes = await readEpoch(root, 1);
    expect(() => office.publishPort(54_321)).not.toThrow();
    expect(await readEpoch(root, 1)).toBe(bytes);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('takes epoch 2 after a release, with no took-over line, and removes 1', async () => {
    releaseOf(await claimAs(1001, root))();
    expect(await claimAs(1002, root)).toMatchObject({ ok: true, tookOver: null });
    expect(await listing(root)).toEqual(['2']);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('refuses a released top over a held lower epoch, naming the lower holder', async () => {
    await writeEpoch(root, 1, storedLock({ pid: HOLDER_PID }));
    await writeEpoch(root, 2, storedLock({ pid: 1002, released: true }));
    expect(await claimAs(1001, root)).toMatchObject({ ok: false, holder: { pid: HOLDER_PID } });
    expect(await listing(root)).toEqual(['1', '2']);
  });

  it('refuses a live holder with its port and leaves its file untouched', async () => {
    await writeEpoch(root, 1, storedLock({ pid: HOLDER_PID, port: 4321 }));
    const bytes = await readEpoch(root, 1);
    const result = await claimAs(1001, root);
    expect(result).toMatchObject({ ok: false, holder: { pid: HOLDER_PID, port: 4321 } });
    expect(result.ok ? '' : result.message).toContain('http://127.0.0.1:4321 (pid 1009');
    expect(await readEpoch(root, 1)).toBe(bytes);
    expect(await listing(root)).toEqual(['1']);
  });

  it('waits on a young unparsable lock until the bound, below the grace, refuses it as starting; passes it once old', async () => {
    const file = await writeEpoch(root, 1, '');
    let clock = 0;
    const young = await claimAs(1001, root, {
      elapsed: () => clock,
      sleep: async (ms) => {
        clock += ms;
        await tick();
      },
      stepMs: 100,
      boundMs: 500,
      graceMs: 10_000,
    });
    expect(young).toMatchObject({ ok: false, holder: null });
    expect(young.ok ? '' : young.message).toContain(`Another office is starting on ${path.resolve(root)}`);
    expect(clock).toBe(500);
    expect(await listing(root)).toEqual(['1']);
    await age(file);
    expect(await claimAs(1002, root, { graceMs: 10_000 })).toMatchObject({ ok: true, tookOver: null });
    expect(await listing(root)).toEqual(['2']);
  });

  it('keeps waiting on a young unparsable lock until elapsed reaches the bound while the wall clock jumps', async () => {
    await writeEpoch(root, 1, '');
    let clock = 0;
    let readings = 0;
    const result = await claimAs(1001, root, {
      // Each reading an hour earlier than the last: a bound kept on the wall clock would never end.
      now: () => Date.now() - HOUR_MS * readings++,
      elapsed: () => clock,
      sleep: async (ms) => {
        clock += ms;
        await tick();
      },
      stepMs: 100,
      boundMs: 1000,
      graceMs: 10_000,
    });
    expect(result).toMatchObject({ ok: false, holder: null });
    expect(clock).toBe(1000);
    expect(readings).toBe(10);
    expect(await listing(root)).toEqual(['1']);
  });

  it('passes a live pid whose lock was claimed at an uptime above ours, and says it took over', async () => {
    const file = await writeEpoch(root, 1, storedLock({ pid: HOLDER_PID, uptime: 5000 }));
    expect(await claimAs(1001, root)).toMatchObject({ ok: true, tookOver: { pid: HOLDER_PID, uptime: 5000 } });
    expect(console.warn).toHaveBeenCalledWith(`  took over ${file}: the office that held it (pid ${HOLDER_PID}, port 4999) is gone`);
    expect(await listing(root)).toEqual(['2']);
  });

  it('throws at once on a port its own lock would not parse, publishing nothing', async () => {
    for (const port of [70_000, -1, Number.NaN]) {
      const claim = claimOffice(root, { ...info(1001), port }, { pid: 1001, machine: async () => MACHINE, sleep: tick, boundMs: 200, stepMs: 1 });
      await expect(claim).rejects.toThrow(`port ${port}; SWARM_PORT takes a whole number from 0 to 65535`);
    }
    expect(fs.existsSync(officeLockDir(root))).toBe(false);
  });

  it(`publishes a lock that is complete when it appears, and leaves no temp ${HARD_LINKS}`, async (context) => {
    context.skip(!hasHardLinks, 'the temp volume has no hard links');
    let existedBefore = true;
    let appeared = '';
    const link = async (existing: string, target: string) => {
      existedBefore = fs.existsSync(target);
      await fs.promises.link(existing, target);
      appeared = await fs.promises.readFile(target, 'utf8');
    };
    expect(await claimAs(1001, root, { link })).toMatchObject({ ok: true });
    expect(existedBefore).toBe(false);
    expect(parseOfficeLock(appeared)).toMatchObject({ pid: 1001, token: expect.stringMatching(/^token-1001-/) });
    expect(await listing(root)).toEqual(['1']);
  });

  it('falls back to a wx create when link fails with EPERM or EISDIR', async () => {
    for (const code of ['EPERM', 'EISDIR']) {
      const home = path.join(root, code);
      const link = async () => {
        throw failWith(code);
      };
      const release = releaseOf(await claimAs(1001, home, { link }));
      expect(parseOfficeLock(await readEpoch(home, 1))).toMatchObject({ pid: 1001 });
      expect(await listing(home)).toEqual(['1']);
      release();
      expect(parseOfficeLock(await readEpoch(home, 1))).toMatchObject({ pid: 1001, released: true });
    }
  });

  it('goes back to step 1 after a link ENOENT and claims', async () => {
    let links = 0;
    const link = async (existing: string, target: string) => {
      if (++links === 1) throw failWith('ENOENT');
      await fs.promises.link(existing, target);
    };
    const claimant = gate();
    expect(await claimAs(1001, root, { link, checkpoint: claimant.checkpoint })).toMatchObject({ ok: true });
    expect(links).toBe(2);
    expect(claimant.hits.filter((hit) => hit === 'publish 1')).toHaveLength(2);
    expect(await listing(root)).toEqual(['1']);
  });

  it('goes back to step 1 when office.lock is deleted before step 3, and takes epoch 1', async () => {
    await writeEpoch(root, 1, storedLock());
    const hits: string[] = [];
    const checkpoint = async (step: ClaimStep, epoch: number) => {
      hits.push(`${step} ${epoch}`);
      if (hits.length === 1) await removeLockFolder(root);
    };
    expect(await claimAs(1001, root, { checkpoint })).toMatchObject({ ok: true, tookOver: null });
    // The temp open failed with ENOENT: the first pass never reached its write.
    expect(hits.filter((hit) => /^(publish|temp)/.test(hit))).toEqual(['publish 2', 'publish 1', 'temp 1']);
    expect(await listing(root)).toEqual(['1']);
    expect(parseOfficeLock(await readEpoch(root, 1))).toMatchObject({ pid: 1001 });
  });

  it('judges a lower epoch whose read fails with EPERM twice, then claims', async () => {
    const lower = await writeEpoch(root, 1, storedLock({ port: 4777 }));
    await writeEpoch(root, 2, storedLock({ pid: 1002, released: true }));
    let reads = 0;
    const readFile = async (file: string) => {
      if (file === lower && ++reads <= 2) throw failWith('EPERM');
      return fs.promises.readFile(file, 'utf8');
    };
    expect(await claimAs(1001, root, { readFile })).toMatchObject({ ok: true, tookOver: { pid: DEAD_PID, port: 4777 } });
    // Two failures, then step 2's read and verify's.
    expect(reads).toBe(4);
    expect(await listing(root)).toEqual(['3']);
  });

  it('resolves ok when a cleanup rm fails with EBUSY, trying once without retries and leaving that file', async () => {
    const lower = await writeEpoch(root, 1, storedLock());
    const calls: Array<{ file: string; options: { force: boolean } }> = [];
    const rm = async (file: string, options: { force: boolean }) => {
      calls.push({ file, options });
      if (file === lower) throw failWith('EBUSY');
      await fs.promises.rm(file, options);
    };
    expect(await claimAs(1001, root, { rm })).toMatchObject({ ok: true });
    expect(calls.filter((call) => call.file === lower)).toEqual([{ file: lower, options: { force: true } }]);
    expect(calls.every((call) => !('maxRetries' in call.options))).toBe(true);
    expect(await listing(root)).toEqual(['1', '2']);
  });

  it('ignores and leaves names that are not epochs, and removes only temps older than the grace', async () => {
    for (const name of ['notes.txt', '01', '.DS_Store', '7.old.tmp']) await age(await writeEpoch(root, name, 'x'));
    await writeEpoch(root, '8.young.tmp', 'x');
    expect(await claimAs(1001, root)).toMatchObject({ ok: true });
    expect(await listing(root)).toEqual(['.DS_Store', '01', '1', '8.young.tmp', 'notes.txt'].sort());
  });

  it(`(a) refuses the claimant whose link lost, naming the one that published first ${HARD_LINKS}`, async (context) => {
    context.skip(!hasHardLinks, 'the temp volume has no hard links');
    await writeEpoch(root, 1, storedLock());
    const linkCodes: string[] = [];
    const recordingLink = async (existing: string, target: string) => {
      await fs.promises.link(existing, target).catch((error: NodeJS.ErrnoException) => {
        linkCodes.push(String(error.code));
        throw error;
      });
    };
    const claimantB = gate('verify 2');
    const claimantC = gate('publish 2');
    const claimC = claimAs(1003, root, { link: recordingLink, checkpoint: claimantC.checkpoint });
    await claimantC.reached('publish 2');
    const claimB = claimAs(1002, root, { checkpoint: claimantB.checkpoint });
    await claimantB.reached('verify 2');
    const bytesB = await readEpoch(root, 2);
    claimantC.resume('publish 2');
    expect(await claimC).toMatchObject({ ok: false, holder: { pid: 1002 } });
    expect(linkCodes).toEqual(['EEXIST']);
    claimantB.resume('verify 2');
    expect(await claimB).toMatchObject({ ok: true, tookOver: { pid: DEAD_PID } });
    expect(await readEpoch(root, 2)).toBe(bytesB);
    expect(await listing(root)).toEqual(['2']);
  });

  it('(b) a claimant that paused past two claims finds a higher epoch, releases its own file and is refused', async () => {
    await writeEpoch(root, 1, storedLock());
    const claimantP = gate('publish 2');
    const claimP = claimAs(1001, root, { checkpoint: claimantP.checkpoint });
    await claimantP.reached('publish 2');
    releaseOf(await claimAs(1002, root))();
    expect(await claimAs(1003, root)).toMatchObject({ ok: true });
    expect(await listing(root)).toEqual(['3']);
    const bytesS = await readEpoch(root, 3);
    claimantP.resume('publish 2');
    expect(await claimP).toMatchObject({ ok: false, holder: { pid: 1003 } });
    expect(claimantP.hits).toContain('verify 2');
    expect(parseOfficeLock(await readEpoch(root, 2))).toMatchObject({ pid: 1001, released: true, token: expect.any(String) });
    expect(await readEpoch(root, 3)).toBe(bytesS);
  });

  // A round is a couple of dozen file operations, about 15 ms locally; a Windows runner with slow I/O took over a
  // second per round, so the default 5 s ran out.
  it('(c) gives exactly one holder of two concurrent claims on a stale lock', async () => {
    for (let round = 0; round < 5; round++) {
      const home = path.join(root, `round-${round}`);
      await writeEpoch(home, 1, storedLock());
      const [first, second] = await Promise.all([claimAs(1001, home), claimAs(1002, home)]);
      expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
      const [winner, loser] = first.ok ? ([1001, second] as const) : ([1002, first] as const);
      expect(loser).toMatchObject({ ok: false, holder: { pid: winner } });
    }
  }, 30_000);

  it('(d) backs off from a slow wx writer that finished and verified while we paused', async () => {
    const slow = await writeEpoch(root, 1, '');
    await age(slow);
    const claimantP = gate('publish 2');
    const claimP = claimAs(1001, root, { checkpoint: claimantP.checkpoint });
    await claimantP.reached('publish 2');
    await fs.promises.writeFile(slow, JSON.stringify(storedLock({ pid: HOLDER_PID, token: 'token-slow' })));
    const bytes = await readEpoch(root, 1);
    claimantP.resume('publish 2');
    expect(await claimP).toMatchObject({ ok: false, holder: { pid: HOLDER_PID } });
    expect(parseOfficeLock(await readEpoch(root, 2))).toMatchObject({ pid: 1001, released: true });
    expect(await readEpoch(root, 1)).toBe(bytes);
  });

  it('(e) backs off when the folder was deleted by hand and another office took epoch 1', async () => {
    await writeEpoch(root, 1, storedLock());
    const claimantP = gate('publish 2');
    const claimP = claimAs(1001, root, { checkpoint: claimantP.checkpoint });
    await claimantP.reached('publish 2');
    await removeLockFolder(root);
    expect(await claimAs(1002, root)).toMatchObject({ ok: true, tookOver: null });
    const bytesQ = await readEpoch(root, 1);
    claimantP.resume('publish 2');
    expect(await claimP).toMatchObject({ ok: false, holder: { pid: 1002 } });
    expect(parseOfficeLock(await readEpoch(root, 2))).toMatchObject({ pid: 1001, released: true });
    expect(await readEpoch(root, 1)).toBe(bytesQ);
  });

  it(`(f) never touches a reused number: three claimants, folder deleted under a wx writer ${OPEN_DELETE}`, async (context) => {
    context.skip(!deletesOpenFiles, 'this platform cannot delete a file a process holds open');
    const claimantA = gate('write 1');
    const claimA = claimAs(1001, root, { link: noLink, checkpoint: claimantA.checkpoint });
    await claimantA.reached('write 1');
    await age(path.join(officeLockDir(root), '1'));
    const claimantC = gate('publish 2', 'verify 2');
    const claimC = claimAs(1003, root, { link: noLink, checkpoint: claimantC.checkpoint });
    await claimantC.reached('publish 2');
    await removeLockFolder(root);
    expect(await claimAs(1002, root, { link: noLink })).toMatchObject({ ok: true });
    const bytesB = await readEpoch(root, 1);
    claimantC.resume('publish 2');
    await claimantC.reached('verify 2');
    claimantA.resume('write 1');
    expect(await claimA).toMatchObject({ ok: false, holder: { pid: 1003 } });
    expect(claimantA.hits).toContain('verify 1');
    claimantC.resume('verify 2');
    expect(await claimC).toMatchObject({ ok: false, holder: { pid: 1002 } });
    expect(parseOfficeLock(await readEpoch(root, 2))).toMatchObject({ pid: 1003, released: true });
    expect(await readEpoch(root, 1)).toBe(bytesB);
    expect(await listing(root)).toEqual(['1', '2']);
  });

  it(`(f) never touches a reused number: two claimants, the writer finds its token gone ${OPEN_DELETE}`, async (context) => {
    context.skip(!deletesOpenFiles, 'this platform cannot delete a file a process holds open');
    const claimantA = gate('write 1');
    const claimA = claimAs(1001, root, { link: noLink, checkpoint: claimantA.checkpoint });
    await claimantA.reached('write 1');
    await removeLockFolder(root);
    expect(await claimAs(1002, root, { link: noLink })).toMatchObject({ ok: true });
    const bytesB = await readEpoch(root, 1);
    claimantA.resume('write 1');
    expect(await claimA).toMatchObject({ ok: false, holder: { pid: 1002 } });
    // Verify's read of its own file found the token gone; it never went on to the final read.
    expect(claimantA.hits).toContain('own 1');
    expect(claimantA.hits).not.toContain('final 1');
    expect(await readEpoch(root, 1)).toBe(bytesB);
    expect(await listing(root)).toEqual(['1']);
  });

  it(`(g) backs off when the folder is deleted during verify, waits on the new office and is refused ${OPEN_DELETE}`, async (context) => {
    context.skip(!deletesOpenFiles, 'this platform cannot delete a file a process holds open');
    await writeEpoch(root, 1, storedLock());
    let waits = 0;
    const claimantP = gate('own 2');
    const claimP = claimAs(1001, root, {
      checkpoint: claimantP.checkpoint,
      sleep: async () => {
        waits++;
        await tick();
      },
    });
    await claimantP.reached('own 2');
    await removeLockFolder(root);
    const claimantQ = gate('write 1');
    const claimQ = claimAs(1002, root, { link: noLink, checkpoint: claimantQ.checkpoint });
    await claimantQ.reached('write 1');
    claimantP.resume('own 2');
    await until(() => waits > 0, 'P waits on the starting office');
    claimantQ.resume('write 1');
    expect(await claimQ).toMatchObject({ ok: true });
    expect(await claimP).toMatchObject({ ok: false, holder: { pid: 1002 } });
    // P found its 2 gone at verify, before any cleanup.
    expect(claimantP.hits).not.toContain('guard 2');
    expect(await listing(root)).toEqual(['1']);
  });

  it('(h) refuses on the first pass when a dead file sits above a live holder', async () => {
    expect(await claimAs(1002, root)).toMatchObject({ ok: true });
    await writeEpoch(root, 2, storedLock());
    const bytesQ = await readEpoch(root, 1);
    const claimantR = gate();
    expect(await claimAs(1003, root, { checkpoint: claimantR.checkpoint })).toMatchObject({ ok: false, holder: { pid: 1002 } });
    expect(claimantR.hits).toEqual([]);
    expect(await listing(root)).toEqual(['1', '2']);
    expect(await readEpoch(root, 1)).toBe(bytesQ);
  });

  it(`(i) removes nothing when the folder is deleted before a cleanup guard read ${OPEN_DELETE}`, async (context) => {
    context.skip(!deletesOpenFiles, 'this platform cannot delete a file a process holds open');
    await writeEpoch(root, 1, storedLock());
    const removed: string[] = [];
    const rm = async (file: string, options: { force: boolean }) => {
      removed.push(path.basename(file));
      await fs.promises.rm(file, options);
    };
    const claimantA = gate('guard 2');
    const claimA = claimAs(1001, root, { rm, checkpoint: claimantA.checkpoint });
    await claimantA.reached('guard 2');
    const beforeGuard = [...removed];
    await removeLockFolder(root);
    expect(await claimAs(1002, root)).toMatchObject({ ok: true });
    const bytesB = await readEpoch(root, 1);
    claimantA.resume('guard 2');
    expect(await claimA).toMatchObject({ ok: false, holder: { pid: 1002 } });
    expect(removed).toEqual(beforeGuard);
    expect(beforeGuard.every((name) => name.endsWith('.tmp'))).toBe(true);
    expect(await readEpoch(root, 1)).toBe(bytesB);
    expect(await listing(root)).toEqual(['1']);
  });

  it(`(i) backs off when the folder is deleted before the final read ${OPEN_DELETE}`, async (context) => {
    context.skip(!deletesOpenFiles, 'this platform cannot delete a file a process holds open');
    const claimantA = gate('final 1');
    const claimA = claimAs(1001, root, { checkpoint: claimantA.checkpoint });
    await claimantA.reached('final 1');
    await removeLockFolder(root);
    expect(await claimAs(1002, root)).toMatchObject({ ok: true });
    const bytesB = await readEpoch(root, 1);
    claimantA.resume('final 1');
    expect(await claimA).toMatchObject({ ok: false, holder: { pid: 1002 } });
    expect(await readEpoch(root, 1)).toBe(bytesB);
    expect(await listing(root)).toEqual(['1']);
  });

  it('takes over the lock of a real process killed without releasing', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { windowsHide: true, stdio: 'ignore' });
    const exited = once(child, 'exit');
    try {
      const pid = child.pid;
      if (pid === undefined) throw new Error('the child process did not start');
      const file = await writeEpoch(root, 1, storedLock({ pid, uptime: os.uptime(), token: 'token-child' }));
      // The real pid check and uptime; only the machine is fixed, to match the stored lock.
      const real: Partial<ClaimDeps> = { machine: async () => MACHINE, sleep: tick, stepMs: 1 };
      expect(await claimOffice(root, info(1001), real)).toMatchObject({ ok: false, holder: { pid } });
      await killTree(child);
      await exited;
      const result = await claimOffice(root, info(1001), real);
      if (result.ok) releases.push(result.release);
      expect(result).toMatchObject({ ok: true, tookOver: { pid } });
      expect(console.warn).toHaveBeenCalledWith(`  took over ${file}: the office that held it (pid ${pid}, port 4999) is gone`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 30_000);
});
