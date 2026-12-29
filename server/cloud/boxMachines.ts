// Cloud agents' machines (docs/cloud.md): one Upstash Box per agent, behind the same MachineProvider as the local
// folders (server/repos/machines.ts). A Box is created and set up the first time its agent needs it (tools, the pinned CLIs,
// git and the office's helper programs), keeps its clone and worktree between tasks, pauses when idle and is deleted,
// with its unpushed work saved to leftovers first, when its agent leaves. Housekeeping never wakes a paused Box.

import { createHash } from 'node:crypto';
import { sq } from '#core/shellQuote.ts';
import { boxLabels, boxName, machineOfBox, redact } from './cloud.ts';
import { BOX_HELPERS } from './boxHelpers.ts';
import { sweepStrayClis } from './boxCli.ts';
import {
  BOX_BIN,
  BOX_LEFTOVERS,
  BOX_TMUX_CONF,
  boxDeskDir,
  boxLinkedDir,
  depsOutcome,
  depsScript,
  leftoversScript,
  linkedReposScript,
  prepareDeskScript,
  releaseScript,
  setupScript,
  signInCheckScript,
  signInOutcome,
  signOutScript,
  headScript,
  sweepScript,
  TMUX_CONF,
  worktreesScript,
  type BoxVersions,
} from './boxScripts.ts';
import type { BoxApi, BoxInfo } from './box.ts';
import type { MachineProvider } from '#repos/machines.ts';
import { saveLeftoverPatch, survivors } from '#repos/workspace.ts';
import type { DeskBase } from '#repos/workspace.ts';
import type { DepsCallbacks, DepsOutcome } from '#repos/deps.ts';
import type { BoxSize, CloudMachineState } from '#shared/types.ts';

/** Bump when setupScript changes in a way existing Boxes need. */
const SETUP_REV = 2;
const SETUP_TIMEOUT_MS = 20 * 60_000;
const NO_KEY = 'Cloud agents need your Upstash Box API key: Settings → Cloud agents.';
const LIVE: BoxInfo['status'][] = ['running', 'idle', 'creating'];

export interface BoxMachinesDeps {
  api: () => BoxApi | null;
  office: () => string;
  size: () => BoxSize;
  versions: BoxVersions;
  /** Who the Box's commits are by (the manager's git identity). */
  git: () => Promise<{ name: string; email: string }>;
  /** GitHub's token for a command that clones or fetches (as its environment only). */
  githubEnv: () => Promise<Record<string, string>>;
  /** A machine's Box changed state (for its agent's card). */
  state: (machine: string, s: CloudMachineState) => void;
  /** Is this the machine's Box a new desk may reset: the one whose work was saved, or that was made since? */
  resettable: (machine: string, boxId: string) => boolean;
  /** A new Box was made for the machine, so there's nothing to save in it. */
  made: (machine: string, boxId: string) => void;
  /** Values to scrub from any output the office shows. */
  secrets: () => string[];
  log: (line: string) => void;
}

/** The last lines of a failed command, cleaned for the manager. */
function failure(what: string, output: string, secrets: string[]) {
  const tail = redact(output, secrets)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-3)
    .join(' · ');
  return new Error(`${what}${tail ? `: ${tail.slice(0, 400)}` : ''}`);
}

/** What saving a Box's desks came to: the patches, and what is in none (owner/repo: what, and why). */
interface SavedDesks {
  patches: string[];
  leftOut: string[];
}

/** What a sweep leaves alone: the CLIs with these tokens, and the Box where one is starting that has no record yet. */
export interface OwnClis {
  tokens: string[];
  startingIn?: string;
}

type SavedBox = SavedDesks & { problem: string | null; box: string | null };

const stamp = (d: Date) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;

