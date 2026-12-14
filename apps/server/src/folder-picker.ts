import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";

/**
 * The operating system's folder dialog, opened by the server, because a
 * browser page cannot learn a folder's path. Local mode only, and never in a
 * container. The Mac app has its own picker.
 */

export interface PickerCommand {
  command: string;
  args: string[];
}

export type PickRunner = (cmd: PickerCommand) => Promise<{ stdout: string; cancelled: boolean }>;

const PROMPT = "Choose a repository";

/** The dialog for this platform, or null when there is none to show. */
export async function folderPickerCommand(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  onPath: (binary: string) => Promise<boolean> = binaryOnPath,
): Promise<PickerCommand | null> {
  if (platform === "darwin") {
    return { command: "osascript", args: ["-e", `POSIX path of (choose folder with prompt "${PROMPT}")`] };
  }
  if (platform === "win32") {
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
      `$dialog.Description = '${PROMPT}'`,
      "if ($dialog.ShowDialog() -eq 'OK') { $dialog.SelectedPath } else { exit 1 }",
    ].join("; ");
    return { command: "powershell.exe", args: ["-NoProfile", "-STA", "-Command", script] };
  }
  if (platform === "linux") {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return null;
    if (await onPath("zenity")) {
      return { command: "zenity", args: ["--file-selection", "--directory", `--title=${PROMPT}`] };
    }
    if (await onPath("kdialog")) {
      return { command: "kdialog", args: ["--getexistingdirectory", ".", "--title", PROMPT] };
    }
  }
  return null;
}

async function binaryOnPath(binary: string): Promise<boolean> {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    try {
      await access(path.join(dir, binary));
      return true;
    } catch {
    }
  }
  return false;
}

/**
 * Whether a dialog that exited non-zero was cancelled. Every dialog exits 1
 * on a cancel, but osascript also exits 1 on a script error, so it is a
 * cancel only when stderr is empty or names one.
 */
export function isPickerCancel(code: unknown, stderr: string): boolean {
  if (code !== 1) return false;
  const text = stderr.trim();
  return text === "" || /-128\b|user cancel/i.test(text);
}

export const runPicker: PickRunner = (cmd) =>
  new Promise((resolve, reject) => {
    // Generous: a person is browsing.
    execFile(cmd.command, cmd.args, { timeout: 10 * 60_000 }, (error, stdout, stderr) => {
      if (!error) return resolve({ stdout, cancelled: false });
      const text = `${stderr}`;
      if (isPickerCancel((error as { code?: unknown }).code, text)) {
        return resolve({ stdout: "", cancelled: true });
      }
      reject(new Error(text.trim() || error.message));
    });
  });

/** A chosen path as the dialog printed it, without the trailing newline or slash. */
export function cleanPickedPath(stdout: string): string | null {
  const line = stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!line) return null;
  return line.length > 1 ? line.replace(/[\\/]+$/, "") : line;
}
