/**
 * Incremental SSE frame parser, shared by the api-client and the server's e2e
 * tests so the tested parser is the shipped one. `data:` lines join with a
 * newline, and one leading space after the colon is stripped.
 */
export interface SseFrame {
  event: string;
  data: string;
  id: string;
}

export class SseParser {
  private buffer = "";

  /** Feed a decoded chunk; returns the frames it completed. */
  push(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const frames: SseFrame[] = [];
    // Index walk, not re-slicing: one read can carry hundreds of frames.
    let start = 0;
    let cut = this.buffer.indexOf("\n\n", start);
    while (cut >= 0) {
      frames.push(parseFrame(this.buffer.slice(start, cut)));
      start = cut + 2;
      cut = this.buffer.indexOf("\n\n", start);
    }
    if (start > 0) this.buffer = this.buffer.slice(start);
    return frames;
  }
}

function parseFrame(raw: string): SseFrame {
  let event = "message";
  let id = "";
  const data: string[] = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith("event:")) event = fieldValue(line, 6);
    else if (line.startsWith("data:")) data.push(fieldValue(line, 5));
    else if (line.startsWith("id:")) id = fieldValue(line, 3);
  }
  return { event, id, data: data.join("\n") };
}

function fieldValue(line: string, afterColon: number): string {
  return line.startsWith(" ", afterColon) ? line.slice(afterColon + 1) : line.slice(afterColon);
}
