# Packaging and signing the Mac app

`package.sh` builds an unsigned `target/bundle/Bento.app`. `sign.sh` signs it with Developer ID and the hardened runtime, notarizes and staples it, and only then writes `Bento-<version>-<arch>.dmg` and `Bento-<version>-<arch>.zip` beside it. Both run from any folder.

```sh
BENTO_RELEASE_TAG=v1.2.3 apps/desktop/scripts/package.sh
BENTO_NOTARY_PROFILE=bento-notary apps/desktop/scripts/sign.sh
```

The version comes from `BENTO_RELEASE_TAG`, the tag the release workflow builds. Without it, `git describe` names the checkout (for example `0.2.8-6-gdfc33df5-dirty`), which is fine for a local build and wrong for a release.

## Apple Silicon builds on Intel

Releases build both Mac apps, and both Mac CLIs, on GitHub's Intel runners, because it often has no Apple Silicon runner free. `BENTO_MAC_ARCH=arm64` makes `package.sh` build for Apple Silicon; it needs that Rust target installed and `BENTO_NODE_BINARY` pointing at an Apple Silicon Node.

An Intel Mac signs and notarizes that app but cannot start it, so a release starts only the Intel app's server (`check-server.sh`). Dispatching `mac-native.yml` by hand also starts the Apple Silicon one, on an Apple Silicon runner. Do that for a change to signing, entitlements, Node, or Postgres.

## Modes

`sign.sh` signs, notarizes, staples, checks the result with `spctl`, and packages. It refuses to start without notarization credentials.

`sign.sh --sign-only` signs with Developer ID and verifies the signature. Nothing is uploaded and no dmg or zip is written. Use it to test the signed app before notarizing.

`sign.sh --dry-run` signs ad hoc, skips notarization, and writes the dmg and zip. The result runs on this Mac only.

## Signing identity

The script uses the one "Developer ID Application" identity in the keychain. When there is more than one, set `BENTO_SIGN_IDENTITY` to its name or SHA-1 hash; the script lists them. List them yourself with `security find-identity -v -p codesigning`.

## Notarization credentials

Any one of these, checked in this order:

| Variables | What |
|---|---|
| `BENTO_NOTARY_PROFILE` | A profile saved with `xcrun notarytool store-credentials`. The simplest on a developer's Mac. |
| `APPLE_NOTARY_KEY`, `APPLE_NOTARY_KEY_ID`, `APPLE_NOTARY_ISSUER_ID` | An App Store Connect API key: the `.p8` file's contents, its key id, and the issuer id. |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | An Apple ID with an app specific password. The names `.github/workflows/mac-native.yml` uses. |

To save a profile once (it asks for the app specific password and keeps it in the login keychain):

```sh
xcrun notarytool store-credentials bento-notary --apple-id <apple id> --team-id <team id>
```

A rejected submission prints Apple's log, which names each file it refused.

## Sparkle

`package.sh` copies Sparkle (the version and SHA-256 pinned in `sparkle.sh`) into `Contents/Frameworks` without its XPC services, which only sandboxed apps use. `sign.sh` signs its `Autoupdate` and `Updater.app`, then the framework, each with the hardened runtime, before the app.

Only a stable version (`1.2.3`) packaged with a public key gets the update feed in its Info.plist; the app turns updates off for any other build. The public key is in `sparkle-public-key` (or `BENTO_SPARKLE_PUBLIC_KEY`). The private key that matches it is the `SPARKLE_ED_PRIVATE_KEY` repository secret, which `.github/workflows/mac-native.yml` uses to sign each release's zip. To set them up once, on a Mac, from the Sparkle folder `sparkle.sh` prints:

```sh
./bin/generate_keys                         # makes a key pair in the login keychain and prints the public key
./bin/generate_keys -x sparkle-private-key  # writes the private key to a file
```

