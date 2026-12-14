import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { StaleBuildToast } from "./StaleBuildToast.js";

/** Transient messages, bottom left: the drawers are on the right. */

export interface Toast {
  id: number;
  text: string;
  tone: "error" | "info";
}

interface ToastApi {
  /** Something went wrong, in the words the server used. */
  fail: (message: unknown) => void;
  /** Something worked and is worth confirming. Used sparingly. */
  note: (text: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

/** Where something can stand above the toasts and move up with them. */
export const TOAST_DOCK_ABOVE_ID = "toasts-dock-above";

/** Long enough to read a sentence, short enough not to linger. */
const LIFETIME_MS = 6000;

export function ToastHost({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
    const timer = timers.current.get(id);
    if (timer) clearTimeout(timer);
    timers.current.delete(id);
  }, []);

  const push = useCallback(
    (text: string, tone: Toast["tone"]) => {
      if (!text) return;
      const id = nextId.current++;
      // Four at a time, so a burst of failures does not cover the board.
      setToasts((current) => [...current.slice(-3), { id, text, tone }]);
      timers.current.set(
        id,
        setTimeout(() => dismiss(id), LIFETIME_MS),
      );
    },
    [dismiss],
  );

  const api = useMemo<ToastApi>(
    () => ({
      fail: (message: unknown) => push(readable(message), "error"),
      note: (text: string) => push(text, "info"),
    }),
    [push],
  );

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  return (
    <ToastContext.Provider value={api}>
      {children}
      {/* Polite: a screen reader finishes what it is saying first. */}
      <div className="toasts-dock">
        {/* Outside the live region: what rises with the toasts (the mascots). */}
        <div id={TOAST_DOCK_ABOVE_ID} className="toasts-dock-above" />
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((toast) => (
          <div key={toast.id} className="toast" data-tone={toast.tone}>
            <span className="toast-text">{toast.text}</span>
            <button className="toast-close" onClick={() => dismiss(toast.id)} aria-label="Dismiss">
              ×
            </button>
          </div>
        ))}
        {/* Last, so it holds its place while transient toasts come and go. */}
        <StaleBuildToast />
      </div>
      </div>
    </ToastContext.Provider>
  );
}

/** Outside the host this is a no-op, so an isolated panel still works. */
export function useToast(): ToastApi {
  return useContext(ToastContext) ?? { fail: () => {}, note: () => {} };
}

function readable(message: unknown): string {
  if (typeof message === "string") return message;
  if (message instanceof Error) return message.message;
  return String(message);
}
