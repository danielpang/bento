/**
 * Local Bento is always "open". Hosted answers "waitlist" off its flag, and
 * "unavailable" when the flag cannot be read, which is neither a yes nor a
 * no.
 */
export type SwarmAccessState = "open" | "waitlist" | "unavailable";
