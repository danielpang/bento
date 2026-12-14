import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import { swarmPlanSources, type Db } from "@bento/db";
import {
  MAX_SWARM_PLAN_BYTES,
  MAX_SWARM_PLAN_CHARS,
  MAX_SWARM_PLAN_FILE_BYTES,
  MAX_SWARM_PLAN_SOURCES,
  MAX_SWARM_PLAN_SOURCE_CHARS,
  MAX_SWARM_PLAN_SOURCE_NAME_CHARS,
  planFileExtension,
  planFileMime,
  planMediaOf,
  type PlanMedia,
} from "@bento/core";
import type { SandboxDriver, SandboxHandle } from "@bento/sandbox";
import type { ArtifactStore } from "../../artifact-store.js";
import { safeFetch, SafeFetchRefused, safeFetchPolicy } from "../../mcp/safe-fetch.js";
import { sandboxFileExists, writeSandboxFiles } from "../../sandbox-files.js";

/**
 * Plan sources handed to a swarm when it starts: what the create route
 * accepts, how a file or address becomes a source, where binary bytes are
 * stored, and how sources reach an agent. All of it is a person's input and
 * is quoted as untrusted in prompts.
 */

export class PlanSourceRefusal extends Error {}

export const MAX_PLAN_WEBSITE_BYTES = 8 * 1024 * 1024;

/**
 * One deadline for every page in a request, fetched side by side: in multi
 * mode the request holds a pooled connection for the whole fetch.
 */
export const WEBSITE_TIMEOUT_MS = 20_000;

/**
 * Every redirect goes back through safeFetch. Multi mode allows one hop to
 * keep the surface small.
 */
export const MAX_REDIRECTS = { local: 5, multi: 1 } as const;

export const PLAN_SOURCE_DIR = "plan-sources";

export type { PlanMedia };

export const mediaOf = planMediaOf;

/** One line, no control characters, never empty. A relative path is fine. */
const sourceName = z
  .string()
  .trim()
  .min(1, "a plan file needs a name")
  .max(MAX_SWARM_PLAN_SOURCE_NAME_CHARS)
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "a plan file's name is one line of plain text");

const base64Bytes = z
  .string()
  .max(Math.ceil(MAX_SWARM_PLAN_FILE_BYTES / 3) * 4 + 4)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/, "a plan file's bytes travel as base64")
  .refine(
    (data) => data.length % 4 === 0 && Buffer.byteLength(data, "base64") <= MAX_SWARM_PLAN_FILE_BYTES,
    `a plan file holds at most ${Math.round(MAX_SWARM_PLAN_FILE_BYTES / (1024 * 1024))} MB`,
  );

/** A file arrives as text or as bytes, never both. */
export const planSourcesInput = z
  .array(
    z.union([
      z
        .object({
          kind: z.literal("file"),
          name: sourceName,
          content: z
            .string()
            .max(MAX_SWARM_PLAN_SOURCE_CHARS, `a plan file holds at most ${MAX_SWARM_PLAN_SOURCE_CHARS.toLocaleString("en-US")} characters`)
            .optional(),
          data: base64Bytes.optional(),
          mime: z.string().trim().max(100).optional(),
        })
        .refine((file) => (file.content === undefined) !== (file.data === undefined), "a plan file is sent as text or as bytes, not both and not neither"),
      z.object({
        kind: z.literal("website"),
        url: z.string().trim().min(1, "a website needs an address").max(2000),
      }),
    ]),
  )
  .max(MAX_SWARM_PLAN_SOURCES, `a swarm takes at most ${MAX_SWARM_PLAN_SOURCES} plan sources`);

export type PlanSourceInput = z.infer<typeof planSourcesInput>[number];

export interface PlanSourceDraft {
  position: number;
  kind: "file" | "website";
  name: string;
  url: string | null;
  mime: string;
  size: number;
  content: string | null;
  bytes: Buffer | null;
}

export interface PlanSource {
  id: string;
  position: number;
  kind: "file" | "website";
  name: string;
  url: string | null;
  mime: string;
  media: PlanMedia;
  size: number;
  content: string | null;
  storageKey: string | null;
  byteSize: number | null;
  /** Where the copy is in the agent's workspace, or null when none could be written. */
  path?: string | null;
}

