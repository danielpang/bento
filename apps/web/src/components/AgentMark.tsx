import { MODEL_GUIDANCE, providerById } from "@bento/core";
import { providerLogoUrl } from "./ProviderMark.js";

/**
 * OpenCode's square mark (opencode-logo-*-square.svg from its brand kit)
 * and pi's (the four by four pixel grid its CLI draws at startup), in one
 * ink like every catalog mark, so `--logo-filter` lightens them on the
 * dark theme the same way.
 */
const OWN_MARKS: Readonly<Record<string, string>> = {
  opencode: svg(
    "0 0 300 300",
    '<path d="M210 240H90V120H210V240Z" fill-opacity="0.4"/><path d="M210 60H90V240H210V60ZM270 300H30V0H270V300Z"/>',
  ),
  pi: svg("0 0 16 16", '<path d="M0 0H12V4H0ZM0 4H4V16H0ZM8 4H12V8H8ZM4 8H8V12H4ZM12 8H16V16H12Z"/>'),
};

/** A harness without a mark of its own wears its maker's, from the catalog. */
const MAKERS: Readonly<Record<string, string>> = {
  "claude-code": "anthropic",
  codex: "openai",
  // Cursor wears xAI's mark.
  cursor: "xai",
  dsh: "deepseek",
  antigravity: "google",
  pool: "poolside",
};

function svg(viewBox: string, body: string): string {
  const doc = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" fill="#000">${body}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(doc)}`;
}

/** A coding agent as people call it: "Claude Code" rather than its id. */
export function harnessName(cli: string): string {
  return MODEL_GUIDANCE.find((tool) => tool.cli === cli)?.label ?? cli;
}

/** The mark's address for `cli`, or "" when Bento carries none. */
export function agentMarkUrl(cli: string): string {
  const own = OWN_MARKS[cli];
  if (own) return own;
  const maker = MAKERS[cli];
  const provider = maker ? providerById(maker) : undefined;
  return provider ? providerLogoUrl(provider) : "";
}

/** Two letters for a harness with no mark, so its tile is never blank. */
function letters(cli: string): string {
  const name = harnessName(cli);
  return (name.match(/[A-Za-z0-9]/g) ?? ["A"]).slice(0, 2).join("");
}

/**
 * Which coding agent (harness) a session runs: Claude Code, Codex,
 * OpenCode, pi. Not the model's provider, which ProviderMark draws: an
 * OpenCode agent on Claude still reads as OpenCode here.
 */
export function AgentMark({ cli, decorative = false }: { cli: string; decorative?: boolean }) {
  const url = agentMarkUrl(cli);
  const name = harnessName(cli);
  if (!url) {
    return (
      <span className="agent-mark-letters" aria-hidden={decorative || undefined} title={name}>
        {letters(cli)}
      </span>
    );
  }
  return (
    <img
      className="provider-logo agent-mark"
      src={url}
      alt={decorative ? "" : name}
      aria-hidden={decorative || undefined}
      title={name}
    />
  );
}
