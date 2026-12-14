/**
 * The one worker cap for the dialog and the server. Ten, because workers land
 * one at a time through one merge queue.
 */
export const MAX_SWARM_WORKERS = 10;

/** The goal is stored as text and sent to the planner as its opening brief. */
export const MAX_SWARM_GOAL_CHARS = 100_000;

/** Plan depth: 1 means the planner writes the whole tree, more allows sub planners. */
export const MAX_PLAN_DEPTH = 3;

/**
 * Plan sources (an uploaded file or a fetched page) allowed at creation. The
 * dialog and the route refuse the same set.
 */
export const MAX_SWARM_PLAN_SOURCES = 20;

export const MAX_SWARM_PLAN_SOURCE_CHARS = 300_000;

/** Characters of text every plan source of one swarm may hold together. */
export const MAX_SWARM_PLAN_CHARS = 1_000_000;

export const MAX_SWARM_PLAN_SOURCE_NAME_CHARS = 240;

/** Bytes per PDF or image source, and for a swarm's binary sources together. */
export const MAX_SWARM_PLAN_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_SWARM_PLAN_BYTES = 30 * 1024 * 1024;
