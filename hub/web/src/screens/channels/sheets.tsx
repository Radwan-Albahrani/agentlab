import * as stylex from '@stylexjs/stylex';
import { useState, type ReactNode } from 'react';
import type { ChannelApp, ChannelAttach, ChannelSecret, ChannelsPage, MyChannel } from '../../api/types';
import { useAct } from '../../api/useAct';
import { accessOf, MAX_TRIGGERS, triggerProblem, triggersOf } from '../../lib/channels';
import { colors, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { LinkList } from '../../ui/chrome';
import { Dock, FullSheet } from '../../ui/Composer';
import { RadioCards, Switch } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { Field, TextInput } from '../../ui/inputs';
import { Callout } from '../../ui/page';

const styles = stylex.create({
  body: { display: 'grid', gap: space.xl, paddingBlockEnd: space.xl, minWidth: 0 },
  note: { margin: 0, fontSize: text.sm, color: colors.muted, overflowWrap: 'anywhere' },
  bad: { color: colors.bad },
  field: { display: 'grid', gap: space.xs, minWidth: 0 },
  actions: { display: 'flex', alignItems: 'center', gap: space.sm, paddingBlockEnd: space.xs },
  grow: { flexGrow: 1 },
  // label left, switch right, at every width
  toggle: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: space.lg, minWidth: 0 },
  toggleLabel: { fontWeight: 600 },
});

/** A refusal, said where the fields are. */
const Problem = ({ text: why }: { text: string }) =>
  why ? (
    <div role="alert">
      <Callout tone="bad" icon="alert">
        {why}
      </Callout>
    </div>
  ) : null;

/** A field with a quiet line under it (`bad`: what is wrong with it). */
const Noted = ({ note, bad, children }: { note: string; bad?: boolean; children: ReactNode }) => (
  <div {...stylex.props(styles.field)}>
    {children}
    {note && <p {...stylex.props(styles.note, bad && styles.bad)}>{note}</p>}
  </div>
);

function Actions({ children }: { children: ReactNode }) {
  return <div {...stylex.props(styles.actions)}>{children}</div>;
}

/** A new channel: any app the registry knows, and its name. */
export function AddSheet({ apps, onClose }: { apps: ChannelApp[]; onClose: () => void }) {
  const act = useAct();
  const [app, setApp] = useState(apps[0]?.id ?? '');
  const [label, setLabel] = useState('');
  const [problem, setProblem] = useState('');
  const chosen = apps.find((a) => a.id === app);
  const add = () =>
    act('/api/channels', { app, label: label.trim() }, { refused: setProblem }).then((ok) => {
      if (ok) onClose();
    });
  return (
    <FullSheet open onClose={onClose} label="Add a channel" initialFocus="content">
      <div {...stylex.props(styles.body)}>
        <RadioCards
          label="App"
          value={app}
          options={apps.map((a) => ({ value: a.id, title: a.name, help: a.about }))}
          onChange={(v) => {
            setApp(v);
            setProblem('');
          }}
        />
        <Field label="Name">
          <TextInput value={label} onChange={setLabel} label="Name" placeholder={chosen?.name ?? ''} onEnter={add} />
        </Field>
        <Problem text={problem} />
      </div>
      <Dock label="Add">
        <Actions>
          <span {...stylex.props(styles.grow)} />
          <Button label={chosen ? `Add ${chosen.name}` : 'Add'} variant="primary" disabled={!chosen} onClick={add} />
        </Actions>
      </Dock>
    </FullSheet>
  );
}

/** One of a channel's secrets: pasted here, saved private to the service; how to get it, under the field. */
export function SecretSheet({ c, s, onClose }: { c: MyChannel; s: ChannelSecret; onClose: () => void }) {
  const act = useAct();
  const [value, setValue] = useState('');
  const [problem, setProblem] = useState('');
  const save = () =>
    act(`/api/channels/${c.id}/secret`, { file: s.file, value }, { refused: setProblem }).then((ok) => {
      if (ok) onClose();
    });
  return (
    <FullSheet open onClose={onClose} label={s.label} initialFocus="input">
      <div {...stylex.props(styles.body)}>
        <Noted note={s.how}>
          <Field label={s.set ? `New ${s.label.charAt(0).toLowerCase()}${s.label.slice(1)}` : s.label}>
            <TextInput value={value} onChange={setValue} type="password" label={s.label} onEnter={save} />
          </Field>
        </Noted>
        <Problem text={problem} />
      </div>
      <Dock label="Save">
        <Actions>
          <span {...stylex.props(styles.grow)} />
          <Button label="Save" variant="primary" disabled={!value.trim()} onClick={save} />
        </Actions>
      </Dock>
    </FullSheet>
  );
}

