import { afterEach, describe, expect, it } from 'vitest';
import { answer, confirmDialog, isConfirmOpen, keyAnswer } from './Confirm';

afterEach(() => answer(false));

describe('keyAnswer', () => {
  it('confirms on Enter and cancels on Esc', () => {
    expect(keyAnswer('Enter', { tagName: 'BUTTON', dataset: {} })).toBe(true);
    expect(keyAnswer('Enter', { tagName: 'INPUT', dataset: {} })).toBe(true);
    expect(keyAnswer('Enter', null)).toBe(true);
    expect(keyAnswer('Escape', { tagName: 'TEXTAREA', dataset: {} })).toBe(false);
  });

  it("leaves Enter to the Cancel button and to a text box's new line", () => {
    expect(keyAnswer('Enter', { tagName: 'BUTTON', dataset: { answer: 'cancel' } })).toBeNull();
    expect(keyAnswer('Enter', { tagName: 'TEXTAREA', dataset: {} })).toBeNull();
  });

  it('confirms from a text box on Ctrl or Cmd+Enter, but not on the Cancel button', () => {
    expect(keyAnswer('Enter', { tagName: 'TEXTAREA', dataset: {} }, true)).toBe(true);
    expect(keyAnswer('Enter', { tagName: 'BUTTON', dataset: { answer: 'cancel' } }, true)).toBeNull();
  });

  it('ignores other keys', () => {
    expect(keyAnswer('a', { tagName: 'TEXTAREA', dataset: {} })).toBeNull();
  });
});

describe('a question with a check', () => {
  it('stays open while the check refuses, and confirms once it passes', async () => {
    let problem: string | null = 'Describe the changes you want';
    const asked = confirmDialog({ title: 'Request changes on PR #7?', check: () => problem });
    answer(true);
    expect(isConfirmOpen()).toBe(true);
    problem = null;
    answer(true);
    expect(isConfirmOpen()).toBe(false);
    await expect(asked).resolves.toBe(true);
  });

  it('still cancels while the check refuses', async () => {
    const asked = confirmDialog({ title: 'Request changes on PR #7?', check: () => 'Describe the changes you want' });
    answer(false);
    await expect(asked).resolves.toBe(false);
  });

  it('confirms a question without one right away', async () => {
    const asked = confirmDialog({ title: 'Merge PR #7?' });
    answer(true);
    await expect(asked).resolves.toBe(true);
  });
});
