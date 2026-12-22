#!/bin/sh
# Prints the folder holding the pinned Sparkle release (Sparkle.framework, bin/sign_update),
# downloading it to target/sparkle first. The archive must match its SHA-256 below, so a
# changed or tampered download stops the build instead of shipping. To move to a newer
# Sparkle, change both lines together, and read its changelog for anything the delegate in
# crates/bento-app/src/sparkle.rs relies on.
set -eu

version=2.10.1
sha256=1a856d2a9edb8e628de88121d7be04cf0e2167f8641650b78fca00b14244cf27

here=$(cd "$(dirname "$0")/.." && pwd)
dir="$here/target/sparkle/$version"
if [ ! -x "$dir/bin/sign_update" ] || [ ! -d "$dir/Sparkle.framework" ]; then
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  curl -fsSL --retry 3 -o "$work/sparkle.tar.xz" "https://github.com/sparkle-project/Sparkle/releases/download/$version/Sparkle-$version.tar.xz"
  actual=$(shasum -a 256 "$work/sparkle.tar.xz" | cut -d ' ' -f 1)
  if [ "$actual" != "$sha256" ]; then
    echo "Sparkle $version's archive has SHA-256 $actual, expected $sha256." >&2
    exit 1
  fi
  mkdir -p "$work/x"
  tar -xJf "$work/sparkle.tar.xz" -C "$work/x"
  rm -rf "$dir"
  mkdir -p "$(dirname "$dir")"
  mv "$work/x" "$dir"
fi
echo "$dir"