Put the printed public key in `apps/desktop/scripts/sparkle-public-key`, add the file's one line as the `SPARKLE_ED_PRIVATE_KEY` secret, then delete the file. Keep the keychain copy: losing the private key means a new key pair, and installed apps accept a new key only through an update signed with the same Developer ID certificate.

The feed is `appcast-<arch>.xml` on the `native-updates` release, which `release.yml` replaces only after a stable release whose native build succeeded. Its download must be that release's own `Bento-<version>-<arch>.zip`; the app refuses any other address.

The repository moved from `danielpang/bento` to `collective-sw/bento` after v0.3.22. The app accepts a download at either address, but v0.3.22 and older accept only the old one, so `native-appcast.mjs` still writes it and GitHub redirects it. Switch it (`FORMER_RELEASES`) once a release that accepts both has been out long enough for installs to update, and never create a repository at the old address, because that ends the redirect.

The app was called Bento Native through v0.3.20. Those installs accept an update only at a `Bento-Native-<version>-<arch>` address, so they have to be replaced by hand once. `~/.bento-native` and the `bento-native` deb package keep their names, so existing data carries over.

## Usage analytics

A build sends anonymous usage analytics to PostHog only when `BENTO_POSTHOG_KEY` (a public `phc_`
project token) is set as it compiles; `BENTO_POSTHOG_HOST` changes the host from
`https://us.i.posthog.com`. The release workflow reads them from the repository variables
`BENTO_MAC_POSTHOG_KEY` and `BENTO_MAC_POSTHOG_HOST`, so a local build sends nothing. What is
sent, and the opt out in Settings, Account, are in `crates/bento-app/src/telemetry.rs`.

## Error tracking

A build reports panics and a local server that could not run to Sentry only when
`BENTO_SENTRY_DSN` is set as it compiles; the release workflow reads it from the repository
variable `BENTO_DESKTOP_SENTRY_DSN`. Reports go out only while usage analytics is on, so the same
switch in Settings, Account turns both off. What is sent is in `crates/bento-app/src/errors.rs`.

## Entitlements

Only the bundled `node` has any: `entitlements/node.plist` grants `com.apple.security.cs.allow-jit`, without which V8 crashes at its first compiled function under the hardened runtime. The Rust binary and Postgres need none. Postgres loads its own libraries and extension modules under library validation, which passes because the script signs every one of them with the same team.

## Linux

`package-linux.sh` builds `target/bundle/Bento-<version>-<arch>.AppImage` and `Bento-<version>-<arch>.deb` on the Linux machine it runs on (x64 or arm64). Both hold the same folder: `bento-native` and `resources/sidecar` (the local server, its Postgres, and `bin/node`). The deb installs it in `/opt/bento-native` with `/usr/bin/bento-native` beside it.

```sh
BENTO_RELEASE_TAG=v1.2.3 apps/desktop/scripts/package-linux.sh --sidecar
```

It needs ImageMagick for the icons and downloads appimagetool and the AppImage runtime through `appimagetool.sh`, which checks both against pinned SHA-256s. The runtime is published only as "continuous", so when AppImage replaces it the check fails until the pin is moved.

Nothing is signed by a platform: Linux has no notarization. Updates are signed instead. A stable version built with the public key in `sparkle-public-key` checks `appcast-linux-<arch>.xml` on the `native-updates` release every six hours. As an AppImage it downloads the release's AppImage, checks its Ed25519 signature against that key, and renames it over itself; Restart starts the new one. The deb cannot write to `/opt`, so it offers the release page instead. `.github/workflows/linux-native.yml` signs each AppImage with `SPARKLE_ED_PRIVATE_KEY`, the same key the Mac updates use, through `scripts/native-appcast.mjs sign`.

The app loads X11 or Wayland, Vulkan (or OpenGL) and xkbcommon at run time, so the binary links only glibc; the deb lists them as dependencies. Linux has no menu bar, so the menu's shortcuts are handled by the window, and a tray icon (where the desktop has a tray) opens the window and quits. Launching Bento again also brings a closed window back.