export interface PlanSourceSummary {
  id: string;
  position: number;
  kind: "file" | "website";
  name: string;
  url: string | null;
  mime: string;
  media: PlanMedia;
  size: number;
  hasText: boolean;
  byteSize: number | null;
}

/**
 * Why a string is not text, or null: a NUL byte, or mostly replacement
 * characters. This keeps a binary from being stored as garbled text.
 */
export function textRefusal(content: string): string | null {
  if (content.includes("\u0000")) return "it is not a text file";
  if (content.length >= 64) {
    let replaced = 0;
    for (const char of content) if (char === "�") replaced += 1;
    if (replaced > content.length / 50) return "it is not a text file, or not UTF-8";
  }
  return null;
}

export interface CollectOptions {
  /** Whether this deployment can store bytes; refused before anything is fetched. */
  hasStore: boolean;
  fetchPage?: (url: string, signal: AbortSignal) => Promise<FetchedPage>;
  extractPdf?: (bytes: Buffer) => Promise<string>;
}

/**
 * Turns the route's input into rows, fetching every website and reading every
 * PDF. Fetched in the request, before the swarm row exists, so a failure
 * leaves nothing behind and no agent needs a network tool.
 */
export async function collectPlanSources(
  env: { BENTO_MODE: "local" | "multi"; BETTER_AUTH_URL: string },
  inputs: PlanSourceInput[],
  options: CollectOptions,
): Promise<PlanSourceDraft[]> {
  const fetchPage = options.fetchPage ?? ((url, signal) => fetchPlanWebsite(env, url, signal));
  const extractPdf = options.extractPdf ?? extractPdfText;

  /* All pages at once under one deadline, aborted on the first refusal. */
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(WEBSITE_TIMEOUT_MS)]);
  const pages = new Map<number, FetchedPage>();
  try {
    await Promise.all(
      inputs.map(async (input, index) => {
        if (input.kind === "website") pages.set(index, await fetchPage(input.url, signal));
      }),
    );
  } catch (err) {
    stop.abort();
    throw err;
  }

  const drafts: PlanSourceDraft[] = [];
  let totalChars = 0;
  let totalBytes = 0;
  for (const [index, input] of inputs.entries()) {
    let draft: PlanSourceDraft;
    if (input.kind === "file") {
      const name = input.name.replace(/\\/g, "/").replace(/^(\.\/|\/)+/, "") || input.name;
      const mime = planFileMime(name, input.mime);
      const media = planMediaOf(mime);
      if (input.data !== undefined) {
        const bytes = Buffer.from(input.data, "base64");
        if (bytes.byteLength === 0) throw new PlanSourceRefusal(`${name} is empty, so there is nothing in it to plan from.`);
        if (media === "text") {
          // Bytes of a text file are read as UTF-8.
          draft = textDraft(index, "file", name, null, mime, bytes.toString("utf8"));
        } else {
          draft = await binaryDraft(index, "file", name, null, mime, media, bytes, options.hasStore, extractPdf);
        }
      } else {
        if (media !== "text") {
          throw new PlanSourceRefusal(`${name} is ${media === "pdf" ? "a PDF" : "an image"}, and arrived as text. Upload it as a file instead.`);
        }
        draft = textDraft(index, "file", name, null, mime, input.content ?? "");
      }
    } else {
      const page = pages.get(index)!;
      if (page.bytes) {
        draft = await binaryDraft(index, "website", page.title ?? nameFromUrl(page.url), page.url, page.mime, planMediaOf(page.mime), page.bytes, options.hasStore, extractPdf);
      } else {
        if (page.text.length > MAX_SWARM_PLAN_SOURCE_CHARS) {
          throw new PlanSourceRefusal(
            `${input.url} holds ${page.text.length.toLocaleString("en-US")} characters of text, and a plan source holds at most ${MAX_SWARM_PLAN_SOURCE_CHARS.toLocaleString("en-US")}. Save the part that is the plan as a file and upload that instead.`,
          );
        }
        if (page.text.trim() === "") {
          throw new PlanSourceRefusal(`${input.url} has no readable text on it.`);
        }
        draft = {
          position: index,
          kind: "website",
          name: page.title?.trim() ? page.title.trim().slice(0, MAX_SWARM_PLAN_SOURCE_NAME_CHARS) : page.url,
          url: page.url,
          mime: page.mime,
          size: page.text.length,
          content: page.text,
          bytes: null,
        };
      }
    }
    totalChars += draft.size;
    totalBytes += draft.bytes?.byteLength ?? 0;
    if (totalChars > MAX_SWARM_PLAN_CHARS) {
      throw new PlanSourceRefusal(
        `The plan sources hold more than ${MAX_SWARM_PLAN_CHARS.toLocaleString("en-US")} characters together. Leave out what is not the plan.`,
      );
    }
    if (totalBytes > MAX_SWARM_PLAN_BYTES) {
      throw new PlanSourceRefusal(
        `The PDFs and images hold more than ${Math.round(MAX_SWARM_PLAN_BYTES / (1024 * 1024))} MB together. Leave out what is not the plan.`,
      );
    }
    drafts.push(draft);
  }
  return drafts;
}

