import { usingSandboxDriver } from "./sandbox-usage.js";
import { and, desc, eq, isNull, ne } from "drizzle-orm";
import { features, projects, sandboxes, swarms, type Db } from "@bento/db";
import type { SandboxDriver } from "@bento/sandbox";
import type { AppContext, SandboxDrivers } from "../context.js";
import type { SandboxSelection } from "./sandbox-metrics.js";

/**
 * This process has no driver for the sandbox's provider. Permanent: callers
 * record it and do not retry.
 */
export class SandboxDriverUnavailable extends Error {
  readonly provider: string;

  constructor(provider: string) {
    super(`no ${provider} driver configured on this server`);
    this.name = "SandboxDriverUnavailable";
    this.provider = provider;
  }
}

/**
 * The driver that owns an existing sandbox row. A docker row on a
 * local-process server uses the default driver. An unconfigured provider
 * throws, never falling through to the default.
 */
export function driverForSandbox(drivers: SandboxDrivers, row: { provider: string; id?: string }, ctx?: AppContext): SandboxDriver {
  if (row.provider === "docker" && drivers.default.provider === "local-process") {
    return ctx && row.id ? usingSandboxDriver(ctx, drivers.default, row.id) : drivers.default;
  }
  const driver = drivers.get(row.provider);
  if (!driver) throw new SandboxDriverUnavailable(row.provider);
  return ctx && row.id ? usingSandboxDriver(ctx, driver, row.id) : driver;
}

/**
 * The drivers a new sandbox would be made with. `fallbacks` are asked in turn
 * when `driver` throws, and are empty unless the project is on "auto".
 */
export interface ProvisionDrivers {
  driver: SandboxDriver;
  fallbacks: SandboxDriver[];
  selection: SandboxSelection;
}

/** "auto": a Fly sprite, then a Modal sandbox, each only when this process built it. */
export const AUTO_PROVIDER_ORDER: readonly string[] = ["sprite", "modal"];

export function autoDrivers(drivers: SandboxDrivers): SandboxDriver[] {
  const found: SandboxDriver[] = [];
  for (const provider of AUTO_PROVIDER_ORDER) {
    const driver = drivers.get(provider);
    if (driver) found.push(driver);
  }
  return found;
}

/**
 * What a stored provider setting means (candidateDrivers), decided only here.
 * Null is the deployment default. "auto" is sprite then Modal, only when the
 * default is itself one of those. Any other name is that driver when built,
 * else the default.
 */
function defaultChoice(drivers: SandboxDrivers): ProvisionDrivers {
  return { driver: drivers.default, fallbacks: [], selection: "default" };
}

export function candidateDrivers(drivers: SandboxDrivers, setting: string | null): ProvisionDrivers {
  const byDefault = defaultChoice(drivers);
  if (!setting) return byDefault;
  if (setting === drivers.default.provider) return { ...byDefault, selection: "project" };
  if (setting === "auto") {
    if (!AUTO_PROVIDER_ORDER.includes(drivers.default.provider)) return byDefault;
    const [first, ...rest] = autoDrivers(drivers);
    if (!first) return byDefault;
    return { driver: first, fallbacks: rest, selection: "auto" };
  }
  const named = drivers.get(setting);
  return named ? { driver: named, fallbacks: [], selection: "project" } : byDefault;
}

export function allCandidates(choice: ProvisionDrivers): SandboxDriver[] {
  return [choice.driver, ...choice.fallbacks];
}

/**
 * The drivers a new sandbox on a project would use. A row pinned by hand is
 * honored for every organization.
 */
export async function driversForProject(
  ctx: AppContext,
  project: { sandboxProvider: string | null; ownerId: string },
  _actingUserId: string | null,
): Promise<ProvisionDrivers> {
  return candidateDrivers(ctx.drivers, project.sandboxProvider);
}

export async function driverForProject(
  ctx: AppContext,
  project: { sandboxProvider: string | null; ownerId: string },
  actingUserId: string | null,
): Promise<SandboxDriver> {
  return (await driversForProject(ctx, project, actingUserId)).driver;
}

function existingDrivers(drivers: SandboxDrivers, row: { provider: string }): ProvisionDrivers {
  return { driver: driverForSandbox(drivers, row), fallbacks: [], selection: "existing" };
}

/**
 * The drivers a run on this card provisions with. An existing sandbox row
 * keeps its driver, with no fallback.
 */
