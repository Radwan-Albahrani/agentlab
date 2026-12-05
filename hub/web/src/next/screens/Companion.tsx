import { useState } from 'react';
import { useParams } from 'react-router';
import { useCompanionAction, useCompanionSetting } from '../../api/next';
import { useCompanion } from '../../api/queries';
import type { Companion as CompanionData, SettingField, SettingGroup } from '../../api/types';
import { CHANNEL_STATE, chatApp, statePill } from '../../lib/companion';
import { plural } from '../../lib/format';
import {
  AppTile,
  ChipMenu,
  ConfirmDialog,
  Count,
  EmptyState,
  GlyphTile,
  Group,
  Icon,
  link,
  page,
  press,
  QuickActions,
  Row,
  Screen,
  SkeletonRows,
  Status,
  SwitchRow,
  say,
  sayError,
} from '../ds';

const GROUPS: { group: SettingGroup; title: string }[] = [
  { group: 'who', title: 'Who can use it' },
  { group: 'reviews', title: 'Pull request reviews' },
  { group: 'posts', title: 'Where it posts' },
];

const asText = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'boolean' || typeof v === 'number' ? String(v) : '');
const visible = (d: CompanionData) => {
  const values = Object.fromEntries((d.settings ?? []).map((f) => [f.key, f.value]));
  return (d.settings ?? []).filter((f) => Object.entries(f.when ?? {}).every(([k, ok]) => ok.includes(asText(values[k]))));
};

/** A list's size in a word: "3 people", "None". */
const many = (v: unknown, one: string) => (Array.isArray(v) ? (v.length ? plural(v.length, one) : 'None') : asText(v) || 'None');

/** One setting as a settings row: a switch, a choice at the row's end, or its value with the classic page to edit it. */
function SettingRow({ f, companion, classic }: { f: SettingField; companion: string; classic: string }) {
  const set = useCompanionSetting(companion);
  const change = (value: unknown, word: string) => {
    const was = f.value;
    set(f.key, value).then(
      () =>
        say(word, {
          undo: () => set(f.key, was),
        }),
      (e: unknown) => sayError(e),
    );
  };
  if (f.type === 'bool')
    return (
      <SwitchRow
        title={f.label}
        detail={f.help}
        checked={f.value === true}
        onCheckedChange={(on) => {
          change(on, `${f.label} ${on ? 'on' : 'off'}`);
        }}
      />
    );
  if (f.type === 'choice' && f.options)
    return (
      <Row
        title={f.label}
        detail={f.help}
        trailing={
          <ChipMenu
            label={f.label}
            value={asText(f.value)}
            options={f.options.map((o) => ({ value: o.value, label: o.label }))}
            onChange={(v) => {
              change(v, `${f.label} changed`);
            }}
          />
        }
      />
    );
  return (
    <Row
      title={f.label}
      detail={f.help}
      value={many(f.value, f.type === 'people' ? 'person' : 'item')}
      chevron
      render={link(classic)}
    />
  );
}

export default function Companion() {
  const { name = '' } = useParams();
  const read = useCompanion(name);
  const act = useCompanionAction(name);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const d = read.data;
  const back = { label: 'Companions', to: '/next/companions' };
  if (read.isError)
    return (
      <Screen title={name} back={back}>
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can't reach this companion">
          {read.error.message}
        </EmptyState>
      </Screen>
    );
  if (!d)
    return (
      <Screen title={name} back={back}>
        <SkeletonRows count={6} />
      </Screen>
    );
  const [word, tone] = statePill(d.state, d.health.down.map((a) => chatApp(a).name).join(' and ') || undefined);
  const home = d.apps.find((a) => a.home) ?? d.apps[0];
  const classic = `/agents/${d.profile}/${d.name}/settings`;
  const fields = visible(d);
  const restart = () => {
    setBusy(true);
    act('restart')
      .then(
        () => say(`Restarting ${d.display}`),
        (e: unknown) => sayError(e),
      )
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <Screen
      title={d.display}
      back={back}
      status={
        <>
          <Status tone={tone} live={d.state === 'live'}>
            {word}
          </Status>
          {d.problem && <span>{d.problem}</span>}
        </>
      }
    >
      {d.mine && (
        <QuickActions
          aria-label="Open"
          actions={[
            { label: 'Message', icon: 'chat', href: home?.link || undefined, disabled: !home?.link },
            { label: 'Cases', icon: 'inbox', href: `/agents/${d.profile}/${d.name}` },
            {
              label: 'Restart',
              icon: 'restart',
              onClick: () => {
                setAsking(true);
              },
              disabled: busy,
            },
          ]}
        />
      )}
      {d.needsYou > 0 && (
        <Group>
          <Row
            icon={<GlyphTile icon="inbox" tone="warn" />}
            title="Waiting on you"
            trailing={<Count n={d.needsYou} capsule />}
            chevron
            render={page('/next')}
          />
        </Group>
      )}
      <Group header="Channels" footer="Where it reads and answers. Each channel's features are on its page.">
        {d.apps.map((a) => {
          const [label, t] = CHANNEL_STATE[a.state];
          return (
            <Row
              key={a.id}
              icon={<AppTile app={a.id} />}
              title={a.name}
              detail={a.home ? 'Home' : a.detail || undefined}
              trailing={<Status tone={t}>{label}</Status>}
              chevron
              render={page(`/next/channels/${d.name}/${a.id}`)}
            />
          );
        })}
      </Group>
      <Group header="This week">
        <Row icon={<GlyphTile icon="inbox" />} title="Open cases" value={d.caseCounts.open} />
        <Row icon={<GlyphTile icon="check" />} title="Tasks" value={d.taskCount} />
        <Row icon={<GlyphTile icon="send" />} title="Messages sent" value={d.sentThisWeek.length} />
      </Group>
      {d.mine &&
        GROUPS.map(({ group, title }) => {
          const here = fields.filter((f) => f.group === group);
          return (
            here.length > 0 && (
              <Group key={group} header={title}>
                {here.map((f) => (
                  <SettingRow key={f.key} f={f} companion={d.name} classic={classic} />
                ))}
              </Group>
            )
          );
        })}
      {d.mine && (
        <Group header="Advanced" footer="Instructions, routing, secrets and diagnostics are in the classic hub for now.">
          {fields
            .filter((f) => (f.group ?? 'advanced') === 'advanced')
            .map((f) => (
              <SettingRow key={f.key} f={f} companion={d.name} classic={classic} />
            ))}
          <Row icon={<GlyphTile icon="gear" />} title="All settings" chevron render={link(classic)} />
          <Row
            icon={<GlyphTile icon="restart" />}
            title={`Restart ${d.display}`}
            variant="action"
            loading={busy}
            render={press(() => {
              setAsking(true);
            })}
          />
        </Group>
      )}
      <ConfirmDialog
        open={asking}
        title={`Restart ${d.display}?`}
        text="It's away for about a minute. Nothing waiting on you is lost."
        confirmLabel="Restart"
        onAnswer={(yes) => {
          setAsking(false);
          if (yes) restart();
        }}
      />
    </Screen>
  );
}
