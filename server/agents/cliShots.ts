import fs from 'node:fs';
import path from 'node:path';
import { newScreenshots, screenshotFile, type SessionCallbacks } from './agentRunner.ts';
import type { LiveCli, toolOutput } from './cliRunner.ts';
import type { CliSession } from './cliSession.ts';

// The screenshots of a session in a CLI (cliSession.ts): those a tool call returns, and those only in files, on this
// computer or in the agent's Box. The fork split them from upstream's startCliSession (docs/fork.md).

/** What a tool call gave back. */
export type ToolResult = { name: string } & ReturnType<typeof toolOutput>;

const imageMime = (file: string): string | null => (/\.png$/i.test(file) ? 'image/png' : /\.jpe?g$/i.test(file) ? 'image/jpeg' : null);

/** The picture a tool's answer links to. */
const linkedPicture = ({ text }: ToolResult): string | undefined => text.match(/\]\(([^)\s]+\.(?:png|jpe?g))\)/i)?.[1];

/** A picture's bytes from a Box; null when it can't be read. */
const boxPicture = (box: NonNullable<LiveCli['box']>, file: string): Promise<Buffer | null> =>
  box.api.read(box.boxId, file, { base64: true }).then((data) => (data ? Buffer.from(data, 'base64') : null), () => null);

export class SessionShots {
  /** Codex and OpenCode don't send a screenshot along: those their browser saved are collected. */
  readonly inFiles: boolean;

  constructor(private readonly session: CliSession, private readonly cb: SessionCallbacks) {
    this.inFiles = session.cli !== 'claude' && session.opts.browserTesting;
  }

  watch() {
    this.session.watches.push(setInterval(() => this.collect(), 2000));
  }

  /** Pass on the ones saved since. all: the last look. */
  collect(all = false) {
    const { live } = this.session;
    if (!this.inFiles || !live) return;
    if (live.box) return; // collectInBox
    for (const shot of newScreenshots(path.join(live.dir, 'browser'), live.shots, all ? Infinity : Date.now())) {
      live.shots.add(shot.name);
      this.passOn(shot);
    }
  }

  private passOn(shot: ReturnType<typeof newScreenshots>[number]) {
    try {
      this.cb.screenshot(fs.readFileSync(shot.file), shot.mime);
    } catch {
      // removed before we got to it
    }
  }

  /** The same in a Box, read from its browser folder there, all at once: the session's last look, before it closes. */
  async collectInBox({ box, dir, shots }: LiveCli) {
    if (!box) return;
    const folder = `${dir}/browser`;
    const files = await box.api.files(box.boxId, folder);
    for (const { name } of files.sort((first, second) => first.name.localeCompare(second.name))) {
      const mime = imageMime(name);
      if (!mime || shots.has(name)) continue;
      const picture = await boxPicture(box, `${folder}/${name}`);
      if (!picture) continue;
      shots.add(name);
      this.cb.screenshot(picture, mime);
    }
  }

  /** Pass on the images a tool call returned, or the file its screenshot went to. */
  ofTool(result: ToolResult) {
    const { cli, inBox } = this.session;
    const { name, images } = result;
    // Codex's unnamed screenshots are collected from the browser's folder (a cloud agent's hooks may not be trusted yet).
    if (cli === 'claude') for (const image of images) this.cb.screenshot(Buffer.from(image.data, 'base64'), image.mime);
    if (name !== 'mcp__playwright__browser_take_screenshot' || images.length) return;
    if (inBox) void this.savedInBox(result);
    else this.savedHere(result);
  }

  private savedHere({ text }: ToolResult) {
    const saved = screenshotFile(this.session.opts.cwd, text);
    if (saved) this.cb.screenshot(saved.data, saved.mime);
  }

  /** screenshotFile for a Box: the saved screenshot read from the agent's worktree there. */
  private async savedInBox(result: ToolResult) {
    const { live, opts } = this.session;
    const link = linkedPicture(result);
    if (!link || !live?.box) return;
    const file = link.startsWith('/') ? link : path.posix.join(opts.cwd, link);
    const picture = await boxPicture(live.box, file);
    if (picture) this.cb.screenshot(picture, imageMime(link) ?? 'image/jpeg');
  }
}
