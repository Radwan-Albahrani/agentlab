// A stack's running container, found by Compose's labels.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Host } from '../../../entry/host/context.ts';

// The running agent container; under Coolify its project label is the service uuid.
export async function agentContainer(host: Host, agentId: string): Promise<string | undefined> {
  const stack = `agentlab-agent-${agentId}`;
  let project = stack;
  try {
    project = readFileSync(join(host.paths.compose, stack, '.coolify-service-uuid'), 'utf8').trim() || stack;
  } catch {
    project = stack;
  }
  const { out } = await host.run([
    'docker',
    'ps',
    '-q',
    '--filter',
    `label=com.docker.compose.project=${project}`,
    '--filter',
    'label=com.docker.compose.service=agent',
  ]);
  return out.split(/\s+/).find(Boolean);
}
