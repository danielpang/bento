#!/usr/bin/env bash
# Hands the server what it needs to teach and check views: the reference agents read
# (docs/views.md) and the reader itself, built to WebAssembly. Both are written as
# TypeScript so the server's bundle needs no file beside it. Run after changing
# docs/views.md or crates/bento-view, and commit what it writes.
#
#   rustup target add wasm32-unknown-unknown   (once)
#   scripts/views-for-server.sh
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(cd "$here/../.." && pwd)"
out="$repo/apps/server/src/views"

(cd "$here" && cargo build -p bento-view-wasm --target wasm32-unknown-unknown --release)

node - "$here/target/wasm32-unknown-unknown/release/bento_view_wasm.wasm" "$repo/docs/views.md" "$out" <<'NODE'
const fs = require("node:fs");
const [wasm, reference, out] = process.argv.slice(2);
const lead = "// Written by apps/desktop/scripts/views-for-server.sh. Do not edit.\n";
const base64 = fs.readFileSync(wasm).toString("base64").match(/.{1,120}/g).map((line) => `  "${line}",`).join("\n");
fs.writeFileSync(`${out}/reader-wasm.ts`, `${lead}/** crates/bento-view-wasm, in base64. */\nexport const READER_WASM = [\n${base64}\n].join("");\n`);
fs.writeFileSync(`${out}/reference-text.ts`, `${lead}/** docs/views.md. */\nexport const VIEWS_REFERENCE = ${JSON.stringify(fs.readFileSync(reference, "utf8"))};\n`);
NODE