/** Fails with all that went wrong, if anything did. */
function failWith(errors: Error[]) {
  const all = errors.flatMap((error) => (error instanceof AggregateError ? (error.errors as Error[]) : [error]));
  if (all.length) throw new AggregateError(all, [...new Set(all.map(({ message }) => message))].join('; '));
}

/** Takes the steps one after another, also after one that failed. */
async function takeAll(...steps: (() => Promise<unknown>)[]) {
  const errors: Error[] = [];
  for (const step of steps) await step().catch((error: Error) => errors.push(error));
  failWith(errors);
}

/** The next desk would be in another Box than the one that was saved, as that is gone or on another account. Nothing was reset. */
export class UnsavedBox extends Error {}

export class BoxMachines implements MachineProvider {
  private ids = new Map<string, string>(); // machine -> Box id
  private ready = new Map<string, Promise<string>>(); // machine -> its Box, set up (once per office run)
  private states = new Map<string, CloudMachineState>();
  private held = new Map<string, Promise<void>>(); // machine -> its Box being woken, saved, paused or removed, which whoever needs it awake waits for
  private savedWork = new Map<string, { digest: string; patch: string }>(); // machine and repo -> what was saved from there last, for a save that is tried again

  constructor(private deps: BoxMachinesDeps) {}

  private api(): BoxApi {
    const api = this.deps.api();
    if (!api) throw new Error(NO_KEY);
    return api;
  }

  private setState(machine: string, s: CloudMachineState) {
    if (this.states.get(machine) === s) return;
    this.states.set(machine, s);
    this.deps.state(machine, s);
  }

  /** The office's connection to a cloud agent's CLI dropped (false) or came back (true). */
  connection(machine: string, up: boolean) {
    this.setState(machine, up ? 'ready' : 'disconnected');
  }

  /** How a machine's Box is doing ('none' before it has one). */
  stateOf(machine: string): CloudMachineState {
    return this.states.get(machine) ?? (this.ids.has(machine) ? 'ready' : 'none');
  }

  /** The machine's Box id, looked up on the account once (null: it has none). */
  async boxId(machine: string, api = this.deps.api()): Promise<string | null> {
    const known = this.ids.get(machine);
    if (known) return known;
    if (!api) return null;
    const office = this.deps.office();
    const found = (await api.list()).find((b) => b.status !== 'deleted' && machineOfBox(b, office) === machine);
    if (found) this.ids.set(machine, found.id);
    return found?.id ?? null;
  }

  /** Its Box on this account, else null. The id it remembers may be of a Box that is gone, or of another account. */
  private async lookUp(machine: string, api: BoxApi): Promise<BoxInfo | null> {
    const remembered = this.ids.has(machine);
    const id = await this.boxId(machine, api);
    const info = id && (await api.get(id));
    if (info) return info;
    this.ids.delete(machine);
    return remembered ? this.lookUp(machine, api) : null;
  }

  /** The one of this id, should it have two. Its set-up is forgotten, maybe the other one's: what is saved and what is worked in is the same Box. */
  private async lookUpNamed(machine: string, boxId: string, api: BoxApi): Promise<BoxInfo | null> {
    this.ids.set(machine, boxId);
    this.ready.delete(machine);
    const box = await this.lookUp(machine, api);
    return box?.id === boxId ? box : null;
  }

  /** Its Box when it's running right now, else null (housekeeping leaves paused Boxes asleep). */
  private async running(machine: string, api = this.deps.api()): Promise<string | null> {
    const id = await this.boxId(machine, api).catch(() => null);
    if (!id) return null;
    const info = await api?.get(id).catch(() => undefined); // no answer doesn't mean that it's gone (null)
    if (!info) {
      if (info === null) this.ids.delete(machine);
      return null;
    }
    if (info.status === 'paused') this.setState(machine, 'paused');
    return LIVE.includes(info.status) ? id : null;
  }

