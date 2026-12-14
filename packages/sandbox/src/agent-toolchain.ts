/**
 * What a sandbox needs before an agent can run: git and the agent CLIs, and
 * no language runtime for the project (that comes from the repository's setup
 * command). pi and dsh are npm only, so they get a private Node under
 * /opt/bento that is never on the agent's PATH.
 */

import type { AgentCli } from "@bento/core";

export const AGENT_BINARIES = ["agy", "claude", "codex", "cursor-agent", "dsh", "fx", "muse", "opencode", "pi", "pool"] as const;

export type AgentBinary = (typeof AGENT_BINARIES)[number];

/**
 * Which binary a profile's CLI spawns. `fake` is the in-process test agent
 * and has none.
 */
export const AGENT_CLI_BINARIES: Record<AgentCli, AgentBinary | null> = {
  "claude-code": "claude",
  codex: "codex",
  cursor: "cursor-agent",
  opencode: "opencode",
  pi: "pi",
  pool: "pool",
  dsh: "dsh",
  antigravity: "agy",
  muse: "muse",
  fx: "fx",
  fake: null,
};

/** In AGENT_BINARIES order, so the same pipeline always renders the same script. */
export function toolchainBinaries(clis: Iterable<AgentCli>): AgentBinary[] {
  const wanted = new Set<AgentBinary>();
  for (const cli of clis) {
    const binary = AGENT_CLI_BINARIES[cli];
    if (binary) wanted.add(binary);
  }
  return AGENT_BINARIES.filter((binary) => wanted.has(binary));
}

/**
 * Names the stamp directory. Bump when the script changes what it installs. A
 * bump makes every warm sprite reinstall, which is when installers get
 * throttled, so wait for .github/workflows/sandbox-e2e.yml before merging
 * one. Adding a CLI or moving a version floor needs no bump.
 */
export const TOOLCHAIN_VERSION = 3;

/** One empty stamp file per CLI, in a directory named for the toolchain version. */
export const TOOLCHAIN_STAMPS = `/opt/bento/toolchain/v${TOOLCHAIN_VERSION}`;

/**
 * The old whole-set marker, read as a stamp for any CLI. Never written or
 * removed, so a rollback stays cheap.
 */
export const TOOLCHAIN_LEGACY_MARKER = `/opt/bento/toolchain-v${TOOLCHAIN_VERSION}`;
const FX_CUSTOM_MARKER = "/opt/bento/fx-custom-connections";

/** Prefix of the stdout line naming CLIs still missing from the PATH. */
export const TOOLCHAIN_MISSING_PREFIX = "bento-toolchain-missing:";

/** What the check script prints when there is nothing to install. */
const TOOLCHAIN_READY = "bento-toolchain-ready";
/** And when there is: the CLIs the full script would install, after the colon. */
const TOOLCHAIN_NEEDED_PREFIX = "bento-toolchain-needed:";
const TOOLCHAIN_GIT_PRESENT = "bento-git-present";
/** Where the check script ends. A comment line in the full one. */
const INSTALLERS_START = "# bento-toolchain-installers";

/** Node used only to run npm-distributed agents. Off the agent's PATH on purpose. */
const NODE_VERSION = "22.22.2";
/** Native DeepSeek on opencode needs this floor; warm sprites below it reinstall. */
const OPENCODE_MIN_VERSION = "1.14.24";
/** Native DeepSeek on pi needs this floor; warm sprites below it reinstall. */
const PI_MIN_VERSION = "0.70.1";
/** A pin bump reinstalls through the version check, not TOOLCHAIN_VERSION. */
const DSH_VERSION = "0.1.1-rc.2";
/**
 * 1.0.18 removed registerConfig, which a headless dsh run calls. Installed
 * beside dsh so npm dedupes to it. The install also patches dsh's HMR service
 * lookup to wait for the plugin's startup, and the pin file records both.
 */
const DSH_HMR_VERSION = "1.0.17";
const DSH_HMR_PIN_VALUE = `${DSH_HMR_VERSION}+wait`;
const DSH_HMR_PIN = "/opt/bento/dsh-hmr-pin";

