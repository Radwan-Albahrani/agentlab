// The internet reading the backend's features ask (@agentlab/platform/io/online), as one object a test can spy on.
import * as platform from '@agentlab/platform/io/online';

export const network = {
  online: (): Promise<boolean> => platform.online(),
  offline: (error: unknown): Promise<boolean> => platform.offline(error),
};

export const { networkError } = platform;
