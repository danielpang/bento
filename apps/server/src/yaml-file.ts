import { parse, stringify } from "yaml";

/** Shared YAML read/write. Skills are paragraphs, so they stay block literals. */

export function parseYamlDocument(text: string): { data: unknown } | { error: string } {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    return { error: `that is not valid YAML: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (raw === null || typeof raw !== "object") {
    return { error: "the file is empty, or is not a YAML document" };
  }
  return { data: raw };
}

export function writeYamlDocument(data: unknown): string {
  return stringify(data, {
    lineWidth: 0,
    blockQuote: "literal",
    defaultStringType: "PLAIN",
    defaultKeyType: "PLAIN",
  });
}

export function firstZodProblem(issues: { path: (string | number)[]; message: string }[]): string {
  const first = issues[0];
  const where = first?.path.join(".") || "the file";
  return `${where}: ${first?.message ?? "is not valid"}`;
}
