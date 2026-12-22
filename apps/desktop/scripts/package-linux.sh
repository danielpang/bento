#!/bin/sh
# Builds Bento Native for Linux in apps/desktop/target/bundle: Bento-Native-<version>-<arch>.AppImage
# and Bento-Native-<version>-<arch>.deb, from the release binary, the bundled local server
# (sidecar dist with Postgres) and a node binary to run it with. Both install the same folder:
#
#   bento-native             the app
#   resources/sidecar/       the local server, its Postgres, and bin/node
#
# The deb puts it in /opt/bento-native with /usr/bin/bento-native beside it.
#
#   scripts/package-linux.sh              uses sidecar/dist as it is (bundles it first when missing)
#   scripts/package-linux.sh --sidecar    rebuilds sidecar/dist first
#
# BENTO_NODE_BINARY picks the node to bundle (default: the `node` on PATH, 22 or later, an
# official build). BENTO_RELEASE_TAG (v1.2.3) sets the version. A stable version built with
# the public key in scripts/sparkle-public-key (or BENTO_SPARKLE_PUBLIC_KEY) updates itself as
# an AppImage (crates/bento-app/src/linux_updates.rs); any other build does not.
set -eu

here=$(cd "$(dirname "$0")/.." && pwd)
repo=$(cd "$here/../.." && pwd)
out="$here/target/bundle"
dist="$here/sidecar/dist"

[ "$(uname -s)" = Linux ] || { echo "Package the Linux app on Linux." >&2; exit 1; }
case "$(uname -m)" in
  x86_64) arch=x64 deb_arch=amd64 ;;
  aarch64 | arm64) arch=arm64 deb_arch=arm64 ;;
  *) echo "Bento Native is not built for $(uname -m)." >&2; exit 1 ;;
esac

if [ "${1:-}" = "--sidecar" ] || [ ! -f "$dist/bin/sidecar.mjs" ]; then
  (cd "$repo" && pnpm --filter "@bento/mac-sidecar^..." build && pnpm --filter @bento/mac-sidecar bundle)
fi

node_bin=${BENTO_NODE_BINARY:-$(command -v node || true)}
[ -n "$node_bin" ] || { echo "No node found. Set BENTO_NODE_BINARY." >&2; exit 1; }
node_bin=$(readlink -f "$node_bin")
major=$("$node_bin" -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 22 ] || { echo "node $major is too old; the sidecar needs 22 or later." >&2; exit 1; }
if ldd "$node_bin" | grep -v -e 'linux-vdso' -e 'ld-linux' -e '/lib[^ ]*/lib\(c\|m\|dl\|pthread\|rt\|stdc++\|gcc_s\)\.so' | grep -q '=>'; then
  echo "$node_bin links libraries a fresh Linux install may not have. Use an official node build." >&2
  ldd "$node_bin" >&2
  exit 1
fi

tag=${BENTO_RELEASE_TAG:-$(git -C "$repo" describe --tags --match 'v[0-9]*.[0-9]*.[0-9]*' --dirty 2>/dev/null || true)}
[ -n "$tag" ] || tag="v$("$node_bin" -p "require('$repo/package.json').version")-dev"
version=$("$node_bin" "$repo/scripts/release-version.mjs" "$tag")
public_key=${BENTO_SPARKLE_PUBLIC_KEY:-$(tr -d ' \n' < "$here/scripts/sparkle-public-key" 2>/dev/null || true)}
if ! printf '%s' "$version" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' || [ -z "$public_key" ]; then
  echo "Packaging $version without updates: only a stable version with a public key updates itself." >&2
  public_key=
fi

# From the app's folder: rustup reads rust-toolchain.toml from the working directory only.
(cd "$here" && BENTO_APP_VERSION=$version BENTO_UPDATE_PUBLIC_KEY=$public_key cargo build --release -p bento-app)