function textDraft(position: number, kind: "file" | "website", name: string, url: string | null, mime: string, text: string): PlanSourceDraft {
  if (text.trim() === "") throw new PlanSourceRefusal(`${name} is empty, so there is nothing in it to plan from.`);
  const refusal = textRefusal(text);
  if (refusal) throw new PlanSourceRefusal(`${name} cannot be a plan source: ${refusal}.`);
  const content = text.replace(/\r\n?/g, "\n");
  if (content.length > MAX_SWARM_PLAN_SOURCE_CHARS) {
    throw new PlanSourceRefusal(
      `${name} holds ${content.length.toLocaleString("en-US")} characters, and a plan source holds at most ${MAX_SWARM_PLAN_SOURCE_CHARS.toLocaleString("en-US")}.`,
    );
  }
  return { position, kind, name, url, mime, size: content.length, content, bytes: null };
}

/**
 * A PDF or an image. A PDF with no text (a scan) is kept: the agent can open
 * it in the workspace.
 */
async function binaryDraft(
  position: number,
  kind: "file" | "website",
  name: string,
  url: string | null,
  mime: string,
  media: PlanMedia,
  bytes: Buffer,
  hasStore: boolean,
  extractPdf: (bytes: Buffer) => Promise<string>,
): Promise<PlanSourceDraft> {
  if (!hasStore) {
    throw new PlanSourceRefusal(
      `${name} is ${media === "pdf" ? "a PDF" : "an image"}, and this deployment has no file storage configured, so it cannot be a plan source here. Upload the plan as text, or configure an artifact bucket.`,
    );
  }
  if (bytes.byteLength > MAX_SWARM_PLAN_FILE_BYTES) {
    throw new PlanSourceRefusal(`${name} is larger than ${Math.round(MAX_SWARM_PLAN_FILE_BYTES / (1024 * 1024))} MB, which is too large to be a plan source.`);
  }
  let content: string | null = null;
  if (media === "pdf") {
    let text: string;
    try {
      text = await extractPdf(bytes);
    } catch {
      throw new PlanSourceRefusal(`${name} could not be read as a PDF.`);
    }
    text = text.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    if (text.length > MAX_SWARM_PLAN_SOURCE_CHARS) {
      throw new PlanSourceRefusal(
        `${name} holds ${text.length.toLocaleString("en-US")} characters of text, and a plan source holds at most ${MAX_SWARM_PLAN_SOURCE_CHARS.toLocaleString("en-US")}. Split it, or upload the part that is the plan.`,
      );
    }
    content = text === "" ? null : text;
  }
  return { position, kind, name: name.slice(0, MAX_SWARM_PLAN_SOURCE_NAME_CHARS), url, mime, size: content?.length ?? 0, content, bytes };
}

/** Through unpdf (pdf.js without canvas or native code). Text only. */
export async function extractPdfText(bytes: Buffer): Promise<string> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const document = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(document, { mergePages: true });
  return text;
}

export interface FetchedPage {
  url: string;
  title: string | null;
  mime: string;
  text: string;
  bytes?: Buffer | null;
}

/**
 * Fetches an address a person typed, through safeFetch, following redirects
 * hop by hop under the same rules. The scheme is checked first so the refusal
 * reads as a sentence about a plan.
 */