  /** The machine's Box, created, running and set up: the first time takes a few minutes. */
  ensure(machine: string, note?: (text: string) => void): Promise<string> {
    const held = this.held.get(machine);
    if (held) return held.then(() => this.ensure(machine, note)); // it would fall asleep under them, or go
    const ready = this.ready.get(machine);
    // Set up earlier this run: just make sure it's awake. A pause or a removal that is asked for meanwhile comes after that.
    if (ready) return this.hold(machine, async () => this.wake(machine, await ready, note)).then((id) => id ?? this.ensure(machine, note));
    const setUp = this.bringUp(machine, note).catch((err) => {
      this.ready.delete(machine);
      this.setState(machine, 'error');
      throw err;
    });
    this.ready.set(machine, setUp);
    return setUp;
  }

  /** Null when the Box is gone: the machine gets a new one. */
  private async wake(machine: string, id: string, note?: (text: string) => void): Promise<string | null> {
    const info = await this.api().get(id);
    if (!info) {
      this.ready.delete(machine);
      this.ids.delete(machine);
      return null;
    }
    if (info.status === 'paused') {
      note?.('Waking their cloud machine…');
      await this.api().resume(id);
    }
    this.setState(machine, 'ready');
    return id;
  }

  private async bringUp(machine: string, note?: (text: string) => void): Promise<string> {
    const api = this.api();
    const info = await this.lookUp(machine, api);
    if (this.deps.api() !== api) return this.bringUp(machine, note); // another key was saved meanwhile, and its account may have theirs
    let id = info?.id;
    if (info?.status === 'paused') {
      note?.('Waking their cloud machine…');
      await api.resume(info.id);
    }
    if (!id) {
      this.setState(machine, 'creating');
      note?.('Creating their cloud machine (an Upstash Box)…');
      const office = this.deps.office();
      const box = await api.create({ name: boxName(office, machine), labels: boxLabels(office, machine), size: this.deps.size() });
      id = box.id;
      this.ids.set(machine, id);
      this.deps.made(machine, id);
    }
    this.setState(machine, 'setting-up');
    const git = await this.deps.git();
    const setup = await api.run(id, setupScript({ versions: this.deps.versions, rev: SETUP_REV, gitName: git.name, gitEmail: git.email }), { timeoutMs: SETUP_TIMEOUT_MS });
    if (setup.code !== 0 || !setup.output.includes('CUBEFARM_SETUP_OK')) throw failure("Couldn't set up the cloud machine", setup.output, this.deps.secrets());
    for (const [name, source] of Object.entries(BOX_HELPERS)) await api.write(id, `${BOX_BIN}/${name}`, source);
    await api.write(id, BOX_TMUX_CONF, TMUX_CONF);
    this.setState(machine, 'ready');
    return id;
  }

  // ---------- MachineProvider ----------

  deskDir(_machine: string, fullName: string): string {
    return boxDeskDir(fullName);
  }

  async prepareDesk(machine: string, fullName: string, base: DeskBase, branch: string, note?: (text: string) => void): Promise<string> {
    const api = this.api();
    const id = await this.ensure(machine, note);
    const env = await this.deps.githubEnv();
    this.checkSaved(machine, api, id); // from here to the reset nothing is awaited: another key could be saved in between
    const r = await api.run(id, prepareDeskScript(fullName, base, branch), { env, timeoutMs: 15 * 60_000 });
    const lines = r.output.trim().split('\n');
    if (r.code !== 0) throw failure(`Couldn't set up the desk in ${fullName}'s cloud machine`, r.output, this.deps.secrets());
    for (const l of lines.slice(0, -1)) if (/stale git lock|rebuilt/.test(l)) note?.(l.trim());
    await api.run(id, `node ${sq(`${BOX_BIN}/seed-claude.cjs`)} ${sq(boxDeskDir(fullName))}`);
    return boxDeskDir(fullName);
  }