work="$out/linux"
rm -rf "$work"
app="$work/AppDir/opt/bento-native"
mkdir -p "$app/resources"
cp "$here/target/release/bento-desktop" "$app/bento-native"
# Debug info only: the symbol table names the functions in an error report's backtrace.
strip --strip-debug "$app/bento-native" 2>/dev/null || true
# cp -a keeps the symlinks the Postgres libraries come with.
cp -a "$dist" "$app/resources/sidecar"
cp "$node_bin" "$app/resources/sidecar/bin/node"
chmod 755 "$app/resources/sidecar/bin/node"

icon="$repo/apps/desktop/assets/icon.png"
magick=$(command -v magick || command -v convert || true)
[ -n "$magick" ] || { echo "Install ImageMagick to size the icons." >&2; exit 1; }
share="$work/AppDir/usr/share"
for size in 64 128 256 512; do
  mkdir -p "$share/icons/hicolor/${size}x$size/apps"
  "$magick" "$icon" -resize "${size}x$size" "PNG32:$share/icons/hicolor/${size}x$size/apps/bento-native.png"
done
mkdir -p "$share/applications"
cat > "$share/applications/bento-native.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Bento Native
GenericName=Agent manager
Comment=Run coding agents on your projects
Exec=bento-native %U
Icon=bento-native
Terminal=false
Categories=Development;
StartupWMClass=bento-native
StartupNotify=true
DESKTOP

# The AppImage: AppRun starts the app from wherever the image is mounted.
appdir="$work/AppDir"
cp "$share/applications/bento-native.desktop" "$appdir/bento-native.desktop"
cp "$share/icons/hicolor/512x512/apps/bento-native.png" "$appdir/bento-native.png"
ln -s bento-native.png "$appdir/.DirIcon"
cat > "$appdir/AppRun" <<'APPRUN'
#!/bin/sh
here=$(dirname "$(readlink -f "$0")")
exec "$here/opt/bento-native/bento-native" "$@"
APPRUN
chmod 755 "$appdir/AppRun"
tools=$("$here/scripts/appimagetool.sh")
appimage="$out/Bento-Native-$version-$arch.AppImage"
rm -f "$appimage"
# Extracting instead of mounting, so the build needs no FUSE.
ARCH=$(uname -m) APPIMAGE_EXTRACT_AND_RUN=1 "$tools/appimagetool" --no-appstream --runtime-file "$tools/runtime" "$appdir" "$appimage" >&2

# The deb: the same folder in /opt, a command on PATH, and the launcher and icons.
root="$work/deb"
mkdir -p "$root/opt" "$root/usr/bin" "$root/DEBIAN"
cp -a "$app" "$root/opt/bento-native"
cp -a "$share" "$root/usr/share"
ln -s /opt/bento-native/bento-native "$root/usr/bin/bento-native"
size=$(du -sk "$root" | cut -f 1)
cat > "$root/DEBIAN/control" <<CONTROL
Package: bento-native
Version: $version
Architecture: $deb_arch
Maintainer: ${BENTO_DEB_MAINTAINER:-Bento <dan@usebento.ai>}
Installed-Size: $size
Depends: libc6 (>= 2.35), libgcc-s1, libstdc++6, libxkbcommon0, libxkbcommon-x11-0, libwayland-client0, libx11-6, libx11-xcb1, libxcursor1, libxi6, libxrandr2, libvulkan1 | libegl1, libdbus-1-3, xdg-utils
Recommends: git, mesa-vulkan-drivers
Section: devel
Priority: optional
Homepage: https://usebento.ai
Description: Run and manage coding agents on your projects
 Bento Native runs coding agents against cards on a project board, with a
 local server and database bundled. Updates are published on usebento.ai.
CONTROL
deb="$out/Bento-Native-$version-$arch.deb"
rm -f "$deb"
dpkg-deb --root-owner-group -Zxz --build "$root" "$deb" >&2

echo "$appimage"
echo "$deb"
