import { describe, expect, it } from 'vitest';
import { changeDrafts, sendChangeDraft } from './changeDrafts';

describe('a "request changes" draft', () => {
  it('survives a refused send, which got it trimmed with its line breaks', async () => {
    const draft = '  Use three columns\non wide screens\n';
    changeDrafts.set('floor#7', draft);
    const sent: string[] = [];
    const refused = sendChangeDraft('floor#7', async (note) => {
      sent.push(note);
      throw new Error('PR #7 is no longer waiting to merge');
    });
    await expect(refused).rejects.toThrow('no longer waiting');
    expect(sent).toEqual(['Use three columns\non wide screens']);
    expect(changeDrafts.get('floor#7')).toBe(draft);
  });

  it('is forgotten once the office takes it', async () => {
    changeDrafts.set('floor#8', 'Keep the footer');
    await sendChangeDraft('floor#8', async () => undefined);
    expect(changeDrafts.has('floor#8')).toBe(false);
  });

  it('edited on another board while the first send is out survives that send', async () => {
    changeDrafts.set('floor#9', 'Use three columns');
    let accept = () => {};
    const sending = sendChangeDraft('floor#9', () => new Promise<void>((resolve) => (accept = () => resolve())));
    changeDrafts.set('floor#9', 'Also keep the footer');
    accept();
    await sending;
    expect(changeDrafts.get('floor#9')).toBe('Also keep the footer');
  });
});
