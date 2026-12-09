import { useEffect, useRef, type ReactNode } from 'react';
import { create } from 'zustand';
import { useDialogFocus } from './dialogFocus';

// The office's own confirmation box, instead of the browser's confirm():
//   if (await confirmDialog({ title: 'Merge PR #12?', confirm: 'Merge' })) …

interface Ask {
  title: string;
  body?: ReactNode;
  icon?: string;
  confirm?: string; // label of the confirm button
  cancel?: string;
  tone?: 'good' | 'danger' | 'warn';
  /** Why it can't be confirmed yet, or null: while it says why, the question stays open and shows the reason. */
  check?: () => string | null;
}

const useConfirm = create<{ ask: (Ask & { resolve: (ok: boolean) => void }) | null; problem: string | null }>(() => ({ ask: null, problem: null }));

export function confirmDialog(ask: Ask): Promise<boolean> {
  return new Promise((resolve) => {
    useConfirm.getState().ask?.resolve(false); // a newer question replaces an unanswered one
    useConfirm.setState({ ask: { ...ask, resolve }, problem: null });
  });
}

/** True while a question is on screen; the player shouldn't walk or interact behind it. */
export const isConfirmOpen = () => useConfirm.getState().ask !== null;

/** Calls fn synchronously whenever a question appears or is answered. Returns the unsubscribe function. */
export const subscribeConfirm = (fn: (open: boolean, was: boolean) => void) => useConfirm.subscribe((s, p) => fn(s.ask !== null, p.ask !== null));

/** Answers the open question, as its buttons and keys do; a confirm its `check` refuses leaves it open. */
export function answer(ok: boolean) {
  const ask = useConfirm.getState().ask;
  if (!ask) return;
  const problem = ok ? (ask.check?.() ?? null) : null;
  if (problem) {
    useConfirm.setState({ problem });
    return;
  }
  useConfirm.setState({ ask: null, problem: null });
  ask.resolve(ok);
}

/** The answer a key gives, or null when it's the focused control's own: Enter on the Cancel button cancels, as a click
 * would, and Enter in a text box starts a new line. */
export function keyAnswer(key: string, target: { tagName?: string; dataset?: { answer?: string } } | null): boolean | null {
  if (key === 'Escape') return false;
  if (key !== 'Enter' || target?.dataset?.answer === 'cancel' || target?.tagName === 'TEXTAREA') return null;
  return true;
}

export function ConfirmDialog() {
  const ask = useConfirm((s) => s.ask);
  if (!ask) return null;
  return <Question ask={ask} />;
}

function Question({ ask }: { ask: Ask }) {
  const box = useRef<HTMLDivElement>(null);
  const problem = useConfirm((state) => state.problem);
  useDialogFocus(box);
  useEffect(() => {
    // Capture phase, so Esc answers the question instead of also closing the panel underneath.
    const onKey = (event: KeyboardEvent) => {
      const ok = keyAnswer(event.key, event.target as HTMLElement | null);
      if (ok === null) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      answer(ok);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [ask]);
  const tone = ask.tone ?? 'good';
  return (
    <div className="confirm-overlay" onMouseDown={(e) => e.target === e.currentTarget && answer(false)}>
      <div ref={box} className={`confirm confirm-${tone}`} role="alertdialog" aria-modal="true" aria-label={ask.title} tabIndex={-1}>
        <div className="confirm-icon">{ask.icon ?? (tone === 'danger' ? '⚠️' : tone === 'warn' ? '🤔' : '✨')}</div>
        <h3>{ask.title}</h3>
        {ask.body && <div className="confirm-body">{ask.body}</div>}
        {problem && (
          <p className="confirm-problem" role="alert">
            {problem}
          </p>
        )}
        <div className="confirm-actions">
          <button className="btn btn-ghost" data-answer="cancel" onClick={() => answer(false)}>
            {ask.cancel ?? 'Cancel'}
          </button>
          <button className={`btn ${tone === 'danger' ? 'btn-bad' : tone === 'warn' ? 'btn-warn' : 'btn-good'}`} onClick={() => answer(true)} autoFocus>
            {ask.confirm ?? 'OK'}
          </button>
        </div>
        <div className="confirm-keys muted small">
          <kbd>Enter</kbd> {ask.confirm ?? 'OK'} · <kbd>Esc</kbd> {ask.cancel ?? 'Cancel'}
        </div>
      </div>
    </div>
  );
}
