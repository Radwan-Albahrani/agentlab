import { errorText } from '@agentlab/platform/utils/text';
// Before anything is shown, the public address is tried the way the agent will use it: an MCP initialize with the
// token must open a session, and the same request without it must be refused.

export interface Checked {
  ok: boolean;
  why: string; // what failed, in the person's words; '' when ok
  at: number;
}

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'agentlab-local-check', version: '1' },
  },
});

async function initialize(address: string, token: string, timeoutMs: number) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (token) headers['authorization'] = `Bearer ${token}`;
  const res = await fetch(address, {
    method: 'POST',
    headers,
    body: INITIALIZE,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  const session = res.headers.get('mcp-session-id');
  // the check's own session is closed at once, and the server process it started with it
  if (session) {
    await fetch(address, {
      method: 'DELETE',
      headers: { ...headers, 'mcp-session-id': session },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }
  return { status: res.status, initialized: res.ok && text.includes('"serverInfo"') };
}

const reason = (e: unknown) => errorText(e);

export async function checkAddress(
  address: string,
  token: string,
  { tries = 10, timeoutMs = 180_000, pauseMs = 3000 } = {},
): Promise<Checked> {
  const at = Date.now();
  let why = '';
  // a fresh tunnel's name can take a few seconds to resolve everywhere
  for (let i = 0; i < tries; i += 1) {
    try {
      const withToken = await initialize(address, token, timeoutMs);
      if (!withToken.initialized) {
        why =
          withToken.status === 401
            ? 'the server turned its own token down'
            : `the address answered ${withToken.status}, not an MCP server`;
      } else {
        const without = await initialize(address, '', 30_000);
        if (without.status === 401) return { ok: true, why: '', at };
        return { ok: false, why: `without the token it answered ${without.status}, not 401: refusing to go on`, at };
      }
    } catch (e) {
      why = `nothing answers at ${address}: ${reason(e)}`;
    }
    if (i < tries - 1) await Bun.sleep(pauseMs);
  }
  return { ok: false, why, at };
}