  /** Throws unless a new desk may reset this Box, on the account that is in use. */
  private checkSaved(machine: string, api: BoxApi, id: string): void {
    if (this.deps.api() === api && this.deps.resettable(machine, id)) return;
    this.ids.set(machine, id); // so it's this one that saveWork saves next
    throw new UnsavedBox(`the work in cloud machine ${machine} is not saved yet`);
  }

  async head(machine: string, fullName: string): Promise<string> {
    const answer = await this.api().run(await this.ensure(machine), headScript(fullName), { timeoutMs: 60_000 });
    if (answer.code !== 0) throw failure(`Couldn't read the commit on ${fullName}'s desk`, answer.output, this.deps.secrets());
    return answer.output.trim();
  }

  /** Fresh read-only copies of the floor's linked repos; their paths in the Box (never fails the task). */
  async linkRepos(machine: string, fullNames: string[], note?: (text: string) => void): Promise<string[]> {
    if (!fullNames.length) return [];
    const id = await this.ensure(machine);
    const r = await this.api().run(id, linkedReposScript(fullNames), { env: await this.deps.githubEnv(), timeoutMs: 10 * 60_000 });
    for (const l of r.output.split('\n')) if (l.startsWith('⚠')) note?.(l.trim());
    return fullNames.map(boxLinkedDir);
  }

  env(): Record<string, string> {
    return {};
  }

  async release(machine: string, fullName: string, port: number): Promise<void> {
    const id = await this.running(machine);
    if (id) await this.api().run(id, releaseScript(port, fullName), { timeoutMs: 60_000 }).catch(() => undefined);
  }

  async trimDesk(): Promise<null> {
    return null; // a Box keeps its node_modules: its disk is its own, and trimming would wake it
  }

  async sweep(machine: string, fullName: string, keep: string[]): Promise<number> {
    const id = await this.running(machine);
    if (!id || !this.deps.resettable(machine, id)) return 0; // work that isn't saved yet may be on a branch of a task the state has lost
    const r = await this.api().run(id, sweepScript(fullName, keep), { timeoutMs: 60_000 });
    return r.output.split('\n').filter((l) => l.startsWith('SWEPT ')).length;
  }

  remove(machine: string, { keep = () => false, boxId }: { keep?: () => boolean; boxId?: string } = {}): ReturnType<MachineProvider['remove']> {
    return this.hold(machine, () => this.saveAndRemove(machine, keep, boxId));
  }

  private async saveAndRemove(machine: string, keep: () => boolean, boxId?: string): ReturnType<MachineProvider['remove']> {
    if (keep()) return { removed: false, patches: [] };
    let api: BoxApi;
    let box: BoxInfo | null;
    try {
      api = this.api();
      box = await (boxId ? this.lookUpNamed(machine, boxId, api) : this.lookUp(machine, api));
    } catch (err) {
      return { removed: false, patches: [], problem: (err as Error).message }; // that is not the same as no Box: the next sweep tries
    }
    if (!box) return { removed: !boxId, patches: [] }; // the one that is meant went without us, or is on another account
    const { patches, leftOut, problem } = await this.saveBox(api, box, machine);
    if (problem !== null) {
      this.deps.log(`could not save the leftovers of cloud machine ${machine}: ${problem}`);
      return { removed: false, patches, problem }; // kept for the next sweep rather than lost
    }
    if (keep()) return { removed: false, patches };
    const removed = await this.deleteBox(api, box.id, machine);
    return { removed, patches: await survivors(patches), leftOut }; // another save may have pushed them out meanwhile
  }

  /** Saves what its desks have, once nothing runs there that would write on. While that fails nobody works there, so it sleeps. */
  private async saveBox(api: BoxApi, box: BoxInfo, machine: string): Promise<SavedDesks & { problem: string | null }> {
    const saved: SavedDesks = { patches: [], leftOut: [] };
    let problem: string | null = null;
    try {
      if (box.status === 'paused') await api.resume(box.id);
      await sweepStrayClis(api, box.id, []);
      await this.saveDesks(api, box.id, machine, saved);
    } catch (err) {
      problem = (err as Error).message;
      await this.putToSleep(machine, api, box.id).catch(() => undefined);
    }
    return { patches: await survivors(saved.patches), leftOut: saved.leftOut, problem };
  }

