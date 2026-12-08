// An agent's Accounts app as the host asks it (contracts' `runtime`, about its T3): inside the agent's container
// through docker exec, where it listens on loopback, or the host agent's on the host's side of the edge network. The
// host never opens a T3 database itself.
import { join } from 'node:path';
import type { Call, Input, Output } from '@agentlab/core';
import { KEY_HEADER, KEYS_DIR, PORT } from '@agentlab/core/accounts';
import { HOST_AGENT_ADDRESS } from '@agentlab/platform/cluster';
import { readText } from '@agentlab/platform/files';
import { answer, curl } from '@agentlab/platform/rpc/curl';
import type { Host } from './context.ts';

export const ASK_S = 60;

// `agentId`'s Accounts app in container `cid`, or the host agent's with none: its answer, or the CallError it gave.
export async function askAccounts<C extends Call>(
  host: Host,
  agentId: string,
  cid: string | null,
  spec: C,
  input: Input<C>,
): Promise<Output<C>> {
  const key = /^[\w-]+$/.test(agentId) ? (readText(join(host.paths.secrets, KEYS_DIR, `${agentId}.key`)) ?? '') : '';
  const base = cid ? `http://127.0.0.1:${PORT}` : `http://${HOST_AGENT_ADDRESS}:${PORT}`;
  const asked = curl(spec, input, base, { [KEY_HEADER]: key.trim() }, ASK_S);
  const argv = cid ? ['docker', 'exec', '-i', '-u', 'agent', cid, ...asked.argv] : asked.argv;
  const { code, out } = await host.run(argv, { timeoutMs: (ASK_S + 5) * 1000, stdin: asked.stdin });
  return answer(spec, code, out);
}
