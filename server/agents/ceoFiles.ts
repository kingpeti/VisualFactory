import { promises as fs } from 'node:fs';
import path from 'node:path';
import { debugLog } from '#core/log.ts';
import { contains } from '#rules/officeRules.ts';

// The CEO's own way to read files (list_directory and read_file), for a coding agent that reads only through a shell
// (Codex), which the CEO doesn't have, or whose own reading can't be kept to the clones and is denied (OpenCode). Only
// what is in one of `roots` is shown: the floors' clones and the CEO's folder.

/** One answer's most bytes: well within what the coding agents take from a tool (codexCeoArgs), whatever the language. */
export const READ_BYTES = 32 * 1024;
const LIST_MAX = 200;

const OUTSIDE = "That path is outside the floors' clones and your folder.";

const inside = (file: string, folders: string[]) => folders.some((root) => contains(root, file, process.platform));

/** Where an answer from `buffer` ends: not in the middle of a character, and UTF-8 has at most three continuation bytes. */
function answerEnd(buffer: Buffer, bytesRead: number): number {
  let end = Math.min(bytesRead, READ_BYTES);
  if (bytesRead > READ_BYTES) while (end > READ_BYTES - 3 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return end;
}

/** A path that Windows may look for on the network: \\server, with or without a share, and the kernel's own \??\ names. */
const NETWORK = /^(?:[\\/]{2}|\\\?\?\\)/;

/** A network path outside `folders`. \\server alone has the root \, and Node takes it for a folder of this drive. */
function onOtherShare(full: string, folders: string[]): boolean {
  if (!NETWORK.test(full)) return false;
  const isShare = path.win32.parse(full).root.length > 1;
  return !(isShare && folders.some((folder) => contains(folder, full, 'win32')));
}

/**
 * Whether a link on the way to `full` goes to a network share outside `folders` (Windows). It is found without following
 * it: looking at \\server\share signs in there, and a repository can hold such a link.
 */
export async function leadsToShare(full: string, folders: string[], readlink = (link: string) => fs.readlink(link).catch(() => null), links = 0): Promise<boolean> {
  const { root } = path.win32.parse(full);
  if (onOtherShare(full, folders)) return true;
  const names = full.slice(root.length).split(/[\\/]/).filter(Boolean);
  // Links that readlink can't find but Windows follows: docs::$BITMAP is docs, and \uFFFD stands for what Node can't spell.
  if (names.some((name) => /[:\uFFFD]/.test(name))) return true;
  let at = root;
  for (const [index, name] of names.entries()) {
    const folder = at;
    at = path.win32.join(folder, name);
    const target = await readlink(at);
    if (target === null) continue;
    const rest = names.slice(index + 1);
    const next = NETWORK.test(target) ? [target, ...rest].join('\\') : path.win32.resolve(folder, target, ...rest);
    return links > 40 || leadsToShare(next, folders, readlink, links + 1);
  }
  return false;
}

/** Whether a path may be looked up, as asked for: on Windows, asking for \\server\share signs in there. */
const mayLookUp = async (full: string, folders: string[]) => inside(full, folders) && !(process.platform === 'win32' && (await leadsToShare(full, folders)));

export interface OfficeReader {
  list(target: string): Promise<string>;
  read(target: string, offset?: number): Promise<string>;
}

/** Relative paths are in the first root. */
export function officeReader(roots: () => string[]): OfficeReader {
  /** The file or folder's real path: a link in a clone can lead anywhere. */
  const resolve = async (target: string): Promise<string> => {
    const named = roots();
    const real = (await Promise.all(named.map((root) => fs.realpath(root).catch(() => null)))).filter((root) => root !== null);
    const full = path.resolve(named[0], target);
    if (!(await mayLookUp(full, [...named, ...real]))) throw new Error(OUTSIDE);
    const file = await fs.realpath(full).catch(() => null);
    if (file === null) throw new Error(`No such file or folder: ${target}.`);
    if (!inside(file, real)) throw new Error(OUTSIDE);
    return file;
  };
  const logged = async (tool: string, answer: Promise<string>): Promise<string> => {
    try {
      return await answer;
    } catch (error) {
      debugLog('ceo', 'file tool refused', { tool, reason: (error as Error).message });
      throw error;
    }
  };

  const list = async (target: string) => {
    const folder = await resolve(target);
    if (!(await fs.stat(folder)).isDirectory()) throw new Error(`${target} is a file: use read_file.`);
    const names = (await fs.readdir(folder, { withFileTypes: true })).map((entry) => `${entry.name}${entry.isDirectory() ? '/' : ''}`).sort();
    if (!names.length) return '(empty)';
    return [...names.slice(0, LIST_MAX), ...(names.length > LIST_MAX ? [`... and ${names.length - LIST_MAX} more`] : [])].join('\n');
  };

  const regularFile = async (target: string) => {
    const file = await resolve(target);
    const kind = await fs.stat(file);
    if (kind.isDirectory()) throw new Error(`${target} is a folder: use list_directory.`);
    if (!kind.isFile()) throw new Error(`${target} isn't a regular file.`); // opening a named pipe could wait for ever
    return file;
  };

  const read = async (target: string, offset: number) => {
    const handle = await fs.open(await regularFile(target), 'r');
    try {
      const { size } = await handle.stat();
      const buffer = Buffer.alloc(READ_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (buffer.subarray(0, bytesRead).includes(0)) throw new Error(`${target} looks binary.`);
      const end = answerEnd(buffer, bytesRead);
      const text = buffer.toString('utf8', 0, end);
      const next = offset + end;
      if (next < size) return `${text}\n[${size - next} more bytes: read_file with offset ${next}]`;
      return text || (offset ? '(nothing more)' : '(empty)');
    } finally {
      await handle.close();
    }
  };

  return {
    list: (target) => logged('list_directory', list(target)),
    read: (target, offset = 0) => logged('read_file', read(target, offset)),
  };
}