  private async deleteBox(api: BoxApi, id: string, machine: string): Promise<boolean> {
    try {
      await api.remove(id);
    } catch (err) {
      this.deps.log(`could not delete cloud machine ${machine}: ${(err as Error).message}`);
      await this.putToSleep(machine, api, id).catch(() => undefined); // the next sweep tries again
      return false;
    }
    this.ids.delete(machine);
    this.ready.delete(machine);
    this.states.delete(machine);
    return true;
  }

  /**
   * Save what a machine's Box has on no GitHub branch, as remove() does, for an agent between two tasks; the Box stays.
   * CLIs still at work there are stopped first: they would go on writing. box: which one, should it have two (null: it has
   * none). problem: why not all of it is saved. Throws when nobody can say whether there is a Box.
   */
  saveWork(machine: string, api = this.deps.api()): Promise<SavedBox> {
    return this.hold(machine, () => this.saveAwake(machine, api));
  }

  private async saveAwake(machine: string, api: BoxApi | null): Promise<SavedBox> {
    if (!api) throw new Error(NO_KEY); // a machine that is there would look like none
    const box = await this.lookUp(machine, api);
    return { ...(box ? await this.saveBox(api, box, machine) : { patches: [], leftOut: [], problem: null }), box: box?.id ?? null };
  }

  /** The unpushed work of every worktree in the Box, a patch each, added to `saved`. Throws when it can't tell or can't save. */
  private async saveDesks(api: BoxApi, id: string, machine: string, saved: SavedDesks): Promise<void> {
    const listed = await api.run(id, worktreesScript());
    if (listed.code !== 0) throw failure(`could not list its desks (exit code ${listed.code})`, listed.output, this.deps.secrets()); // -1: the connection dropped
    const repos = listed.output.split('\n').map((l) => l.trim()).filter((l) => /^[\w.-]+\/[\w.-]+$/.test(l));
    const patches: [fullName: string, patch: string][] = []; // a later one may push out an earlier one
    for (const fullName of repos) {
      const { work, leftOut } = await this.unpushedWork(api, id, fullName);
      saved.leftOut.push(...leftOut.map((file) => `${fullName}: ${file} (over 25 MB)`));
      if (work) patches.push([fullName, await this.saveOnce(fullName, machine, work, saved)]);
    }
    for (const [fullName, patch] of patches) if (!(await survivors([patch])).length) saved.leftOut.push(`${fullName}: its patch (the leftovers folder is full)`);
    if (saved.leftOut.length) this.deps.log(`not saved from cloud machine ${machine}: ${saved.leftOut.join(', ')}`);
  }

  /** Not again when the same work was saved before, as another desk of the machine failed then, and its patch is still there. */
  private async saveOnce(fullName: string, machine: string, work: Buffer, saved: SavedDesks): Promise<string> {
    const desk = `${machine} ${fullName}`;
    const digest = createHash('sha256').update(work).digest('hex');
    const last = this.savedWork.get(desk);
    if (last?.digest === digest && (await survivors([last.patch])).length) return last.patch;
    const patch = await this.saveLeftovers(fullName, machine, work);
    saved.patches.push(patch);
    this.savedWork.set(desk, { digest, patch });
    return patch;
  }

