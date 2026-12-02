// The stack's queue connection: AGENTLAB_QUEUE names its Valkey unix socket.
import type { ConnectionOptions } from 'bullmq';

export const QUEUE_ENV = 'AGENTLAB_QUEUE';
export const PREFIX = 'agentlab';

export function connection(socket: string | undefined = process.env[QUEUE_ENV]): ConnectionOptions {
  if (!socket) throw new Error(`${QUEUE_ENV} is not set: it names the stack's queue socket`);
  // null: a worker's blocking reads wait for the server instead of failing after a few retries
  return { path: socket, maxRetriesPerRequest: null };
}
