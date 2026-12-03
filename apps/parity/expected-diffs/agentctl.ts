import { ABSENT, expectedDiffs } from '../src/index.ts';

const QUEUE = 'every TS stack has its own Valkey for its BullMQ queues';
const DOCKET = 'Docket is a stack of its own, which the hub reaches';
const CORE = '["compose/agentlab-core/docker-compose.yml"]';
const COMPANION = '["compose/agentlab-companion-*/docker-compose.yml"]';

// agentctl reads cluster.toml, names its mistakes and lists exactly as the Python one; what it renders differs only by
// the stacks' queues and Docket, and by the hash of each file that changed with them.
export default expectedDiffs([
  { path: `${CORE}.services.queue`, why: QUEUE, python: ABSENT },
  { path: `${COMPANION}.services.queue`, why: QUEUE, python: ABSENT },
  { path: `${CORE}.services.hub.environment.AGENTLAB_QUEUE`, why: QUEUE, python: ABSENT, ts: '/queue/valkey.sock' },
  {
    path: `${COMPANION}.services.companion.environment.AGENTLAB_QUEUE`,
    why: QUEUE,
    python: ABSENT,
    ts: '/queue/valkey.sock',
  },
  {
    path: '["compose/agentlab-agent-*/docker-compose.yml"].services.agent.environment.AGENTLAB_QUEUE',
    why: "the agent's queue socket, served inside its container",
    python: ABSENT,
    ts: '/run/agent/queue.sock',
  },
  { path: `${CORE}.services.hub.volumes`, why: `${QUEUE} (its folder mounted at /queue)` },
  { path: `${COMPANION}.services.companion.volumes`, why: `${QUEUE} (its folder mounted at /queue)` },
  { path: '["compose/agentlab-docket/docker-compose.yml"]', why: 'Docket has no Python twin', python: ABSENT },
  { path: `${CORE}.services.hub.environment.HUB_DOCKET`, why: DOCKET, python: ABSENT, ts: 'http://docket:8080' },
  { path: `${CORE}.services.hub.networks.agentlab-docket`, why: DOCKET, python: ABSENT },
  { path: `${CORE}.networks.agentlab-docket`, why: DOCKET, python: ABSENT },
  {
    path: `${CORE}.services.hub.environment.PYTHONUNBUFFERED`,
    why: 'the hub is not Python any more',
    python: '1',
    ts: ABSENT,
  },
  {
    path: '["compose/*/docker-compose.yml"].services.*.labels["agentlab.rendered"]',
    why: 'the hash of a file that changed',
  },
]);
