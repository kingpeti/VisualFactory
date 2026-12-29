import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { localAddress } from '#core/config.ts';
import { run } from '#core/exec.ts';
import { debugLog } from '#core/log.ts';

// One office per SWARM_HOME (#65). The lock is a folder inside the home, so 8.3 names and junctions that reach the
// same home meet the same lock. It holds numbered epoch files, the highest being the lock, so no claimant ever removes
// a lock on a verdict alone: it publishes the next epoch instead. A live pid fails closed. The pure rules (the lock's
// format, its verdict and the refusal the manager reads) come first, then the claim and its release.

/** What an office writes into its epoch file (D27). */
export interface OfficeLock {
  pid: number;
  port: number;
  host: string;
  demo: boolean;
  /** cubefarm's version. */
  version: string;
  /** The folder the office runs from. */
  app: string;
  /** Date.now() at the claim, for the refusal message. */
  startedAt: number;
  /** os.uptime() in seconds at the claim: a lock claimed higher than ours now is from an earlier boot. */
  uptime: number;
  /** `<hostname> <platform> <OS machine id>`, on Linux followed by the pid namespace; null when the id can't be read. */
  machine: string | null;
  /** The claimant's own, so it knows its file is still at its number. */
  token: string;
  /** Marked by a claimant that backed off and by an office that stopped. */
  released?: boolean;
}

/** An epoch file in another version's format: only its pid (and machine and released, when readable) is trusted. */
export type PartialLock = { pid: number; machine: string | null; released?: true };

/** What the office tells the claim about itself. */
export type OfficeInfo = Pick<OfficeLock, 'port' | 'host' | 'demo' | 'version' | 'app'>;

export type LockVerdict = 'held' | 'starting' | 'stale' | 'released';

/** What lockVerdict judges a lock against. */
export interface VerdictInput {
  /** Since the file was last written. */
  ageMs: number;
  selfPid: number;
  alive: (pid: number) => boolean;
  /** How long an unparsable file counts as one being written. */
  graceMs: number;
  /** Our os.uptime(), in seconds. */
  uptime: number;
  /** Ours, null when this machine's id can't be read. */
  machine: string | null;
}

// macOS reports uptime in whole seconds of the wall clock minus the boot time.
const BOOT_SLACK_S = 2;

const PID = z.number().int().positive();

const LOCK = z.object({
  pid: PID,
  port: z.number().int().min(0).max(65_535),
  host: z.string(),
  demo: z.boolean(),
  version: z.string(),
  app: z.string(),
  startedAt: z.number(),
  uptime: z.number().min(0),
  machine: z.string().min(1).nullable(),
  token: z.string().min(1),
  released: z.boolean().optional(),
});

const PARTIAL = z.object({ pid: PID, machine: z.unknown().optional(), released: z.unknown().optional() });

const INFO = LOCK.pick({ port: true, host: true, demo: true, version: true, app: true });

export function officeLockDir(home: string): string {
  return path.join(home, 'office.lock');
}

/** The epoch numbers among a lock folder's names, highest first; temps and anything else are ignored. */
export function lockEpochs(names: string[]): number[] {
  return names
    .filter((name) => /^[1-9]\d*$/.test(name))
    .map(Number)
    .filter(Number.isSafeInteger)
    .sort((left, right) => right - left);
}

/**
 * An epoch file's lock. JSON whose pid is a positive integer but whose other fields don't fit is another version's
 * format and gives a PartialLock, so a format change never makes a live office look unparsable; anything else is null.
 */
export function parseOfficeLock(text: string): OfficeLock | PartialLock | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const full = LOCK.safeParse(json);
  if (full.success) return full.data;
  const partial = PARTIAL.safeParse(json);
  if (!partial.success) return null;
  const { pid, machine, released } = partial.data;
  const lock: PartialLock = { pid, machine: typeof machine === 'string' && machine !== '' ? machine : null };
  if (released === true) lock.released = true;
  return lock;
}

