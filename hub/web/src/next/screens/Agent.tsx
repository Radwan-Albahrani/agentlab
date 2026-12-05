import { useState } from 'react';
import { useParams } from 'react-router';
import { useRestart } from '../../api/next';
import { useAgent, useNav, useNowBoard } from '../../api/queries';
import { AGENT_STATES, agentState, ONLINE } from '../../lib/agentState';
import { statePill } from '../../lib/companion';
import { containerLabel, gb, gbFromMB, plural } from '../../lib/format';
import {
  AgentMark,
  AppTile,
  ConfirmDialog,
  EmptyState,
  GlyphTile,
  Group,
  Icon,
  LiveCard,
  page,
  press,
  QuickActions,
  Row,
  Screen,
  SkeletonRows,
  Status,
  say,
  sayError,
} from '../ds';

export default function Agent() {
  const { name = '' } = useParams();
  const read = useAgent(name);
  const now = useNowBoard().data?.agents.find((a) => a.name === name);
  const hues = useNav().data?.colors;
  const restart = useRestart();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const d = read.data;
  const a = d?.agent;
  const online = ONLINE[a?.state ?? (a?.online ? 'online' : 'offline')];
  const work = now && a?.online ? agentState(now) : null;
  const container =
    d?.containers?.find((s) => s.role === 'agent')?.containers.find((c) => c.service === 'agent') ??
    d?.containers?.[0]?.containers[0];
  const back = { label: 'Agents', to: '/next/agents' };

  if (read.isError)
    return (
      <Screen title={name} back={back}>
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can't reach this agent">
          {read.error.message}
        </EmptyState>
      </Screen>
    );

  return (
    <Screen
      title={name}
      back={back}
      status={
        a && (
          <>
            <Status tone={online.tone}>{online.label}</Status>
            {!d.mine && <span>{`${d.owner}'s`}</span>}
          </>
        )
      }
    >
      {!d || !a ? (
        <SkeletonRows count={6} />
      ) : (
        <>
          {a.links && (
            <QuickActions
              aria-label="Open"
              actions={[
                { label: 'Chat', icon: 'chat', href: a.links.chat },
                { label: 'Terminal', icon: 'terminal', href: a.links.terminal, disabled: !a.links.terminal },
                { label: 'Files', icon: 'folder', href: a.links.files, disabled: !a.links.files },
                { label: 'Browser', icon: 'globe', href: a.links.browser ?? undefined, disabled: !a.links.browser },
              ]}
            />
          )}
          {work && work.state !== 'done' && (
            <LiveCard
              mark={<AgentMark name={name} hues={hues} />}
              title={AGENT_STATES[work.state].label}
              step={work.step}
              waiting={work.state === 'you'}
              to={`/next/agents/${name}`}
            />
          )}
          {d.companions.length > 0 && (
            <Group header="Companions">
              {d.companions.map((c) => {
                const [word, tone] = statePill(c.state);
                return (
                  <Row
                    key={c.name}
                    icon={<AppTile app={c.app ?? c.apps[0]?.id ?? ''} />}
                    title={c.display}
                    detail={
                      c.waiting
                        ? `${plural(c.waiting, 'thing')} waiting on you`
                        : c.working
                          ? `${c.working} working`
                          : plural(c.tasks, 'task')
                    }
                    trailing={<Status tone={tone}>{word}</Status>}
                    chevron
                    render={page(`/next/companions/${c.name}`)}
                  />
                );
              })}
            </Group>
          )}
          {a.accounts && a.accounts.length > 0 && (
            <Group header="Accounts" footer="The model accounts its chats run on. The active one is used first.">
              {a.accounts.map((acc) => (
                <Row
                  key={acc.key}
                  icon={<GlyphTile icon="key" tone={acc.signedIn ? undefined : 'warn'} />}
                  title={acc.label}
                  detail={acc.detail || undefined}
                  trailing={
                    acc.active ? (
                      <Status tone="ok">Active</Status>
                    ) : (
                      <Status tone={acc.signedIn ? 'idle' : 'warn'}>{acc.signedIn ? 'Signed in' : 'Signed out'}</Status>
                    )
                  }
                />
              ))}
            </Group>
          )}
          <Group header="Resources">
            {a.resources && (
              <Row
                icon={<GlyphTile icon="bolt" />}
                title="Memory"
                value={
                  a.resources.limitMB
                    ? `${gbFromMB(a.resources.usedMB)} of ${gbFromMB(a.resources.limitMB)} GB`
                    : `${gbFromMB(a.resources.usedMB)} GB`
                }
              />
            )}
            {d.disk && <Row icon={<GlyphTile icon="disk" />} title="Disk" value={`${gb(d.disk.used)} of ${gb(d.disk.size)}`} />}
            {container && (
              <Row
                icon={<GlyphTile icon="server" />}
                title="Container"
                value={containerLabel(container.name)}
                detail={container.status}
              />
            )}
          </Group>
          {d.mine && container && (
            <Group header="Advanced" footer="It's away for about a minute. Its chats pick up where they were.">
              <Row
                icon={<GlyphTile icon="restart" />}
                title="Restart agent"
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
            title={`Restart ${name}?`}
            text="It's away for about a minute. Its chats pick up where they were."
            confirmLabel="Restart"
            onAnswer={(yes) => {
              setAsking(false);
              if (!yes || !container) return;
              setBusy(true);
              restart(container.name)
                .then(
                  () => say(`Restarting ${name}`),
                  (e: unknown) => sayError(e),
                )
                .finally(() => {
                  setBusy(false);
                });
            }}
          />
        </>
      )}
    </Screen>
  );
}
