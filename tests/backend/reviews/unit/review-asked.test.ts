import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { ReviewsBoxService } from '#backend/src/features/reviews/index.ts';
import { brief, post, type AskedDeps } from '#backend/src/features/reviews/utils/asked.ts';
import { OWN_MARK } from '#backend/src/features/github/index.ts';
import { brief as runBrief } from '#backend/src/features/reviews/utils/plan.ts';
import { REVIEW_MARK } from '@agentlab/platform/review/brief';
import { fixed } from '@agentlab/platform/review/triage';

const HEAD = 'a'.repeat(40);
const scale = { option: 'effort', levels: ['low', 'medium', 'high'], default: 'medium' };
const chosen = (model: string) => ({ model, effort: scale, level: null });
const tmp = mkdtempSync(join(tmpdir(), 'review-asked-'));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

interface Sent {
  path: string;
  body: Record<string, unknown>;
}

// GitHub as `gh api` answers it, with what was written to it.
function github() {
  const pr = { head: HEAD, fork: false, state: 'open' };
  const sent: Sent[] = [];
  const threads: unknown[] = [];
  const reviews: unknown[] = [];
  const answer = (method: string, path: string, body: Record<string, unknown>): unknown => {
    if (path === 'user') return { login: 'sam' };
    if (path === 'graphql') {
      if (String(body['query']).startsWith('mutation')) {
        sent.push({ path, body });
        return { data: {} };
      }
      const files = { nodes: [{ path: 'src/a.ts', additions: 2, deletions: 0, changeType: 'MODIFIED' }] };
      return { data: { repository: { pullRequest: { reviewThreads: { nodes: threads }, changedFiles: 1, files } } } };
    }
    if (method !== 'GET') {
      sent.push({ path, body });
      return { html_url: `https://example.com/${sent.length}` };
    }
    if (path.includes('/files?')) return [{ filename: 'src/a.ts', patch: '@@ -1,1 +1,3 @@\n a\n+b\n+c' }];
    if (path.includes('/reviews?')) return reviews;
    if (path.includes('/comments?')) return [];
    return {
      title: 'Fix the thing',
      body: 'Details',
      html_url: 'https://github.com/acme/api/pull/7',
      user: { login: 'kim' },
      state: pr.state,
      head: { sha: pr.head, ref: 'fix', repo: { full_name: pr.fork ? 'kim/api' : 'acme/api' } },
      base: { sha: 'b'.repeat(40), ref: 'main', repo: { id: 1 } },
    };
  };
  const gh: AskedDeps['gh'] = (args, input) =>
    Promise.resolve({
      code: 0,
      out: JSON.stringify(answer(args[2] ?? '', args[3] ?? '', input ? (JSON.parse(input) as never) : {})),
    });
  return { pr, sent, threads, reviews, gh };
}

let hub: ReturnType<typeof github>;
let d: AskedDeps;

beforeEach(async () => {
  hub = github();
  const workspace = mkdtempSync(join(tmp, 'w-'));
  d = {
    workspace,
    gh: hub.gh,
    git: () => Promise.resolve({ code: 0, stdout: 'git@github.com:acme/api.git\n' }),
    box: await Effect.runPromise(
      ReviewsBoxService.use((s) => Effect.succeed(s.plain)).pipe(Effect.provide(ReviewsBoxService.layer)),
    ),
    rung: () => Promise.resolve(null),
    tiers: () =>
      Promise.resolve({
        instance: 'claude',
        driver: 'claude',
        default: null,
        tiers: { quick: chosen('m-quick'), standard: chosen('m-standard'), deep: chosen('m-deep') },
        auto: { quick: true, standard: true, deep: true },
        top: null,
        models: [],
      }),
    reviews: () => 'standard',
    now: () => Date.now(),
  };
});

const folder = (): string => join(d.workspace, '.reviews', readdirSync(join(d.workspace, '.reviews'))[0] ?? '');

async function reviewed(data: Record<string, unknown>): Promise<string> {
  await brief(d, 'acme/api#7', '/workspace/api');
  writeFileSync(join(folder(), 'review.json'), JSON.stringify({ head: HEAD, findings: [], threads: [], ...data }));
  return folder();
}

const FINDING = { title: 'Reject b', severity: 'blocking', path: 'src/a.ts', line: 2, body: 'It breaks.' };