/** Whether a process runs. Anything but ESRCH counts as alive, so a pid we may not signal fails closed (Windows: EPERM for pid 4). */
export function pidAlive(pid: number, kill: (pid: number, signal: number) => unknown = process.kill): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * An epoch file's verdict (D27), first match wins. Another machine's pid and uptime mean nothing here, and a machine we
 * can't identify may be another one, so such a lock is held until released. A lock claimed at an uptime above ours is
 * from an earlier boot (Windows reuses pids quickly after a reboot); uptime only grows within a boot and clock steps
 * don't move it, so a live office never meets that rule.
 */
export function lockVerdict(
  parsed: OfficeLock | PartialLock | null,
  { ageMs, selfPid, alive, graceMs, uptime, machine }: VerdictInput,
): LockVerdict {
  // An office between its wx create and its write, or a holder rewriting its file on release.
  if (!parsed) return ageMs < graceMs ? 'starting' : 'stale';
  if (parsed.released === true) return 'released';
  if (parsed.machine === null || machine === null || parsed.machine !== machine) return 'held';
  if ('uptime' in parsed && parsed.uptime - uptime > BOOT_SLACK_S) return 'stale';
  return parsed.pid !== selfPid && alive(parsed.pid) ? 'held' : 'stale';
}

/** Where the holder runs, after its pid: nothing on this machine, never another machine's OS id. */
function machineClause(theirs: string | null, ours: string | null): string {
  if (theirs === null || ours === null) return ' on an unidentified machine';
  if (theirs === ours) return '';
  const theirParts = splitMachine(theirs);
  return theirParts.rest === splitMachine(ours).rest
    ? ` on this machine under its earlier name ${theirParts.hostname}`
    : ` on ${theirParts.hostname}`;
}

function splitMachine(machine: string): { hostname: string; rest: string } {
  const space = machine.indexOf(' ');
  return space < 0 ? { hostname: machine, rest: '' } : { hostname: machine.slice(0, space), rest: machine.slice(space) };
}

/** What a refused office prints: who holds the home and how to get past it. `machine` is ours. */
export function refusalMessage(holder: OfficeLock | PartialLock | null, home: string, dir: string, machine: string | null): string {
  const where = path.resolve(home);
  const advice = `Stop it, or start this one with its own SWARM_HOME. If no office is running there, delete the folder ${path.resolve(dir)}.`;
  if (!holder) return `Another office is starting on ${where}. ${advice}`;
  const pid = `pid ${holder.pid}${machineClause(holder.machine, machine)}`;
  if (!('token' in holder)) return `Another office (${pid}) is using ${where}. ${advice}`;
  const started = new Date(holder.startedAt);
  const details = [
    pid,
    ...(Number.isNaN(started.getTime()) ? [] : [`started ${started.toISOString()}`]),
    ...(holder.demo ? ['demo'] : []),
    `from ${holder.app}`,
  ].join(', ');
  const url = holder.port === 0 ? '' : `: http://${localAddress(holder.host)}:${holder.port}`;
  return `Another office is using ${where}${url} (${details}). ${advice}`;
}

// ---------- machine ----------

/** What readMachine reads the machine through; tests replace any of it. */
export interface MachineDeps {
  run: typeof run;
  readFile: (file: string) => Promise<string>;
  readlink: (file: string) => Promise<string>;
  hostname: () => string;
  platform: NodeJS.Platform;
}

const MACHINE_ID_TIMEOUT_MS = 10_000;

/**
 * This machine for the lock: `<hostname> <platform> <OS machine id>`, on Linux followed by the pid namespace, so a
 * container or sandbox sharing the host's hostname and machine id never judges the host's pids, nor the reverse. Null
 * when the id can't be read: the verdict then holds every lock that isn't released.
 */
