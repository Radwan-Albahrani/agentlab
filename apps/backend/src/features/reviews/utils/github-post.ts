// The steps of posting a review.json that touch GitHub and the review's folder, whoever posts it (the companion's
// publisher, or the chat that asked for the review).
import { basename, extname, join } from 'node:path';
import { isRecord, pyStr as str } from '@agentlab/platform/utils/json';
import { shortSha } from '@agentlab/platform/utils/text';
import { GitHubError, type GitHub } from '@/features/github/index.ts';
import type { BoxPlain } from '../box.service.ts';
import * as pulls from './pulls.ts';
import type { Target, Thread } from './pulls.ts';
import * as report from './report.ts';
import type { Finding, Severity } from './report.ts';

export const IMAGES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

// The reviewer's own threads on the PR that were open when the review started.
export function openThreads(box: BoxPlain, folder: string): Map<string, Thread> {
  return new Map(
    box
      .threads(folder)
      .filter((th) => th.mine && !th.resolved)
      .map((th) => [th.id, th]),
  );
}

// Resolve or rewrite the reviewer's own earlier threads per the verdicts; returns the ones still open, with the
// severity each now has.
export async function settleThreads(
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
        const lead = th['action'] === 'fixed' ? `Fixed in \`${shortSha(head)}\`: ` : 'Retracting this: ';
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

export interface QaPost {
  box: BoxPlain;
  folder: string;
  evidence: string; // the QA screenshots repository, '' when there is none
}

// The QA report of review.json's "qa", posted with its screenshots uploaded to the evidence repository: [url, body];
// ['', ''] when there is none to post.
export async function postQa(
  a: GitHub,
  f: Target,
  qa: Readonly<Record<string, unknown>>,
  { box, folder, evidence }: QaPost,
  problems: string[],
): Promise<[string, string]> {
  if (!['pass', 'fail', 'partial'].includes(str(qa['verdict'])) || !qa['report']) return ['', ''];
  const text = box.report(join(folder, basename(str(qa['report']))));
  if (text === null) {
    problems.push('the QA report file is missing');
    return ['', ''];
  }
  const local = box
    .names(folder)
    .sort()
    .filter((n) => IMAGES.has(extname(n).toLowerCase()) && report.mentions(text, n));
  let urls: Record<string, string> = {};
  if (local.length && !evidence) {
    problems.push(`${local.length} screenshots (no QA screenshots repository is set on the hub)`);
  } else if (local.length) {
    try {
      const to = `${f.repo}/pr-${f.number}/run-${basename(folder).split('-').at(-1)}`;
      urls = await pulls.uploadImages(
        a,
        evidence,
        f,
        local.map((n) => join(folder, n)),
        to,
        (path) => box.base64(path),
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

// The commented files' diffs: where comments can sit. Unreadable, the findings still post, in the review's body.
export async function commentedFiles(
  a: GitHub,
  f: Target,
  findings: readonly Finding[],
  problems: string[],
): Promise<report.FilePatch[]> {
  const paths = new Set(findings.filter((x) => x.path).map((x) => x.path));
  if (!paths.size) return [];
  try {
    return Object.entries(await pulls.patches(a, f, paths)).map(([path, patch]) => ({ path, patch }));
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    problems.push(`reading the commented files: ${error.message}`);
    return [];
  }
}
