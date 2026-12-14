import { ProvisionRefused, SandboxProvisionError } from "./sandbox-provision.js";

/**
 * Whose failure ended a run when it was not the work's: "bento" is this
 * server, "sandbox" the machine, and neither is billed. A failure with no
 * fault is billed. Decided where the failure is caught, never read back from
 * the run record's sentence.
 */
export type RunFault = "bento" | "sandbox";

/** Whether a run that ended this way counts toward agent hours. */
export function isBillable(outcome: { ok: boolean; fault?: RunFault | undefined }): boolean {
  return outcome.ok || outcome.fault === undefined;
}

/**
 * Whose fault a provision that made no machine was. The provider's failure is
 * the sandbox's. The project's, and a ProvisionRefused before any provider
 * was asked, are billed. Anything else threw in this server and is Bento's.
 */
export function provisionFault(err: unknown): RunFault | undefined {
  if (err instanceof SandboxProvisionError) return err.blame === "project" ? undefined : "sandbox";
  if (err instanceof ProvisionRefused) return undefined;
  return "bento";
}
