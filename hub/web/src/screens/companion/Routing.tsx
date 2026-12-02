import { useState } from 'react';
import { api } from '../../api/client';
import { useCompanionRouting } from '../../api/queries';
import type { Companion, Destination, Match, NoticeKind, Routing as Data, Rule, RuleAction, Work } from '../../api/types';
import { useAct } from '../../api/useAct';
import { CHAT_APPS, chatApp } from '../../lib/companion';
import { FROM, NOTICE_KINDS, WORKS, destinations, sentence as ruleSentence } from '../../lib/routing';
import { Button } from '../../ui/Button';
import { Switch } from '../../ui/controls';
import { Sheet } from '../../ui/Dialog';
import { Field, TextArea, TextInput } from '../../ui/inputs';
import { Inline, Stack } from '../../ui/layout';
import { Empty, Loading, Section } from '../../ui/page';
import { List, Row } from '../../ui/Row';
import { Select } from '../../ui/Select';
import { Text } from '../../ui/text';
import { useChatApp } from './chatApp';

const ANY = '*'; // a match part left out

/** Where its notices to you go, and the rules that decide for some work. Answers always stay in the conversation
 * they were asked in. */
export function Routing({ d }: { d: Companion }) {
  const routing = useCompanionRouting(d.name).data;
  if (!routing) return <Loading />;
  return (
    <Stack gap="lg">
      <Notices d={d} r={routing} />
      <Rules d={d} r={routing} />
      <TryIt d={d} r={routing} />
    </Stack>
  );
}

/** One row per kind of notice, each with where it goes. */
function Notices({ d, r }: { d: Companion; r: Data }) {
  const act = useAct();
  const options = destinations(r);
  return (
    <Section
      title="Notices"
      icon="bell"
      named
      sub={`Where ${d.display} tells you things. Its answers always stay in the conversation they were asked in.`}
    >
      <List>
        {(Object.keys(NOTICE_KINDS) as NoticeKind[]).map((kind) => (
          <Row
            key={kind}
            flat
            wrap
            title={NOTICE_KINDS[kind].label}
            detail={NOTICE_KINDS[kind].about}
            actions={
              <Select
                label={`Where ${NOTICE_KINDS[kind].label.toLowerCase()} go`}
                value={r.notices[kind]}
                options={options}
                onChange={(dest) => act(`/api/companions/${d.name}/notice`, { kind, dest })}
              />
            }
          />
        ))}
      </List>
    </Section>
  );
}

/** The rules in order: the first enabled one that matches decides, for each kind of action. */
function Rules({ d, r }: { d: Companion; r: Data }) {
  const act = useAct();
  const [editing, setEditing] = useState<Rule | 'new' | null>(null);
  const url = (what: string) => `/api/companions/${d.name}/${what}`;
  const sentence = (rule: Rule) => ruleSentence(rule, channelName(d));
  return (
    <Section
      title="Rules"
      icon="filter"
      named
      sub="For each kind of action, the first rule that matches decides; a rule beats the notice settings above."
      right={
        <Button
          label="Add a rule"
          icon="plus"
          small
          onClick={() => {
            setEditing('new');
          }}
        />
      }
    >
      {r.rules.length === 0 && r.broken.length === 0 ? (
        <Empty title="No rules" text="Every notice goes where the settings above say." icon="filter" />
      ) : (
        <List>
          {r.rules.map((rule, n) => (
            <Row
              key={rule.id}
              flat
              wrap
              title={rule.note || `Rule ${n + 1}`}
              detail={sentence(rule)}
              actions={
                <>
                  <Switch
                    on={rule.enabled}
                    label={`${rule.note || `Rule ${n + 1}`} on`}
                    onToggle={() => act(url('rule'), { ...rule, enabled: !rule.enabled }, { quiet: true })}
                  />
                  {n > 0 && (
                    <Button label="Up" small onClick={() => act(url('rule-move'), { id: rule.id, up: true }, { quiet: true })} />
                  )}
                  {n < r.rules.length - 1 && (
                    <Button label="Down" small onClick={() => act(url('rule-move'), { id: rule.id }, { quiet: true })} />
                  )}
                  <Button
                    label="Edit"
                    icon="edit"
                    small
                    onClick={() => {
                      setEditing(rule);
                    }}
                  />
                  <Button
                    label="Delete"
                    icon="trash"
                    small
                    variant="danger"
                    onClick={() =>
                      act(
                        url('rule-delete'),
                        { id: rule.id },
                        { confirm: { text: `Delete "${rule.note || sentence(rule)}"?`, action: 'Delete', danger: true } },
                      )
                    }
                  />
                </>
              }
            />
          ))}
          {r.broken.map((b) => (
            <Row
              key={b.id}
              flat
              wrap
              tone="warn"
              icon="alert"
              title={b.note || 'A rule'}
              detail={`Left out: ${b.why}`}
              actions={
                <Button
                  label="Delete"
                  icon="trash"
                  small
                  variant="danger"
                  onClick={() => act(url('rule-delete'), { id: b.id })}
                />
              }
            />
          ))}
        </List>
      )}
      {editing && (
        <RuleSheet
          d={d}
          r={r}
          rule={editing === 'new' ? null : editing}
          onClose={() => {
            setEditing(null);
          }}
        />
      )}
    </Section>
  );
}

