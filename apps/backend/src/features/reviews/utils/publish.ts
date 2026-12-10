// Publishing: a review's review.json becomes a GitHub review as the App, then is recorded: its threads settled, its QA report and
// screenshots posted, the card and the thread told, the PR's author told once per commit.
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { Counts, Detail } from '@agentlab/platform/companion';
import { isRecord, pyStr as str } from '@agentlab/platform/utils/json';
import * as triage from '@agentlab/platform/review/triage';
import { chat } from '@/features/channels/index.ts';
import { GitHubError, type GitHub } from '@/features/github/index.ts';
import type { Json, Task } from '@/features/tasks/index.ts';
import { askers, entryOfTask } from './batch.ts';
import { finish, rerunOf } from './finish.ts';
import { config, COMP, later, keyOf, reviewOf, save } from './host.ts';
import { app } from './lookup.ts';
import { publishing, tellAuthor, verdictFrom } from './posted.ts';
import * as report from './report.ts';
import type { Finding, Severity } from './report.ts';
import * as pulls from './pulls.ts';
import type { Target, Thread } from './pulls.ts';

const IMAGES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

// --- publishing: review.json -> GitHub as the App -----------------------------------------------------------------

// A review's review.json, taken by the outbox in the pass: published in the background (a GitHub call takes seconds, a
// review with QA dozens), its end left alone (settle, followReruns) until it is recorded.
export function handOver(task: Task, box: string, data: Json): void {
  const k = keyOf(task);
  publishing.add(k);
  later(`publishing the review of ${reviewOf(task).id}`, async () => {
    try {
      await publishReview(task, box, data);
    } finally {
      publishing.delete(k);
    }
  });
}

function readThreads(box: string): Thread[] {
  try {
    const v = JSON.parse(readFileSync(join(box, 'threads.json'), 'utf8')) as unknown;
    return Array.isArray(v) ? (v as Thread[]) : [];
  } catch {
    return [];
  }
}

// review.json -> GitHub as the App; then recorded. Failures are reported in the thread. Exported for tests.
export async function publishReview(task: Task, box: string, data: Json): Promise<void> {
  const r = reviewOf(task);
  const ch = task.channel;
  const tts = task.thread_ts;
  const a = app();
  if (!a) {
    await chat.post(ch, tts, 'Not posted', { md: ':warning: The review is ready, but the GitHub App is not set up.' });
    return;
  }
  const head = r.head ?? ''; // the reviewed commit, not the PR's current head
  const f: Target = { repo: r.repo ?? '', number: r.number ?? 0, installation: r.installation ?? 0, url: r.url ?? '' };
  const findings = report.clean(data['findings']);
  const qa: Json = isRecord(data['qa']) ? data['qa'] : {};
  const mine = new Map(
    readThreads(box)
      .filter((th) => th.mine && !th.resolved)
      .map((th) => [th.id, th]),
  );
  const problems: string[] = [];
  let qaText = '';
  let qaUrl = '';
  const verdicts = Array.isArray(data['threads']) ? (data['threads'] as unknown[]) : [];
  const standing = [...(await settleThreads(a, f, head, verdicts, mine, problems)).values()];
  const held = standing.filter((s) => s === 'blocking').length;
  if (['pass', 'fail', 'partial'].includes(str(qa['verdict'])) && qa['report']) {
    const found = qaReport(box, qa['report']);
    if (found === null) problems.push('the QA report file is missing');
    else [qaUrl, qaText] = await postQa(a, f, box, found, problems);
  }
  const limitation = str(data['limitation'] ?? '')
    .trim()
    .slice(0, 500);
  const advised = Math.trunc(Number(data['advised']));
  if (r.plan && advised > 0) r.plan = { ...r.plan, advised };
  const extra = report.closing(findings, limitation, qa['verdict'], qaUrl, r.plan ? triage.modelsLine(r.plan) : '');
  let url = '';
  let files: report.FilePatch[] = []; // the commented files' diffs only: where comments can sit, and the excerpts
  const commented = new Set(findings.filter((x) => x.path).map((x) => x.path));
  try {
    if (commented.size)
      files = Object.entries(await pulls.patches(a, f, commented)).map(([path, patch]) => ({ path, patch }));
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    problems.push(`reading the commented files: ${error.message}`); // the findings still post, in the review's body
  }
  try {
    if (findings.length || limitation) {
      const [body, inline] = report.build(findings, files, r.repo ?? '', head, extra);
      url = await pulls.postReview(a, f, head, body, inline);
    } else if (!held) {
      await pulls.thumbsUp(a, f); // a non-blocking finding left open doesn't hold the PR back
    }
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    problems.push(`the review itself: ${error.message}`);
  }
  const summary = report.summary(findings, qa, standing);
  const link = url || qaUrl || (r.url ?? '');
  let note = `:white_check_mark: Review posted on [${r.id}](${link}) · ${summary}`;
  if (problems.length)
    note = `:warning: Review of [${r.id}](${r.url}) · ${summary} · trouble with ${problems.join('; ')}`;
  const counts: Counts = {
    findings: findings.length,
    blocking: findings.filter((x) => x.severity === 'blocking').length,
    open: standing.length,
    open_blocking: held,
    qa: str(qa['verdict'] ?? ''),
  };
  const detail = detailOf(r.repo ?? '', head, findings, files, qa, qaText, qaUrl, url);
  rmSync(join(box, '.token'), { force: true });
  const verdict = verdictFrom(counts);
  const said = summary + (problems.length ? ` · :warning: trouble with ${problems.join('; ')}` : '');
  const k = keyOf(task);
  Object.assign(r, { published: head, summary, url: link, counts, detail });
  task.closed = note;
  const e = entryOfTask(k);
  const rerun = rerunOf(k); // a re-run from the thread after its batch ended: closed here either way
  const asked = new Set(askers(e ?? {}).map((x) => x.user));
  if (e) {
    e.counts = counts;
    await finish(e, verdict, said, link);
  } else {
    const own = rerun ?? { id: r.id ?? '', url: r.url ?? '', title: r.title ?? '', task: k };
    await finish(own, verdict, said, link, [ch, tts]);
  }
  COMP.event('sent', `Review of ${r.id}: ${summary}`, { task: k, to: r.id ?? '', ok: !problems.length });
  await tellAuthor(r, verdict, link, asked);
  save();
}

