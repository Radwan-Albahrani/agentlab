import type { ReactNode } from 'react';
import type { Asked } from '../api/actions';
import type { Decision } from '@agentlab/contracts/hub-companions';
import type { ChatAppId } from '@agentlab/contracts/hub-parts';
import { writesSlack } from '../lib/companion';
import type { DecisionState } from '../lib/decision';
import { ago } from '../lib/format';
import { askedBy } from '../lib/inbox';
import { DecisionCard, PersonMark } from '../ds';
import { useShell } from '../shell/context';

const shown = (s: DecisionState) =>
  s === 'held' || s === 'declining' || s === 'deciding' || s === 'done' || s === 'undoing' ? 'other' : s;

/** One decision, decided where it shows: Needs you and the companion's own Work. `face`: who asked, their picture. */
export function Decide({
  companion,
  display,
  app,
  d,
  face,
  keys,
  more,
}: {
  companion: string;
  display: string;
  app?: ChatAppId;
  d: Decision;
  face?: string;
  keys?: boolean;
  more?: ReactNode;
}) {
  const { decisions } = useShell();
  const a: Asked = { companion, d };
  return (
    <DecisionCard
      mark={<PersonMark name={d.who || display} src={d.avatar || face || undefined} />}
      who={d.who ? `${display} · ${askedBy(d)}` : display}
      when={ago(d.at)}
      title={d.title}
      out={d.body}
      slack={writesSlack(app)}
      yes={d.yes || 'Send'}
      no={d.no || 'Decline'}
      canChange={!!d.change}
      state={shown(decisions.stateOf(d.id))}
      error={decisions.errorOf(d.id)}
      keys={keys}
      more={more}
      onSend={() => void decisions.send(a)}
      onDecline={() => {
        decisions.decline(a);
      }}
      onChange={() => {
        decisions.startChange(a);
      }}
      onCancelChange={() => {
        decisions.cancelChange(a);
      }}
      onSubmitChange={(text) => void decisions.submitChange(a, text)}
      onRetry={() => {
        decisions.retry(a);
      }}
    />
  );
}
