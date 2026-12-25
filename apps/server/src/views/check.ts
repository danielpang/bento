import { READER_WASM } from "./reader-wasm.js";

// The server's TypeScript libraries leave out the web's, which is where this is declared.
declare const WebAssembly: {
  Module: new (bytes: Uint8Array) => object;
  Instance: new (module: object) => { exports: unknown };
};

/**
 * What the desktop app will do with a view, in words its writer can act on.
 * The answer comes from the app's own reader (crates/bento-view, built to
 * WebAssembly), so a view that passes here draws there.
 */
interface Reader {
  memory: { buffer: ArrayBuffer };
  view_alloc(len: number): number;
  view_free(ptr: number, len: number): void;
  view_report(ptr: number, len: number): bigint;
  view_tally(ptr: number, len: number): bigint;
  view_markdown(ptr: number, len: number): bigint;
}

/** The reader refuses longer text itself; past this it is not worth copying in. */
const MAX_BYTES = 512 * 1024;

let reader: Reader | undefined;

function load(): Reader {
  reader ??= new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(READER_WASM, "base64"))).exports as Reader;
  return reader;
}

/** Hands `text` to one of the reader's functions and reads back what it said. */
function ask(fn: "view_report" | "view_tally" | "view_markdown", source: string): string {
  const text = Buffer.from(source, "utf8");
  const wasm = load();
  const input = wasm.view_alloc(text.length);
  // A view of the memory is made after each call that can grow it, never kept across one.
  new Uint8Array(wasm.memory.buffer, input, text.length).set(text);
  const packed = wasm[fn](input, text.length);
  wasm.view_free(input, text.length);
  const at = Number(packed >> 32n);
  const length = Number(packed & 0xffff_ffffn);
  const said = Buffer.from(new Uint8Array(wasm.memory.buffer, at, length)).toString("utf8");
  wasm.view_free(at, length);
  return said;
}

/** `source` is one view's text, or a reply that holds view blocks. */
export function checkView(source: string): string {
  if (source.trim().length === 0) return "Nothing was checked: send the view's text as view.";
  if (Buffer.byteLength(source, "utf8") > MAX_BYTES) return "This view will not draw. It is shown as a code block: it is far too long.";
  return ask("view_report", source);
}

/** How the views in an agent's reply turn out, found the way the reader finds them. */
export function tallyViews(reply: string): { asWritten: number; putRight: number; refused: number } {
  const [asWritten = 0, putRight = 0, refused = 0] = ask("view_tally", reply).split(" ").map(Number);
  return { asWritten, putRight, refused };
}

/**
 * `text` as GitHub can show it: each view block written as plain Markdown,
 * since nothing there draws one. Text with no view in it comes back as it is.
 */
export function viewsAsMarkdown(text: string): string {
  if (!/(```|~~~)\s*view/i.test(text) || Buffer.byteLength(text, "utf8") > MAX_BYTES) return text;
  return ask("view_markdown", text);
}