/** A companion on a channel: which (a new one), its name there, whether it is the default, its trigger words and who
 * else may give it work. A collision with another companion's words is refused and said under the fields. */
export function AttachSheet({
  c,
  page,
  editing,
  onClose,
}: {
  c: MyChannel;
  page: ChannelsPage;
  editing?: ChannelAttach;
  onClose: () => void;
}) {
  const act = useAct();
  const free = page.companions.filter((p) => !c.attach.some((a) => a.companion === p.name));
  const ready = free.filter((p) => p.moved);
  const [companion, setCompanion] = useState(editing?.companion ?? ready[0]?.name ?? '');
  const display = page.companions.find((p) => p.name === companion)?.display ?? editing?.display ?? '';
  const [name, setName] = useState(editing?.name ?? '');
  const [isDefault, setDefault] = useState(editing?.default ?? false);
  const [triggers, setTriggers] = useState(editing?.triggers.join(' ') ?? '');
  const [access, setAccess] = useState(editing?.access.join(', ') ?? '');
  const [problem, setProblem] = useState('');
  const words = triggersOf(triggers);
  const own = triggerProblem(words);
  const edit = (set: (v: string) => void) => (v: string) => {
    set(v);
    setProblem('');
  };
  const save = () =>
    act(
      `/api/channels/${c.id}/attach`,
      { companion, name: name.trim(), default: isDefault, triggers: words, access: accessOf(access) },
      { refused: setProblem },
    ).then((ok) => {
      if (ok) onClose();
    });
  const detach = () =>
    act(
      `/api/channels/${c.id}/detach`,
      { companion },
      { confirm: { text: `${display} stops listening on ${c.label}.`, action: 'Detach', danger: true } },
    ).then((ok) => {
      if (ok) onClose();
    });
  const waiting = free.filter((p) => !p.moved);
  return (
    <FullSheet open onClose={onClose} label={editing ? editing.display : 'Attach a companion'} initialFocus="content">
      <div {...stylex.props(styles.body)}>
        {!editing && ready.length > 0 && (
          <RadioCards
            label="Companion"
            value={companion}
            options={ready.map((p) => ({ value: p.name, title: p.display }))}
            onChange={(v) => {
              setCompanion(v);
              setProblem('');
            }}
          />
        )}
        {!editing && waiting.length > 0 && (
          <LinkList
            label="Not on channels yet"
            rows={waiting.map((p) => ({
              id: p.name,
              title: p.display,
              detail: 'Moves on next update',
              icon: <Icon name="bot" size={18} />,
              tile: true,
            }))}
          />
        )}
        {!editing && free.length === 0 && <p {...stylex.props(styles.note)}>Every companion of yours is on {c.label}.</p>}
        {companion && (
          <>
            <Field label="Name here">
              <TextInput value={name} onChange={edit(setName)} label="Name here" placeholder={display} />
            </Field>
            <div {...stylex.props(styles.toggle)}>
              <span {...stylex.props(styles.toggleLabel)}>Default here</span>
              <Switch
                on={isDefault}
                label="Default here"
                onToggle={() => {
                  setDefault(!isDefault);
                  setProblem('');
                }}
              />
            </div>
            <Noted note={own} bad>
              <Field label={`Trigger words (up to ${MAX_TRIGGERS})`}>
                <TextInput value={triggers} onChange={edit(setTriggers)} label="Trigger words" placeholder="/helper /h" mono />
              </Field>
            </Noted>
            <Field label="Who else can give it work">
              <TextInput
                value={access}
                onChange={edit(setAccess)}
                label="Who else can give it work"
                placeholder="Their ids, comma-separated"
              />
            </Field>
            <Problem text={problem} />
          </>
        )}
      </div>
      <Dock label={editing ? 'Save' : 'Attach'}>
        <Actions>
          {editing && <Button label="Detach" variant="danger" onClick={detach} />}
          <span {...stylex.props(styles.grow)} />
          <Button label={editing ? 'Save' : 'Attach'} variant="primary" disabled={!companion || !!own} onClick={save} />
        </Actions>
      </Dock>
    </FullSheet>
  );
}
