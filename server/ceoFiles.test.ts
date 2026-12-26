import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { leadsToShare, officeReader, READ_BYTES } from './ceoFiles.ts';

const OUTSIDE = "That path is outside the floors' clones and your folder.";

describe('officeReader', () => {
  let base: string;
  let own: string;
  let clone: string;
  const files = officeReader(() => [own, clone, path.join(base, 'not-cloned-yet')]);
  const put = (file: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };

  beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-ceo-files-'));
    own = path.join(base, 'ceo');
    clone = path.join(base, 'clones', 'app');
    put(path.join(own, 'NOTES.md'), '# Notes');
    put(path.join(clone, 'README.md'), '# App\nHello');
    put(path.join(clone, '..hidden', 'a.txt'), 'dots');
    put(path.join(base, 'secret.txt'), 'secret');
    put(path.join(base, 'clones', 'app-other', 'b.txt'), 'other');
  });
  afterAll(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  it("reads a floor's files by their full path, and the CEO's own by a relative one", async () => {
    expect(await files.read(path.join(clone, 'README.md'))).toBe('# App\nHello');
    expect(await files.read('NOTES.md')).toBe('# Notes');
    expect(await files.read(path.join(clone, '..hidden', 'a.txt'))).toBe('dots');
    expect(await files.list(clone)).toBe('..hidden/\nREADME.md');
  });

  it('shows nothing outside them', async () => {
    const outside = [path.join(base, 'secret.txt'), path.join('..', 'secret.txt'), path.join(clone, '..', '..', 'secret.txt'), path.join(base, 'clones', 'app-other', 'b.txt'), base, path.join(base, 'no-such-file')];
    for (const target of outside) {
      await expect(files.read(target)).rejects.toThrow(OUTSIDE);
      await expect(files.list(target)).rejects.toThrow(OUTSIDE);
    }
  });

  it('follows no link out of them', async () => {
    const link = path.join(clone, 'linked');
    fs.symlinkSync(base, link, 'junction'); // a junction needs no rights on Windows
    await expect(files.read(path.join(link, 'secret.txt'))).rejects.toThrow(OUTSIDE);
    await expect(files.list(link)).rejects.toThrow(OUTSIDE);
    expect(await files.read(path.join(link, 'clones', 'app', 'README.md'))).toBe('# App\nHello'); // leads back inside
    fs.unlinkSync(link);
  });

  it('sees a link to a network share before it follows it', async () => {
    const links: Record<string, string> = { 'C:\\clones\\app\\docs': '\\\\elsewhere\\share', 'C:\\clones\\app\\deep\\a': '..\\b', 'C:\\clones\\app\\b': 'C:\\clones\\app\\docs', 'C:\\clones\\app\\loop': 'loop', 'C:\\clones\\app\\src2': 'src', 'C:\\clones\\app\\own': '\\\\nas\\office\\ceo', '\\\\nas\\office\\ceo\\out': '\\\\elsewhere\\share' };
    Object.assign(links, { 'C:\\clones\\app\\server': '\\\\elsewhere', 'C:\\clones\\app\\slashes': '//elsewhere/share', 'C:\\clones\\app\\kernel': '\\??\\UNC\\elsewhere\\share', 'C:\\clones\\app\\up': '\\\\nas\\office\\ceo\\..\\other' });
    Object.assign(links, { 'C:\\clones\\app\\stream': 'docs::$REPARSE_POINT/a.md', 'C:\\clones\\app\\odd': 'b\uFFFD/a.md' });
    const looked: string[] = [];
    const leads = (file: string) => leadsToShare(file, ['C:\\clones\\app', '\\\\nas\\office\\ceo'], async (link) => (looked.push(link), links[link] ?? null));
    for (const file of ['docs', 'docs\\a.md', 'deep\\a\\a.md', 'loop\\a.md', 'own\\out\\a.md', 'server', 'server\\share\\a.md', 'slashes\\a.md', 'kernel\\a.md', 'up\\a.md', 'docs::$BITMAP\\a.md', 'docs:x', 'stream', 'odd']) expect([file, await leads(`C:\\clones\\app\\${file}`)]).toEqual([file, true]);
    for (const file of ['README.md', 'src2\\index.ts', 'own\\NOTES.md']) expect([file, await leads(`C:\\clones\\app\\${file}`)]).toEqual([file, false]);
    expect(await leadsToShare('\\\\one', [path.win32.resolve('\\one')])).toBe(true); // which Node reads as that folder
    expect(looked.filter((link) => link.startsWith('\\\\elsewhere'))).toEqual([]);
  });

  it('reads through a link to a whole clone', async () => {
    const link = path.join(base, 'drive');
    fs.symlinkSync(clone, link, 'junction');
    const linked = officeReader(() => [own, link]);
    expect(await linked.read(path.join(link, 'README.md'))).toBe('# App\nHello');
    expect(await linked.read(path.join(fs.realpathSync.native(clone), 'README.md'))).toBe('# App\nHello');
    fs.unlinkSync(link);
  });

  it.runIf(process.platform === 'win32')('takes a path in another case on Windows', async () => {
    expect(await files.read(path.join(clone.toUpperCase(), 'readme.md'))).toBe('# App\nHello');
  });

  it('says what is wrong with a path', async () => {
    await expect(files.read(path.join(clone, 'gone.ts'))).rejects.toThrow(`No such file or folder: ${path.join(clone, 'gone.ts')}.`);
    await expect(files.read(clone)).rejects.toThrow(`${clone} is a folder: use list_directory.`);
    await expect(files.list('NOTES.md')).rejects.toThrow('NOTES.md is a file: use read_file.');
    const picture = put(path.join(clone, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1]));
    await expect(files.read(picture)).rejects.toThrow(`${picture} looks binary.`);
    const nearTheEnd = Buffer.alloc(READ_BYTES + 100, 'a');
    nearTheEnd.set([0, 0x80, 0x80, 0x80], READ_BYTES - 3); // what is left out of an answer is looked at too
    fs.writeFileSync(picture, nearTheEnd);
    await expect(files.read(picture)).rejects.toThrow(`${picture} looks binary.`);
    fs.unlinkSync(picture);
  });

  it.skipIf(process.platform === 'win32')('opens no named pipe, which would wait for a writer', async () => {
    const pipe = path.join(clone, 'pipe');
    execFileSync('mkfifo', [pipe]);
    try {
      await expect(files.read(pipe)).rejects.toThrow("isn't a regular file");
    } finally {
      fs.rmSync(pipe);
    }
  });

  it('gives a long file in parts that add up to it, never splitting a character', async () => {
    const text = `${'a'.repeat(READ_BYTES - 1)}🏢${'árvíztűrő '.repeat(6000)}`;
    const long = put(path.join(clone, 'long.md'), text);
    let read = '';
    let offset: number | undefined;
    let parts = 0;
    do {
      const answer = await files.read(long, offset);
      const more = answer.match(/\n\[(\d+) more bytes: read_file with offset (\d+)\]$/);
      const part = more ? answer.slice(0, more.index) : answer;
      expect(Buffer.byteLength(part)).toBeLessThanOrEqual(READ_BYTES);
      read += part;
      offset = more ? Number(more[2]) : undefined;
      if (more) expect(Number(more[1])).toBe(Buffer.byteLength(text) - Number(more[2]));
      parts += 1;
    } while (offset !== undefined && parts < 20);
    expect(read).toBe(text);
    expect(parts).toBe(Math.ceil(Buffer.byteLength(text) / READ_BYTES));
    expect(await files.read(long, Buffer.byteLength(text))).toBe('(nothing more)');
    fs.unlinkSync(long);
  });

  it('gives a file of exactly one part without a next one', async () => {
    const exact = put(path.join(clone, 'exact.txt'), 'b'.repeat(READ_BYTES));
    expect(await files.read(exact)).toBe('b'.repeat(READ_BYTES));
    fs.unlinkSync(exact);
  });

  it('lists up to 200 names and counts the rest', async () => {
    const many = path.join(clone, 'many');
    for (let i = 0; i < 203; i++) put(path.join(many, `f${String(i).padStart(3, '0')}.ts`), '');
    const lines = (await files.list(many)).split('\n');
    expect(lines).toHaveLength(201);
    expect(lines.slice(-2)).toEqual(['f199.ts', '... and 3 more']);
    expect(await files.read(path.join(many, 'f000.ts'))).toBe('(empty)');
    fs.rmSync(many, { recursive: true });
  });
});