  /** One worktree's unpushed work as a patch (null when there is none), and the new files too big for it. */
  private async unpushedWork(api: BoxApi, id: string, fullName: string): Promise<{ work: Buffer | null; leftOut: string[] }> {
    const r = await api.run(id, leftoversScript(fullName));
    const answer = [...r.output.matchAll(/^(SAVED|NONE)\s*$/gm)].at(-1)?.[1];
    if (r.code !== 0 || !answer) throw failure(`could not look for unpushed work in ${fullName} (exit code ${r.code})`, r.output, this.deps.secrets());
    const leftOut = [...r.output.matchAll(/^LEFT_OUT (.+?)\r?$/gm)].map(([, file]) => file);
    if (answer === 'NONE') return { work: null, leftOut };
    const data = await api.read(id, BOX_LEFTOVERS, { base64: true });
    if (!data) throw new Error(`could not read the unpushed work of ${fullName}`);
    return { work: Buffer.from(data, 'base64'), leftOut };
  }

  async list(): Promise<string[]> {
    const api = this.deps.api();
    if (!api) return [];
    const office = this.deps.office();
    const out: string[] = [];
    const boxes = (await api.list()).filter((b) => b.status !== 'deleted');
    for (const b of boxes) {
      const m = machineOfBox(b, office);
      if (!m) continue;
      // Of two with its label it stays the one that is known, else it's the first, as in boxId().
      if (!boxes.some(({ id }) => id === this.ids.get(m))) this.ids.set(m, b.id);
      if (b.status === 'paused' && !this.states.has(m)) this.states.set(m, 'paused');
      out.push(m);
    }
    return out;
  }

  /** A Box's desk can't be looked at without waking it: it's taken to be there (a session started in a missing one fails). */
  async exists(): Promise<boolean> {
    return true;
  }

  async installDeps(machine: string, fullName: string, cb: DepsCallbacks): Promise<DepsOutcome> {
    try {
      const id = await this.ensure(machine);
      const api = this.api();
      // No credentials of any kind in an install's environment.
      const look = await api.run(id, depsScript(fullName, false), { timeoutMs: 60_000 });
      const first = depsOutcome(look.output, look.code);
      if (first === 'failed') throw new Error("couldn't look at the desk's package.json");
      if (first === 'none') return 'none';
      if (first === 'agent') {
        cb.log(['No package-lock.json; leaving the dependencies to the agent.']);
        return 'agent';
      }
      if (first === 'skipped') {
        cb.log(['Dependencies unchanged since the last install; skipping it.']);
        return 'skipped';
      }
      cb.signal?.throwIfAborted(); // one that runs is stopped by release()
      cb.log(['Installing dependencies in the cloud machine…', '$ npm ci']);
      cb.installing();
      const r = await api.run(id, depsScript(fullName), { timeoutMs: 20 * 60_000 });
      const outcome = depsOutcome(r.output, r.code);
      if (cb.signal?.aborted) return 'failed';
      if (outcome === 'installed') cb.log(['Dependencies installed.']);
      else cb.log([`⚠ Could not install the dependencies (${redact(r.output, this.deps.secrets()).trim().split('\n').slice(-2, -1)[0]?.slice(0, 300) ?? 'npm ci failed'}); the agent will run npm install itself.`]);
      return outcome === 'installed' ? 'installed' : 'failed';
    } catch (err) {
      if (cb.signal?.aborted) return 'failed';
      cb.log([`⚠ Could not install the dependencies (${(err as Error).message.split('\n')[0].slice(0, 300)}); the agent will run npm install itself.`]);
      return 'failed';
    }
  }

  /**
   * Stop CLIs in a running Box that no record names (a paused Box has none: its tmux went with the pause). Throws when
   * Upstash can't say what runs there. own: asked for once Upstash has listed the Boxes, which can take a while. False
   * when it left a Box alone.
   */
  sweepStrays(machine: string, own: () => OwnClis): Promise<boolean> {
    return this.hold(machine, async () => {
      const swept = await this.inEachAwake(machine, async (api, id) => {
        const { tokens, startingIn } = own();
        if (id === startingIn) return false;
        await sweepStrayClis(api, id, tokens);
        return true;
      });
      return swept.every(Boolean);
    });
  }

