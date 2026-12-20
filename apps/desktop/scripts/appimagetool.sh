#!/bin/sh
# Prints the path of an AppImage runtime and appimagetool for this machine's architecture,
# downloading them to target/appimagetool first. Each must match its SHA-256 below, so a
# changed or tampered download stops the build instead of shipping. The runtime is the code
# every AppImage starts with; type2-runtime publishes it only as "continuous", so a new
# build there fails this check until the pin is moved (download it, read it, change the line).
set -eu

tool_version=1.9.1
case "$(uname -m)" in
  x86_64)
    arch=x86_64
    tool_sha256=ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0
    runtime_sha256=617aa77314d57c8b8e4fae9c3f0b35af7b30d5529cb69e98f64f92510ed98a46
    ;;
  aarch64 | arm64)
    arch=aarch64
    tool_sha256=f0837e7448a0c1e4e650a93bb3e85802546e60654ef287576f46c71c126a9158
    runtime_sha256=9a72a744d221576c9347ec074243acc5c3c7568896b12714e0e82e9f0bf47900
    ;;
  *) echo "No AppImage tools for $(uname -m)." >&2; exit 1 ;;
esac

here=$(cd "$(dirname "$0")/.." && pwd)
dir="$here/target/appimagetool/$tool_version-$arch"

fetch() { # url sha256 file
  [ -x "$3" ] && [ "$(sha256sum "$3" | cut -d ' ' -f 1)" = "$2" ] && return 0
  curl -fsSL --retry 3 -o "$3.part" "$1"
  actual=$(sha256sum "$3.part" | cut -d ' ' -f 1)
  if [ "$actual" != "$2" ]; then
    rm -f "$3.part"
    echo "$1 has SHA-256 $actual, expected $2." >&2
    exit 1
  fi
  chmod 755 "$3.part"
  mv "$3.part" "$3"
}

mkdir -p "$dir"
fetch "https://github.com/AppImage/appimagetool/releases/download/$tool_version/appimagetool-$arch.AppImage" "$tool_sha256" "$dir/appimagetool"
fetch "https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-$arch" "$runtime_sha256" "$dir/runtime"
echo "$dir"
