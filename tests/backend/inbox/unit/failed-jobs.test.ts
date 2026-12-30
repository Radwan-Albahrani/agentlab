// Which of the host's failed jobs ask something of the owner.
import { expect, test } from 'bun:test';
import type { JobView } from '@agentlab/core/jobs';
import { needs } from '#backend/src/features/inbox/index.ts';
import { testHub, viewAs } from '#tests/backend/support/hub/harness.ts';

const failed = (queue: string, title: string) =>
  ({ queue, id: title, title, state: 'failed', createdAt: 1, finishedAt: 2, failedReason: 'exit 1' }) as JobView;

test("an agent's failed build is its agent's to go on from, the host's own failed job is a row", async () => {
  const t = testHub();
  const found = needs(viewAs(t).ctx, {
    summaries: new Map(),
    comps: [],
    chats: new Map(),
    snapshot: await t.hub.host.snapshot(),
    docket: null,
    failed: {
      agents: new Map(),
      host: [failed('host-builds', 'Build app'), failed('host', 'Clean up disk space')],
      asks: [],
      companions: [],
    },
    phone: null,
    watches: new Map(),
  });
  const titles = found.map((n) => n.title).filter((title) => title.endsWith(' failed'));
  expect(titles).toEqual(['Clean up disk space failed']);
});
