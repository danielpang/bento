import {
  formatBytes,
  MAX_SWARM_PLAN_BYTES,
  MAX_SWARM_PLAN_CHARS,
  MAX_SWARM_PLAN_FILE_BYTES,
  MAX_SWARM_PLAN_SOURCES,
  MAX_SWARM_PLAN_SOURCE_CHARS,
  MAX_SWARM_PLAN_SOURCE_NAME_CHARS,
  planFileIsBinary,
  planFileMime,
} from "@bento/core";
import type { NewPlanSource } from "./types.js";

/**
 * What the composer checks before the request, and the names it suggests. The
 * server decides each again.
 */

/** The longest name the composer suggests from a goal. The route takes up to 200. */
export const SUGGESTED_NAME_MAX = 60;

const TRAILING_WORDS = new Set(["a", "an", "and", "as", "at", "by", "for", "from", "in", "into", "of", "on", "or", "the", "to", "with"]);

/**
 * A name from the goal's first line with words: up to five words, within one
 * sentence, no list mark or dangling small word. Empty when there is no word.
 */
export function nameFromGoal(goal: string, maxWords = 5): string {
  const line = goal
    .split("\n")
    // Strips a list mark, then punctuation before the first word.
    .map((part) => part.trim().replace(/^(?:[#>*+-]+|\d+[.)])\s*/, "").replace(/^[\s.!?;:,]+/, "").trim())
    .find((part) => part !== "") ?? "";
  const sentence = line.split(/[.!?;:](?:\s|$)/)[0] ?? "";
  const words = sentence.split(/\s+/).map((word) => word.replace(/^[("'`[]+|[)"'`\],]+$/g, "")).filter(Boolean).slice(0, maxWords);
  while (words.length > 1 && TRAILING_WORDS.has(words[words.length - 1]!.toLowerCase())) words.pop();
  let name = words.join(" ");
  if (name.length > SUGGESTED_NAME_MAX) {
    const cut = name.slice(0, SUGGESTED_NAME_MAX);
    const atWord = cut.lastIndexOf(" ");
    name = (atWord > SUGGESTED_NAME_MAX / 2 ? cut.slice(0, atWord) : cut).trimEnd();
  }
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export const UNTITLED_SWARM = "Untitled swarm";

/** From the goal, or UNTITLED_SWARM when it has text but no word. */
export function swarmNameFor(goal: string): string {
  if (goal.trim() === "") return "";
  return nameFromGoal(goal) || UNTITLED_SWARM;
}

export function existingPlanHelp(on: boolean, sources: number): string {
  if (on) {
    return sources > 0
      ? "The planner builds the task tree from this plan. If it has no implementation steps yet, the planner writes them first, then the tree."
      : "The goal above is the plan. The planner builds the task tree from it rather than planning from scratch. Upload files or add a page to hand over more.";
  }
  return sources > 0
    ? "The planner reads what you handed over as background and plans from the goal."
    : "Off: the planner reads the goal and the code and writes the plan itself.";
}

/** A PDF or image as bytes with its type, anything else as text. */
export async function readPlanFile(file: Pick<File, "type" | "arrayBuffer" | "text">, name: string): Promise<NewPlanSource> {
  const mime = planFileMime(name, file.type);
  return planFileIsBinary(mime)
    ? { kind: "file", name, mime, data: toBase64(await file.arrayBuffer()) }
    : { kind: "file", name, content: await file.text() };
}

/** Pure, so it is safe inside a state updater. */
export function withPlanSource(current: NewPlanSource[], candidate: NewPlanSource): { sources: NewPlanSource[]; refusal: string | null } {
  const refusal = planSourceRefusal(current, candidate);
  return refusal ? { sources: current, refusal } : { sources: [...current, candidate], refusal: null };
}

/** Why a source cannot be added, or null. Mirrors the route's limits. */
export function planSourceRefusal(current: NewPlanSource[], candidate: NewPlanSource): string | null {
  if (current.length >= MAX_SWARM_PLAN_SOURCES) {
    return `A swarm takes up to ${MAX_SWARM_PLAN_SOURCES} plan sources. Remove one to add another.`;
  }
  if (candidate.kind === "website") {
    let parsed: URL;
    try {
      parsed = new URL(candidate.url);
    } catch {
      return `${candidate.url} is not a web address. Enter the whole address, starting with https://.`;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return `${candidate.url} is not a web address. Enter the whole address, starting with https://.`;
    }
    if (current.some((source) => source.kind === "website" && source.url === candidate.url)) {
      return `${candidate.url} is already in the list.`;
    }
    return null;
  }
  const name = candidate.name.trim();
  if (name === "" || name.length > MAX_SWARM_PLAN_SOURCE_NAME_CHARS) {
    return "That file's name is too long to be a plan source.";
  }
  if ("data" in candidate) {
    const bytes = base64Bytes(candidate.data);
    if (bytes === 0) return `${name} is empty, so there is nothing in it to plan from.`;
    if (bytes > MAX_SWARM_PLAN_FILE_BYTES) {
      return `${name} is ${formatBytes(bytes)}, and a PDF or an image is at most ${formatBytes(MAX_SWARM_PLAN_FILE_BYTES)}.`;
    }
    const totalBytes = current.reduce((sum, source) => sum + (source.kind === "file" && "data" in source ? base64Bytes(source.data) : 0), 0);
    if (totalBytes + bytes > MAX_SWARM_PLAN_BYTES) {
      return `Adding ${name} would take the PDFs and images past ${formatBytes(MAX_SWARM_PLAN_BYTES)} in all. Leave out what is not the plan.`;
    }
    return null;
  }
  if (candidate.content.trim() === "") {
    return `${name} is empty, so there is nothing in it to plan from.`;
  }
  if (candidate.content.includes("\u0000")) {
    return `${name} is not a text file. A plan source is markdown, plain text, or another text format.`;
  }
  if (candidate.content.length > MAX_SWARM_PLAN_SOURCE_CHARS) {
    return `${name} holds ${formatChars(candidate.content.length)}, and a plan source holds at most ${formatChars(MAX_SWARM_PLAN_SOURCE_CHARS)}.`;
  }
  const total = current.reduce((sum, source) => sum + (source.kind === "file" && "content" in source ? source.content.length : 0), 0);
  if (total + candidate.content.length > MAX_SWARM_PLAN_CHARS) {
    return `Adding ${name} would take the plan past ${formatChars(MAX_SWARM_PLAN_CHARS)} in all. Leave out what is not the plan.`;
  }
  return null;
}

export function formatChars(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "character" : "characters"}`;
}

export function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function base64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

export const branchNameRefusal =
  "A branch name has no spaces and no colons in it. Check what the branch is called, or leave this empty for a new one.";

/**
 * Git's rules: letters, digits and four punctuation characters, in segments
 * that do not start with a dot or end in ".lock". The server decides.
 */
export function isBranchName(value: string): boolean {
  if (value.length === 0 || value.length > 200) return false;
  if (value.startsWith("-") || value.startsWith("/") || value.endsWith("/")) return false;
  if (value.includes("..") || value.includes("@{")) return false;
  if (!/^[A-Za-z0-9._\-/]+$/.test(value)) return false;
  return value
    .split("/")
    .every((segment) => segment.length > 0 && !segment.startsWith(".") && !segment.endsWith(".lock"));
}

export function suggestBranch(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug ? `bento/${slug}` : "";
}

export function clampWorkers(value: number, max: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(Math.max(1, Math.round(value)), Math.max(1, max));
}

/** Bytes (UTF-8 for text) for the chip. The route checks characters. */
export function attachmentSize(source: NewPlanSource): string | null {
  if (source.kind === "website") return null;
  if ("data" in source) return formatBytes(base64Bytes(source.data));
  return formatBytes(new TextEncoder().encode(source.content).length);
}

/** What an attachment's chip says it is: the file's name, or the address without its scheme. */
export function attachmentName(source: NewPlanSource): string {
  if (source.kind === "file") return source.name;
  return source.url.replace(/^https?:\/\//i, "").replace(/\/$/, "");
}

/** Placeholder goals the empty composer cycles through. */
export const GOAL_SUGGESTIONS = [
  "Rewrite the whole app in Rust",
  "Migrate the database to Postgres",
  "Add Redis caching",
  "Migrate from JavaScript to TypeScript",
  "Upgrade Node.js",
  "Upgrade PHP to fix vulnerabilities",
] as const;

export const GOAL_SUGGESTION_MS = 3500;

export function goalSuggestion(tick: number): string {
  const at = ((Math.trunc(tick) % GOAL_SUGGESTIONS.length) + GOAL_SUGGESTIONS.length) % GOAL_SUGGESTIONS.length;
  return GOAL_SUGGESTIONS[at] ?? GOAL_SUGGESTIONS[0];
}
