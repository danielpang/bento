import path from "node:path";
import { collectExec, type SandboxDriver, type SandboxHandle } from "./driver.js";

/**
 * Through stdin into a script, never as a shell argument: a name or byte a
 * person chose must not reach a command line. POSIX sh and coreutils base64
 * only, because no sandbox image guarantees node on the PATH. `overwrite`
 * says whether an existing file is expected or an error.
 */
export interface SandboxFile {
  /** The name inside the directory. Already made safe by the caller. */
  name: string;
  data: string;
}

/**
 * Reads the directory, "overwrite" or "create", then a name and its base64
 * per file. Every value is quoted, so a name is never shell. `set -C` makes a
 * redirect onto an existing file fail.
 */
const WRITE_FILES_SCRIPT = `set -eu
umask 077
IFS= read -r directory
IFS= read -r mode
mkdir -p "$directory"
if [ "$mode" != overwrite ]; then set -C; fi
while IFS= read -r name; do
  IFS= read -r data
  printf '%s' "$data" | base64 -d > "$directory/$name"
done`;

export async function writeSandboxFiles(
  driver: SandboxDriver,
  handle: SandboxHandle,
  directory: string,
  files: SandboxFile[],
  options: { overwrite: boolean; timeoutMs?: number } = { overwrite: false },
): Promise<string[]> {
  checkNames(driver, directory, files.map((file) => file.name));
  const lines = [directory, options.overwrite ? "overwrite" : "create", ...files.flatMap((file) => [file.name, file.data])];
  const result = await collectExec(
    driver.exec(handle, ["sh", "-c", WRITE_FILES_SCRIPT], {
      cwd: handle.workdir,
      timeoutMs: options.timeoutMs ?? 30_000,
      stdin: (async function* () {
        yield* lines;
      })(),
    }),
  );
  if (result.exitCode !== 0) {
    throw new Error(`the files could not be written into the workspace: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`}`);
  }
  return files.map((file) => path.posix.join(directory, file.name));
}

function checkNames(driver: SandboxDriver, directory: string, names: string[]): void {
  if (!driver.supportsStdin) throw new Error("This sandbox cannot receive files.");
  for (const value of [directory, ...names]) {
    if (value.includes("\n")) throw new Error("A file name cannot hold a line break.");
  }
  for (const name of names) {
    if (!name || name.includes("/") || name === "." || name === "..") throw new Error(`"${name}" is not a file name.`);
  }
}

/** The rest of stdin after the two header lines is base64 in lines, which base64 -d reads across. */
const STREAM_FILE_SCRIPT = `set -eu
umask 077
IFS= read -r directory
IFS= read -r name
mkdir -p "$directory"
base64 -d > "$directory/$name"`;

/** Bytes per stdin line: a multiple of 3, so each line is whole base64. */
const STREAM_LINE_BYTES = 192 * 1024;

/**
 * One file of any size, read from `body` as the sandbox takes it, so it is
 * never whole in memory. Replaces a file of the same name.
 */
export async function streamSandboxFile(
  driver: SandboxDriver,
  handle: SandboxHandle,
  directory: string,
  name: string,
  body: AsyncIterable<Buffer | Uint8Array>,
  options: { timeoutMs: number },
): Promise<string> {
  checkNames(driver, directory, [name]);
  const result = await collectExec(
    driver.exec(handle, ["sh", "-c", STREAM_FILE_SCRIPT], {
      cwd: handle.workdir,
      timeoutMs: options.timeoutMs,
      stdin: (async function* () {
        yield directory;
        yield name;
        let rest = Buffer.alloc(0);
        for await (const chunk of body) {
          rest = rest.length ? Buffer.concat([rest, chunk]) : Buffer.from(chunk);
          while (rest.length >= STREAM_LINE_BYTES) {
            yield rest.subarray(0, STREAM_LINE_BYTES).toString("base64");
            rest = rest.subarray(STREAM_LINE_BYTES);
          }
        }
        if (rest.length) yield rest.toString("base64");
      })(),
    }),
  );
  if (result.exitCode !== 0) {
    throw new Error(`the file could not be written into the workspace: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`}`);
  }
  return path.posix.join(directory, name);
}

/** Whether a file exists in the sandbox, asked without a shell. */
export async function sandboxFileExists(driver: SandboxDriver, handle: SandboxHandle, file: string): Promise<boolean> {
  const result = await collectExec(driver.exec(handle, ["test", "-f", file], { cwd: handle.workdir, timeoutMs: 15_000 }));
  return result.exitCode === 0;
}