/** How a channel id reads in a rule: its app's mark and name ('#general'), else the id. */
const channelName = (d: Companion) => (id: string) => {
  const c = d.channels?.find((ch) => ch.id === id);
  return c ? `${chatApp(c.app).channelMark}${c.name}` : id;
};

interface Draft {
  cameIn: string;
  work: string;
  by: string;
  project: string;
  words: string;
  do: RuleAction['do'];
  to: string;
  text: string;
  channel: string;
  note: string;
}

const draftOf = (rule: Rule | null, home: string): Draft => ({
  cameIn: rule?.match.came_in_on ?? ANY,
  work: rule?.match.work?.[0] ?? ANY,
  by: rule?.match.by ?? ANY,
  project: rule?.match.project ?? '',
  words: rule?.match.words?.join(', ') ?? '',
  do: rule?.action.do ?? 'notify',
  to: rule?.action.do === 'notify' ? rule.action.to : home,
  text: rule?.action.do === 'instructions' ? rule.action.text : '',
  channel: rule?.action.do === 'post' ? rule.action.channel : '',
  note: rule?.note ?? '',
});

function ruleOf(x: Draft): Pick<Rule, 'match' | 'action' | 'note'> {
  const match: Match = {};
  if (x.cameIn !== ANY) match.came_in_on = x.cameIn as Match['came_in_on'];
  if (x.work !== ANY) match.work = [x.work as Work];
  if (x.by !== ANY) match.by = x.by as Match['by'];
  if (x.project.trim()) match.project = x.project.trim();
  const words = x.words
    .split(',')
    .map((w) => w.trim())
    .filter(Boolean);
  if (words.length) match.words = words;
  const action: RuleAction =
    x.do === 'notify'
      ? { do: 'notify', to: x.to }
      : x.do === 'instructions'
        ? { do: 'instructions', text: x.text }
        : x.do === 'post'
          ? { do: 'post', channel: x.channel }
          : { do: 'approval' };
  return { match, action, note: x.note.trim() };
}