export async function driversForProvision(
  db: Db,
  ctx: AppContext,
  featureId: string,
  actingUserId: string | null,
): Promise<ProvisionDrivers> {
  const byDefault = defaultChoice(ctx.drivers);
  const [row] = await db
    .select({ provider: sandboxes.provider })
    .from(sandboxes)
    .where(and(eq(sandboxes.featureId, featureId), ne(sandboxes.status, "destroyed")))
    .orderBy(desc(sandboxes.createdAt))
    .limit(1);
  if (row) return existingDrivers(ctx.drivers, row);

  const [feature] = await db
    .select({ projectId: features.projectId })
    .from(features)
    .where(eq(features.id, featureId))
    .limit(1);
  if (!feature) return byDefault;
  const [project] = await db
    .select({ sandboxProvider: projects.sandboxProvider, ownerId: projects.ownerId })
    .from(projects)
    .where(eq(projects.id, feature.projectId))
    .limit(1);
  if (!project) return byDefault;
  return driversForProject(ctx, project, actingUserId);
}

export async function driverForProvision(
  db: Db,
  ctx: AppContext,
  featureId: string,
  actingUserId: string | null,
): Promise<SandboxDriver> {
  return (await driversForProvision(db, ctx, featureId, actingUserId)).driver;
}

/**
 * The drivers a swarm run provisions with. A live machine keeps its driver
 * with no fallback, and a worker with no machine follows the swarm's
 * (workerDrivers).
 */
export async function driversForSwarmProvision(
  db: Db,
  ctx: AppContext,
  swarm: { id: string; sandboxId: string | null },
  task: { id: string } | null,
  actingUserId: string | null,
): Promise<ProvisionDrivers> {
  const byDefault = defaultChoice(ctx.drivers);
  if (task) {
    const [row] = await db
      .select({ provider: sandboxes.provider })
      .from(sandboxes)
      .where(and(eq(sandboxes.swarmTaskId, task.id), ne(sandboxes.status, "destroyed")))
      .orderBy(desc(sandboxes.createdAt))
      .limit(1);
    if (row) return existingDrivers(ctx.drivers, row);
  }
  // What the project would choose, read only when the answer depends on it.
  const byProject = async (): Promise<ProvisionDrivers> => {
    const [swarmRow] = await db
      .select({ projectId: swarms.projectId })
      .from(swarms)
      .where(eq(swarms.id, swarm.id))
      .limit(1);
    if (!swarmRow) return byDefault;
    const [project] = await db
      .select({ sandboxProvider: projects.sandboxProvider, ownerId: projects.ownerId })
      .from(projects)
      .where(eq(projects.id, swarmRow.projectId))
      .limit(1);
    return project ? driversForProject(ctx, project, actingUserId) : byDefault;
  };

  if (swarm.sandboxId) {
    const [row] = await db
      .select({ provider: sandboxes.provider })
      .from(sandboxes)
      .where(and(eq(sandboxes.id, swarm.sandboxId), ne(sandboxes.status, "destroyed")))
      .limit(1);
    if (row) return task ? workerDrivers(ctx, row, await byProject()) : existingDrivers(ctx.drivers, row);
  }
  const [planner] = await db
    .select({ provider: sandboxes.provider })
    .from(sandboxes)
    .where(
      and(eq(sandboxes.swarmId, swarm.id), isNull(sandboxes.swarmTaskId), ne(sandboxes.status, "destroyed")),
    )
    .orderBy(desc(sandboxes.createdAt))
    .limit(1);
  if (planner) return task ? workerDrivers(ctx, planner, await byProject()) : existingDrivers(ctx.drivers, planner);

  return byProject();
}

/**
 * A worker with no machine: the swarm's provider first, then on "auto" the
 * providers after it. The swarm's own machine never falls back, because its
 * branch exists nowhere else.
 */
function workerDrivers(ctx: AppContext, swarmRow: { provider: string }, byProject: ProvisionDrivers): ProvisionDrivers {
  const first = driverForSandbox(ctx.drivers, swarmRow, ctx);
  if (byProject.selection !== "auto") return { driver: first, fallbacks: [], selection: "existing" };
  const order = allCandidates(byProject);
  const at = order.indexOf(first);
  return { driver: first, fallbacks: at === -1 ? [] : order.slice(at + 1), selection: "existing" };
}

/** The drivers this run provisions with, for a card or a swarm. */
export async function driversForRun(
  db: Db,
  ctx: AppContext,
  subject:
    | { kind: "pipeline"; feature: { id: string } }
    | { kind: "swarm"; swarm: { id: string; sandboxId: string | null }; task: { id: string } | null },
  actingUserId: string | null,
): Promise<ProvisionDrivers> {
  if (subject.kind === "pipeline") return driversForProvision(db, ctx, subject.feature.id, actingUserId);
  return driversForSwarmProvision(db, ctx, subject.swarm, subject.task, actingUserId);
}

/** A registry with one driver as the default, for tests. */
export function singleDriver(driver: SandboxDriver): SandboxDrivers {
  return {
    default: driver,
    get(provider) {
      return provider === driver.provider ? driver : undefined;
    },
    selectable() {
      return driver.provider === "sprite" ? ["sprite"] : [];
    },
  };
}
