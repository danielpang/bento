/**
 * Board, swarm and view. The address always spells the choice out for shared
 * links; localStorage is the fallback for a bare address. Address, then
 * storage, then default.
 */

export type BoardMode = "pipeline" | "swarms";
export type SwarmView = "tree" | "outline";

export const BOARD_MODE_PARAM = "board";
export const SWARM_PARAM = "swarm";
export const VIEW_PARAM = "view";

export const BOARD_MODE_KEY = "bento:boardMode";
export const SWARM_VIEW_KEY = "bento:swarmView";
export const SWARM_RAIL_KEY = "bento:swarmRail";
/** Per project: the swarm you were last in is a fact about that board. */
export function swarmKey(projectId: string): string {
  return `bento:swarm:${projectId}`;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** A storage that is only ever in memory. Tests, and a browser that refuses one. */
export function memoryStorage(seed: Record<string, string> = {}): StorageLike {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
  };
}

/** Reading localStorage throws when site data is blocked, so every use is wrapped. */
export function browserStorage(): StorageLike | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

function read(storage: StorageLike | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function write(storage: StorageLike | null, key: string, value: string): void {
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
  }
}

function isBoardMode(value: string | null): value is BoardMode {
  return value === "pipeline" || value === "swarms";
}

function isSwarmView(value: string | null): value is SwarmView {
  return value === "tree" || value === "outline";
}

/** Pipeline is the default, including for anything unrecognised. */
export function resolveBoardMode(search: string, stored: string | null): BoardMode {
  const asked = new URLSearchParams(search).get(BOARD_MODE_PARAM);
  if (isBoardMode(asked)) return asked;
  if (isBoardMode(stored)) return stored;
  return "pipeline";
}

export function readBoardMode(search: string, storage: StorageLike | null): BoardMode {
  return resolveBoardMode(search, read(storage, BOARD_MODE_KEY));
}

export function rememberBoardMode(storage: StorageLike | null, mode: BoardMode): void {
  write(storage, BOARD_MODE_KEY, mode);
}

export function resolveSwarmView(search: string, stored: string | null): SwarmView {
  const asked = new URLSearchParams(search).get(VIEW_PARAM);
  if (isSwarmView(asked)) return asked;
  if (isSwarmView(stored)) return stored;
  return "tree";
}

export function readSwarmView(search: string, storage: StorageLike | null): SwarmView {
  return resolveSwarmView(search, read(storage, SWARM_VIEW_KEY));
}

export function rememberSwarmView(storage: StorageLike | null, view: SwarmView): void {
  write(storage, SWARM_VIEW_KEY, view);
}

/** Open by default, remembered once for all swarms, never in the address. */
export function readRailOpen(storage: StorageLike | null): boolean {
  return read(storage, SWARM_RAIL_KEY) !== "closed";
}

export function rememberRailOpen(storage: StorageLike | null, open: boolean): void {
  write(storage, SWARM_RAIL_KEY, open ? "open" : "closed");
}

/**
 * Checked against the project's list: a remembered id may be deleted or
 * another project's. Archived swarms open by id but are never the fallback.
 */
export function resolveSwarmId(
  search: string,
  stored: string | null,
  swarms: { id: string; archivedAt: string | null; createdAt: string }[],
): string | null {
  const asked = new URLSearchParams(search).get(SWARM_PARAM);
  if (asked && swarms.some((swarm) => swarm.id === asked)) return asked;
  if (stored && swarms.some((swarm) => swarm.id === stored)) return stored;
  const live = swarms.filter((swarm) => swarm.archivedAt === null);
  return live.length > 0 ? live[live.length - 1]!.id : null;
}

export function readSwarmId(
  search: string,
  storage: StorageLike | null,
  projectId: string,
  swarms: { id: string; archivedAt: string | null; createdAt: string }[],
): string | null {
  return resolveSwarmId(search, read(storage, swarmKey(projectId)), swarms);
}

export function rememberSwarmId(storage: StorageLike | null, projectId: string, swarmId: string): void {
  write(storage, swarmKey(projectId), swarmId);
}

/**
 * Keeps every other parameter and writes defaults out, so a link opens the
 * same for everyone.
 */
export function boardSearch(
  search: string,
  next: { mode?: BoardMode; swarmId?: string | null; view?: SwarmView },
): string {
  const params = new URLSearchParams(search);
  if (next.mode) params.set(BOARD_MODE_PARAM, next.mode);
  if (next.swarmId !== undefined) {
    if (next.swarmId) params.set(SWARM_PARAM, next.swarmId);
    else params.delete(SWARM_PARAM);
  }
  if (next.view) params.set(VIEW_PARAM, next.view);
  const text = params.toString();
  return text ? `?${text}` : "";
}

export function boardHref(
  pathname: string,
  search: string,
  next: { mode?: BoardMode; swarmId?: string | null; view?: SwarmView },
): string {
  return `${pathname}${boardSearch(search, next)}`;
}
