// A batch as a flow: a parent job that runs once its children are done. A flow doesn't apply a queue's default job
// options, so each job it adds carries JOB_DEFAULTS (retries, backoff, retention) plus its own.
import { FlowProducer, type ConnectionOptions, type FlowJob } from 'bullmq';
import { PREFIX } from './connection.ts';
import { JOB_DEFAULTS } from './defaults.ts';

function withDefaults(job: FlowJob): FlowJob {
  return {
    ...job,
    opts: { ...JOB_DEFAULTS, ...job.opts },
    ...(job.children ? { children: job.children.map(withDefaults) } : {}),
  };
}

// Adds the parent and its children in one step; closes its connection when done.
export async function addFlow(connection: ConnectionOptions, flow: FlowJob): Promise<void> {
  const producer = new FlowProducer({ connection, prefix: PREFIX });
  try {
    await producer.add(withDefaults(flow));
  } finally {
    await producer.close();
  }
}
