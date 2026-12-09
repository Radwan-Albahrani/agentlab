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
