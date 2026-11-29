/**
 * Asking "are you sure?" inside the page. window.confirm is not used: some
 * browsers answer it with "no" without showing anything (the app's own
 * browser pane, or Chrome once "prevent this page from creating dialogs" is
 * ticked), so a Delete button would silently do nothing.
 */
import { useEffect, useRef, useState } from 'react';

interface Question {
  message: string;
  confirmLabel: string;
  danger: boolean;
  answer: (yes: boolean) => void;
}

let show: ((q: Question) => void) | null = null;

/** Resolves true when the person presses the confirm button, false on Cancel or Esc. */
export function askConfirm(message: string, options: { confirmLabel?: string; danger?: boolean } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    if (!show) return resolve(false);
    show({ message, confirmLabel: options.confirmLabel ?? 'OK', danger: options.danger ?? true, answer: resolve });
  });
}

/** Mount once, near the root of the app. */
export function ConfirmHost() {
  const [question, setQuestion] = useState<Question | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    show = (q) =>
      setQuestion((open) => {
        open?.answer(false);
        return q;
      });
    return () => {
      show = null;
    };
  }, []);

  useEffect(() => {
    const el = dialog.current;
    if (question && el && !el.open) el.showModal();
  }, [question]);

  const close = (yes: boolean) => {
    question?.answer(yes);
    setQuestion(null);
    dialog.current?.close();
  };

  return (
    <dialog
      ref={dialog}
      className="confirm"
      onCancel={(e) => {
        e.preventDefault();
        close(false);
      }}
    >
      {question && (
        <>
          <p className="confirm-message">{question.message}</p>
          <div className="actions confirm-actions">
            <button type="button" autoFocus onClick={() => close(false)}>
              Cancel
            </button>
            <button type="button" className={question.danger ? 'danger' : 'primary'} onClick={() => close(true)}>
              {question.confirmLabel}
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}
