import { describe, expect, it } from 'vitest';
import { holdPathsAnswered, holdPathsBlurred, holdPathsDraft, holdPathsOf, holdPathsSynced, type HoldPathsDraft } from './holdPathsDraft';

/** The manager types `text` into the box and leaves it. */
const blur = (draft: HoldPathsDraft, text: string) => holdPathsBlurred({ ...draft, text });

describe('the hold-paths box', () => {
  it('keeps a line typed after a save when that save is confirmed', () => {
    const { draft } = blur(holdPathsDraft(''), 'migrations/\n package.json');
    const typedMore = { ...draft, text: `${draft.text}\n.github/**` };
    const answered = holdPathsAnswered(typedMore, 'migrations/\npackage.json', true).draft;
    expect(answered).toEqual({ ...typedMore, office: 'migrations/\npackage.json', saving: null });
    expect(holdPathsSynced(answered, 'migrations/\npackage.json')).toEqual(answered);
  });

  it('shows the list as the office saved it when nothing was typed since the save', () => {
    const { draft } = blur(holdPathsDraft(''), 'migrations/\n package.json\n\nmigrations/');
    expect(holdPathsAnswered(draft, 'migrations/\npackage.json', true)).toEqual({ draft: holdPathsDraft('migrations/\npackage.json'), save: null });
  });

  it("follows another tab's change while untouched", () => {
    expect(holdPathsSynced(holdPathsDraft('migrations/'), '.github/**')).toEqual(holdPathsDraft('.github/**'));
  });

  it('learns the saved list even while the manager types', () => {
    const typing = { ...holdPathsDraft('migrations/'), text: 'migrations/\n*.sq' };
    expect(holdPathsSynced(typing, '.github/**')).toEqual({ ...typing, office: '.github/**' });
  });

  it('reads patterns as the office saves them', () => {
    expect(holdPathsOf(' migrations/\r\n\n*.sql\nmigrations/ ')).toEqual(['migrations/', '*.sql']);
  });

  it('saves a change only when it differs from what the office has, and follows the office again after one that does not', () => {
    const unchanged = blur(holdPathsDraft('migrations/'), ' migrations/\n\n');
    expect(unchanged.save).toBeNull();
    expect(holdPathsSynced(unchanged.draft, '.github/**')).toEqual(holdPathsDraft('.github/**'));
    expect(blur(holdPathsDraft('migrations/'), 'migrations/\n*.sql').save).toEqual(['migrations/', '*.sql']);
  });

  it('saves one list at a time, sending the clear once the earlier save is answered', () => {
    const first = blur(holdPathsDraft(''), 'migrations/');
    expect(first.save).toEqual(['migrations/']);
    const cleared = blur(first.draft, '');
    expect(cleared.save).toBeNull(); // not while the first save is on its way: the office could take them out of order
    expect(holdPathsSynced(cleared.draft, 'migrations/').text).toBe(''); // the first save's list doesn't come back
    const next = holdPathsAnswered(cleared.draft, 'migrations/', true);
    expect(next.save).toEqual([]);
    expect(holdPathsAnswered(next.draft, '', true).draft).toEqual(holdPathsDraft(''));
  });

  it('queues only the newest list, and none when the box goes back to the list on its way', () => {
    const first = blur(holdPathsDraft(''), 'migrations/');
    const third = blur(blur(first.draft, '*.sql').draft, '.github/**');
    expect(holdPathsAnswered(third.draft, 'migrations/', true).save).toEqual(['.github/**']);
    expect(blur(third.draft, 'migrations/').draft.queued).toBeNull();
  });

  it("ends on the newer list when the older save's update arrives after the newer save's answer", () => {
    const first = blur(holdPathsDraft(''), 'migrations/');
    const second = holdPathsAnswered(blur(first.draft, '*.sql').draft, 'migrations/', true);
    expect(second.save).toEqual(['*.sql']); // sent only now, so the office takes it after the first
    const untouched = holdPathsAnswered(second.draft, '*.sql', true).draft;
    const typing = { ...untouched, text: '*.sql\n.github/**' };
    const late = holdPathsSynced(typing, 'migrations/'); // the first save's update, after the second's answer
    expect(late.text).toBe('*.sql\n.github/**');
    expect(holdPathsSynced(late, '*.sql')).toEqual({ ...typing, office: '*.sql' }); // the office's update for the second follows it
    expect(holdPathsSynced(holdPathsSynced(untouched, 'migrations/'), '*.sql')).toEqual(holdPathsDraft('*.sql'));
  });

  it("shows another tab's list that the office reported while a save was on its way", () => {
    const { draft } = blur(holdPathsDraft(''), 'migrations/');
    const otherTab = holdPathsSynced(draft, '.github/**');
    expect(otherTab.text).toBe('migrations/');
    expect(holdPathsAnswered(otherTab, 'migrations/', true).draft).toEqual(holdPathsDraft('.github/**'));
  });

  it("keeps a refused list in the box over another tab's change, saves it again on the next blur, and follows the office once that goes through", () => {
    const { draft } = blur(holdPathsDraft(''), 'migrations/');
    const failed = holdPathsAnswered(draft, 'migrations/', false).draft;
    const otherTab = holdPathsSynced(failed, '.github/**');
    expect(otherTab.text).toBe('migrations/');
    const retry = blur(otherTab, 'migrations/');
    expect(retry.save).toEqual(['migrations/']);
    const saved = holdPathsAnswered(retry.draft, 'migrations/', true).draft;
    expect(saved.failed).toBe(false);
    expect(holdPathsSynced(saved, '*.sql').text).toBe('*.sql');
  });

  it("drops a refused list once the box goes back to the office's", () => {
    const failed = holdPathsAnswered(blur(holdPathsDraft('x/'), 'b/').draft, 'b/', false).draft;
    const back = blur(holdPathsSynced(failed, 'a/'), 'a/'); // another tab saved a/, and the manager typed it too
    expect(back.save).toBeNull();
    expect(holdPathsSynced(back.draft, '*.sql').text).toBe('*.sql');
    expect(blur(failed, 'x/').draft.failed).toBe(false);
  });

  it('treats a refused list the office reports anyway as saved (its answer was lost, not the save)', () => {
    const { draft } = blur(holdPathsDraft(''), 'migrations/');
    const failed = holdPathsAnswered(draft, 'migrations/', false).draft;
    expect(holdPathsSynced(holdPathsSynced(failed, 'migrations/'), '.github/**')).toEqual(holdPathsDraft('.github/**'));
    const reportedFirst = holdPathsSynced(draft, 'migrations/');
    expect(holdPathsAnswered(reportedFirst, 'migrations/', false).draft).toEqual(holdPathsDraft('migrations/'));
  });

  it('sends the queued list when the save before it fails', () => {
    const first = blur(holdPathsDraft(''), 'migrations/');
    const next = holdPathsAnswered(blur(first.draft, '*.sql').draft, 'migrations/', false);
    expect(next.save).toEqual(['*.sql']);
    expect(holdPathsAnswered(next.draft, '*.sql', true).draft).toEqual(holdPathsDraft('*.sql'));
  });

  it("ignores an answer for a list that isn't on its way", () => {
    const { draft } = blur(holdPathsDraft(''), 'migrations/');
    expect(holdPathsAnswered(draft, '*.sql', true)).toEqual({ draft, save: null });
  });
});
