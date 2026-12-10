// The most one file may weigh going out through the outbox or coming in to an agent over a chat app.
export const OUTBOX_FILE_MAX = 50 * 1024 * 1024;
export const OUTBOX_FILE_MAX_MB = OUTBOX_FILE_MAX / 1024 / 1024;
