#!/bin/sh
# Builds an unsigned "Bento.app" in apps/desktop/target/bundle: the release binary, the
# bundled local server (sidecar dist with Postgres), and a node binary to run it with.
#
#   scripts/package.sh              uses sidecar/dist as it is (bundles it first when missing)
#   scripts/package.sh --sidecar    rebuilds sidecar/dist first
#
# BENTO_NODE_BINARY picks the node to bundle (default: the `node` on PATH, which must be 22 or
# later and an official build that links only system libraries). BENTO_RELEASE_TAG (v1.2.3) sets
# the version. Sign it with scripts/sign.sh.
#
# BENTO_MAC_ARCH (arm64 or x64) builds for the other kind of Mac: install that Rust target first,
# and point BENTO_NODE_BINARY at a node of that architecture. A `node` on PATH runs the build.
#
# Sparkle.framework (scripts/sparkle.sh) goes in Contents/Frameworks. A stable version (1.2.3)
# with a public key in scripts/sparkle-public-key (or BENTO_SPARKLE_PUBLIC_KEY) also gets the
# update feed for its architecture; any other build does not check for updates.
set -eu

here=$(cd "$(dirname "$0")/.." && pwd)
repo=$(cd "$here/../.." && pwd)
out="$here/target/bundle/Bento.app"
dist="$here/sidecar/dist"

case "$(uname -m)" in arm64) host=arm64 ;; *) host=x64 ;; esac
arch=${BENTO_MAC_ARCH:-$host}
case "$arch" in
  arm64) cpu=arm64 triple=aarch64-apple-darwin ;;
  x64) cpu=x86_64 triple=x86_64-apple-darwin ;;
  *) echo "BENTO_MAC_ARCH is arm64 or x64, not $arch." >&2; exit 1 ;;
esac
export BENTO_SIDECAR_ARCH="$arch"

if [ "${1:-}" = "--sidecar" ] || [ ! -f "$dist/bin/sidecar.mjs" ]; then
  (cd "$repo" && pnpm --filter "@bento/mac-sidecar^..." build && pnpm --filter @bento/mac-sidecar bundle)
fi

node_bin=${BENTO_NODE_BINARY:-$(command -v node || true)}
[ -n "$node_bin" ] || { echo "No node found. Set BENTO_NODE_BINARY." >&2; exit 1; }
node_bin=$(cd "$(dirname "$node_bin")" && pwd -P)/$(basename "$node_bin")
[ -L "$node_bin" ] && node_bin=$(readlink -f "$node_bin")
[ "$(lipo -archs "$node_bin")" = "$cpu" ] || { echo "$node_bin is not a $cpu build. Set BENTO_NODE_BINARY to one." >&2; exit 1; }
run_node=$node_bin
[ "$arch" = "$host" ] || run_node=node
major=$("$run_node" -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 22 ] || { echo "node $major is too old; the sidecar needs 22 or later." >&2; exit 1; }
if otool -L "$node_bin" | tail -n +2 | grep -v -e '^\s*/usr/lib/' -e '^\s*/System/' >/dev/null; then
  echo "$node_bin links libraries outside the system (a Homebrew build?). Use an official node build." >&2
  exit 1
fi

# From the app's folder: rustup reads rust-toolchain.toml from the working directory only.
if [ "$arch" = "$host" ]; then
  (cd "$here" && cargo build --release -p bento-app)
  built="$here/target/release"
else
  (cd "$here" && cargo build --release -p bento-app --target "$triple")
  built="$here/target/$triple/release"
fi
# BENTO_RELEASE_TAG, else the checkout's tag.
tag=${BENTO_RELEASE_TAG:-$(git -C "$repo" describe --tags --match 'v[0-9]*.[0-9]*.[0-9]*' --dirty 2>/dev/null || true)}
[ -n "$tag" ] || tag="v$("$run_node" -p "require('$repo/package.json').version")-dev"
version=$("$run_node" "$repo/scripts/release-version.mjs" "$tag")

rm -rf "$out"
mkdir -p "$out/Contents/MacOS" "$out/Contents/Resources" "$out/Contents/Frameworks"
cp "$built/bento-desktop" "$out/Contents/MacOS/bento-desktop"
# ditto keeps the framework's symlinks. The XPC services are for sandboxed apps, which Bento is
# not (Sparkle's sandboxing guide, "Removing XPC Services"); sign.sh signs what is left.
sparkle=$("$here/scripts/sparkle.sh")
ditto "$sparkle/Sparkle.framework" "$out/Contents/Frameworks/Sparkle.framework"
rm -rf "$out/Contents/Frameworks/Sparkle.framework/Versions/B/XPCServices" "$out/Contents/Frameworks/Sparkle.framework/XPCServices"
# ditto keeps the symlinks the Postgres libraries were thinned to.
ditto "$dist" "$out/Contents/Resources/sidecar"
cp "$node_bin" "$out/Contents/Resources/sidecar/bin/node"
chmod 755 "$out/Contents/Resources/sidecar/bin/node"

icon="$here/assets/icon.png"
set_dir=$(mktemp -d)/Bento.iconset
mkdir -p "$set_dir"
for size in 16 32 128 256 512; do
  sips -z $size $size "$icon" --out "$set_dir/icon_${size}x${size}.png" >/dev/null
  sips -z $((size * 2)) $((size * 2)) "$icon" --out "$set_dir/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$set_dir" -o "$out/Contents/Resources/Bento.icns"
rm -rf "$(dirname "$set_dir")"

# sidecar/dist can be left over from a build for the other architecture.
for binary in "$out/Contents/MacOS/bento-desktop" "$out/Contents/Resources/sidecar/postgres/bin/postgres"; do
  [ "$(lipo -archs "$binary")" = "$cpu" ] || { echo "$binary is not a $cpu build." >&2; exit 1; }
done
public_key=${BENTO_SPARKLE_PUBLIC_KEY:-$(tr -d ' \n' < "$here/scripts/sparkle-public-key" 2>/dev/null || true)}
# Sparkle reads these (its customization guide); crates/bento-app/src/updates.rs checks the
# feed is this one and turns updates off for any build without it. Checks every six hours,
# downloads in the background, and verifies the EdDSA signature before extracting.
updates=
if printf '%s' "$version" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' && [ -n "$public_key" ]; then
  updates="
  <key>SUFeedURL</key><string>https://github.com/collective-sw/bento/releases/download/native-updates/appcast-$arch.xml</string>
  <key>SUPublicEDKey</key><string>$public_key</string>
  <key>SUEnableAutomaticChecks</key><true/>
  <key>SUScheduledCheckInterval</key><integer>21600</integer>
  <key>SUAutomaticallyUpdate</key><true/>
  <key>SUAllowsAutomaticUpdates</key><true/>
  <key>SUVerifyUpdateBeforeExtraction</key><true/>"
else
  echo "Packaging $version without an update feed: only a stable version with a Sparkle public key checks for updates." >&2
fi

cat > "$out/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>ai.usebento.mac</string>
  <key>CFBundleName</key><string>Bento</string>
  <key>CFBundleDisplayName</key><string>Bento</string>
  <key>CFBundleExecutable</key><string>bento-desktop</string>
  <key>CFBundleIconFile</key><string>Bento</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoadsInWebContent</key><true/>
    <key>NSAllowsLocalNetworking</key><true/>
  </dict>$updates
</dict>
</plist>
PLIST

echo "$out"
