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
  if (!driver.supportsStdin) throw new Error("This sandbox cannot receive files.");
  for (const value of [directory, ...files.map((file) => file.name)]) {
    if (value.includes("\n")) throw new Error("A file name cannot hold a line break.");
  }
  for (const file of files) {
    if (!file.name || file.name.includes("/") || file.name === "." || file.name === "..") {
      throw new Error(`"${file.name}" is not a file name.`);
    }
  }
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

/** Whether a file exists in the sandbox, asked without a shell. */
export async function sandboxFileExists(driver: SandboxDriver, handle: SandboxHandle, file: string): Promise<boolean> {
  const result = await collectExec(driver.exec(handle, ["test", "-f", file], { cwd: handle.workdir, timeoutMs: 15_000 }));
  return result.exitCode === 0;
}
