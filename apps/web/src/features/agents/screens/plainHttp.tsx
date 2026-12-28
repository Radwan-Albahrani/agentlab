import { useState } from 'react';
import type { PlainHttp as Data, PlainHttpAgent } from '@agentlab/core/hub-system';
import { AgentMark, choose, GlyphTile, Group, Icon, PageSheet, press, Row, Wraps } from '@agentlab/ui';
import { useAct } from '@/shared/hooks/act';

const ON = 'HTTP and HTTPS';
const OFF = 'HTTPS only';
const SAME = 'Same as everyone';
const HELD = 'HTTP stays on until HTTPS serves it';
const FIXED = 'Set by [host_agent] address in cluster.toml';

const word = (on: boolean) => (on ? ON : OFF);
const detail = (a: PlainHttpAgent) => {
  if (a.fixed) return FIXED;
  if (a.held) return `${a.value === 'default' ? SAME : OFF} · ${HELD}`;
  return a.value === 'default' ? SAME : word(a.value === 'on');
};

/** Whether published ports take plain http beside HTTPS: one setting for everyone, and an agent's own over it. */
export function PlainHttp({ http, disabled }: { http: Data; disabled: boolean }) {
  // '' is everyone
  const [who, setWho] = useState<string | null>(null);
  if (!http.https)
    return (
      <Group header="Plain HTTP" footer="Turn on [auth.tailscale] https in cluster.toml to choose.">
        <Row icon={<GlyphTile icon="link" />} title="HTTP only" detail="No HTTPS address yet" />
      </Group>
    );
  const picked = http.agents.find((a) => a.id === who);
  return (
    <>
      <Group header="Plain HTTP" footer="HTTPS addresses work either way. HTTPS only closes the plain http ones.">
        <Row
          icon={<GlyphTile icon="link" tone={http.held ? 'warn' : undefined} />}
          title="Everyone"
          detail={<Wraps>{http.held ? `${OFF} · ${HELD}` : word(http.everyone)}</Wraps>}
          chevron
          disabled={disabled}
          render={press(() => {
            setWho('');
          })}
        />
        {http.agents.map((a) => (
          <Row
            key={a.id}
            icon={<AgentMark name={a.id} size="small" />}
            title={a.id}
            detail={<Wraps>{detail(a)}</Wraps>}
            chevron={!a.fixed}
            disabled={disabled}
            render={
              a.fixed
                ? undefined
                : press(() => {
                    setWho(a.id);
                  })
            }
          />
        ))}
      </Group>
      {who !== null && (
        <HttpSheet
          http={http}
          agent={picked}
          onClose={() => {
            setWho(null);
          }}
        />
      )}
    </>
  );
}

type Value = PlainHttpAgent['value'];

/** The choices for one agent, or for everyone without one; a change is confirmed first. */
function HttpSheet({ http, agent, onClose }: { http: Data; agent?: PlainHttpAgent; onClose: () => void }) {
  const act = useAct();
  const [open, setOpen] = useState(true);
  const now: Value = agent ? agent.value : http.everyone ? 'on' : 'off';
  const off = (v: Value) => v === 'off' || (v === 'default' && !http.everyone);
  const blocked = agent ? agent.blocked : http.blocked;
  const shut = (o: boolean) => {
    setOpen(o);
    if (!o) onClose();
  };
  const pick = async (value: Value) => {
    if (value === now) {
      shut(false);
      return;
    }
    const name = agent ? (agent.host ? 'the host agent' : agent.id) : '';
    const restarts = agent
      ? `If this changes what ${name} listens on, it restarts now; a running chat stops and T3 picks it up again.`
      : 'The hub and each agent this changes restart now; running chats stop and T3 picks them up again.';
    const repair = off(value)
      ? ` Devices paired with an http address must be paired again on the https one.${
          !agent && http.url ? ` Open the hub at ${http.url} from then on.` : ''
        }`
      : '';
    const done = await act(
      '/api/manage/http',
      { ...(agent && { id: agent.id }), http: value },
      {
        confirm: {
          title: `Plain HTTP for ${agent?.id ?? 'everyone'}?`,
          text: restarts + repair,
          confirm: 'Change',
        },
      },
    );
    if (done) shut(false);
  };
  const choices: Value[] = agent ? ['default', 'on', 'off'] : ['on', 'off'];
  return (
    <PageSheet open={open} onOpenChange={shut} title={`Plain HTTP: ${agent?.id ?? 'everyone'}`}>
      <Group footer={blocked || 'Plain http addresses stop working with HTTPS only; HTTPS ones keep working.'}>
        {choices.map((c) => {
          const no = c !== now && off(c) && !!blocked;
          return (
            <Row
              key={c}
              title={<Wraps>{c === 'default' ? SAME : word(c === 'on')}</Wraps>}
              detail={c === 'default' ? word(http.everyone) : undefined}
              trailing={c === now ? <Icon name="check" /> : undefined}
              disabled={no}
              render={no ? undefined : choose(c === now, () => void pick(c))}
            />
          );
        })}
      </Group>
    </PageSheet>
  );
}
