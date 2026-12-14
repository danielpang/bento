import { lazy, Suspense, useEffect, useState } from "react";
import type { BentoClient } from "@bento/api-client";
import { CHANGELOG, type ChangelogEntry } from "../changelog.js";
import { BottomBar } from "./BottomBar.js";
import { BrandLockup } from "./BrandLockup.js";

const ContactDialog = lazy(() => import("./ContactDialog.js").then((m) => ({ default: m.ContactDialog })));

/** Signed out visitors reach this page too, so nothing here fetches. */
export function ChangelogPage({ client }: { client: BentoClient }) {
  const [contactOpen, setContactOpen] = useState(false);
  useHashScroll();

  return (
    <div className="app">
      <header className="topbar">
        <BrandLockup />
        <span className="topbar-spacer" />
        <a className="btn btn-ghost" href="/">
          Back
        </a>
      </header>

      <main className="changelog">
        <header className="changelog-intro">
          <h1 className="changelog-title">Changelog</h1>
          <p className="changelog-lede">
            Each release has its own link.
          </p>
        </header>

        {CHANGELOG.map((entry) => (
          <Release key={entry.id} entry={entry} />
        ))}
      </main>

      <BottomBar onContact={() => setContactOpen(true)} />
      <Suspense fallback={null}>
        {contactOpen && <ContactDialog client={client} onClose={() => setContactOpen(false)} />}
      </Suspense>
    </div>
  );
}

function Release({ entry }: { entry: ChangelogEntry }) {
  return (
    <article className="release" id={entry.id}>
      {/* The date rail: a sticky column on a wide screen, a line above the
          heading on a narrow one. A <time> with a machine-readable datetime,
          rendered in the reader's locale. */}
      <div className="release-rail">
        <time className="release-date" dateTime={entry.date}>
          {formatDate(entry.date)}
        </time>
      </div>

      <div className="release-body">
        <h2 className="release-title">
          {entry.title}
          <AnchorLink id={entry.id} label={entry.title} />
        </h2>
        {entry.summary && <p className="release-summary">{entry.summary}</p>}
        {entry.items.length > 0 && (
          <ul className="release-items">
            {entry.items.map((item) => (
              <li key={item.title} className="release-item">
                <h3 className="release-item-title">{item.title}</h3>
                <p className="release-item-body">{item.body}</p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </article>
  );
}

/** A real anchor that also copies its address. A clipboard refusal is ignored. */
function AnchorLink({ id, label }: { id: string; label: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <a
      className="release-anchor"
      href={`#${id}`}
      aria-label={`Link to ${label}`}
      title={copied ? "Link copied" : "Copy link to this release"}
      onClick={() => {
        void navigator.clipboard
          ?.writeText(`${window.location.origin}/changelog#${id}`)
          .then(() => setCopied(true))
          .catch(() => undefined);
      }}
    >
      <span aria-hidden="true">{copied ? "copied" : "#"}</span>
    </a>
  );
}

/**
 * Brings the addressed release into view. The page renders after navigation,
 * so the browser finds no fragment target by itself. A hash that names
 * nothing leaves the reader at the top.
 */
function useHashScroll() {
  useEffect(() => {
    const go = () => {
      const id = window.location.hash.slice(1);
      if (!id) return;
      // getElementById, not a selector: the hash is user input, and a quote
      // or bracket would make a selector throw.
      document.getElementById(id)?.scrollIntoView({ behavior: "auto", block: "start" });
    };
    go();
    window.addEventListener("hashchange", go);
    return () => window.removeEventListener("hashchange", go);
  }, []);
}

/** Falls back to the ISO string when the date cannot be parsed. */
function formatDate(iso: string): string {
  const at = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(at.getTime())) return iso;
  return at.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}