describe('asking for a review', () => {
  test('writes the brief and hands back a marked task on the sized model, in a worktree of the project', async () => {
    const text = await brief(d, 'https://github.com/acme/api/pull/7', '/workspace/api');
    expect(text).toContain('target.model "m-standard"');
    expect(text).toContain('isolation "worktree"');
    expect(text).toContain(`brief.md and follow it: it is your whole task.\n\n${REVIEW_MARK}`);
    expect(text).toContain(`review-pr post acme/api#7 ${HEAD}`);
    const written = readFileSync(join(folder(), 'brief.md'), 'utf8');
    expect(written).toContain('The chat that asked for this review posts it on GitHub as the person');
    expect(written).toContain('This chat runs in a fresh worktree of /workspace/api');
    expect(written).toContain('qa.md');
    expect(written).not.toContain('there is no qa.md');
    expect(written).not.toContain('.token');
    expect(written).not.toContain('companion');
  });

  test('clones when the chat is elsewhere', async () => {
    d.git = () => Promise.resolve({ code: 128, stdout: '' });
    const text = await brief(d, 'acme/api#7', '/workspace');
    expect(text).not.toContain('isolation');
    expect(readFileSync(join(folder(), 'brief.md'), 'utf8')).toContain('so clone it: `git init');
  });

  test('a fork or a closed PR is refused before anything is prepared', async () => {
    hub.pr.fork = true;
    const refused = () => brief(d, 'acme/api#7', '/workspace').catch(String);
    expect(await refused()).toContain('fork');
    hub.pr.fork = false;
    hub.pr.state = 'closed';
    expect(await refused()).toContain('not open');
    expect(existsSync(join(d.workspace, '.reviews'))).toBe(false);
  });
});

describe('posting it', () => {
  test('a comment review by the person on the reviewed commit, marked, with the QA report; once', async () => {
    const box = await reviewed({ findings: [FINDING], qa: { verdict: 'fail', report: 'qa.md' } });
    writeFileSync(join(box, 'qa.md'), '**QA** · 0 of 1 claims pass');
    const said = await post(d, 'acme/api#7', HEAD);
    expect(said).toContain('1 finding (1 blocking)');
    const review = hub.sent.find((s) => s.path.endsWith('/reviews'));
    expect(review?.body).toMatchObject({ commit_id: HEAD, event: 'COMMENT' });
    expect(JSON.stringify(review?.body['comments'])).toContain(OWN_MARK);
    const qa = hub.sent.find((s) => s.path.endsWith('/comments'));
    expect(String(qa?.body['body'])).toContain(OWN_MARK);
    const count = hub.sent.length;
    expect(await post(d, 'acme/api#7', HEAD)).toContain('Already posted');
    expect(hub.sent).toHaveLength(count);
  });

  test('a head that moved is not posted on', async () => {
    await reviewed({ findings: [FINDING] });
    hub.pr.head = 'c'.repeat(40);
    await expect(post(d, 'acme/api#7', HEAD)).rejects.toThrow('moved');
    expect(hub.sent).toHaveLength(0);
  });

  test('a commit that was not reviewed is refused', async () => {
    await reviewed({});
    await expect(post(d, 'acme/api#7', 'd'.repeat(40))).rejects.toThrow('no finished review');
  });

  test('only its own marked threads are settled, never the person’s or a colleague’s', async () => {
    const thread = (id: string, login: string, body: string) => ({
      id,
      isResolved: false,
      isOutdated: false,
      path: 'src/a.ts',
      line: 2,
      comments: { nodes: [{ id: `c-${id}`, author: { login }, body }] },
    });
    hub.threads.push(
      thread('own', 'sam', `x\n\n${OWN_MARK}`),
      thread('hand', 'sam', 'my own note'),
      thread('theirs', 'kim', `x\n\n${OWN_MARK}`),
    );
    const fixedNow = ['own', 'hand', 'theirs'].map((id) => ({ id, action: 'fixed', note: 'done' }));
    await reviewed({ threads: fixedNow });
    await post(d, 'acme/api#7', HEAD);
    const resolved = hub.sent.filter((s) => String(s.body['query']).includes('resolveReviewThread'));
    expect(resolved.map((s) => (s.body['variables'] as { id: string }).id)).toEqual(['own']);
  });

  test('a clean review is a thumbs up, as the companion does', async () => {
    await reviewed({ qa: { verdict: 'skipped' } });
    await post(d, 'acme/api#7', HEAD);
    expect(hub.sent.map((s) => s.path)).toEqual(['repos/acme/api/issues/7/reactions'].map((p) => `/${p}`));
  });
});

test('a Docket run’s brief asks for the same files and no longer says there is no qa.md', () => {
  const text = runBrief({
    pr: { repo: 'acme/api', number: 7, url: 'https://github.com/acme/api/pull/7' },
    issue: { identifier: 'AGE-1', title: 'Fix login' },
    box: '/box',
    plan: fixed('standard'),
    models: { quick: chosen('q'), standard: chosen('s'), deep: chosen('d') },
  });
  expect(text).not.toContain('there is no qa.md');
  expect(text).toContain('Write /box/qa.md when QA ran');
  expect(text).toContain('"verdict": "approve" | "changes"');
  expect(text).toContain('How a finding reads');
});
