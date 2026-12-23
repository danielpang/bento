/**
 * Reads and works a page for an agent. Plain JavaScript in a string because it
 * runs in the page, where nothing this server's build adds would exist.
 * `read` numbers what can be acted on; the other calls take those numbers.
 */
const LIBRARY = String.raw`
globalThis.bentoPage ??= (() => {
  let refs = [];
  const ROLES = { a: "link", button: "button", select: "select", textarea: "textbox", summary: "button", option: "option" };
  const ACTS = new Set(["link", "button", "checkbox", "radio", "switch", "tab", "menuitem", "option", "textbox", "searchbox", "combobox", "slider", "treeitem"]);
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "SVG"]);
  const squash = (text) => (text ?? "").replace(/\s+/g, " ").trim();
  const clip = (text, max) => (text.length > max ? text.slice(0, max) + "…" : text);

  const shown = (el) => {
    if (el.closest?.("[aria-hidden=true]")) return false;
    const style = el.ownerDocument.defaultView?.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden") return false;
    if (style.display === "contents") return true;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 || style.overflow === "visible" && el.childNodes.length > 0;
  };

  const roleOf = (el) => {
    const given = el.getAttribute("role");
    if (given) return given;
    const tag = el.tagName.toLowerCase();
    if (tag === "a") return el.hasAttribute("href") ? "link" : "";
    if (tag === "input") {
      if (el.type === "hidden") return "";
      if (["submit", "button", "reset", "image", "file"].includes(el.type)) return "button";
      return ["checkbox", "radio"].includes(el.type) ? el.type : "textbox";
    }
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return "textbox";
    return ROLES[tag] ?? "";
  };

  const nameOf = (el) => {
    const by = el.getAttribute("aria-labelledby");
    const labelled = by && by.split(/\s+/).map((id) => el.ownerDocument.getElementById(id)?.textContent).join(" ");
    const button = el.tagName === "INPUT" && ["submit", "button", "reset"].includes(el.type) && el.value;
    const image = el.querySelector?.("img[alt]")?.alt;
    const field = "labels" in el && el.labels?.length ? [...el.labels].map((l) => l.textContent).join(" ") : "";
    const own = el.tagName === "SELECT" || el.tagName === "TEXTAREA" ? "" : el.innerText;
    return clip(squash(el.getAttribute("aria-label") || labelled || button || field || own || el.placeholder || el.title || image || el.name), 160);
  };

  const stateOf = (el, role) => {
    const out = [];
    if (role === "textbox" || role === "searchbox" || role === "combobox") {
      const value = el.type === "password" ? (el.value ? "(hidden)" : "") : squash(el.value ?? (el.isContentEditable ? el.innerText : ""));
      if (value) out.push("value " + JSON.stringify(clip(value, 200)));
    }
    if (el.tagName === "SELECT") {
      out.push("chosen " + JSON.stringify(squash(el.selectedOptions[0]?.text)));
      out.push("options " + JSON.stringify([...el.options].slice(0, 40).map((o) => squash(o.text))));
    }
    if (el.checked || el.getAttribute("aria-checked") === "true") out.push("checked");
    if (el.getAttribute("aria-expanded")) out.push(el.getAttribute("aria-expanded") === "true" ? "expanded" : "collapsed");
    if (el.disabled || el.getAttribute("aria-disabled") === "true") out.push("disabled");
    return out.length ? " (" + out.join(", ") + ")" : "";
  };

  const read = () => {
    refs = [];
    const lines = [];
    let words = "";
    const flush = () => {
      const text = squash(words);
      if (text) lines.push(text);
      words = "";
    };
    const walk = (node) => {
      if (node.nodeType === 3) return void (words += node.nodeValue);
      if (node.nodeType !== 1 || SKIP.has(node.tagName.toUpperCase()) || !shown(node)) return;
      const role = roleOf(node);
      if (ACTS.has(role) || role === "select") {
        flush();
        refs.push(node);
        lines.push("[" + refs.length + "] " + role + " " + JSON.stringify(nameOf(node)) + stateOf(node, role));
        return;
      }
      if (node.tagName === "IFRAME") {
        flush();
        let inner = null;
        try { inner = node.contentDocument?.body; } catch {}
        return inner ? walk(inner) : void lines.push("(a frame from another site, which cannot be read here)");
      }
      if (node.tagName === "IMG") return void (node.alt && (words += " (image: " + node.alt + ") "));
      const block = !["inline", "inline-block", "contents"].includes(getComputedStyle(node).display);
      if (block) flush();
      const heading = /^H([1-6])$/.exec(node.tagName);
      if (heading) words += "#".repeat(Number(heading[1])) + " ";
      for (const child of (node.shadowRoot ?? node).childNodes) {
        if (child.nodeName === "SLOT") child.assignedNodes({ flatten: true }).forEach(walk);
        else walk(child);
      }
      if (block) flush();
    };
    if (document.body) walk(document.body);
    flush();
    return lines.join("\n");
  };

  const at = (ref) => {
    const el = refs[ref - 1];
    if (!el) throw new Error("Nothing on this page is numbered " + ref + ". Read the page again.");
    if (!el.isConnected) throw new Error("[" + ref + "] is gone from the page. Read the page again.");
    return el;
  };

  const pressed = (el, type, key) => {
    const init = { key, code: key.length === 1 ? "Key" + key.toUpperCase() : key, bubbles: true, cancelable: true, composed: true };
    return el.dispatchEvent(new KeyboardEvent(type, init));
  };

  const click = (ref) => {
    const el = at(ref);
    if (el.tagName === "INPUT" && el.type === "file") throw new Error("[" + ref + "] chooses a file, which only the person can do. Ask them to choose it in the browser panel.");
    el.scrollIntoView({ block: "center", inline: "center" });
    const box = el.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2, button: 0 };
    el.dispatchEvent(new PointerEvent("pointerdown", { ...init, buttons: 1, pointerId: 1, isPrimary: true }));
    el.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 1 }));
    el.focus?.();
    el.dispatchEvent(new PointerEvent("pointerup", { ...init, pointerId: 1, isPrimary: true }));
    el.dispatchEvent(new MouseEvent("mouseup", init));
    el.click();
    return "Clicked " + JSON.stringify(nameOf(el)) + ".";
  };

  // Frameworks watch the native setter, so a value set any other way is put back.
  const fill = (el, value) => {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, data: value, inputType: "insertText" }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };

  const type = (ref, text, submit) => {
    const el = at(ref);
    el.scrollIntoView({ block: "center" });
    el.focus();
    if (el.isContentEditable) {
      const page = el.ownerDocument;
      page.getSelection().selectAllChildren(el);
      if (!page.execCommand("insertText", false, text)) el.textContent = text;
    } else if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      fill(el, text);
    } else {
      throw new Error("[" + ref + "] is not a text field.");
    }
    if (submit) press("Enter");
    return "Typed into " + JSON.stringify(nameOf(el)) + ".";
  };

  const focused = () => {
    let el = document.activeElement ?? document.body;
    for (;;) {
      let inner = el.shadowRoot?.activeElement;
      try { inner ??= el.tagName === "IFRAME" ? el.contentDocument?.activeElement : null; } catch {}
      if (!inner) return el;
      el = inner;
    }
  };

  const BUTTONS = "a[href], button, summary, input[type=submit], input[type=button], input[type=reset], input[type=image], input[type=checkbox], input[type=radio]";
  const writes = (el) => el.isContentEditable || el.tagName === "TEXTAREA" || el.tagName === "INPUT" && !el.matches(BUTTONS);

  const insert = (el, text) => {
    if (el.ownerDocument.execCommand("insertText", false, text)) return;
    if (!el.isContentEditable) fill(el, el.value + text);
  };

  const focusNext = (el) => {
    const page = el.ownerDocument;
    const all = [...page.querySelectorAll("a[href], button, input, select, textarea, summary, [tabindex], [contenteditable]")];
    const stops = all.filter((e) => e === el || e.tabIndex >= 0 && !e.disabled && e.type !== "hidden" && shown(e));
    const at = stops.indexOf(el);
    const next = stops[(at + 1) % stops.length];
    next?.focus();
    return next;
  };

  /** Script cannot press a real key, so what the browser would do for it is done here. */
  const press = (key) => {
    const el = focused();
    const go = pressed(el, "keydown", key);
    let did = "";
    if (go && key === "Enter") {
      if (el.matches(BUTTONS)) el.click();
      else if (el.isContentEditable || el.tagName === "TEXTAREA") insert(el, "\n");
      else if (el.tagName === "INPUT") el.form?.requestSubmit();
    } else if (go && key === "Tab") {
      const next = focusNext(el);
      did = next ? " The focus is on " + JSON.stringify(nameOf(next)) + "." : " Nothing here takes the focus.";
    } else if (go && key === " " && el.matches(BUTTONS)) {
      el.click();
    } else if (go && key.length === 1) {
      if (!writes(el)) did = " No text field has the focus.";
      else insert(el, key);
    }
    pressed(el, "keyup", key);
    return "Pressed " + key + "." + did;
  };

  const choose = (ref, option) => {
    const el = at(ref);
    if (el.tagName !== "SELECT") throw new Error("[" + ref + "] is not a select. Click it, then read the page for its options.");
    const found = [...el.options].find((o) => squash(o.text) === squash(option) || o.value === option);
    if (!found) throw new Error("It has no option " + JSON.stringify(option) + ".");
    el.value = found.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return "Chose " + JSON.stringify(squash(found.text)) + ".";
  };

  const scroll = (direction) => {
    const page = document.scrollingElement ?? document.documentElement;
    const scrolls = (el) => el === page || el.scrollHeight > el.clientHeight + 1 && /auto|scroll|overlay/.test(getComputedStyle(el).overflowY);
    // Many pages stay still and scroll a part of themselves: the one in the middle of the view.
    const around = [];
    for (let el = document.elementFromPoint(innerWidth / 2, innerHeight / 2); el; el = el.parentElement ?? el.getRootNode().host) if (scrolls(el)) around.push(el);
    if (!around.includes(page)) around.push(page);
    for (const el of around) {
      const before = el.scrollTop;
      el.scrollBy({ top: el.clientHeight * 0.85 * (direction === "up" ? -1 : 1), behavior: "instant" });
      if (Math.abs(el.scrollTop - before) < 1) continue;
      const seen = Math.min(100, Math.round(((el.scrollTop + el.clientHeight) / el.scrollHeight) * 100));
      return "Scrolled " + direction + ". " + seen + "% of " + (el === page ? "the page" : "the part that scrolls") + " is above the bottom of the view.";
    }
    return "Nothing moved: it is already at the " + (direction === "up" ? "top" : "bottom") + ".";
  };

  const has = (text) => String(squash(document.body?.innerText).toLowerCase().includes(squash(text).toLowerCase()));

  return { read, click, type, press, choose, scroll, has };
})();
`;

export type PageCall = "read" | "click" | "type" | "press" | "choose" | "scroll" | "has";

/** A script that answers `{"value": string}` or `{"error": string}`, as JSON. */
export function pageScript(call: PageCall, ...args: unknown[]): string {
  // JSON may hold these two, and a script on an older engine may not.
  const given = args.map((arg) => (JSON.stringify(arg) ?? "undefined").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029"));
  return `(() => { ${LIBRARY}
try { return JSON.stringify({ value: bentoPage.${call}(${given.join(", ")}) }); }
catch (e) { return JSON.stringify({ error: String(e?.message ?? e) }); } })()`;
}
