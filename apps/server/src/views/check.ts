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
}

/** The reader refuses longer text itself; past this it is not worth copying in. */
const MAX_BYTES = 512 * 1024;

let reader: Reader | undefined;

function load(): Reader {
  reader ??= new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(READER_WASM, "base64"))).exports as Reader;
  return reader;
}

export function checkView(source: string): string {
  const text = Buffer.from(source, "utf8");
  if (text.length === 0) return "Nothing was checked: send the view's text as view.";
  if (text.length > MAX_BYTES) return "This view will not draw. It is shown as a code block: it is far too long.";
  const wasm = load();
  const input = wasm.view_alloc(text.length);
  new Uint8Array(wasm.memory.buffer, input, text.length).set(text);
  const packed = wasm.view_report(input, text.length);
  wasm.view_free(input, text.length);
  const at = Number(packed >> 32n);
  const length = Number(packed & 0xffff_ffffn);
  const said = Buffer.from(new Uint8Array(wasm.memory.buffer, at, length)).toString("utf8");
  wasm.view_free(at, length);
  return said;
}
