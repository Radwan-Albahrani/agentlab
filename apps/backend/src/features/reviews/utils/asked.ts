// A review asked for in a T3 chat: its brief and folder, and the finished review posted as the person. Nothing is kept
// but the folder: <workspace>/.reviews/review-<repo>-<number>-<second>/.
import { join } from 'node:path';
import type { ModelSettings, Resolved } from '@agentlab/core/models';
import { prRef, prUrl, type PrRef } from '@agentlab/core/pull-rules';
import { marked, modelsOf, onModel } from '@agentlab/platform/review/brief';
import { reviewFolder } from '@agentlab/platform/review/kit';
import * as triage from '@agentlab/platform/review/triage';
import { isRecord, pyStr as str } from '@agentlab/platform/utils/json';
import { DAY_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { OWN_MARK, ownGitHub, type GhRun, type GitHub } from '@/features/github/index.ts';
import type { BoxPlain } from '../box.service.ts';
import { commentedFiles, openThreads, postQa, settleThreads } from './github-post.ts';
import { size } from './plan.ts';
import { checkout, intro, prMd, reviewBrief } from './prompts.ts';
import * as pulls from './pulls.ts';
import * as report from './report.ts';

const KEPT_MS = 14 * DAY_MS; // how long a review's folder stays

export interface AskedDeps {
  workspace: string;
  gh: GhRun;
  git: (args: string[]) => Promise<{ code: number; stdout: string }>;
  box: BoxPlain;
  rung: triage.Ask; // one call to a rung of the review ladder
  tiers: () => Promise<Resolved | undefined>;
  reviews: () => ModelSettings['uses']['reviews'];
  now: () => number;
}

const root = (d: AskedDeps): string => join(d.workspace, '.reviews');

function refOf(text: string): PrRef {
  const ref = prRef(text);
  if (!ref) throw new Error(`not a pull request: ${text} (give its link or owner/repo#N)`);
  return ref;
}

// The commit of the person's own latest review posted this way, '' with none.
async function postedAt(app: GitHub, ref: PrRef): Promise<string> {
  const me = await app.slug();
  const all = await app.pages<{ user?: { login?: string } | null; commit_id?: string; body?: string | null }>(
    `/repos/${ref.repo}/pulls/${ref.number}/reviews`,
    null,
  );
  return all.findLast((r) => r.user?.login === me && (r.body ?? '').includes(OWN_MARK))?.commit_id ?? '';
}

async function isCheckoutOf(d: AskedDeps, cwd: string, repo: string): Promise<boolean> {
  const got = await d.git(['-C', cwd, 'remote', 'get-url', 'origin']);
  const url = got.stdout
    .trim()
    .replace(/\/$/, '')
    .replace(/\.git$/, '')
    .toLowerCase();
  const name = repo.toLowerCase();
  return got.code === 0 && (url.endsWith(`github.com/${name}`) || url.endsWith(`github.com:${name}`));
}

// The PR as a review starts from it; refused before any of its code runs when it is over or from a fork.
async function factsOf(app: GitHub, ref: PrRef): Promise<pulls.Facts> {
  const f = await pulls.facts(app, ref.repo, ref.number);
  if (f.state !== 'open') throw new Error(`${ref.repo}#${ref.number} is not open: nothing to review`);
  if (f.fork) throw new Error('it comes from a fork; only branches of the repository itself are run here');
  return f;
}

// What the command prints: the review's brief written to its folder, and how to start the chat that does it.
export async function brief(d: AskedDeps, pr: string, cwd: string): Promise<string> {
  const ref = refOf(pr);
  const app = ownGitHub(d.gh);
  const f = await factsOf(app, ref);
  const before = await postedAt(app, ref);
  for (const old of d.box.entries(root(d)))
    if (d.now() - old.writtenMs > KEPT_MS) d.box.remove(join(root(d), old.name));
  const box = join(root(d), `${reviewFolder(f.repo, f.number)}-${Math.floor(d.now() / SECOND_MS)}`);
  d.box.make(box);
  d.box.write(join(box, 'pr.md'), prMd(f));
  d.box.write(join(box, 'threads.json'), JSON.stringify(f.threads));
  const resolved = await d.tiers();
  const plan = resolved ? await size((args) => d.gh(args), d.rung, ref, d.reviews()) : null;
  const models = modelsOf(resolved);
  const project = (await isCheckoutOf(d, cwd, f.repo)) ? cwd : '';
  const rereview = before === f.head ? '' : before;
  d.box.write(join(box, 'models.txt'), plan ? triage.modelsLine(plan) : '');
  d.box.write(
    join(box, 'brief.md'),
    reviewBrief({
      taker: 'chat',
      intro: intro(f, 'the person who asked for it', rereview),
      box,
      head: f.head,
      code: checkout(f, {
        box,
        workdir: project ? '' : join(box, 'code'),
        project,
        token: false,
        last: { head: rereview, base: '' },
      }),
      bot: '',
      plan,
      models,
    }),
  );
  const id = `${f.repo}#${f.number}`;
  const target = plan ? `\n- ${onModel(models, plan.reviewer)}` : '';
  const isolation = project ? '\n- isolation "worktree": it checks the PR out there' : '';
  return `Review of ${id} at ${f.head.slice(0, 12)}: ${f.title}
Start it now as one child thread with delegate_task:
- title "Review ${id}"${target}${isolation}
- task, exactly these lines:
${marked(`Read ${box}/brief.md and follow it: it is your whole task.`)}

When it reports back, tell the person its findings. To put them on the pull request:
review-pr post ${id} ${f.head}`;
}

// The newest folder of the PR holding a finished review of `head`.
function finished(d: AskedDeps, ref: PrRef, head: string): { folder: string; data: Record<string, unknown> } {
  const prefix = `${reviewFolder(ref.repo, ref.number)}-`;
  const names = d.box
    .entries(root(d))
    .map((e) => e.name)
    .filter((n) => n.startsWith(prefix));
  for (const name of names.toSorted().toReversed()) {
    const folder = join(root(d), name);
    const text = d.box.report(join(folder, 'review.json'));
    if (text === null) continue;
    const data: unknown = JSON.parse(text);
    if (isRecord(data) && str(data['head']) === head) return { folder, data };
  }
  throw new Error(`no finished review of ${ref.repo}#${ref.number} at ${head}`);
}

// The finished review on the pull request, as a comment review by the person: never on a head that moved, never twice.
export async function post(d: AskedDeps, pr: string, head: string): Promise<string> {
  const ref = refOf(pr);
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error('name the reviewed commit in full, as review-pr printed it');
  const { folder, data } = finished(d, ref, head);
  const sent = d.box.report(join(folder, 'posted'));
  if (sent !== null) return `Already posted: ${sent}`;
  const app = ownGitHub(d.gh);
  const now = await factsOf(app, ref);
  if (now.head !== head)
    throw new Error(`the pull request moved to ${now.head.slice(0, 12)} since this review: review it again`);
  const f = { repo: ref.repo, number: ref.number, installation: 0, url: prUrl(ref) };
  const findings = report.clean(data['findings']);
  const qa = isRecord(data['qa']) ? data['qa'] : {};
  const problems: string[] = [];
  const verdicts = Array.isArray(data['threads']) ? (data['threads'] as unknown[]) : [];
  const standing = [...(await settleThreads(app, f, head, verdicts, openThreads(d.box, folder), problems)).values()];
  const [qaUrl] = await postQa(app, f, qa, { box: d.box, folder, evidence: '' }, problems);
  const limitation = str(data['limitation'] ?? '')
    .trim()
    .slice(0, 500);
  let url = '';
  if (findings.length || limitation) {
    const files = await commentedFiles(app, f, findings, problems);
    const models = d.box.report(join(folder, 'models.txt')) ?? '';
    const extra = report.closing(findings, limitation, qa['verdict'], qaUrl, models);
    const [body, inline] = report.build(findings, files, ref.repo, head, extra);
    url = (await pulls.postReview(app, f, head, body, inline)).url;
  } else if (!standing.includes('blocking')) await pulls.thumbsUp(app, f);
  const link = url || qaUrl || f.url;
  d.box.write(join(folder, 'posted'), link);
  d.box.remove(join(folder, 'code'));
  const trouble = problems.length ? `\nTrouble with ${problems.join('; ')}` : '';
  return `Posted: ${report.summary(findings, qa, standing)}\n${link}${trouble}`;
}
