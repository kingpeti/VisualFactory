import { describe, expect, it } from 'vitest';
import { holdDraftKey, holdDraftsSynced, holdPathsAnswered, holdPathsBlurred, holdPathsDraft, holdPathsHeldBack, holdPathsOf, holdPathsSynced, savedHoldPathsOf, type HoldPathsDraft } from './holdPathsDraft';

/** The manager types `text` into the box and leaves it. */
const blur = (draft: HoldPathsDraft, text: string) => holdPathsBlurred({ ...draft, text });
/** The office's hold paths, saved at `at`. */
const saved = (list: string, at: number) => ({ list, at });

describe('the hold-paths box', () => {
  it("reads a floor's view, old journals' included", () => {
    expect(savedHoldPathsOf({ holdPaths: ['migrations/', '*.sql'], holdPathsAt: 7 })).toEqual(saved('migrations/\n*.sql', 7));
    expect(savedHoldPathsOf({})).toEqual(saved('', 0));
  });

  it('keeps a line typed after a save when that save is confirmed', () => {
    const { draft } = blur(holdPathsDraft(''), 'migrations/\n package.json');
    const typedMore = { ...draft, text: `${draft.text}\n.github/**` };
    const answered = holdPathsAnswered(typedMore, 'migrations/\npackage.json', saved('migrations/\npackage.json', 1)).draft;
    expect(answered).toEqual({ ...typedMore, office: 'migrations/\npackage.json', at: 1, saving: null });
    expect(holdPathsSynced(answered, saved('migrations/\npackage.json', 1))).toEqual(answered);
  });

  it('shows the list as the office saved it when nothing was typed since the save', () => {
    const { draft } = blur(holdPathsDraft(''), 'migrations/\n package.json\n\nmigrations/');
    expect(holdPathsAnswered(draft, 'migrations/\npackage.json', saved('migrations/\npackage.json', 1))).toEqual({ draft: holdPathsDraft('migrations/\npackage.json', 1), save: null });
  });

  it("follows another tab's change while untouched, and ignores a list older than one it has", () => {
    const followed = holdPathsSynced(holdPathsDraft('migrations/', 1), saved('.github/**', 2));
    expect(followed).toEqual(holdPathsDraft('.github/**', 2));
    expect(holdPathsSynced(followed, saved('migrations/', 1))).toBe(followed);
  });

  it("takes the live office's snapshot even when stamped lower: a restart after the clock stepped back", () => {
    const told = holdPathsDraft('migrations/', 9_000); // the list a crash lost before it reached the disk
    expect(holdPathsSynced(told, saved('', 5_000))).toBe(told);
    expect(holdPathsSynced(told, saved('', 5_000), true)).toEqual(holdPathsDraft('', 5_000));
    expect(holdDraftsSynced({ 'acme/app c1': told }, [{ id: 'acme/app', connection: 'c1', holdPaths: [], holdPathsAt: 5_000 }], true)).toEqual({ 'acme/app c1': holdPathsDraft('', 5_000) });
  });

  it("holds back a list left while the tab doesn't have the live office: \"Not saved\" until a blur once it's back sends it", () => {
    const typed = { ...holdPathsDraft('migrations/', 1), text: 'migrations/\n*.sql' };
    const held = holdPathsHeldBack(typed);
    expect(held).toEqual({ ...typed, base: typed.text, failed: true });
    const back = holdPathsSynced(held, saved('migrations/', 2), true);
    expect(back).toEqual({ ...held, office: 'migrations/', at: 2 });
    expect(holdPathsBlurred(back).save).toEqual(['migrations/', '*.sql']);
    // Nothing to send (the office has the list, or it's the one on its way): an ordinary blur.
    expect(holdPathsHeldBack(holdPathsDraft('migrations/', 1))).toEqual(holdPathsDraft('migrations/', 1));
    const resent = { ...holdPathsDraft('', 1), text: 'migrations/', saving: 'migrations/', queued: '*.sql' };
    expect(holdPathsHeldBack(resent)).toEqual(holdPathsBlurred(resent).draft);
  });

  it("doesn't queue a list left offline behind the save on its way: its answer neither sends nor replaces it", () => {
    const sending = blur(holdPathsDraft('', 1), 'migrations/').draft;
    const held = holdPathsHeldBack({ ...sending, text: '*.sql' });
    expect(held).toEqual({ ...sending, text: '*.sql', base: '*.sql', failed: true });
    const answered = holdPathsAnswered(held, 'migrations/', saved('migrations/', 2));
    expect(answered).toEqual({ draft: { ...held, office: 'migrations/', at: 2, saving: null }, save: null });
    // A synced blur sends it, and its answer clears the mark.
    const { draft: resent, save } = holdPathsBlurred(answered.draft);
    expect(save).toEqual(['*.sql']);
    expect(holdPathsAnswered(resent, '*.sql', saved('*.sql', 3)).draft).toEqual(holdPathsDraft('*.sql', 3));
    // A list queued earlier, which the held-back one replaced, doesn't go out when the save on its way is answered.
    const replaced = holdPathsHeldBack({ ...sending, queued: 'docs/', text: '*.sql' });
    expect(replaced.queued).toBeNull();
    expect(holdPathsAnswered(replaced, 'migrations/', saved('migrations/', 2)).save).toBeNull();
    // Held back as the office's own list, then the save on its way is refused: nothing is unsaved.
    const asOffice = holdPathsHeldBack({ ...sending, text: '' });
    expect(holdPathsAnswered(asOffice, 'migrations/', null).draft).toEqual({ ...asOffice, saving: null, failed: false });
  });

  it('learns the saved list even while the manager types', () => {
    const typing = { ...holdPathsDraft('migrations/', 1), text: 'migrations/\n*.sq' };
    expect(holdPathsSynced(typing, saved('.github/**', 2))).toEqual({ ...typing, office: '.github/**', at: 2 });
  });

  it('reads patterns as the office saves them', () => {
    expect(holdPathsOf(' migrations/\r\n\n*.sql\nmigrations/ ')).toEqual(['migrations/', '*.sql']);
  });

  it('saves a change only when it differs from what the office has, and follows the office again after one that does not', () => {
    const unchanged = blur(holdPathsDraft('migrations/', 1), ' migrations/\n\n');
    expect(unchanged.save).toBeNull();
    expect(holdPathsSynced(unchanged.draft, saved('.github/**', 2))).toEqual(holdPathsDraft('.github/**', 2));
    expect(blur(holdPathsDraft('migrations/', 1), 'migrations/\n*.sql').save).toEqual(['migrations/', '*.sql']);
  });

  it('saves one list at a time, sending the clear once the earlier save is answered', () => {
    const first = blur(holdPathsDraft(''), 'migrations/');
    expect(first.save).toEqual(['migrations/']);
    const cleared = blur(first.draft, '');
    expect(cleared.save).toBeNull(); // not while the first save is on its way: the office could take them out of order
    expect(holdPathsSynced(cleared.draft, saved('migrations/', 1)).text).toBe(''); // the first save's list doesn't come back
    const next = holdPathsAnswered(cleared.draft, 'migrations/', saved('migrations/', 1));
    expect(next.save).toEqual([]);
    expect(holdPathsAnswered(next.draft, '', saved('', 2)).draft).toEqual(holdPathsDraft('', 2));
  });

  it('queues only the newest list, and none when the box goes back to the list on its way', () => {
    const first = blur(holdPathsDraft(''), 'migrations/');
    const third = blur(blur(first.draft, '*.sql').draft, '.github/**');
    expect(holdPathsAnswered(third.draft, 'migrations/', saved('migrations/', 1)).save).toEqual(['.github/**']);
    expect(blur(third.draft, 'migrations/').draft.queued).toBeNull();
  });

  it("keeps the newer list when the older save's update arrives after the newer save's answer, typing between the two", () => {
    const first = blur(holdPathsDraft(''), 'migrations/');
    const second = holdPathsAnswered(blur(first.draft, 'migrations/\n*.sql').draft, 'migrations/', saved('migrations/', 1));
    expect(second.save).toEqual(['migrations/', '*.sql']); // sent only now, so the office takes it after the first
    const answered = holdPathsAnswered(second.draft, 'migrations/\n*.sql', saved('migrations/\n*.sql', 2)).draft;
    const late = holdPathsSynced(answered, saved('migrations/', 1)); // the first save's update, after the second's answer
    expect(late).toBe(answered);
    const typing = { ...late, text: `${late.text}\n*.js` };
    expect(holdPathsSynced(typing, saved('migrations/\n*.sql', 2)).text).toBe('migrations/\n*.sql\n*.js');
  });

  it("takes the older save's update while the newer one is on its way, without touching the box", () => {
    const first = blur(holdPathsDraft(''), 'migrations/');
    const second = holdPathsAnswered(blur(first.draft, '*.sql').draft, 'migrations/', saved('migrations/', 1)).draft;
    const late = holdPathsSynced(second, saved('migrations/', 1));
    expect(late.text).toBe('*.sql');
    expect(holdPathsAnswered(late, '*.sql', saved('*.sql', 2)).draft).toEqual(holdPathsDraft('*.sql', 2));
  });

  it("shows another tab's newer list that the office reported while a save was on its way", () => {
    const { draft } = blur(holdPathsDraft(''), 'migrations/');
    const otherTab = holdPathsSynced(draft, saved('.github/**', 2));
    expect(otherTab.text).toBe('migrations/');
    expect(holdPathsAnswered(otherTab, 'migrations/', saved('migrations/', 1)).draft).toEqual(holdPathsDraft('.github/**', 2));
  });

  it("keeps a refused list in the box over another tab's change, saves it again on the next blur, and follows the office once that goes through", () => {
    const { draft } = blur(holdPathsDraft(''), 'migrations/');
    const failed = holdPathsAnswered(draft, 'migrations/', null).draft;
    const otherTab = holdPathsSynced(failed, saved('.github/**', 1));
    expect(otherTab.text).toBe('migrations/');
    const retry = blur(otherTab, 'migrations/');
    expect(retry.save).toEqual(['migrations/']);
    const ok = holdPathsAnswered(retry.draft, 'migrations/', saved('migrations/', 2)).draft;
    expect(ok.failed).toBe(false);
    expect(holdPathsSynced(ok, saved('*.sql', 3)).text).toBe('*.sql');
  });

  it("drops a refused list once the box goes back to the office's", () => {
    const failed = holdPathsAnswered(blur(holdPathsDraft('x/'), 'b/').draft, 'b/', null).draft;
    const back = blur(holdPathsSynced(failed, saved('a/', 1)), 'a/'); // another tab saved a/, and the manager typed it too
    expect(back.save).toBeNull();
    expect(holdPathsSynced(back.draft, saved('*.sql', 2)).text).toBe('*.sql');
    expect(blur(failed, 'x/').draft.failed).toBe(false);
  });

  it('treats a refused list the office reports anyway as saved (its answer was lost, not the save)', () => {
    const { draft } = blur(holdPathsDraft(''), 'migrations/');
    const failed = holdPathsAnswered(draft, 'migrations/', null).draft;
    expect(holdPathsSynced(holdPathsSynced(failed, saved('migrations/', 1)), saved('.github/**', 2))).toEqual(holdPathsDraft('.github/**', 2));
    const reportedFirst = holdPathsSynced(draft, saved('migrations/', 1));
    expect(holdPathsAnswered(reportedFirst, 'migrations/', null).draft).toEqual(holdPathsDraft('migrations/', 1));
  });

  it('sends the queued list when the save before it fails', () => {
    const first = blur(holdPathsDraft(''), 'migrations/');
    const next = holdPathsAnswered(blur(first.draft, '*.sql').draft, 'migrations/', null);
    expect(next.save).toEqual(['*.sql']);
    expect(holdPathsAnswered(next.draft, '*.sql', saved('*.sql', 1)).draft).toEqual(holdPathsDraft('*.sql', 1));
  });

  it("follows the live floors: a disconnected floor's box goes, the others take their floor's list, and nothing changes when it didn't", () => {
    const kept = holdPathsDraft('a/', 1);
    const typing = { ...holdPathsDraft('b/', 2), text: 'b/\nc/' };
    const one = { id: 'one', connection: 'c1', holdPaths: ['a/'], holdPathsAt: 1 };
    const two = { id: 'two', connection: 'c1', holdPaths: ['b/'], holdPathsAt: 2 };
    const synced = holdDraftsSynced({ [holdDraftKey(one)]: kept, [holdDraftKey(two)]: typing, [holdDraftKey({ id: 'gone' })]: holdPathsDraft('x/', 3) }, [one, two]);
    expect(synced).toEqual({ [holdDraftKey(one)]: kept, [holdDraftKey(two)]: typing });
    expect(holdDraftsSynced(synced, [one, two])).toBe(synced);
    const moved = holdDraftsSynced(synced, [{ ...one, holdPaths: [], holdPathsAt: 4 }, { ...two, holdPaths: ['a/'], holdPathsAt: 1 }]);
    expect(moved).toEqual({ [holdDraftKey(one)]: holdPathsDraft('', 4), [holdDraftKey(two)]: typing });
  });

  it('drops a refused list when its floor was connected again under the same name, even unseen', () => {
    const refused = holdPathsAnswered(blur(holdPathsDraft(''), 'migrations/').draft, 'migrations/', null).draft;
    const floor = { id: 'x', connection: 'c1', holdPaths: [], holdPathsAt: 1 };
    expect(holdDraftsSynced({ [holdDraftKey(floor)]: refused }, [{ ...floor, connection: 'c2', holdPathsAt: 2 }])).toEqual({});
  });

  it("ignores an answer for a list that isn't on its way", () => {
    const { draft } = blur(holdPathsDraft(''), 'migrations/');
    expect(holdPathsAnswered(draft, '*.sql', saved('*.sql', 1))).toEqual({ draft, save: null });
  });
});
