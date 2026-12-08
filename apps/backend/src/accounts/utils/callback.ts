// A sign-in's localhost redirect, opened inside the container (the owner's browser can't reach it).
import type { Ctx } from '../../entry/accounts/ctx.ts';

export async function openCallback(ctx: Ctx, url: string): Promise<void> {
  const full = url.startsWith('http') ? url : `http://${url}`;
  await ctx.sh.exec(['curl', '-s', '-o', '/dev/null', '--max-time', '20', full], { timeoutMs: 25_000 });
}

// Whether the agent's browser view (noVNC) is up.
export async function browserUp(port = 6080): Promise<boolean> {
  try {
    const connect = Bun.connect({ hostname: '127.0.0.1', port, socket: { data: () => undefined } });
    // a port that swallows the connection (the host's own networking) must not hang the summary
    const timeout = new Promise<never>((_resolve, reject) =>
      setTimeout(() => {
        reject(new Error('timeout'));
      }, 300),
    );
    const socket = await Promise.race([connect, timeout]);
    socket.end();
    return true;
  } catch {
    return false;
  }
}