/** A rule's when and then, one Select per part. */
function RuleSheet({ d, r, rule, onClose }: { d: Companion; r: Data; rule: Rule | null; onClose: () => void }) {
  const act = useAct();
  const app = useChatApp();
  const [x, setX] = useState(() => draftOf(rule, 'home'));
  const set = (k: keyof Draft) => (v: string) => {
    setX((old) => ({ ...old, [k]: v }));
  };
  const apps = r.apps.map((a) => ({ value: a, label: CHAT_APPS[a].name }));
  return (
    <Sheet
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      label={rule ? 'Edit the rule' : 'Add a rule'}
    >
      <Stack gap="lg">
        <Text weight="semibold">When</Text>
        <Field label="It came in on">
          <Select
            label="It came in on"
            value={x.cameIn}
            options={[{ value: ANY, label: 'Any app' }, ...apps]}
            onChange={set('cameIn')}
          />
        </Field>
        <Field label="Kind of work">
          <Select
            label="Kind of work"
            value={x.work}
            options={[{ value: ANY, label: 'Any work' }, ...Object.entries(WORKS).map(([value, label]) => ({ value, label }))]}
            onChange={set('work')}
          />
        </Field>
        <Field label="From">
          <Select
            label="From"
            value={x.by}
            options={[{ value: ANY, label: 'Anyone' }, ...Object.entries(FROM).map(([value, label]) => ({ value, label }))]}
            onChange={set('by')}
          />
        </Field>
        <Field label="Project folder starts with">
          <TextInput value={x.project} onChange={set('project')} placeholder="/workspace/app (optional)" />
        </Field>
        <Field label="Words in the request">
          <TextInput value={x.words} onChange={set('words')} placeholder="mobile, ios (any of them; optional)" />
        </Field>
        <Text weight="semibold">Then</Text>
        <Field label="Then">
          <Select
            label="Then"
            value={x.do}
            options={[
              { value: 'notify', label: 'Send its notices to' },
              { value: 'instructions', label: 'Run with extra instructions' },
              { value: 'approval', label: 'Every post waits for my approval' },
              { value: 'post', label: `Offer its result to a ${app.name} channel` },
            ]}
            onChange={set('do')}
          />
        </Field>
        {x.do === 'post' && (
          <Field label={`${app.name} channel`}>
            <Select
              label={`${app.name} channel`}
              value={x.channel}
              options={(d.channels ?? []).filter((c) => c.member).map((c) => ({ value: c.id, label: channelName(d)(c.id) }))}
              onChange={set('channel')}
            />
          </Field>
        )}
        {x.do === 'notify' && (
          <Field label="Notices go to">
            <Select
              label="Notices go to"
              value={x.to}
              options={destinations(r).filter((o) => o.value !== 'origin')}
              onChange={set('to')}
            />
          </Field>
        )}
        {x.do === 'instructions' && (
          <Field label="Instructions">
            <TextArea value={x.text} onChange={set('text')} placeholder="Answer in German." />
          </Field>
        )}
        <Field label="Name it">
          <TextInput value={x.note} onChange={set('note')} placeholder="Reviews from Slack (optional)" />
        </Field>
        <Text tone="muted" size="md">
          {ruleSentence(ruleOf(x), channelName(d))}
        </Text>
        <Inline end>
          <Button label="Cancel" variant="quiet" onClick={onClose} />
          <Button
            label="Save"
            variant="primary"
            onClick={() =>
              act(`/api/companions/${d.name}/rule`, { ...rule, ...ruleOf(x), enabled: rule?.enabled ?? true }).then((ok) => {
                if (ok) onClose();
              })
            }
          />
        </Inline>
      </Stack>
    </Sheet>
  );
}

/** A dry run: pick an example and see where its notice would go now. */
function TryIt({ d, r }: { d: Companion; r: Data }) {
  const [x, setX] = useState({ origin: r.apps[0] as string, work: 'task', by: 'person', words: '', kind: 'approval' });
  const [answer, setAnswer] = useState<Destination | null>(null);
  const set = (k: keyof typeof x) => (v: string) => {
    setX((old) => ({ ...old, [k]: v }));
    setAnswer(null);
  };
  return (
    <Section title="Try it" icon="eye" named sub="Where a notice would go now, with these rules and the channels as they are.">
      <Stack gap="md">
        <Inline>
          <Select
            label="Came in on"
            value={x.origin}
            options={[
              ...r.apps.map((a) => ({ value: a, label: `In ${CHAT_APPS[a].name}` })),
              { value: '', label: 'From the hub' },
            ]}
            onChange={set('origin')}
          />
          <Select
            label="Kind of work"
            value={x.work}
            options={Object.entries(WORKS).map(([value, label]) => ({ value, label }))}
            onChange={set('work')}
          />
          <Select
            label="From"
            value={x.by}
            options={Object.entries(FROM).map(([value, label]) => ({ value, label }))}
            onChange={set('by')}
          />
          <Select
            label="Kind of notice"
            value={x.kind}
            options={Object.entries(NOTICE_KINDS).map(([value, k]) => ({ value, label: k.label }))}
            onChange={set('kind')}
          />
          <TextInput value={x.words} onChange={set('words')} label="Words in the request" placeholder="Words in the request" />
        </Inline>
        <Inline>
          <Button
            label="Try"
            icon="eye"
            small
            onClick={() =>
              api
                .companionRoutingTry(d.name, {
                  ...x,
                  by: x.by === 'owner' ? 'owner' : 'person',
                  access: x.by !== 'person',
                  text: x.words,
                })
                .then(setAnswer, () => {
                  setAnswer(null);
                })
            }
          />
          {answer && (
            <Text weight="semibold">
              Goes to {CHAT_APPS[answer.to].name}
              {answer.origin ? ' (where it started)' : ''} · {answer.why}
            </Text>
          )}
        </Inline>
      </Stack>
    </Section>
  );
}
