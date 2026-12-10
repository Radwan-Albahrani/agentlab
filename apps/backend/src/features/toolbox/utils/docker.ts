// The Docker proxy's options: where clients connect, where the engine listens, and how long it may idle.
export interface Options {
  socket: string; // DOCKER_HOST: where clients connect
  engine: string; // where the engine listens
  idleS: number;
  startWaitMs: number;
}

export function defaults(env: Record<string, string | undefined> = process.env): Options {
  return {
    socket: '/run/user/1000/docker.sock',
    engine: '/run/user/1000/dockerd.sock',
    idleS: Number(env['DOCKER_IDLE_MINUTES'] || 15) * 60,
    startWaitMs: 60_000,
  };
}