export async function readMachine(overrides: Partial<MachineDeps> = {}): Promise<string | null> {
  const deps: MachineDeps = {
    run,
    readFile: (file) => fs.promises.readFile(file, 'utf8'),
    readlink: (file) => fs.promises.readlink(file),
    hostname: os.hostname,
    platform: process.platform,
    ...overrides,
  };
  try {
    const id = await machineId(deps);
    return id ? `${deps.hostname()} ${deps.platform} ${id}` : null;
  } catch {
    return null;
  }
}

async function machineId(deps: MachineDeps): Promise<string | null> {
  if (deps.platform === 'win32') {
    const out = await deps.run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'], {
      timeoutMs: MACHINE_ID_TIMEOUT_MS,
    });
    return /\bMachineGuid[ \t]+REG_\w+[ \t]+(\S+)/.exec(out)?.[1] ?? null;
  }
  if (deps.platform === 'darwin') {
    const out = await deps.run('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeoutMs: MACHINE_ID_TIMEOUT_MS });
    return /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out)?.[1] ?? null;
  }
  if (deps.platform !== 'linux') return null;
  let id = '';
  for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    id = (await deps.readFile(file).catch(() => '')).trim();
    // systemd writes `uninitialized` until the first boot completes.
    if (id === 'uninitialized') id = '';
    if (id) break;
  }
  if (!id) return null;
  const namespace = (await deps.readlink('/proc/self/ns/pid')).trim();
  return namespace ? `${id} ${namespace}` : null;
}

// ---------- claim ----------

/** Where a claim awaits its checkpoint: before steps 3 and 4, between a wx create and its write, before each read of our own file. */
export type ClaimStep = 'publish' | 'temp' | 'write' | 'verify' | 'own' | 'guard' | 'final';

/** What claimOffice reads the world through; tests replace any of it. */
export interface ClaimDeps {
  pid: number;
  alive: (pid: number) => boolean;
  /** The wall clock: file ages and startedAt. */
  now: () => number;
  /** A monotonic clock (ms) for the bound, so a clock step neither stretches nor cuts the wait. */
  elapsed: () => number;
  /** os.uptime(), in seconds. */
  uptime: () => number;
  machine: () => Promise<string | null>;
  token: () => string;
  sleep: (ms: number) => Promise<void>;
  link: (existing: string, target: string) => Promise<void>;
  readFile: (file: string) => Promise<string>;
  rm: (file: string, options: { force: boolean }) => Promise<void>;
  /** A test hook, awaited where an interleaving matters, with the step and the epoch we target. */
  checkpoint: (step: ClaimStep, epoch: number) => Promise<void>;
  /** How long an unparsable file counts as one being written, and a temp as one about to be linked. */
  graceMs: number;
  /** How long waits and retries go on before the claim refuses. */
  boundMs: number;
  stepMs: number;
}

export type OfficeClaim =
  | {
      ok: true;
      release: () => void;
      /**
       * Writes the port the office bound into our lock (SWARM_PORT=0), so a refusal names its URL; a no-op once released.
       * Throws when the lock may no longer parse (the write and putting the lock back both failed): stop the office then.
       */
      publishPort: (port: number) => void;
      tookOver: OfficeLock | null;
    }
  | { ok: false; holder: OfficeLock | PartialLock | null; message: string };

const BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
// `<epoch>.<token>.tmp`: a claimant's lock before it is linked to its number.
const TEMP_NAME = /^[1-9]\d*\..+\.tmp$/;

const openFd = promisify(fs.open);
const writeFd = promisify(fs.write);
const truncateFd = promisify(fs.ftruncate);
const closeFd = promisify(fs.close);

function claimDefaults(): ClaimDeps {
  return {
    pid: process.pid,
    alive: pidAlive,
    now: Date.now,
    elapsed: () => performance.now(),
    uptime: os.uptime,
    machine: () => readMachine(),
    token: () => crypto.randomUUID(),
    sleep: (ms) => delay(ms),
    link: fs.promises.link,
    readFile: (file) => fs.promises.readFile(file, 'utf8'),
    rm: fs.promises.rm,
    checkpoint: async () => undefined,
    graceMs: 10_000,
    boundMs: 15_000,
    stepMs: 150,
  };
}

