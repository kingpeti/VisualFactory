// The manager's upstream drift check (#2, idea from iAreEddie/cubefarm): how far the office's GitHub repo is behind
// the repo it was forked from, read from GitHub's compare API only when the manager presses Check now. It never
// fetches or merges anything; taking upstream's work stays the procedure in docs/fork.md.
// ponytail: on demand only; a daily check would be a timer in Swarm calling this, if the manager ever wants one.
import { ghJson } from '#core/exec.ts';
import { inspectFolder } from '#repos/workspace.ts';
import type { UpstreamDrift } from '../shared/types.ts';

/** A fork's default branch and the repo it was forked from, as GitHub reports them. */
export interface ForkInfo {
  branch: string;
  parent: string | null;
  parentBranch: string | null;
}

/** The compare result, already turned around: what upstream has that the fork lacks. */
interface Compare {
  behind: number;
  url: string;
}

/** gh's arguments for a fork's info. */
export const forkInfoArgs = (fork: string): string[] => ['api', `repos/${fork}`, '--jq', '{branch: .default_branch, parent: .parent.full_name, parentBranch: .parent.default_branch}'];

/**
 * gh's arguments for comparing the fork's branch (base) with upstream's (head), so GitHub's ahead_by counts the
 * upstream commits the fork lacks and its html_url lists them. The base names the fork as owner:repo:branch, which
 * also holds for a fork renamed from its parent.
 */
export function compareArgs(fork: string, branch: string, upstream: string, upstreamBranch: string): string[] {
  const [owner, name] = fork.split('/');
  // Branch names may hold # or ?, which would cut the URL short; GitHub decodes %2F in them too.
  const base = encodeURIComponent(branch);
  const head = encodeURIComponent(upstreamBranch);
  return ['api', `repos/${upstream}/compare/${owner}:${name}:${base}...${head}`, '--jq', '{behind: .ahead_by, url: .html_url}'];
}

/** "kingpeti/VisualFactory main is 3 commits behind leonvanzyl/cubefarm main", or that it's up to date with it. */
export function driftText(fork: string, branch: string, upstream: string, upstreamBranch: string, behind: number): string {
  const where = `${upstream} ${upstreamBranch}`;
  return behind > 0 ? `${fork} ${branch} is ${behind} commit${behind === 1 ? '' : 's'} behind ${where}` : `${fork} ${branch} has everything in ${where}`;
}

/** Check the office's folder `dir` against its GitHub parent. Throws in words the manager can act on. */
export async function upstreamDrift(dir: string): Promise<UpstreamDrift> {
  const fork = (await inspectFolder(dir)).github;
  if (!fork) throw new Error("the office's folder has no GitHub origin");
  const info = await ghJson<ForkInfo>(forkInfoArgs(fork), { timeoutMs: 30_000 });
  const { branch, parent, parentBranch } = info;
  if (!parent || !parentBranch) throw new Error(`${fork} isn't a fork on GitHub, so it has no upstream`);
  const { behind, url } = await ghJson<Compare>(compareArgs(fork, branch, parent, parentBranch), { timeoutMs: 30_000 });
  return { checkedAt: Date.now(), ok: true, behind, text: driftText(fork, branch, parent, parentBranch, behind), url };
}