export async function fetchPlanWebsite(
  env: { BENTO_MODE: "local" | "multi"; BETTER_AUTH_URL: string },
  url: string,
  signal: AbortSignal = AbortSignal.timeout(WEBSITE_TIMEOUT_MS),
): Promise<FetchedPage> {
  let parsed = parseAddress(env, url, url);
  const policy = safeFetchPolicy(env);
  let hops = 0;
  let response: Awaited<ReturnType<typeof safeFetch>>;
  for (;;) {
    try {
      response = await safeFetch(
        parsed.toString(),
        {
          headers: { accept: "text/html, text/markdown, text/plain, application/pdf, image/*, application/json;q=0.9, */*;q=0.5" },
          headersTimeoutMs: WEBSITE_TIMEOUT_MS,
          signal,
          redirects: "return",
        },
        policy,
      );
    } catch (err) {
      if (err instanceof SafeFetchRefused) throw new PlanSourceRefusal(`${parsed} cannot be fetched: ${err.message}.`);
      throw new PlanSourceRefusal(`${parsed} did not answer.`);
    }
    if (response.status < 300 || response.status >= 400) break;
    const location = response.headers.get("location");
    if (!location) throw new PlanSourceRefusal(`${parsed} answered ${response.status} with nowhere to go.`);
    hops += 1;
    if (hops > MAX_REDIRECTS[env.BENTO_MODE]) {
      throw new PlanSourceRefusal(
        `${url} redirects ${hops === 1 ? "once" : `${hops} times`}, which is more than a plan source may. Paste the address of the page itself.`,
      );
    }
    let next: URL;
    try {
      next = new URL(location, parsed);
    } catch {
      throw new PlanSourceRefusal(`${parsed} redirects to an address that cannot be read.`);
    }
    parsed = parseAddress(env, next.toString(), url);
  }
  if (!response.ok) {
    response.body?.cancel().catch(() => {});
    throw new PlanSourceRefusal(`${parsed} answered ${response.status}, so there is nothing to read there.`);
  }

  const contentType = response.headers.get("content-type") ?? "";
  const mime = contentType.split(";")[0]!.trim().toLowerCase() || "application/octet-stream";
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
  const media = planMediaOf(mime);
  if (media === "text" && !isTextType(mime)) {
    response.body?.cancel().catch(() => {});
    throw new PlanSourceRefusal(`${parsed} is ${mime}, not a page, a PDF, an image or a text file. Save the plan as text and upload it instead.`);
  }

  const cap = media === "text" ? MAX_PLAN_WEBSITE_BYTES : MAX_SWARM_PLAN_FILE_BYTES;
  let bytes: Uint8Array | null;
  try {
    bytes = await readCapped(response, cap);
  } catch {
    throw new PlanSourceRefusal(`${parsed} stopped answering before the page was read.`);
  }
  if (bytes === null) {
    throw new PlanSourceRefusal(`${parsed} is larger than ${Math.round(cap / (1024 * 1024))} MB, which is too large to be a plan.`);
  }
  const finalUrl = parsed.toString();
  if (media !== "text") {
    return { url: finalUrl, title: null, mime, text: "", bytes: Buffer.from(bytes) };
  }
  const raw = decode(bytes, charset);
  if (mime === "text/html" || mime === "application/xhtml+xml") {
    const page = htmlToText(raw);
    return { url: finalUrl, title: page.title, mime, text: page.text };
  }
  const text = raw.replace(/\r\n?/g, "\n").trim();
  const refusal = textRefusal(text);
  if (refusal) throw new PlanSourceRefusal(`${parsed} cannot be a plan source: ${refusal}.`);
  return { url: finalUrl, title: null, mime, text };
}

/** Checked for the first hop and every redirect. */
function parseAddress(env: { BENTO_MODE: "local" | "multi" }, candidate: string, typed: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new PlanSourceRefusal(candidate === typed ? `${typed} is not a web address.` : `${typed} redirects to an address that cannot be read.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PlanSourceRefusal(candidate === typed ? `${typed} is not a web address. A plan source starts with https://.` : `${typed} redirects somewhere that is not a web address.`);
  }
  if (env.BENTO_MODE === "multi" && parsed.protocol !== "https:") {
    throw new PlanSourceRefusal(candidate === typed ? `${typed} cannot be fetched. A plan source starts with https://.` : `${typed} redirects to a plain http address, which cannot be fetched. A plan source starts with https://.`);
  }
  return parsed;
}

