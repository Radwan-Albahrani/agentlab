// Home's first day card: which steps a person sees, that each goes for good once done or skipped, that someone already
// set up never sees it, and that it is only ever about the viewer's own agent.
import { beforeEach, expect, test } from 'bun:test';
import type { AgentFirstDay } from '@agentlab/core/first-day';
import type { FirstDay } from '@agentlab/core/hub-first-day';
import { get, post, proved, testHub, useMode, type TestHub } from '#tests/backend/support/hub/harness.ts';

const SARA = proved('sara@example.com');
const ADMIN = proved('admin@example.com', '1');
const NEW: AgentFirstDay = { github: true, projects: 0, adding: [], kits: [] };
const KIT = { repo: 'acme/web', reviews: 6, making: false, why: '' };
const SUB = { endpoint: 'https://push.example.com/s', keys: { p256dh: 'x'.repeat(87), auth: 'x'.repeat(22) } };

let t: TestHub;
beforeEach(() => {
  t = testHub();
  useMode(t, 'cloudflare-access');
  t.up.firstDay['sara'] = NEW;
});

const card = async (who = SARA) => (await get(t, '/api/first-day', who)).json as FirstDay;
// the agent's answer is kept a moment: a change to it is seen once that is dropped
const agentSays = (now: Partial<AgentFirstDay>) => {
  t.up.firstDay['sara'] = { ...NEW, ...now };
  t.hub.agents.forget('sara');
};

test('a new person sees repositories and notifications, and no QA step before there are reviews', async () => {
  const d = await card();
  expect(d.agent).toBe('sara');
  expect(d.repos).toEqual({ github: true, adding: [] });
  expect(d.notifications?.device).toBe(false);
  expect(d.qa).toBeNull();
});

test('signed out of GitHub, the sign-in is the one step, until skipped', async () => {
  agentSays({ github: false });
  const d = await card();
  expect(d.repos).toEqual({ github: false, adding: [] });
  expect(d.notifications).toBeNull();
  await post(t, '/api/first-day/skip', { step: 'repos' }, SARA);
  const after = await card();
  expect(after.repos).toBeNull();
  expect(after.notifications).not.toBeNull();
});

test('the repositories step goes once all picked are added, and stays gone', async () => {
  await card();
  agentSays({
    projects: 1,
    adding: [
      { repo: 'acme/web', state: 'done', why: '' },
      { repo: 'acme/api', state: 'failed', why: 'no' },
    ],
  });
  expect((await card()).repos?.adding).toHaveLength(2);
  agentSays({ projects: 2, adding: [{ repo: 'acme/web', state: 'done', why: '' }] });
  expect((await card()).repos).toBeNull();
  agentSays({});
  expect((await card()).repos).toBeNull();
});

test('a person with projects and a device for notifications never sees it, not even the QA step later', async () => {
  await post(t, '/api/push/subscribe', { subscription: SUB }, SARA);
  agentSays({ projects: 3 });
  expect((await card()).agent).toBe('');
  agentSays({ projects: 3, kits: [KIT] });
  expect((await card()).agent).toBe('');
});

test('the QA step comes once a repository has reviews, and Skip ends it', async () => {
  await post(t, '/api/first-day/skip', { step: 'repos' }, SARA);
  await post(t, '/api/first-day/skip', { step: 'notifications' }, SARA);
  expect((await card()).agent).toBe('');
  agentSays({ kits: [KIT] });
  expect((await card()).qa).toEqual({ kits: [KIT] });
  await post(t, '/api/first-day/skip', { step: 'qa' }, SARA);
  expect((await card()).agent).toBe('');
});

test('an agent that does not answer shows nothing and settles nothing', async () => {
  t.up.down.add('sara');
  expect((await card()).agent).toBe('');
  t.up.down.delete('sara');
  agentSays({});
  expect((await card()).repos).not.toBeNull();
});

test('an admin sees their own agent only, and no one else’s repositories', async () => {
  t.up.firstDay['sara'] = { ...NEW, adding: [{ repo: 'acme/secret', state: 'queued', why: '' }] };
  const d = await card(ADMIN);
  expect(d.agent).toBe('admin');
  expect(JSON.stringify(d)).not.toContain('acme/secret');
  expect((await get(t, '/api/agents/sara/repos', ADMIN)).status).not.toBe(200);
  expect((await post(t, '/api/agents/sara/repos', { repos: ['acme/web'] }, ADMIN)).status).not.toBe(200);
  expect(t.up.acts.filter((a) => a.path === '/api/repos')).toEqual([]);
});

test('the owner picks repositories for their agent', async () => {
  expect((await post(t, '/api/agents/sara/repos', { repos: ['acme/web'] }, SARA)).status).toBe(200);
  expect(t.up.acts.at(-1)).toEqual({ agent: 'sara', path: '/api/repos', body: { repos: ['acme/web'] } });
  expect((await post(t, '/api/agents/sara/repos', { repos: ['--upload-pack=x'] }, SARA)).status).not.toBe(200);
});
