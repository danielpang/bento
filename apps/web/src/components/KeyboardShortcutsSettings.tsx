import { Fragment } from "react";
import { useBetaTesters } from "../beta.js";
import { isMac, keyLabel, visibleShortcutGroups } from "../keyboard-shortcuts.js";

/** Read from the board handler's own table. Beta keys show to beta only. */
export function KeyboardShortcutsSettings() {
  const beta = useBetaTesters();
  const mac = isMac();
  return (
    <>
      <p className="muted">Letter keys work only while you are not typing in a field.</p>
      {visibleShortcutGroups(beta).map((group) => (
        <div key={group.title} className="section settings-card">
          <h3 className="settings-title">{group.title}</h3>
          <dl className="shortcut-list">
            {group.shortcuts.map((shortcut) => (
              <div key={shortcut.action} className="shortcut-row">
                <dt>{shortcut.action}</dt>
                <dd>
                  {shortcut.keys.map((chord, i) => (
                    <Fragment key={chord.join("+")}>
                      {i > 0 && <span className="shortcut-or">or</span>}
                      <span className="shortcut-chord">
                        {chord.map((key) => <kbd key={key}>{keyLabel(key, mac)}</kbd>)}
                      </span>
                    </Fragment>
                  ))}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
    </>
  );
}
