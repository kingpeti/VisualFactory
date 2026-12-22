// Version floors of the tools the office runs (git, the CLIs): one parser for whatever `--version` prints.

type Version = [major: number, minor: number, patch: number];

/** The first version in a text (`git version 2.56.1.windows.1`, `codex-cli 0.166.0`); a missing patch counts as 0. */
export function parseVersion(text: string): Version | null {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
}

/** Whether a `--version` text is the floor or later. The demo's fake tools (`demo`) pass any floor, an unreadable text none. */
export function versionAtLeast(text: string | null, floor: string): boolean {
  if (text === 'demo') return true;
  const version = text === null ? null : parseVersion(text);
  const wanted = parseVersion(floor);
  if (!version || !wanted) return false;
  const differs = version.findIndex((part, index) => part !== wanted[index]);
  return differs === -1 || version[differs] > wanted[differs];
}
