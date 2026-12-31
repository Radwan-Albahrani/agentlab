import { useState } from 'react';
import type { T3Link, T3LinkAct } from '@agentlab/core/accounts';
import { T3_CHOICE_WORDS } from '@agentlab/core/t3-connect-rules';
import { useNav, useT3Link } from '@/shared/api/queries';
import {
  AgentMark,
  Button,
  GlyphTile,
  Group,
  Icon,
  Menu,
  MenuContent,
  MenuGroup,
  MenuItem,
  MenuTrigger,
  Mono,
  PageSheet,
  press,
  Row,
  RowMenu,
  Spinner,
  Status,
  Wraps,
} from '@agentlab/ui';
import { copyText, useAct } from '@/shared/hooks/act';
import { OpenStep, Terminal } from './signIns';

// Each of the viewer's agents linked to their T3 account, for phone notifications and, if allowed, remote access.

type How = NonNullable<T3LinkAct['how']>;

const REMOTE_WARNING = 'This lets you reach your agent through T3’s cloud, past this server’s own sign-in.';

/** The "T3 notifications" group; `bark`: the viewer's iPhone also gets Bark's pushes. */
export function T3Notifications({ bark }: { bark: boolean }) {
  const mine = useNav().data?.agents.filter((a) => a.mine) ?? [];
  const host = mine.find((a) => a.host)?.name;
  // the host agent has a row only where its own setting allows notifications
  const hostAllowed = useT3Link(host ?? '', !!host).data?.allowed === 'publish';
  const agents = mine.filter((a) => !a.host || hostAllowed);
  if (!agents.length) return null;
  return (
    <Group
      header="T3 notifications"
      footer={`Notifications and Live Activities in the T3 app, signed in with your own T3 account. Connecting restarts T3 once no chat is running.${
        bark ? ' Bark is linked too, so one event may ring twice: turn kinds off in either app.' : ''
      }`}
    >
      {agents.map((a) => (
        <AgentLink key={a.name} name={a.name} />
      ))}
    </Group>
  );
}

/** Where the link stands, under the agent's name. */
function Standing({ link }: { link: T3Link }) {
  if (link.state === 'off') return <Wraps>Turned off by your admin</Wraps>;
  if (link.state === 'none') return 'Off';
  if (link.state === 'failed') return <Status tone="bad">Failed</Status>;
  if (link.state === 'connected')
    return <Status tone="ok">{link.mode === 'managed' ? 'Connected, remote too' : 'Connected'}</Status>;
  return (
    <Status tone="info" live>
      {link.state === 'waiting' ? 'Waiting for you' : 'Connects after chats'}
    </Status>
  );
}

function AgentLink({ name }: { name: string }) {
  const { data: link, isError } = useT3Link(name);
  const act = useAct();
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState<How>('publish'); // what Try again asks for
  const send = (body: T3LinkAct, confirm?: Parameters<typeof act>[2]) =>
    act(`/api/agents/${name}/t3-connect`, body, { refusal: true, ...confirm });
  const connect = async (how: How) => {
    setAsked(how);
    const confirm =
      how === 'remote'
        ? { confirm: { title: 'Allow remote access?', text: REMOTE_WARNING, confirm: 'Connect' } }
        : undefined;
    if (await send({ action: 'connect', how }, confirm)) setOpen(true);
  };
  const icon = <AgentMark name={name} size="small" />;
  if (!link)
    return (
      <Row
        icon={icon}
        title={name}
        detail={isError ? 'Not answering' : 'Checking…'}
        trailing={isError ? <Status tone="bad">Offline</Status> : <Spinner />}
      />
    );
  const underway = link.state === 'waiting' || link.state === 'failed';
  return (
    <>
      <Row
        icon={icon}
        title={name}
        detail={<Standing link={link} />}
        trailing={<Trailing name={name} link={link} connect={(how) => void connect(how)} send={send} />}
        chevron={underway}
        render={
          underway
            ? press(() => {
                setOpen(true);
              })
            : undefined
        }
      />
      {open && (
        <LinkSheet
          link={link}
          onClose={() => {
            setOpen(false);
          }}
          onCancel={() => {
            void send({ action: 'cancel' });
            setOpen(false);
          }}
          onRetry={() => void connect(asked)}
        />
      )}
    </>
  );
}