interface Claim {
  home: string;
  dir: string;
  deps: ClaimDeps;
  machine: string | null;
  token: string;
  overBound: () => boolean;
}

interface Judged {
  file: string;
  parsed: OfficeLock | PartialLock | null;
  verdict: LockVerdict;
}

/**
 * Claims `home` for this office (D27): judges every epoch, publishes the next one whole and keeps it only when no
 * higher epoch appeared, no lower one is held and our own file, read last, still carries our token. Refuses while
 * another office holds the home, and when waiting for one that is starting runs past boundMs. Throws, before touching
 * the home, on info its own lock couldn't carry (an out-of-range SWARM_PORT).
 */
export async function claimOffice(home: string, info: OfficeInfo, overrides: Partial<ClaimDeps> = {}): Promise<OfficeClaim> {
  checkInfo(home, info);
  const deps: ClaimDeps = { ...claimDefaults(), ...overrides };
  const machine = await deps.machine();
  if (machine === null) debugLog('officelock', 'machine id unreadable');
  const started = deps.elapsed();
  const claim: Claim = {
    home,
    dir: officeLockDir(home),
    deps,
    machine,
    token: deps.token(),
    overBound: () => deps.elapsed() - started >= deps.boundMs,
  };
  for (let pass = 0; ; pass++) {
    if (pass > 0 && claim.overBound()) return refuse(claim, null);
    const result = await attempt(claim, info);
    if (result) return result;
  }
}

/**
 * Throws on info our own lock wouldn't parse back in full: holdsOwn would never find our token, so every pass would
 * publish an epoch and back off until the bound, then blame an office that is starting.
 */
function checkInfo(home: string, info: OfficeInfo): void {
  const checked = INFO.safeParse(info);
  if (checked.success) return;
  const fields = [...new Set(checked.error.issues.map((issue) => String(issue.path[0])))];
  const port = fields.includes('port') ? ` (port ${String(info.port)}; SWARM_PORT takes a whole number from 0 to 65535)` : '';
  throw new Error(`Can't claim ${home} for this office: its ${fields.join(', ')} won't fit its lock${port}`);
}

/** Steps 1 to 4 once: the claim's result, or null to go back to step 1. */
async function attempt(claim: Claim, info: OfficeInfo): Promise<OfficeClaim | null> {
  const { deps, dir } = claim;
  // 1) The folder may have been deleted since the last pass.
  const names = await listFolder(dir, true);
  if (!names) return null;
  const epochs = lockEpochs(names);
  // 2) Every epoch: a backed-off or dead claimant's file can sit above the live holder.
  let starting = false;
  let tookOver: { lock: OfficeLock; file: string } | null = null;
  for (const epoch of epochs) {
    const judged = await judgeEpoch(claim, epoch);
    if (judged === 'gone') return null;
    if (judged === 'busy') {
      await deps.sleep(deps.stepMs);
      return null;
    }
    if (judged.verdict === 'held') return refuse(claim, judged.parsed);
    if (judged.verdict === 'starting') starting = true;
    if (judged.verdict === 'stale' && !tookOver && isFullLock(judged.parsed)) tookOver = { lock: judged.parsed, file: judged.file };
  }
  if (starting) {
    debugLog('officelock', 'waiting', { verdict: 'starting' });
    await deps.sleep(deps.stepMs);
    return null;
  }
  const target = (epochs[0] ?? 0) + 1;
  // 3)
  await deps.checkpoint('publish', target);
  const lock: OfficeLock = {
    pid: deps.pid,
    port: info.port,
    host: info.host,
    demo: info.demo,
    version: info.version,
    app: info.app,
    startedAt: deps.now(),
    uptime: deps.uptime(),
    machine: claim.machine,
    token: claim.token,
  };
  const fd = await publish(claim, target, JSON.stringify(lock));
  if (fd === 'again') return null;
  if (fd === 'bound') return refuse(claim, null);
  const file = path.join(dir, String(target));
  const released = JSON.stringify({ ...lock, released: true });
  // 4)
  let held: boolean;
  try {
    held = await verifyAndClean(claim, target, file);
  } catch (error) {
    // Never leave a lock naming a live pid behind a claim that failed.
    await backOff(fd, released).catch(() => undefined);
    throw error;
  }
  if (!held) {
    await backOff(fd, released);
    return null;
  }
  debugLog('officelock', 'claimed', { file, epoch: target, pid: deps.pid, port: info.port, demo: info.demo });
  if (tookOver) {
    console.warn(`  took over ${tookOver.file}: the office that held it (pid ${tookOver.lock.pid}, port ${tookOver.lock.port}) is gone`);
  }
  return { ok: true, ...holding(fd, file, lock), tookOver: tookOver?.lock ?? null };
}

