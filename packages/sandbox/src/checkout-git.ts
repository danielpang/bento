import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * The environment for git, or a script using it, that Bento runs outside the
 * sandbox in a checkout an agent writes. A hooks folder given relative to the
 * checkout (Husky's) holds the agent's files, so those hooks are off; hooks
 * kept anywhere else run as always. Submodules are not followed, because git
 * runs what a nested repository's config names.
 *
 * A status or diff there needs `--ignore-submodules=dirty` as well, since
 * .gitmodules overrides the config, and a checkout needs `--quiet`, since it
 * otherwise makes that diff itself.
 */
export async function checkoutGitEnv(folder: string, env: NodeJS.ProcessEnv = process.env): Promise<NodeJS.ProcessEnv> {
  const hooks = await run("git", ["-C", folder, "config", "--type=path", "--get", "core.hooksPath"], { env }).then(
    ({ stdout }) => stdout.replace(/\n$/, ""),
    () => "",
  );
  const settings: [string, string][] = [
    ["submodule.recurse", "false"],
    ["core.fsmonitor", "false"],
  ];
  if (hooks && !path.isAbsolute(hooks)) settings.push(["core.hooksPath", "/dev/null"]);
  const count = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
  const added: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(count + settings.length) };
  settings.forEach(([key, value], i) => {
    added[`GIT_CONFIG_KEY_${count + i}`] = key;
    added[`GIT_CONFIG_VALUE_${count + i}`] = value;
  });
  return { ...env, ...added };
}

/**
 * What a checkout has uncommitted, empty when nothing. A nested repository
 * that is checked out counts as uncommitted, because looking for edits inside
 * it would run its programs.
 */
export async function uncommittedChanges(checkout: string, ...args: string[]): Promise<string> {
  const env = await checkoutGitEnv(checkout);
  const git = (...rest: string[]) => run("git", ["-C", checkout, ...rest], { env, maxBuffer: 32 * 1024 * 1024 });
  const { stdout } = await git("status", "--porcelain=v1", "--ignore-submodules=dirty", ...args);
  const { stdout: index } = await git("ls-files", "--stage", "-z");
  const nested: string[] = [];
  for (const entry of index.split("\0")) {
    if (!entry.startsWith("160000 ")) continue;
    const name = entry.slice(entry.indexOf("\t") + 1);
    if (await stat(path.join(checkout, name, ".git")).then(() => true, () => false)) nested.push(` ? ${name}`);
  }
  return [stdout.trim(), ...nested].filter(Boolean).join("\n");
}
