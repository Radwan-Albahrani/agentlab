// What publishing a review leaves for the rest: the review tasks being posted now, the verdict a review's counts make, and
// the PR's author told once per reviewed commit.
import type { Counts } from '@agentlab/platform/companion';
import { errorText } from '@agentlab/platform/utils/text';
import { prUrl } from '@agentlab/core/pull-rules';
import { chat } from '@/features/channels/index.ts';
import type { Review } from './shapes.ts';
import type { ReviewState } from '@/features/reviews/review.machine.ts';
import { VERDICTS, type Verdict } from './batch.ts';
import { config, COMP, log, save, state } from './host.ts';
import { short } from './read.ts';

export const publishing = new Set<string>(); // review tasks whose review.json is being posted; their end waits for it

export function verdictFrom(counts: Counts): ReviewState {
  const blocked = counts.blocking || counts.open_blocking || counts.qa === 'fail';
  return blocked ? 'changes' : 'approved';
}

// DM the PR's author, if the hub links their GitHub login to a chat person, once per reviewed commit (not when they
// asked for the review: they hear in their thread). Exported for tests.
export async function tellAuthor(
  r: Review,
  verdict: ReviewState,
  link: string,
  asked: ReadonlySet<string> = new Set(),
): Promise<void> {
  const author = r.author ?? '';
  const who = config.slackForGithub(author);
  state.authors_told ??= {};
  const told = state.authors_told;
  const mine = author.toLowerCase() === config.githubUser().trim().toLowerCase();
  if (!who || config.isOwner(who) || asked.has(who) || mine || config.dryRun() || told[r.id ?? ''] === r.head) return;
  told[r.id ?? ''] = r.head ?? '';
  save();
  const url = prUrl({ repo: r.repo ?? '', number: r.number ?? 0 }); // r.url is the review's by now
  const word = VERDICTS[verdict as Verdict][1].toLowerCase();
  let md = `:mag: ${config.NAME} reviewed your pull request [${short(r.id ?? '')}](${url}): ${word}`;
  md += ` · ${r.summary}${link !== url ? ` — [see the review](${link})` : ''}`;
  const name = chat.name(who);
  const title = `Review result for ${short(r.id ?? '')}`;
  const plain = `${VERDICTS[verdict as Verdict][1]} · ${r.summary}`;
  let dm: string;
  try {
    dm = await chat.openDm(who);
  } catch (error) {
    log.warn('author DM failed:', who, errorText(error));
    COMP.sent({
      source: 'review',
      to: name,
      title: `${title}: ${chat.APP()} refused the DM: ${errorText(error)}`,
      text: plain,
      ok: false,
    });
    return;
  }
  const posted = await chat.post(dm, null, `${config.NAME} reviewed your pull request ${short(r.id ?? '')}`, { md });
  COMP.sent({
    source: 'review',
    to: name,
    title: posted ? title : `${title}: ${chat.APP()} did not take the message`,
    text: plain,
    link: chat.messageLink(dm, posted),
    ok: posted !== null,
  });
}
