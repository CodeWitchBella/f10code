/**
 * Whether F10 may pair with or connect to another machine directly, over HTTP and WebSocket. It may
 * not: other machines are reached end-to-end encrypted only, and upstream's direct code stays in the
 * tree behind this. Never set it from a flag, setting, URL, environment variable or release channel.
 */
export const DIRECT_CONNECTIONS: boolean = false;
