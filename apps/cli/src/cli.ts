#!/usr/bin/env node
import { HELP, parseCliOptions, type CliOptions } from "./cli-options.js";
import { cliVersion } from "./version.js";
import {
  runAgents,
  runLogin,
  runMcp,
  runPipeline,
  runRepos,
  runRunner,
  runServe,
  runSessions,
  runSpend,
} from "./headless.js";

let options: CliOptions;
try {
  options = parseCliOptions(process.argv.slice(2));
} catch (err) {
  // Just the problem and a pointer, not the full help.
  console.error(`${(err as Error).message}`);
  console.error("Run bento --help for usage.");
  process.exit(2);
}

if (options.version) {
  console.log(cliVersion());
  process.exit(0);
}

if (options.help || options.command === "help") {
  console.log(HELP);
  process.exit(0);
}

if (options.command === "update") {
  try {
    const { runUpdate } = await import("./update.js");
    await runUpdate();
  } catch (error) {
    console.error(`Update failed: ${(error as Error).message}`);
    process.exitCode = 1;
  }
} else if (options.command === "uninstall") {
  try {
    const { runUninstall } = await import("./uninstall.js");
    await runUninstall();
  } catch (error) {
    console.error(`Uninstall failed: ${(error as Error).message}`);
    process.exitCode = 1;
  }
} else if (options.command === "serve") {
  await runServe(options);
} else if (options.command === "runner") {
  await runRunner(options);
} else if (options.command === "login") {
  await runLogin(options);
} else if (options.command === "repos") {
  await runRepos(options);
} else if (options.command === "agents") {
  await runAgents(options);
} else if (options.command === "pipeline") {
  await runPipeline(options);
} else if (options.command === "spend") {
  await runSpend(options);
} else if (options.command === "sessions") {
  await runSessions(options);
} else if (options.command === "swarm") {
  console.error("Swarms are not available in the terminal. Open them in the Bento app.");
  process.exitCode = 1;
} else if (options.command === "mcp") {
  await runMcp(options);
}
