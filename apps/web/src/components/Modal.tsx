import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useRef, type ReactNode } from "react";

/**
 * A dialog in Bento's chrome; behaviour is Radix's. Content sits inside
 * Overlay because `.modal-backdrop` is the flex container that centres the
 * panel. Opening focuses the panel, not the first field (a focused select
 * opens its picker on iPadOS); use `autoFocus` to focus a field.
 */
export function Modal({
  title,
  description,
  onClose,
  children,
  actions,
  wide,
  large,
  expanded,
  headerActions,
  editor,
}: {
  title: string;
  description?: string;
  onClose: () => void;
  children?: ReactNode;
  actions: ReactNode;
  wide?: boolean;
  large?: boolean;
  expanded?: boolean;
  headerActions?: ReactNode;
  editor?: boolean;
}) {
  /**
   * Puts focus back where it came from. Every caller renders this
   * conditionally, so there is no Dialog.Trigger for Radix to return to. The
   * frame delay lets Radix's own focus handling finish first.
   */
  // Capture the opener before the form's autoFocus runs during commit.
  const returnFocus = useRef<Element | null>(typeof document === "undefined" ? null : document.activeElement);
  const restoreFrame = useRef<number | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // StrictMode replays setup and cleanup on mount; cancel the replay's
    // pending restoration so it cannot steal focus from the open dialog.
    if (restoreFrame.current !== null) cancelAnimationFrame(restoreFrame.current);
    return () => {
      const target = returnFocus.current as HTMLElement | null;
      if (target?.isConnected) restoreFrame.current = requestAnimationFrame(() => target.focus());
    };
  }, []);

  return (
    <Dialog.Root
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Portal>
        {/* The marker goes on the backdrop, which contains Content: a press on
            this backdrop dismisses the dialog without also dismissing the
            drawer that opened it. */}
        <Dialog.Overlay className="modal-backdrop" data-portal-layer="">
          <Dialog.Content
            className={["modal", wide && "modal-wide", large && "modal-large", expanded && "modal-expanded", editor && "modal-editor"].filter(Boolean).join(" ")}
            ref={panel}
            // Focus the panel itself, so the focus trap has focus inside it.
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              panel.current?.focus({ preventScroll: true });
            }}
            // Radix warns when a dialog has no description; this is its
            // documented way to say there is none.
            {...(description ? {} : { "aria-describedby": undefined })}
          >
            {headerActions || editor ? (
              <div className="modal-head">
                <div className="modal-head-copy">
                  <Dialog.Title className="modal-title" title={title}>
                    {title}
                  </Dialog.Title>
                  {description && <Dialog.Description className="muted">{description}</Dialog.Description>}
                </div>
                {headerActions && <div className="modal-head-actions">{headerActions}</div>}
              </div>
            ) : (
              <>
                <Dialog.Title className="modal-title">{title}</Dialog.Title>
                {description && <Dialog.Description className="muted">{description}</Dialog.Description>}
              </>
            )}
            {editor ? <div className="editor-body">{children}</div> : children}
            <div className="modal-actions">{actions}</div>
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