/**
 * The provisioning script for the given CLIs (all by default). POSIX sh,
 * idempotent, and one failed installer does not stop the rest. A CLI is
 * stamped only once it resolves, so a later provision retries it. `checkOnly`
 * renders only the part before the installers.
 */
export function agentToolchainScript(
  binaries: readonly string[] = AGENT_BINARIES,
  options: { checkOnly?: boolean } = {},
): string {
  const check = options.checkOnly === true;
  const script = `set -eu
STAMPS=${TOOLCHAIN_STAMPS}
LEGACY_MARKER=${TOOLCHAIN_LEGACY_MARKER}
FX_CUSTOM_MARKER=${FX_CUSTOM_MARKER}
ALL='${binaries.join(" ")}'
# Installers write under it, and \${HOME} unset would end the script here
# rather than at the missing tool, under set -u.
HOME=\${HOME:-/root}
export HOME
mkdir -p /opt/bento /usr/local/bin "$STAMPS"

# Installers drop binaries wherever they like; this puts them somewhere
# every PATH already includes, because an agent is spawned directly
# rather than through a login shell.
publish() {
  command -v "$1" >/dev/null 2>&1 && return 0
  for dir in "$HOME/.local/bin" /root/.local/bin "$HOME/.opencode/bin" /root/.opencode/bin \\
             "$HOME/.cursor/bin" /root/.cursor/bin "$HOME/.antigravity/bin" /root/.antigravity/bin \\
             /opt/bento/bin; do
    if [ -x "$dir/$1" ]; then ln -sf "$dir/$1" /usr/local/bin/"$1"; return 0; fi
  done
  return 1
}

# 0 if $1 is a lower major.minor.patch than $2. Digits are taken from the
# first dotted triple so "opencode 1.14.24" still compares.
version_below() {
  current=$(printf '%s' "$1" | tr -cd '0-9.') || true
  floor=$(printf '%s' "$2" | tr -cd '0-9.') || true
  c1=\${current%%.*}
  rest=\${current#"$c1"}
  rest=\${rest#.}
  c2=\${rest%%.*}
  rest=\${rest#"$c2"}
  rest=\${rest#.}
  c3=\${rest%%.*}
  f1=\${floor%%.*}
  rest=\${floor#"$f1"}
  rest=\${rest#.}
  f2=\${rest%%.*}
  rest=\${rest#"$f2"}
  rest=\${rest#.}
  f3=\${rest%%.*}
  c1=\${c1%%[!0-9]*}
  c2=\${c2%%[!0-9]*}
  c3=\${c3%%[!0-9]*}
  f1=\${f1%%[!0-9]*}
  f2=\${f2%%[!0-9]*}
  f3=\${f3%%[!0-9]*}
  [ -n "$c1" ] || c1=0
  [ -n "$c2" ] || c2=0
  [ -n "$c3" ] || c3=0
  [ -n "$f1" ] || f1=0
  [ -n "$f2" ] || f2=0
  [ -n "$f3" ] || f3=0
  if [ "$c1" -lt "$f1" ]; then return 0; fi
  if [ "$c1" -gt "$f1" ]; then return 1; fi
  if [ "$c2" -lt "$f2" ]; then return 0; fi
  if [ "$c2" -gt "$f2" ]; then return 1; fi
  if [ "$c3" -lt "$f3" ]; then return 0; fi
  return 1
}

# Present but too old for what Bento now builds. dsh is a string contains
# against the pin, not semver, because the pin is 0.1.1-rc.2.
# The inner dsh binary is asked directly so a version check does not copy
# a per-run home.
cli_stale() {
  tool=$1
  case "$tool" in
    opencode)
      ver=$(opencode --version 2>/dev/null | head -n 1) || true
      [ -n "$ver" ] || return 0
      version_below "$ver" "${OPENCODE_MIN_VERSION}"
      ;;
    pi)
      ver=$(pi --version 2>/dev/null | head -n 1) || true
      [ -n "$ver" ] || return 0
      version_below "$ver" "${PI_MIN_VERSION}"
      ;;
    dsh)
      ver=$(/opt/bento/dsh/bin/dsh --version 2>/dev/null || true)
      [ -n "$ver" ] || ver=$(/opt/bento/dsh/bin/dsh -V 2>/dev/null || true)
      case "$ver" in
        *${DSH_VERSION}*) ;;
        *) return 0 ;;
      esac
      # The binary's version does not name the HMR plugin beside it.
      # A machine installed before the pin has the right dsh and a
      # headless run that dies, so the pin file is what sends it back
      # through npm. Missing or different counts as stale.
      [ "$(cat ${DSH_HMR_PIN} 2>/dev/null || true)" = "${DSH_HMR_PIN_VALUE}" ] && return 1
      return 0
      ;;
    fx)
      [ ! -f "$FX_CUSTOM_MARKER" ]
      ;;
    *) return 1 ;;
  esac
}

# What this card can actually spawn decides the work. For a card whose
# agents are all here this is a couple of builtin lookups each and no
# network, which is what makes every stage after the first free. A CLI
# needs installing when nothing says this version installed it (a fresh
# machine, or a version bump, which means the commands Bento builds now
# want newer CLIs than the ones already here), when its binary has gone
# missing, or when it is below a floor this script now requires.
#
# Two things can say it. Its own stamp, or the single marker that warm
# machines from before stamps carry, which means the whole set was
# attempted at this version and is exactly as good a word for one CLI.
#
# That marker is read rather than converted and deleted, and it is left
# where it is. Deleting it would be tidier, and it would also mean that
# rolling back to the version before stamps, or one older machine in a
# rolling deploy, found no marker and reinstalled all ten CLIs on every
# warm sprite at once: the fleet-wide installer fan-out this whole change
# exists to avoid. It costs one stat per CLI and stops being read the
# moment TOOLCHAIN_VERSION moves, since both paths are versioned.
needed=""
for tool in $ALL; do
  if publish "$tool" && { [ -f "$STAMPS/$tool" ] || [ -f "$LEGACY_MARKER" ]; }; then
    if cli_stale "$tool"; then needed="$needed $tool"; fi
  else
    needed="$needed $tool"
  fi
done

wanted() {
  case " $needed " in *" $1 "*) return 0 ;; esac
  return 1
}

# Base packages. git is the only one of these the project's own code
# sees; the rest are what the CLI installers unpack themselves with, and
# an installer that downloads its archive and cannot open it leaves
# nothing behind but an exit code. bash, because three of the five
# installers are bash scripts rather than sh ones.
packages=""
command -v git >/dev/null 2>&1 || packages="$packages git"
command -v curl >/dev/null 2>&1 || packages="$packages curl"
command -v tar >/dev/null 2>&1 || packages="$packages tar"
command -v unzip >/dev/null 2>&1 || packages="$packages unzip"
command -v xz >/dev/null 2>&1 || packages="$packages xz-utils"
command -v bash >/dev/null 2>&1 || packages="$packages bash"
${
  check
    ? `# Asked only whether there is work. Anything to install is named and
# left for the full script, so the caller can say the wait is coming
# and start the checkout beside it when git is already here.
if [ -n "$needed" ] || [ -n "$packages" ]; then
  echo "${TOOLCHAIN_NEEDED_PREFIX}$needed"
  # Only when no base package is missing. The full script would then
  # run apt-get, certificates included, and a clone started beside
  # that can fail for a reason that is nobody's but this machine's.
  if [ -z "$packages" ]; then echo "${TOOLCHAIN_GIT_PRESENT}"; fi
  exit 0
fi
`
    : ""
}if [ -n "$packages" ] && command -v apt-get >/dev/null 2>&1; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \\
    ca-certificates $packages >/dev/null
fi

# Before the early exit, because these belong to the sandbox rather than
# to any one agent: the repository clone that provisioning does next
# needs git whether or not a single CLI was missing, and a card whose
# agents are all installed still commits as somebody.
git config --system user.email "no-reply@usebento.ai" || true
git config --system user.name "Bento Agent" || true
# --replace-all rather than --add: this runs on every provision now, and
# --add would append another identical line to /etc/gitconfig each time.
git config --system --replace-all safe.directory '*' || true

# Every asked-for CLI is stamped and on the PATH, which is every stage
# of a card after its first.
if [ -z "$needed" ]; then${check ? ` echo "${TOOLCHAIN_READY}";` : ""} exit 0; fi
${INSTALLERS_START}
# Downloaded first and then run, rather than piped into a shell: a
# pipeline reports the shell's exit status, so a fetch that answers 403
# or times out hands an empty script to a shell that exits 0, and the
# failure reads as a success all the way to the missing binary.
#
# Retried, because these are network installs and a lost packet is not
# a reason to leave a sandbox without a CLI. Three quick attempts is
# all this is: it covers a blip, and nothing longer. The failure that
# actually happens, opencode's GitHub API rate limit, lasts an hour and
# is handled by not depending on that API at all. See below.
#
# Output goes to a log, printed only when every attempt failed:
# provisioning sends this script's stderr to error tracking, so it
# should hold the reason and not the chatter of installers that worked.
install_from() {
  name=$1
  url=$2
  runner=$3
  script=/tmp/bento-install-$name
  log=/tmp/bento-install-$name.log
  attempt=1
  while [ "$attempt" -le 3 ]; do
    if { curl -fsSL "$url" -o "$script" && "$runner" "$script"; } >"$log" 2>&1; then
      rm -f "$script" "$log"
      return 0
    fi
    attempt=$((attempt + 1))
    if [ "$attempt" -le 3 ]; then sleep 5; fi
  done
  rm -f "$script"
  echo "bento: $name install failed" >&2
  tail -n 20 "$log" 2>/dev/null | sed "s|^|bento: $name: |" >&2 || true
  rm -f "$log"
  return 1
}

# opencode comes from its release rather than through its installer.
#
# That installer asks api.github.com which release is latest, purely to
# print a version, and then exits without installing when the call
# fails. It fails for an hour at a time, because an hour is the window
# an address gets sixty unauthenticated requests in, and a pool of
# sprites shares one address. Nothing about installing needs that call:
# /releases/latest/download serves the newest build without a version
# number and without the API, and the installer builds exactly that URL
# before it asks. Nor is the rest of what it does wanted here, since it
# ends by writing PATH lines into shell rc files, and publish() puts the
# binary somewhere every PATH already covers.
#
# What is worth keeping is the target detection, so it is kept: a
# machine without avx2 needs the baseline build and musl needs the musl
# one, and the wrong choice installs a binary that will not start.
install_opencode_release() {
  case "$(uname -m)" in
    x86_64|amd64) target=linux-x64 ;;
    aarch64|arm64) target=linux-arm64 ;;
    *) return 1 ;;
  esac
  if [ "$target" = linux-x64 ] && ! grep -qwi avx2 /proc/cpuinfo 2>/dev/null; then
    target="$target-baseline"
  fi
  is_musl=no
  if [ -f /etc/alpine-release ]; then is_musl=yes; fi
  if command -v ldd >/dev/null 2>&1; then
    if ldd --version 2>&1 | grep -qi musl; then is_musl=yes; fi
  fi
  if [ "$is_musl" = yes ]; then target="$target-musl"; fi

  unpack=/tmp/bento-opencode
  attempt=1
  while [ "$attempt" -le 3 ]; do
    rm -rf "$unpack"
    mkdir -p "$unpack"
    if curl -fsSL "https://github.com/anomalyco/opencode/releases/latest/download/opencode-$target.tar.gz" \\
         -o "$unpack/opencode.tar.gz" &&
       tar -xzf "$unpack/opencode.tar.gz" -C "$unpack" &&
       [ -f "$unpack/opencode" ]; then
      mkdir -p "$HOME/.opencode/bin"
      mv "$unpack/opencode" "$HOME/.opencode/bin/opencode"
      chmod 755 "$HOME/.opencode/bin/opencode"
      rm -rf "$unpack"
      return 0
    fi
    attempt=$((attempt + 1))
    if [ "$attempt" -le 3 ]; then sleep 5; fi
  done
  rm -rf "$unpack"
  echo "bento: opencode release download failed" >&2
  return 1
}

# Codex comes from its release rather than through its installer, for
# the same reason as opencode: what the installer adds is state this
# sandbox does not want. Its script keeps a release directory, a
# selection link and a history file under ~/.codex, and on Oct 23 a
# reinstall over that state (the version bump, or a CLI put back after
# it went missing) began exiting within seconds on every sprite, while
# a first install on the same machine still worked. The package is the
# installer's own download, named without a version, so
# /releases/latest/download serves the newest build with no lookup, and
# its checksum list is checked here as the installer checks it.
#
# The package is unpacked whole into one directory and only bin/codex
# is linked: the bundled rg and bwrap are found next to the binary, so
# the tree has to stay together.
install_codex_release() {
  case "$(uname -m)" in
    x86_64|amd64) target=x86_64-unknown-linux-musl ;;
    aarch64|arm64) target=aarch64-unknown-linux-musl ;;
    *) return 1 ;;
  esac
  asset="codex-package-$target.tar.gz"
  base=https://github.com/openai/codex/releases/latest/download
  unpack=/tmp/bento-codex
  attempt=1
  while [ "$attempt" -le 3 ]; do
    rm -rf "$unpack"
    mkdir -p "$unpack/package"
    if curl -fsSL "$base/$asset" -o "$unpack/codex.tar.gz" &&
       curl -fsSL "$base/codex-package_SHA256SUMS" -o "$unpack/SHA256SUMS" &&
       expected=$(awk -v asset="$asset" '$2 == asset && length($1) == 64 { print tolower($1); exit }' "$unpack/SHA256SUMS") &&
       [ -n "$expected" ] &&
       [ "$(sha256sum "$unpack/codex.tar.gz" | awk '{ print $1 }')" = "$expected" ] &&
       tar -xzf "$unpack/codex.tar.gz" -C "$unpack/package" &&
       [ -f "$unpack/package/bin/codex" ]; then
      for helper in bin/codex bin/codex-code-mode-host codex-path/rg codex-resources/bwrap; do
        if [ -f "$unpack/package/$helper" ]; then chmod 755 "$unpack/package/$helper"; fi
      done
      rm -rf /opt/bento/codex
      mv "$unpack/package" /opt/bento/codex
      mkdir -p /opt/bento/bin
      ln -sf /opt/bento/codex/bin/codex /opt/bento/bin/codex
      rm -rf "$unpack"
      return 0
    fi
    attempt=$((attempt + 1))
    if [ "$attempt" -le 3 ]; then sleep 5; fi
  done
  rm -rf "$unpack"
  echo "bento: codex release download failed" >&2
  return 1
}

if wanted claude; then install_from claude https://claude.ai/install.sh bash || true; fi
if wanted codex; then
  install_codex_release || true
  # Kept for the day the release moves, as opencode's is: a renamed
  # asset 404s the download above and lands here.
  if ! publish codex; then
    install_from codex https://chatgpt.com/codex/install.sh sh || true
  fi
fi
if wanted opencode; then
  install_opencode_release || true
  # The one thing the installer knows better than this script is where
  # the release lives, so it is kept for the day that moves: a renamed
  # asset or another change of GitHub organization 404s the download
  # above and lands here, where the vendor's own script can still be
  # right. On every ordinary day it is never fetched.
  if ! publish opencode; then
    install_from opencode https://opencode.ai/install bash || true
  fi
fi
if wanted cursor-agent; then install_from cursor https://cursor.com/install bash || true; fi

# Antigravity signs in with a Google account, and a sandbox has no
# browser to sign in with. modelProvider "gemini" is what makes
# GEMINI_API_KEY the credential instead, and the CLI refuses to start
# with one set and not the other, which is why the file is written here
# rather than left to a run. Only when there is none: a local user who
# shares their own ~/.gemini has it mounted over this, and their
# settings, and their login, are the ones that should decide.
if wanted agy; then
  install_from agy https://antigravity.google/cli/install.sh bash || true
  if [ ! -f "$HOME/.gemini/antigravity-cli/settings.json" ]; then
    if mkdir -p "$HOME/.gemini/antigravity-cli" 2>/dev/null; then
      printf '%s\n' '{ "modelProvider": "gemini" }' \
        > "$HOME/.gemini/antigravity-cli/settings.json" 2>/dev/null || true
    fi
  fi
fi

# pool's installer refuses to run without a terminal unless the EULA is
# accepted up front, so accepting it is what makes the install headless
# at all. Note what that means: Bento accepts Poolside's terms inside
# every sandbox it provisions, on the operator's behalf. Scoped to the
# one command, which is also where the installer's child shell reads it.
if wanted pool; then
  POOL_INSTALL_ACCEPT_EULA=1 install_from pool https://downloads.poolside.ai/pool/install.sh sh || true
fi

# Muse Code's installer rewrites shell rc files unless told not to.
# The sandbox has no login shell that would read them, and rewriting
# them is a surprise on a machine that already has a PATH.
if wanted muse; then
  MUSE_NO_MODIFY_PATH=1 install_from muse https://dev.meta.ai/install.sh bash || true
fi

# fx's installer writes PATH lines into shell rc files when ~/.local/bin
# is not already on PATH. The sandbox has no login shell that would
# read them, and publish() already looks there. Putting the install
# dir on PATH first is what keeps the rc files alone.
if wanted fx; then
  mkdir -p "$HOME/.local/bin"
  (PATH="$HOME/.local/bin:$PATH" FX_INSTALL_DIR="$HOME/.local/bin" \\
    install_from fx https://fx.sh/setup.sh bash) || true
  if [ -x "$HOME/.local/bin/fx" ] &&
     FX_INSTALL_DIR="$HOME/.local/bin" "$HOME/.local/bin/fx" upgrade --channel dev --json >/dev/null; then
    touch "$FX_CUSTOM_MARKER"
  else
    echo "bento: fx custom connections build is unavailable" >&2
  fi
fi

# pi and dsh are npm only, so they share a private Node. A compatibility
# check upgrades warm machines below dsh's floor without replacing a newer
# supported runtime. The old runtime stays usable if the download fails.
node_supported() {
  [ -x /opt/bento/node/bin/node ] || return 1
  version=$(/opt/bento/node/bin/node --version 2>/dev/null) || return 1
  version=\${version#v}
  major=\${version%%.*}
  rest=\${version#*.}
  minor=\${rest%%.*}
  case "$major:$minor" in *[!0-9:]*|:|*:) return 1 ;; esac
  if [ "$major" -eq 22 ]; then [ "$minor" -ge 19 ]; else [ "$major" -ge 24 ]; fi
}

ensure_node() {
  node_supported && return 0
  case "$(uname -m)" in
    x86_64|amd64) node_arch=x64 ;;
    aarch64|arm64) node_arch=arm64 ;;
    *) return 1 ;;
  esac
  tarball="node-v${NODE_VERSION}-linux-$node_arch.tar.xz"
  rm -rf /opt/bento/node-next
  if curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/$tarball" -o /tmp/node.tar.xz; then
    mkdir -p /opt/bento/node-next
    if tar -xJf /tmp/node.tar.xz -C /opt/bento/node-next --strip-components=1; then
      rm -rf /opt/bento/node
      mv /opt/bento/node-next /opt/bento/node
    fi
  fi
  rm -rf /opt/bento/node-next
  rm -f /tmp/node.tar.xz
  node_supported
}

# /opt/bento/node/bin is never added to the workspace PATH. Each shim adds it
# only to its agent process, so a repository that wants Node still installs one.
if wanted dsh; then
  if ensure_node; then
    PATH=/opt/bento/node/bin:$PATH /opt/bento/node/bin/npm install -g --prefix /opt/bento/dsh \\
      @deepseek-ai/dsh@${DSH_VERSION} @deepseek-ai/cordis-plugin-hmr@${DSH_HMR_VERSION} >/dev/null 2>&1 \\
      || echo "bento: dsh install failed" >&2
    if [ -x /opt/bento/dsh/bin/dsh ]; then
      # Cordis answers ctx.get only once the plugin fiber is active.
      # dsh asks on the same turn it creates the plugin, and the HMR
      # startup still has a realpath in flight, so the service looks
      # missing. Wait for it. A second install sees the marker and
      # leaves the file alone.
      boot=$(find /opt/bento/dsh -path '*/@deepseek-ai/dsh-app-boot/lib/index.js' -type f 2>/dev/null | head -n 1)
      if [ -n "$boot" ]; then
        if ! BENTO_DSH_BOOT="$boot" /opt/bento/node/bin/node <<'BENTO_DSH_HMR_WAIT'
const fs = require("fs");
const file = process.env.BENTO_DSH_BOOT;
const text = fs.readFileSync(file, "utf8");
if (text.includes("bento-wait-for-hmr")) process.exit(0);
const bin = "$" + "{binName}";
const tick = String.fromCharCode(96);
const message = tick + bin + ": user patch-layer watching requires the Cordis HMR service" + tick;
const needle = "\\tconst hmr = ctx.get(\\"hmr\\");\\n\\tif (hmr === void 0) throw new Error(" + message + ");";
const patch = [
  "\\t// bento-wait-for-hmr: ctx.get hides the service until its fiber is active.",
  "\\tlet hmr = ctx.get(\\"hmr\\");",
  "\\tfor (let attempt = 0; hmr === void 0 && attempt < 50; attempt++) {",
  "\\t\\tawait new Promise((resolve) => setTimeout(resolve, 20));",
  "\\t\\thmr = ctx.get(\\"hmr\\");",
  "\\t}",
  "\\tif (hmr === void 0) throw new Error(" + message + ");",
].join("\\n");
if (!text.includes(needle)) {
  console.error("bento: dsh boot file has no HMR check to patch");
  process.exit(1);
}
fs.writeFileSync(file, text.replace(needle, patch));
BENTO_DSH_HMR_WAIT
        then
          echo "bento: dsh HMR wait patch failed" >&2
          rm -f /opt/bento/dsh/bin/dsh
        fi
      fi
    fi
    if [ -x /opt/bento/dsh/bin/dsh ]; then
      printf '%s\\n' "${DSH_HMR_PIN_VALUE}" > ${DSH_HMR_PIN}
      mkdir -p /opt/bento/dsh-home
      cat > /opt/bento/dsh-home/cordis.patch.yml <<'BENTO_DSH_PROFILE'
- id: agent-default-model
  config:
    provider: deepseek-official
    model: !!js process.env.DSH_MODEL
- id: tool-web
  disabled: true
BENTO_DSH_PROFILE
      cat > /usr/local/bin/dsh <<'BENTO_DSH_SHIM'
#!/bin/sh
set -eu
PATH=/opt/bento/node/bin:$PATH
export PATH
if [ -z "\${DSH_HOME:-}" ]; then
  mkdir -p /opt/bento/dsh-runs
  DSH_HOME=$(mktemp -d /opt/bento/dsh-runs/XXXXXX)
  cp -a /opt/bento/dsh-home/. "$DSH_HOME"/
fi
export DSH_HOME
exec /opt/bento/dsh/bin/dsh "$@"
BENTO_DSH_SHIM
      chmod +x /usr/local/bin/dsh
      if ! DSH_HOME=/opt/bento/dsh-home DSH_MODEL=deepseek-v4-pro DSH_PERMISSION_MODE=danger-full-access DSH_TELEMETRY_DISABLED=1 \\
        /usr/local/bin/dsh --profile headless --dump-config >/dev/null 2>&1; then
        rm -f /usr/local/bin/dsh
        echo "bento: dsh profile initialization failed" >&2
      fi
    fi
  else
    echo "bento: dsh install failed, no private Node" >&2
  fi
fi

if wanted pi; then
  if ensure_node; then
    PATH=/opt/bento/node/bin:$PATH /opt/bento/node/bin/npm install -g --prefix /opt/bento/pi \\
      @earendil-works/pi-coding-agent >/dev/null 2>&1 || echo "bento: pi install failed" >&2
    if [ -x /opt/bento/pi/bin/pi ]; then
      printf '#!/bin/sh\\nPATH=/opt/bento/node/bin:$PATH\\nexport PATH\\nexec /opt/bento/pi/bin/pi "$@"\\n' \\
        > /usr/local/bin/pi
      chmod +x /usr/local/bin/pi
    fi
  else
    echo "bento: pi install failed, no private Node" >&2
  fi
fi

# The install is worth exactly what a run can spawn afterwards, so the
# verdict comes from the PATH rather than from the installers' exit
# codes. On stdout as well as stderr, because provisioning reads this
# line and puts the missing CLI in the run's transcript, rather than
# leaving the run to fail later with a shell's "not found".
#
# The stamp goes on here, one CLI at a time and only for a CLI that
# resolves, so an installer that had a bad minute leaves no stamp and is
# the only thing retried next time. The whole-set marker this replaced
# had to be written even on failure, precisely to avoid reinstalling
# nine working CLIs for one unreachable vendor; stamping per CLI is what
# makes that trade unnecessary.
missing=""
for tool in $ALL; do
  if publish "$tool"; then
    touch "$STAMPS/$tool"
  else
    missing="$missing$tool "
  fi
done
if [ -n "$missing" ]; then
  echo "${TOOLCHAIN_MISSING_PREFIX} $missing"
  for tool in $missing; do echo "bento: $tool is not installed" >&2; done
fi
`;
  return check ? script.slice(0, script.indexOf(INSTALLERS_START)) : script;
}

