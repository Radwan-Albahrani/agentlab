// What the hub, its web app and the frontend server agree on for the T3 desktop's custom frontend (no Zod, so the web
// app imports it).

// The origin the desktop app serves a custom frontend under; the only parent the hub is framed by (in embed mode).
export const T3_APP_ORIGIN = 't3code://app';
// `?embed=t3` on any hub page hides the hub's own chrome (the T3 fork frames the page in its own).
export const EMBED_PARAM = 'embed';
export const EMBED_VALUE = 't3';
// Where the T3 fork asks the hub, cross-origin and read-only.
export const T3_THREAD_PATH = '/api/t3/thread';
export const BUILD_STATES = ['off', 'none', 'building', 'ready', 'failed'] as const;
