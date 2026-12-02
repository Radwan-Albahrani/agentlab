import * as stylex from '@stylexjs/stylex';
import { useRoutingTry } from '../../../api/queries';
import type { Companion, Match, Routing, Rule, RuleAction, Work } from '../../../api/types';
import {
  ANY,
  DO,
  WHO,
  WORK,
  actionOf,
  channelLabel,
  destChoices,
  exampleOf,
  missing,
  postable,
  projectLabel,
  verdict,
  whereChoices,
  withMatch,
  wordsLabel,
  wordsOf,
  workLabel,
  type Choice,
  type RuleDraft,
} from '../../../lib/routing';
import { colors, space, text } from '../../../theme/tokens.stylex';
import { Icon } from '../../../ui/Icon';
import { ManyToken, PickToken, Sentence, TextToken, Token } from '../../../ui/Token';

const quoted = (text: string) => `“${text.length > 48 ? `${text.slice(0, 48)}…` : text}”`;

/** A rule as two sentences of tokens: "When [someone else] asks for [a task] …" and "then [send its notices] to
 * [Telegram]". With `onChange` each token opens its choices; without, it only reads. */
export function RuleSentence({
  d,
  r,
  rule,
  onChange,
}: {
  d: Companion;
  r: Routing;
  rule: RuleDraft;
  onChange?: (rule: RuleDraft) => unknown;
}) {
  const m = rule.match;
  const a = rule.action;
  const setMatch = (match: Match) => onChange?.({ ...rule, match });
  const setAction = (action: RuleAction) => onChange?.({ ...rule, action });
  const pick = <V extends string>(question: string, value: V, options: Choice<V>[], set: (v: V) => unknown, any = false) =>
    onChange ? (
      <PickToken question={question} value={value} options={options} onChange={set} any={any} />
    ) : (
      <Token any={any}>{options.find((o) => o.value === value)?.label ?? value}</Token>
    );
  const typed = (
    question: string,
    about: string,
    value: string,
    shown: string,
    placeholder: string,
    set: (v: string) => unknown,
    long = false,
  ) =>
    onChange ? (
      <TextToken
        question={question}
        about={about}
        value={value}
        shown={shown}
        placeholder={placeholder}
        long={long}
        onChange={set}
      />
    ) : (
      <Token any={!value}>{shown}</Token>
    );
  // read only, a part left at any goes unsaid
  const said = (part: unknown) => !!onChange || !!part;
  const who = m.by ?? ANY;
  const channels = postable(d.channels);
  return (
    <>
      <Sentence>
        When {pick('Who asked', who, WHO, (v) => setMatch(withMatch(m, 'by', v)), who === ANY)} {who === 'owner' ? 'ask' : 'asks'}{' '}
        for{' '}
        {onChange ? (
          <ManyToken
            question="What kind of work"
            value={m.work ?? []}
            options={WORK}
            none={{ value: ANY, label: 'anything', about: 'Every kind of work' }}
            shown={workLabel(m.work)}
            onChange={(v: Work[]) => setMatch(withMatch(m, 'work', v))}
          />
        ) : (
          <Token any={!m.work}>{workLabel(m.work)}</Token>
        )}
        {said(m.came_in_on) && (
          <>
            {' '}
            {pick(
              'Where it came in',
              m.came_in_on ?? ANY,
              whereChoices(r.apps),
              (v) => setMatch(withMatch(m, 'came_in_on', v as Match['came_in_on'])),
              !m.came_in_on,
            )}
          </>
        )}
        {said(m.words) && (
          <>
            {' '}
            {typed(
              'Words in the request',
              'It applies when the request mentions any of them. Separate them with commas; leave it empty for any request.',
              m.words?.join(', ') ?? '',
              wordsLabel(m.words),
              'invoice, receipt',
              (v) => setMatch(withMatch(m, 'words', wordsOf(v))),
            )}
          </>
        )}
        {said(m.project) && (
          <>
            {' '}
            {typed(
              'Project folder',
              'It applies to work in this folder or one inside it. Leave it empty for any folder.',
              m.project ?? '',
              projectLabel(m.project),
              '/workspace/app',
              (v) => setMatch(withMatch(m, 'project', v.trim())),
            )}
          </>
        )}
        ,
      </Sentence>
      <Sentence>
        then {pick('What it does', a.do, DO, (v) => setAction(actionOf(v, a, channels[0]?.value)))}
        {a.do === 'notify' && (
          <> to {pick('Where its notices go', a.to, destChoices(r, true), (v) => setAction({ do: 'notify', to: v }))}</>
        )}
        {a.do === 'post' && (
          <>
            {' '}
            in{' '}
            {channels.length || !onChange ? (
              pick(
                'Which channel',
                a.channel,
                channels.some((c) => c.value === a.channel)
                  ? channels
                  : [...channels, { value: a.channel, label: channelLabel(d.channels, a.channel) || 'a channel', about: '' }],
                (v) => setAction({ do: 'post', channel: v }),
                !a.channel,
              )
            ) : (
              <Token any>no channel yet: add it to one</Token>
            )}
            , for your preview
          </>
        )}
        {a.do === 'instructions' && (
          <>
            {' '}
            {typed(
              'Its instructions',
              'What it follows for this work, on top of its standing instructions.',
              a.text,
              a.text ? quoted(a.text) : 'write them',
              'Answer in German.',
              (v) => setAction({ do: 'instructions', text: v }),
              true,
            )}
          </>
        )}
        {a.do === 'approval' && ' for your yes'}.
      </Sentence>
    </>
  );
}

/** What the rule does right now to work like it, and why: the hub's dry run with the rule as it is shown (saved or
 * not), asked again a moment after it changes. */
export function Verdict({ d, r, rule }: { d: Companion; r: Routing; rule: RuleDraft }) {
  const lacking = missing(rule.action);
  const tried = useRoutingTry(d.name, { ...exampleOf(rule.match, r.home), rule: lacking ? undefined : rule });
  if (lacking) return <Line tone="idle" text={`${lacking} to finish it.`} />;
  if (!tried.data) return <Line tone="idle" text={tried.isError ? 'Couldn’t check it right now.' : 'Checking…'} />;
  const v = verdict(rule, tried.data, r.rules, (id) => channelLabel(d.channels, id));
  return <Line tone={v.tone} text={v.text} />;
}

const styles = stylex.create({
  // spans only: on a phone the line sits inside the button that opens the rule
  line: { display: 'flex', gap: space.xs, alignItems: 'flex-start', fontSize: text.md, color: colors.fg },
  idle: { color: colors.muted },
  icon: { display: 'inline-flex', paddingBlockStart: 2 },
  ok: { color: colors.ok },
  warn: { color: colors.warn },
});

const ICON = { ok: 'check', warn: 'alert', idle: 'info' } as const;

const Line = ({ tone, text: said }: { tone: 'ok' | 'warn' | 'idle'; text: string }) => (
  <span {...stylex.props(styles.line, tone === 'idle' && styles.idle)}>
    <span {...stylex.props(styles.icon, styles[tone === 'idle' ? 'idle' : tone])}>
      <Icon name={ICON[tone]} size={15} />
    </span>
    <span>{said}</span>
  </span>
);

/** Its name, or its place ("Rule 2"). */
export const nameOf = (rule: Pick<Rule, 'note'>, n: number) => rule.note || `Rule ${n + 1}`;
