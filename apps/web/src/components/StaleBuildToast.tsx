import { buildWatch, useBuildWatch } from "../build-watch.js";
import { desktop } from "../desktop.js";

/**
 * The console has been deployed since this page loaded. Outside the toast
 * list: no lifetime, not counted against the cap. A button rather than an
 * automatic reload, because editors hold unsaved text. main.tsx's preload
 * safety net covers a missing chunk after Later.
 */
export function StaleBuildToast() {
  const { prompt } = useBuildWatch();
  // Electron serves its bundled console, so a reload cannot pick up a web
  // deploy; the desktop updater handles it.
  if (desktop || !prompt) return null;
  return (
    <div className="toast stale-build" data-tone="update">
      <span className="toast-text">A new version of Bento is available. Reload to keep the console working.</span>
      <button className="btn btn-primary toast-action" onClick={() => window.location.reload()}>
        Reload
      </button>
      <button className="toast-close" onClick={() => buildWatch.dismiss()} aria-label="Later" title="Later">
        ×
      </button>
    </div>
  );
}