function isTextType(mime: string): boolean {
  if (mime.startsWith("text/")) return true;
  return ["application/json", "application/xhtml+xml", "application/xml", "application/x-yaml", "application/yaml", "application/toml", "image/svg+xml"].includes(mime);
}

function nameFromUrl(url: string): string {
  try {
    const last = new URL(url).pathname.split("/").filter(Boolean).pop();
    return last ? decodeURIComponent(last) : url;
  } catch {
    return url;
  }
}

function decode(bytes: Uint8Array, charset: string | undefined): string {
  if (charset) {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // An unknown charset label falls through to UTF-8.
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
}

async function readCapped(response: Awaited<ReturnType<typeof safeFetch>>, maxBytes: number): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/* HTML to text. */

const DROPPED = new Set(["script", "style", "noscript", "template", "svg", "canvas", "iframe", "head", "nav", "header", "footer", "aside"]);

const BLOCKS = new Set(["p", "div", "li", "tr", "blockquote", "section", "ul", "ol", "table", "dd", "dt", "figcaption", "summary", "details", "article", "main", "form", "fieldset"]);

/**
 * A page as a reader sees it: scripts, styles and page chrome dropped,
 * headings and list items marked. One pass over the characters, never a
 * regular expression over the whole page: the page is untrusted and up to
 * eight megabytes, and a lazy pattern over unclosed tags is quadratic on the
 * server's one thread.
 */
export function htmlToText(html: string): { title: string | null; text: string } {
  const titleStart = indexOfTag(html, "title", 0);
  let title: string | null = null;
  if (titleStart !== -1) {
    const open = html.indexOf(">", titleStart);
    const close = open === -1 ? -1 : indexOfClose(html, "title", open + 1);
    if (open !== -1 && close !== -1) title = decodeEntities(html.slice(open + 1, close)).replace(/\s+/g, " ").trim() || null;
  }

  let start = 0;
  let end = html.length;
  for (const part of ["main", "article", "body"]) {
    const at = indexOfTag(html, part, 0);
    if (at === -1) continue;
    const open = html.indexOf(">", at);
    if (open === -1) continue;
    const close = indexOfClose(html, part, open + 1);
    const inner = close === -1 ? html.length : close;
    if (part !== "body" && !hasText(html, open + 1, inner)) continue;
    start = open + 1;
    end = inner;
    break;
  }

  const out: string[] = [];
  let i = start;
  while (i < end) {
    const lt = html.indexOf("<", i);
    if (lt === -1 || lt >= end) {
      out.push(html.slice(i, end));
      break;
    }
    out.push(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) {
      const endComment = html.indexOf("-->", lt + 4);
      i = endComment === -1 ? end : endComment + 3;
      continue;
    }
    const gt = html.indexOf(">", lt);
    if (gt === -1 || gt >= end) break;
    const tag = html.slice(lt + 1, gt);
    i = gt + 1;
    const closing = tag.startsWith("/");
    const name = tagName(tag);
    if (!name) continue;
    if (!closing && DROPPED.has(name)) {
      // Everything up to the first matching close tag is dropped; nesting of
      // the same element is ignored.
      const close = indexOfClose(html, name, i);
      i = close === -1 ? end : html.indexOf(">", close) + 1 || end;
      continue;
    }
    if (!closing && name === "pre") {
      const close = indexOfClose(html, "pre", i);
      const code = html.slice(i, close === -1 ? end : close);
      out.push("\n\n```\n", stripTags(code), "\n```\n\n");
      i = close === -1 ? end : html.indexOf(">", close) + 1 || end;
      continue;
    }
    if (!closing && /^h[1-6]$/.test(name)) out.push("\n\n", "#".repeat(Number(name[1])), " ");
    else if (closing && /^h[1-6]$/.test(name)) out.push("\n\n");
    else if (!closing && name === "li") out.push("\n- ");
    else if (name === "br") out.push("\n");
    else if (closing && BLOCKS.has(name)) out.push("\n\n");
    else if (closing && (name === "td" || name === "th")) out.push("\t");
  }

  const text = decodeEntities(out.join(""))
    .replace(/ /g, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

function tagName(tag: string): string | null {
  const match = /^\/?\s*([a-zA-Z][a-zA-Z0-9-]*)/.exec(tag);
  return match ? match[1]!.toLowerCase() : null;
}

function indexOfTag(html: string, name: string, from: number): number {
  const lower = html.toLowerCase();
  let at = from;
  for (;;) {
    at = lower.indexOf(`<${name}`, at);
    if (at === -1) return -1;
    const after = lower.charCodeAt(at + 1 + name.length);
    if (Number.isNaN(after) || after === 62 /* > */ || after === 32 || after === 9 || after === 10 || after === 13 || after === 47 /* / */) return at;
    at += 1;
  }
}

function indexOfClose(html: string, name: string, from: number): number {
  const lower = html.toLowerCase();
  let at = from;
  for (;;) {
    at = lower.indexOf(`</${name}`, at);
    if (at === -1) return -1;
    const after = lower.charCodeAt(at + 2 + name.length);
    if (Number.isNaN(after) || after === 62 || after === 32 || after === 9 || after === 10 || after === 13) return at;
    at += 1;
  }
}

function hasText(html: string, from: number, to: number): boolean {
  return stripTags(html.slice(from, to)).trim().length > 0;
}

function stripTags(fragment: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < fragment.length) {
    const lt = fragment.indexOf("<", i);
    if (lt === -1) {
      out.push(fragment.slice(i));
      break;
    }
    out.push(fragment.slice(i, lt));
    const gt = fragment.indexOf(">", lt);
    if (gt === -1) break;
    i = gt + 1;
  }
  return out.join("");
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === "#") {
      const code = entity[1]?.toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/* Rows, keys, and the copy in the workspace. */

/** Org-prefixed for lifecycle bookkeeping only. */
export function planSourceStorageKey(organizationId: string | null, swarmId: string, sourceId: string): string {
  return `org/${organizationId ?? "local"}/swarm/${swarmId}/plan/${sourceId}`;
}

/**
 * Writes the sources for a swarm and returns the storage keys. Bytes go to
 * the store before the rows, and are removed if the rows fail. The caller
 * keeps the keys to remove them if its transaction later rolls back.
 */
export async function insertPlanSources(
  db: Db,
  store: ArtifactStore | null,
  swarm: { id: string; organizationId: string | null },
  drafts: PlanSourceDraft[],
): Promise<string[]> {
  if (drafts.length === 0) return [];
  const rows = drafts.map((draft) => ({ id: randomUUID(), draft }));
  const shelved: string[] = [];
  try {
    for (const { id, draft } of rows) {
      if (!draft.bytes) continue;
      if (!store) throw new PlanSourceRefusal(`${draft.name} cannot be stored: this deployment has no file storage configured.`);
      const key = planSourceStorageKey(swarm.organizationId, swarm.id, id);
      await store.put(key, draft.bytes, draft.mime);
      shelved.push(key);
    }
    await db.insert(swarmPlanSources).values(
      rows.map(({ id, draft }) => ({
        id,
        swarmId: swarm.id,
        position: draft.position,
        kind: draft.kind,
        name: draft.name,
        url: draft.url,
        mime: draft.mime,
        size: draft.size,
        content: draft.content,
        storageKey: draft.bytes ? planSourceStorageKey(swarm.organizationId, swarm.id, id) : null,
        byteSize: draft.bytes ? draft.bytes.byteLength : null,
      })),
    );
  } catch (err) {
    if (shelved.length > 0 && store) await store.remove(shelved).catch(() => {});
    throw err;
  }
  return shelved;
}

export async function loadPlanSources(db: Db, swarmId: string): Promise<PlanSource[]> {
  const rows = await db
    .select({
      id: swarmPlanSources.id,
      position: swarmPlanSources.position,
      kind: swarmPlanSources.kind,
      name: swarmPlanSources.name,
      url: swarmPlanSources.url,
      mime: swarmPlanSources.mime,
      size: swarmPlanSources.size,
      content: swarmPlanSources.content,
      storageKey: swarmPlanSources.storageKey,
      byteSize: swarmPlanSources.byteSize,
    })
    .from(swarmPlanSources)
    .where(eq(swarmPlanSources.swarmId, swarmId))
    .orderBy(asc(swarmPlanSources.position), asc(swarmPlanSources.createdAt));
  return rows.map((row) => ({ ...row, media: planMediaOf(row.mime) }));
}

export async function listPlanSources(db: Db, swarmId: string): Promise<PlanSourceSummary[]> {
  const rows = await db
    .select({
      id: swarmPlanSources.id,
      position: swarmPlanSources.position,
      kind: swarmPlanSources.kind,
      name: swarmPlanSources.name,
      url: swarmPlanSources.url,
      mime: swarmPlanSources.mime,
      size: swarmPlanSources.size,
      byteSize: swarmPlanSources.byteSize,
    })
    .from(swarmPlanSources)
    .where(eq(swarmPlanSources.swarmId, swarmId))
    .orderBy(asc(swarmPlanSources.position), asc(swarmPlanSources.createdAt));
  return rows.map((row) => ({ ...row, media: planMediaOf(row.mime), hasText: row.size > 0 }));
}

export async function planSourceStorageKeys(db: Db, swarmId: string): Promise<string[]> {
  const rows = await db
    .select({ storageKey: swarmPlanSources.storageKey })
    .from(swarmPlanSources)
    .where(eq(swarmPlanSources.swarmId, swarmId));
  return rows.map((row) => row.storageKey).filter((key): key is string => key !== null);
}

/**
 * Deterministic from the row, so the tool and the executor agree on the name:
 * the source's number, then its sanitized base name.
 */
export function planSourceFileName(source: Pick<PlanSource, "position" | "name" | "mime" | "kind" | "url">): string {
  const base = path.basename(source.kind === "website" && source.url ? nameFromUrl(source.url) : source.name);
  const safe = base.replace(/[^\p{L}\p{N}._-]/gu, "_").replace(/^\.+/, "") || "source";
  const named = /\.[a-z0-9]+$/i.test(safe) ? safe : `${safe}${planFileExtension(source.mime)}`;
  return `${source.position + 1}-${named}`;
}

/**
 * A marker named by the set of sources: they never change, so one write per
 * sandbox is enough.
 */
function planSourceMarker(sources: PlanSource[]): string {
  const fingerprint = createHash("sha256")
    .update(sources.map((source) => `${source.id}:${source.size}:${source.byteSize ?? ""}`).join("\n"))
    .digest("hex")
    .slice(0, 16);
  return `.bento-plan-${fingerprint}`;
}

/**
 * Puts a copy of every source in the agent's workspace, once per sandbox,
 * through the stdin transfer so a person's bytes never become a shell
 * argument. Returns each source's path, or null for all when the driver
 * cannot take stdin. A missing object leaves that source without a path and
 * no marker, so the next run retries.
 */
export async function writePlanSourceFiles(
  driver: SandboxDriver,
  store: ArtifactStore | null,
  handle: SandboxHandle,
  sources: PlanSource[],
): Promise<Map<string, string> | null> {
  if (sources.length === 0) return new Map();
  if (!driver.supportsStdin) return null;

  const directory = path.posix.join(handle.workdir, PLAN_SOURCE_DIR);
  const marker = planSourceMarker(sources);
  const pathOf = (source: PlanSource) => path.posix.join(directory, planSourceFileName(source));

  if (await sandboxFileExists(driver, handle, path.posix.join(directory, marker))) {
    return new Map(sources.map((source) => [source.id, pathOf(source)]));
  }

  const files: { name: string; data: string }[] = [];
  const paths = new Map<string, string>();
  let complete = true;
  for (const source of sources) {
    let bytes: Buffer | null = null;
    if (source.storageKey) {
      bytes = store ? await store.get(source.storageKey) : null;
    } else if (source.content !== null) {
      bytes = Buffer.from(source.content, "utf8");
    }
    if (!bytes) {
      complete = false;
      continue;
    }
    files.push({ name: planSourceFileName(source), data: bytes.toString("base64") });
    paths.set(source.id, pathOf(source));
  }
  if (files.length === 0) return paths;
  if (complete) files.push({ name: marker, data: Buffer.from(marker).toString("base64") });

  try {
    await writeSandboxFiles(driver, handle, directory, files, { overwrite: true, timeoutMs: 120_000 });
  } catch (err) {
    throw new Error(`the plan sources could not be written into the workspace: ${err instanceof Error ? err.message : String(err)}`);
  }
  return paths;
}