/**
 * Step 3: our lock at `<target>`, whole, and the handle it was created with (the only way we ever write it again). A
 * written temp is hard-linked to the number; where links fail, the number is created with wx and written through its
 * handle. 'again' goes back to step 1.
 */
async function publish(claim: Claim, target: number, text: string): Promise<number | 'again' | 'bound'> {
  const { deps } = claim;
  const file = path.join(claim.dir, String(target));
  const temp = path.join(claim.dir, `${target}.${claim.token}.tmp`);
  let tempFd: number;
  try {
    tempFd = await openFd(temp, 'wx');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 'again';
    throw error;
  }
  let linkCode: string | null;
  try {
    await deps.checkpoint('temp', target);
    await writeWhole(tempFd, text);
    linkCode = await deps.link(temp, file).then(
      () => null,
      (error: unknown) => errorCode(error) ?? String(error),
    );
  } catch (error) {
    await closeFd(tempFd).catch(() => undefined);
    throw error;
  } finally {
    await deps.rm(temp, { force: true }).catch(() => undefined);
  }
  if (linkCode === null) return tempFd;
  await closeFd(tempFd);
  // EEXIST: another claimant has the number. ENOENT: a holder removed our temp as old while we paused, or the folder went.
  if (linkCode === 'EEXIST' || linkCode === 'ENOENT') return 'again';
  debugLog('officelock', 'wx fallback', { code: linkCode });
  for (let retry = 0; ; retry++) {
    if (retry > 0 && claim.overBound()) return 'bound';
    let fd: number;
    try {
      fd = await openFd(file, 'wx');
    } catch (error) {
      const code = errorCode(error);
      // Antivirus, or a name still being deleted.
      if (code === 'EPERM' || code === 'EBUSY') {
        await deps.sleep(deps.stepMs);
        continue;
      }
      if (code === 'EEXIST' || code === 'ENOENT') return 'again';
      throw error;
    }
    try {
      await deps.checkpoint('write', target);
      await writeWhole(fd, text);
    } catch (error) {
      await closeFd(fd).catch(() => undefined);
      throw error;
    }
    return fd;
  }
}

/**
 * Step 4: whether we hold the home. Nothing above ours, nothing below held, and our own file, read last, still ours;
 * then the epochs below and old temps go, each right after a read that still finds our token, and one more read ends it.
 */