  /** In every Box with its label that runs right now: should it have two, a CLI may be at work in either. Fails once all were tried. */
  private async inEachAwake<Result>(machine: string, work: (api: BoxApi, id: string) => Promise<Result>): Promise<Result[]> {
    const api = this.api();
    const office = this.deps.office();
    const boxes = await Promise.race([api.list(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Upstash did not answer in 20 seconds')), 20_000))]);
    const awake = boxes.filter((box) => LIVE.includes(box.status) && machineOfBox(box, office) === machine);
    const results = await Promise.allSettled(awake.map(({ id }) => work(api, id)));
    failWith(results.flatMap((result) => (result.status === 'rejected' ? [result.reason as Error] : [])));
    return results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  }

  /**
   * Is the Box's own CLI signed in (its login in the Box user's home)? Run with no credentials of any kind, so only that
   * login counts. Wakes the Box. Throws when Upstash can't say.
   */
  async signedIn(machine: string, cli: 'claude' | 'codex'): Promise<boolean> {
    const id = await this.ensure(machine);
    const r = await this.api().run(id, signInCheckScript(cli), { timeoutMs: 60_000 });
    const out = signInOutcome(r.output);
    if (out === null) throw new Error(`Couldn't ask ${cli === 'claude' ? 'Claude Code' : 'Codex'} in the cloud machine whether it's signed in.`);
    return out;
  }

  /** Forget a login its CLI's servers turned away (an expired one), so it reads as signed out until it's signed in again. */
  async signOut(machine: string, cli: 'claude' | 'codex'): Promise<void> {
    const id = await this.ensure(machine);
    await this.api().run(id, signOutScript(cli), { timeoutMs: 60_000 });
  }

  /** Pause a machine's Box (an idle cloud agent); it wakes for their next task. */
  pause(machine: string): Promise<void> {
    return this.hold(machine, () => this.sleep(machine));
  }

  /** Stop whatever runs in a machine nobody has, and pause its Box. */
  putAway(machine: string): Promise<void> {
    // What couldn't be stopped stands still at least.
    const stopAndPause = (api: BoxApi, id: string) =>
      takeAll(
        () => sweepStrayClis(api, id, []),
        () => api.pause(id),
      );
    return this.hold(machine, () =>
      takeAll(
        () => this.inEachAwake(machine, stopAndPause),
        () => this.sleep(machine), // the one it knows, should Upstash not list it as awake
      ),
    );
  }

  /** One at a time per machine, after a set-up in progress, and ensure() waits: an agent may get the machine meanwhile. So the work can't call either. */
  private hold<Result>(machine: string, work: () => Promise<Result>): Promise<Result> {
    const done = Promise.resolve(this.held.get(machine))
      .then(() => this.ready.get(machine))
      .catch(() => undefined)
      .then(work);
    const over: Promise<void> = done
      .catch(() => undefined)
      .then(() => {
        if (this.held.get(machine) === over) this.held.delete(machine);
      });
    this.held.set(machine, over);
    return done;
  }

  private async sleep(machine: string, api = this.deps.api()): Promise<void> {
    const id = await this.boxId(machine, api);
    if (!id || !api) return;
    const info = await api.get(id).catch(() => undefined);
    if (info === null) this.ids.delete(machine);
    else if (info?.status === 'paused') this.setState(machine, 'paused');
    else if (!info || LIVE.includes(info.status)) await this.putToSleep(machine, api, id);
  }

  /** Doesn't ask first whether it runs: it may well be paused when Upstash can't say. */
  private async putToSleep(machine: string, api: BoxApi, id: string): Promise<void> {
    await api.pause(id);
    this.setState(machine, 'paused');
  }

  private saveLeftovers(fullName: string, machine: string, data: Buffer): Promise<string> {
    return saveLeftoverPatch(fullName, `machine-${machine}-${stamp(new Date())}`, data);
  }
}