const MAX_SHOWN = 20; // findings in the hub's short review; GitHub has them all

// The short review the hub shows when a PR is opened: each finding with the few diff lines it sits on.
function detailOf(
  repo: string,
  head: string,
  findings: Finding[],
  files: report.FilePatch[],
  qa: Json,
  qaText: string,
  qaUrl: string,
  reviewUrl: string,
): Detail {
  const diff = new Map(files.map((x) => [x.path, x.patch]));
  return {
    findings: findings.slice(0, MAX_SHOWN).map((x) => ({
      title: x.title,
      severity: x.severity,
      lane: x.lane,
      path: x.path,
      line: x.line,
      start_line: x.start_line,
      body: trim(x.body, 500),
      link: x.path ? report.permalink(repo, head, x) : '',
      excerpt: report.excerpt(diff.get(x.path) ?? '', x.line, x.start_line),
    })),
    qa: { verdict: str(qa['verdict'] ?? ''), text: trim(qaText, 800), url: qaUrl },
    review_url: reviewUrl,
  };
}

// At most `limit` characters, cut after a sentence if one ends late enough, else between words. Exported for tests.
export function trim(text: string | null | undefined, limit: number): string {
  const t = (text ?? '').trim();
  if (t.length <= limit) return t;
  const cut = t.slice(0, limit - 2);
  const end = Math.max(...['. ', '.\n', '! ', '? '].map((c) => cut.lastIndexOf(c)));
  if (end > Math.floor(limit / 2)) return `${cut.slice(0, end + 1)} …`;
  const space = cut.search(/\s\S*$/);
  return `${space > -1 ? cut.slice(0, space) : cut} …`;
}

// Resolve or rewrite the companion's own earlier threads per the verdicts; returns the ones still open, with the
// severity each now has.
async function settleThreads(
  a: GitHub,
  f: Target,
  head: string,
  verdicts: unknown[],
  mine: Map<string, Thread>,
  problems: string[],
): Promise<Map<string, Severity>> {
  const standing = new Map(
    [...mine].map(([k, th]) => [k, report.severityOf(th.comments[0]?.body ?? '')] as [string, Severity]),
  );
  for (const th of verdicts) {
    if (!isRecord(th) || !mine.has(str(th['id']))) continue;
    const id = str(th['id']);
    const note = str(th['note'] ?? '')
      .trim()
      .slice(0, 1000);
    try {
      const first = mine.get(id)?.first_comment;
      if (th['action'] === 'fixed' || th['action'] === 'retract') {
        const lead = th['action'] === 'fixed' ? `Fixed in \`${head.slice(0, 7)}\`: ` : 'Retracting this: ';
        await pulls.closeThread(a, f, id, lead + note);
        standing.delete(id);
      } else if (th['action'] === 'update' && first) {
        const [found] = report.clean([th['finding'] ?? {}]);
        if (found) {
          await pulls.updateComment(a, f, first, `${report.header(found)}\n\n${found.body}`);
          standing.set(id, found.severity);
        }
      }
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      problems.push(`an earlier thread: ${error.message}`);
    }
  }
  return standing;
}

// The QA report's text, or null when the file is missing.
function qaReport(box: string, name: unknown): string | null {
  const path = join(box, basename(str(name)));
  if (!existsSync(path)) return null;
  const real = realpathSync(path);
  if (!statSync(real).isFile()) return null;
  return readFileSync(real, 'utf8');
}

// Post the QA report comment with its screenshots uploaded to the evidence repository; returns [url, body].
async function postQa(a: GitHub, f: Target, box: string, text: string, problems: string[]): Promise<[string, string]> {
  const local = readdirSync(box)
    .sort()
    .filter((n) => IMAGES.has(extname(n).toLowerCase()) && report.mentions(text, n));
  let urls: Record<string, string> = {};
  const evidence = config.evidenceRepo();
  if (local.length && !evidence) {
    problems.push(`${local.length} screenshots (no QA screenshots repository is set on the hub)`);
  } else if (local.length) {
    try {
      const folder = `${f.repo}/pr-${f.number}/run-${basename(box).split('-').at(-1)}`;
      urls = await pulls.uploadImages(
        a,
        evidence,
        f,
        local.map((n) => join(box, n)),
        folder,
      );
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      problems.push(`${local.length} screenshots (could not store them in ${evidence}: ${error.message})`);
    }
  }
  const body = report.qaBody(
    text,
    urls,
    local.filter((n) => !(n in urls)),
  );
  try {
    return [await pulls.qaComment(a, f, body), body];
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    problems.push(`the QA report: ${error.message}`);
    return ['', body];
  }
}