async function verifyAndClean(claim: Claim, target: number, file: string): Promise<boolean> {
  const { deps } = claim;
  await deps.checkpoint('verify', target);
  const names = await listFolder(claim.dir, false);
  if (!names) return lost(target, 'verify');
  const epochs = lockEpochs(names);
  const highest = epochs[0] ?? 0;
  if (highest > target) {
    debugLog('officelock', 'lost to a higher epoch', { epoch: target, higher: highest });
    return false;
  }
  const lower: string[] = [];
  for (const epoch of epochs.filter((candidate) => candidate < target)) {
    const judged = await judgeEpoch(claim, epoch);
    if (judged === 'gone') continue;
    if (judged === 'busy') return false;
    // A verdict we passed in step 2 was wrong: an unparsable file whose wx writer was only slow.
    if (judged.verdict === 'held') {
      debugLog('officelock', 'backed off from a held lower epoch', { epoch: target, lower: epoch });
      return false;
    }
    lower.push(judged.file);
  }
  await deps.checkpoint('own', target);
  if (!(await holdsOwn(claim, file))) return lost(target, 'own');
  let removed = 0;
  for (const leftover of [...lower, ...(await oldTemps(claim, names))]) {
    await deps.checkpoint('guard', target);
    if (!(await holdsOwn(claim, file))) return lost(target, 'guard');
    try {
      // One attempt: rm's retries sleep, and would unlink long after the guard read.
      await deps.rm(leftover, { force: true });
      if (lower.includes(leftover)) removed++;
    } catch (error) {
      debugLog('officelock', 'could not remove a leftover', { file: logName(leftover), code: errorCode(error) });
    }
  }
  if (removed) debugLog('officelock', 'old epochs removed', { count: removed });
  await deps.checkpoint('final', target);
  if (!(await holdsOwn(claim, file))) return lost(target, 'final');
  return true;
}

function lost(epoch: number, step: ClaimStep): false {
  debugLog('officelock', 'lost our number', { epoch, step });
  return false;
}

function refuse(claim: Claim, holder: OfficeLock | PartialLock | null): OfficeClaim {
  debugLog('officelock', 'refused', { holderPid: holder?.pid ?? null, holderPort: isFullLock(holder) ? holder.port : null });
  return { ok: false, holder, message: refusalMessage(holder, claim.home, claim.dir, claim.machine) };
}

