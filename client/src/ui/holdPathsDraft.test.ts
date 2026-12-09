import { describe, expect, it } from 'vitest';
import { holdPathsAnswered, holdPathsBlurred, holdPathsDraft, holdPathsOf, holdPathsSynced } from './holdPathsDraft';

describe('the hold-paths box', () => {
  it('keeps a line typed after a save when that save is confirmed', () => {
    const { draft } = holdPathsBlurred(holdPathsDraft(''), 'migrations/\n package.json');
    const typedMore = { ...draft, text: `${draft.text}\n.github/**` };
    expect(holdPathsSynced(typedMore, 'migrations/\npackage.json')).toEqual({ ...typedMore, pending: null });
  });

  it('takes the normalized list when nothing was typed since the save', () => {
    const { draft } = holdPathsBlurred(holdPathsDraft(''), 'migrations/\n package.json\n\nmigrations/');
    expect(holdPathsSynced(draft, 'migrations/\npackage.json')).toEqual(holdPathsDraft('migrations/\npackage.json'));
  });

  it("follows another tab's change while untouched", () => {
    expect(holdPathsSynced(holdPathsDraft('migrations/'), '.github/**')).toEqual(holdPathsDraft('.github/**'));
  });

  it('learns the saved list even while the manager types', () => {
    const typing = { ...holdPathsDraft('migrations/'), text: 'migrations/\n*.sq' };
    expect(holdPathsSynced(typing, '.github/**')).toEqual({ ...typing, sent: '.github/**' });
  });

  it('reads patterns as the office saves them', () => {
    expect(holdPathsOf(' migrations/\r\n\n*.sql\nmigrations/ ')).toEqual(['migrations/', '*.sql']);
  });

  it('saves a change only when it differs from what was last saved or sent', () => {
    const typed = { ...holdPathsDraft('migrations/'), text: ' migrations/\n\n' };
    expect(holdPathsBlurred(typed, typed.text).save).toBeNull();
    expect(holdPathsBlurred(typed, 'migrations/\n*.sql').save).toEqual(['migrations/', '*.sql']);
  });

  it('sends the clear when the box is emptied before an earlier save is confirmed', () => {
    const first = holdPathsBlurred(holdPathsDraft(''), 'migrations/');
    expect(first.save).toEqual(['migrations/']);
    const cleared = holdPathsBlurred({ ...first.draft, text: '' }, '');
    expect(cleared.save).toEqual([]);
    const confirmedFirst = holdPathsSynced(cleared.draft, 'migrations/');
    expect(confirmedFirst).toBe(cleared.draft); // the earlier save's list doesn't come back into the box
    expect(holdPathsSynced(confirmedFirst, '')).toEqual(holdPathsDraft(''));
  });

  it("keeps the newer text and what's typed after it when an earlier of two overlapping saves is confirmed", () => {
    const first = holdPathsBlurred(holdPathsDraft(''), 'migrations/');
    const second = holdPathsBlurred({ ...first.draft, text: 'migrations/\n*.sql' }, 'migrations/\n*.sql');
    expect(second.save).toEqual(['migrations/', '*.sql']);
    const afterFirst = holdPathsAnswered(holdPathsSynced(second.draft, 'migrations/'), 'migrations/', true);
    expect(afterFirst).toBe(second.draft);
    const typing = { ...afterFirst, text: 'migrations/\n*.sql\n.github/**' };
    expect(holdPathsSynced(typing, 'migrations/\n*.sql')).toEqual({ ...typing, pending: null });
  });

  it('takes saved lists again once the office answered, even if its list never came', () => {
    const { draft } = holdPathsBlurred(holdPathsDraft('a/'), 'b/');
    const answered = holdPathsAnswered(draft, 'b/', true);
    expect(answered.pending).toBeNull();
    expect(holdPathsSynced(answered, '.github/**')).toEqual(holdPathsDraft('.github/**'));
  });

  it('saves again on the next blur after a save failed, unless a newer one is on its way', () => {
    const { draft } = holdPathsBlurred(holdPathsDraft(''), 'migrations/');
    const failed = holdPathsAnswered(draft, 'migrations/', false);
    expect(holdPathsBlurred(failed, 'migrations/').save).toEqual(['migrations/']);
    const newer = holdPathsBlurred(draft, '*.sql').draft;
    expect(holdPathsAnswered(newer, 'migrations/', false)).toBe(newer);
  });
});
