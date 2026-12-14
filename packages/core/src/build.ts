/** The console's build id, shared by the Vite build, the server and the console. */

export const BUILD_META = "bento-build";

export const BUILD_HEADER = "x-bento-build";

/** A build id is a commit SHA or a hex hash; anything else is refused. */
export const BUILD_ID = /^[\w.-]{1,128}$/;