/** The lock folder's names, creating it first when asked; null when it is gone. */
async function listFolder(dir: string, create: boolean): Promise<string[] | null> {
  try {
    if (create) await fs.promises.mkdir(dir, { recursive: true });
    return await fs.promises.readdir(dir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

/** An epoch's verdict; 'gone' when it was removed, 'busy' when it can't be read now (FAT32, exFAT, SMB deletes, a scanner). */
async function judgeEpoch(claim: Claim, epoch: number): Promise<Judged | 'gone' | 'busy'> {
  const { deps } = claim;
  const file = path.join(claim.dir, String(epoch));
  let parsed: OfficeLock | PartialLock | null;
  let ageMs = 0;
  try {
    parsed = parseOfficeLock(await deps.readFile(file));
    // Read after the content, so the age is never older than what was read.
    if (!parsed) ageMs = deps.now() - (await fs.promises.stat(file)).mtimeMs;
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') return 'gone';
    if (code !== undefined && BUSY_CODES.has(code)) {
      debugLog('officelock', 'read retried', { file, code });
      return 'busy';
    }
    throw error;
  }
  const verdict = lockVerdict(parsed, {
    ageMs,
    selfPid: deps.pid,
    alive: deps.alive,
    graceMs: deps.graceMs,
    uptime: deps.uptime(),
    machine: claim.machine,
  });
  return { file, parsed, verdict };
}

/** Whether our file still carries our token; a read failing as a delete or a lock would counts as no. */
async function holdsOwn(claim: Claim, file: string): Promise<boolean> {
  try {
    const parsed = parseOfficeLock(await claim.deps.readFile(file));
    return isFullLock(parsed) && parsed.token === claim.token;
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || (code !== undefined && BUSY_CODES.has(code))) return false;
    throw error;
  }
}

/** The temps among `names` older than graceMs: claimants that crashed or paused before linking. */
async function oldTemps(claim: Claim, names: string[]): Promise<string[]> {
  const old: string[] = [];
  for (const name of names.filter((candidate) => TEMP_NAME.test(candidate))) {
    const file = path.join(claim.dir, name);
    const stats = await fs.promises.stat(file).catch(() => null);
    if (stats && claim.deps.now() - stats.mtimeMs > claim.deps.graceMs) old.push(file);
  }
  return old;
}

/** Marks our file released through our handle, never by path, and closes the handle. */
async function backOff(fd: number, released: string): Promise<void> {
  try {
    await truncateFd(fd, 0);
    await writeWhole(fd, released);
  } finally {
    await closeFd(fd);
  }
}

/** A rewrite that failed and couldn't put the complete lock back either: the file may no longer parse. */
class LockBroken extends Error {}

/**
 * The office's release, synchronous for the 'exit' listener and idempotent, and its publishPort. Both write through our
 * handle only, so a file that replaced ours after the folder was deleted is never touched. Release never throws;
 * publishPort throws only for a lock it may have left unparsable.
 */
function holding(fd: number, file: string, claimed: OfficeLock): { release: () => void; publishPort: (port: number) => void } {
  let lock = claimed;
  let onDisk = JSON.stringify(claimed); // the text the claim published
  let done = false;
  // Safe while we hold: a reader in the middle of the write sees a young unparsable file and waits ('starting'), and
  // no claimant can publish above a live holder. A live office's file must never be left unparsable, which ages into
  // stale: write first, then cut (the new text is never shorter: a port for 0, or released added), and a write that
  // fails, even part way, puts back the complete lock we had, which fits in place without new space.
  const rewrite = (text: string): void => {
    try {
      writeWholeSync(fd, text);
    } catch (error) {
      try {
        writeWholeSync(fd, onDisk);
        fs.ftruncateSync(fd, Buffer.byteLength(onDisk));
      } catch (restoreError) {
        throw new LockBroken(`${errorText(error)}; putting the lock back failed too: ${errorText(restoreError)}`);
      }
      throw error;
    }
    fs.ftruncateSync(fd, Buffer.byteLength(text));
    onDisk = text;
  };
  return {
    publishPort: (port) => {
      if (done || port === lock.port) return;
      // Kept even if the write fails, so release still records the bound port.
      lock = { ...lock, port };
      try {
        rewrite(JSON.stringify(lock));
        debugLog('officelock', 'port published', { file, port });
      } catch (error) {
        const message = `could not write port ${port} into ${file}: ${errorText(error)}`;
        // Fail closed: a lock that doesn't parse ages into stale while this office runs, and another would take its home.
        if (error instanceof LockBroken) throw new Error(message);
        console.warn(`  ${message}`);
      }
    },
    release: () => {
      if (done) return;
      done = true;
      try {
        rewrite(JSON.stringify({ ...lock, released: true }));
        debugLog('officelock', 'released', { file });
      } catch (error) {
        console.warn(`  could not mark ${file} released: ${errorText(error)}`);
      }
      try {
        fs.closeSync(fd);
      } catch (error) {
        console.warn(`  could not close ${file}: ${errorText(error)}`);
      }
    },
  };
}

// At position 0, never the handle's own: after a truncate, a write there would leave a hole before the JSON.
async function writeWhole(fd: number, text: string): Promise<void> {
  const bytes = Buffer.from(text);
  for (let offset = 0; offset < bytes.length; ) {
    const { bytesWritten } = await writeFd(fd, bytes, offset, bytes.length - offset, offset);
    offset += bytesWritten;
  }
}

function writeWholeSync(fd: number, text: string): void {
  const bytes = Buffer.from(text);
  for (let offset = 0; offset < bytes.length; ) offset += fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
}

function isFullLock(parsed: OfficeLock | PartialLock | null): parsed is OfficeLock {
  return parsed !== null && 'token' in parsed;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A file's name for the log: a temp's name carries its claimant's token. */
function logName(file: string): string {
  const name = path.basename(file);
  return TEMP_NAME.test(name) ? path.join(path.dirname(file), `${name.slice(0, name.indexOf('.'))}.<token>.tmp`) : file;
}