function Trailing({
  name,
  link,
  connect,
  send,
}: {
  name: string;
  link: T3Link;
  connect: (how: How) => void;
  send: (body: T3LinkAct, how?: { confirm: { title: string; text: string; confirm: string; danger: true } }) => unknown;
}) {
  if (link.state !== 'none' && link.state !== 'connected') return null;
  if (link.state === 'connected')
    return (
      <RowMenu
        label={`${name}: T3 Connect`}
        actions={[
          ...(link.allowed === 'remote' && link.mode !== 'managed'
            ? [
                {
                  label: 'Add remote access',
                  icon: 'globe' as const,
                  onSelect: () => {
                    connect('remote');
                  },
                },
              ]
            : []),
          {
            label: 'Disconnect',
            icon: 'close' as const,
            danger: true,
            onSelect: () =>
              void send(
                { action: 'disconnect' },
                {
                  confirm: {
                    title: `Disconnect ${name} from T3?`,
                    text: 'Its notifications stop and it signs out of your T3 account.',
                    confirm: 'Disconnect',
                    danger: true,
                  },
                },
              ),
          },
        ]}
      />
    );
  if (link.allowed !== 'remote')
    return (
      <Button
        variant="tinted"
        size="sm"
        onClick={() => {
          connect('publish');
        }}
      >
        Connect
      </Button>
    );
  return (
    <Menu>
      <MenuTrigger variant="tinted" size="sm">
        Connect
      </MenuTrigger>
      <MenuContent align="end">
        <MenuGroup>
          <MenuItem
            onSelect={() => {
              connect('publish');
            }}
          >
            <Icon name="bell" />
            {T3_CHOICE_WORDS.publish}
          </MenuItem>
          <MenuItem
            onSelect={() => {
              connect('remote');
            }}
          >
            <Icon name="globe" />
            {T3_CHOICE_WORDS.remote}
          </MenuItem>
        </MenuGroup>
      </MenuContent>
    </Menu>
  );
}

/** The sign-in step by step: T3's page, the code it shows, and how it ended. */
function LinkSheet({
  link,
  onClose,
  onCancel,
  onRetry,
}: {
  link: T3Link;
  onClose: () => void;
  onCancel: () => void;
  onRetry: () => void;
}) {
  const [open, setOpen] = useState(true);
  return (
    <PageSheet
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) onClose();
      }}
      title="Connect T3"
    >
      {link.state === 'waiting' && (
        <>
          <OpenStep name="T3" url={link.url} />
          <Group header="2 · Approve this code" footer="T3’s page asks for it. Approve only if it matches.">
            {link.code ? (
              <Row
                icon={<GlyphTile icon="key" tone="accent" />}
                title={<Mono>{link.code}</Mono>}
                trailing={
                  <Button variant="tinted" size="sm" onClick={() => void copyText(link.code, 'Code copied')}>
                    Copy
                  </Button>
                }
              />
            ) : (
              <Row icon={<Spinner />} title="Waiting for the code…" />
            )}
          </Group>
        </>
      )}
      {link.state === 'restarting' && (
        <Group footer="You can close this.">
          <Row
            icon={<GlyphTile icon="check" tone="ok" />}
            title="Approved"
            detail="Connects once no chat is running."
          />
        </Group>
      )}
      {link.state === 'connected' && (
        <Group>
          <Row icon={<GlyphTile icon="check" tone="ok" />} title="Connected" />
        </Group>
      )}
      {link.state === 'failed' && (
        <Group>
          <Row icon={<GlyphTile icon="alert" tone="bad" />} title="Didn’t finish" />
          <Row title="Try again" variant="action" render={press(onRetry)} />
        </Group>
      )}
      {link.screen && <Terminal screen={link.screen} />}
      {link.state === 'waiting' && (
        <Group>
          <Row title="Cancel sign-in" variant="action" render={press(onCancel)} />
        </Group>
      )}
    </PageSheet>
  );
}