/**
 * The top of the script with no installers: says ready or names what is
 * missing, so a warm machine takes one round trip. Opens with its own comment
 * line because the sprite driver identifies a running script by the first
 * characters of its body.
 */
export function toolchainCheckScript(binaries: readonly string[] = AGENT_BINARIES): string {
  return `# bento-toolchain-check\n${agentToolchainScript(binaries, { checkOnly: true })}`;
}

export interface ToolchainCheck {
  ready: boolean;
  /** The CLIs the full script would install. Empty when only a base package is missing. */
  needed: string[];
  /** Base packages are present, so a checkout can run beside the install. */
  git: boolean;
}

/** What the check script said. Output that says nothing reads as work to do, never as ready. */
export function toolchainCheck(output: string): ToolchainCheck {
  const lines = output.split("\n").map((line) => line.trim());
  const needed = lines.find((line) => line.startsWith(TOOLCHAIN_NEEDED_PREFIX));
  return {
    ready: needed === undefined && lines.includes(TOOLCHAIN_READY),
    needed: needed ? needed.slice(TOOLCHAIN_NEEDED_PREFIX.length).trim().split(/\s+/).filter(Boolean) : [],
    git: lines.includes(TOOLCHAIN_GIT_PRESENT),
  };
}

/** What the Docker image mirrors. */
export const AGENT_TOOLCHAIN_SCRIPT = agentToolchainScript();

/** The CLIs the script could not put on the PATH, read from its output. */
export function toolchainMissing(output: string): string[] {
  const line = output.split("\n").find((candidate) => candidate.startsWith(TOOLCHAIN_MISSING_PREFIX));
  if (!line) return [];
  return line.slice(TOOLCHAIN_MISSING_PREFIX.length).trim().split(/\s+/).filter(Boolean);
}
