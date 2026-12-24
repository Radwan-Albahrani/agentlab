import { useEffect, useState } from 'react';
import type { FirstDay, FirstDayStep } from '@agentlab/core/hub-first-day';
import {
  Button,
  GlyphTile,
  Group,
  Row,
  SectionHeader,
  Stack,
  Status,
  Wraps,
  page,
  press,
  say,
  sayError,
} from '@agentlab/ui';
import { canPush, installed, onIos, pushing, startPush } from '@/features/push';
import { plural } from '@/shared/utils/format';
import { useFirstDay, useFirstDayActions } from '@/features/first-day/api/firstDay';
import { RepoPicker } from './RepoPicker';

type Card = FirstDay;
type Repos = NonNullable<Card['repos']>;

/** A new person's first day on Home: a few steps, each one tap, gone once done or skipped. */
export function FirstDayCard() {
  const d = useFirstDay().data;
  if (!d?.agent) return null;
  return (
    <Stack gap="section" label="Getting started">
      {d.repos && <ReposStep agent={d.agent} repos={d.repos} />}
      {d.notifications && <NotifyStep reach={d.notifications} />}
      {d.qa && <QaStep agent={d.agent} kits={d.qa.kits} />}
    </Stack>
  );
}

/** A step under its name, with Skip beside it. */
function Step({ step, title, children }: { step: FirstDayStep; title: string; children: React.ReactNode }) {
  const { skip } = useFirstDayActions();
  return (
    <Stack gap="tight" label={title}>
      <SectionHeader
        title={title}
        action={{
          label: 'Skip',
          onPress: () => {
            skip(step).catch((e: unknown) => sayError(e));
          },
        }}
      />
      <Group>{children}</Group>
    </Stack>
  );
}

function ReposStep({ agent, repos }: { agent: string; repos: Repos }) {
  const { add } = useFirstDayActions();
  const [picking, setPicking] = useState(false);
  const retry = (repo: string) => {
    add(agent, [repo]).then(
      (why) => why && sayError(new Error(why)),
      (e: unknown) => sayError(e),
    );
  };
  return (
    <Step step="repos" title="Your repositories">
      {repos.adding.map((r) => (
        <Row
          key={r.repo}
          icon={
            r.state === 'failed' ? (
              <GlyphTile icon="alert" tone="warn" />
            ) : r.state === 'done' ? (
              <GlyphTile icon="check" tone="ok" />
            ) : (
              <GlyphTile icon="clock" />
            )
          }
          title={<Wraps>{r.repo}</Wraps>}
          detail={
            <Wraps>
              {r.state === 'failed'
                ? r.why
                : r.state === 'done'
                  ? 'Added'
                  : r.state === 'cloning'
                    ? 'Adding…'
                    : 'Waiting'}
            </Wraps>
          }
          wrap
          accessory={
            r.state === 'failed' ? (
              <Button
                variant="gray"
                size="sm"
                onClick={() => {
                  retry(r.repo);
                }}
              >
                Retry
              </Button>
            ) : undefined
          }
        />
      ))}
      {repos.github ? (
        <Row
          icon={<GlyphTile icon="folder" />}
          title={repos.adding.length ? 'Pick more' : 'Pick repositories'}
          detail={<Wraps>Your agent gets a copy to work in</Wraps>}
          wrap
          chevron
          render={press(() => {
            setPicking(true);
          })}
        />
      ) : (
        <Row
          icon={<GlyphTile icon="key" />}
          title="Sign in to GitHub"
          detail={<Wraps>Then pick your repositories</Wraps>}
          wrap
          chevron
          render={page(`/agents/${agent}/accounts`)}
        />
      )}
      {picking && (
        <RepoPicker
          agent={agent}
          onClose={() => {
            setPicking(false);
          }}
        />
      )}
    </Step>
  );
}

function NotifyStep({ reach }: { reach: NonNullable<Card['notifications']> }) {
  const { read } = useFirstDayActions();
  const able = canPush() && !(onIos() && !installed());
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (able) void pushing().then(setOn, () => undefined);
  }, [able]);
  const turnOn = async () => {
    try {
      say(await startPush());
      setOn(true);
      await read();
    } catch (e) {
      sayError(e);
    }
  };
  return (
    <Step step="notifications" title="Notifications">
      {able ? (
        <Row
          icon={<GlyphTile icon="bell" />}
          title="This device"
          detail={<Wraps>When something waits on you</Wraps>}
          wrap
          accessory={
            on ? (
              <Status tone="ok">On</Status>
            ) : (
              <Button variant="gray" size="sm" onClick={() => void turnOn()}>
                Turn on
              </Button>
            )
          }
        />
      ) : (
        <Row
          icon={<GlyphTile icon="bell" />}
          title="This device"
          detail={<Wraps>{onIos() ? 'Add the hub to your Home Screen first' : 'This browser can’t show them'}</Wraps>}
          wrap
          chevron
          render={page('/notifications')}
        />
      )}
      {reach.iphone !== null &&
        (reach.iphone ? (
          <Row icon={<GlyphTile icon="check" tone="ok" />} title="iPhone" detail="Linked" />
        ) : (
          <Row
            icon={<GlyphTile icon="link" />}
            title="iPhone"
            detail="Link it for pings"
            chevron
            render={page('/notifications')}
          />
        ))}
    </Step>
  );
}

function QaStep({ agent, kits }: { agent: string; kits: NonNullable<Card['qa']>['kits'] }) {
  const { make } = useFirstDayActions();
  const [asked, setAsked] = useState('');
  const busy = !!asked || kits.some((k) => k.making);
  const ask = async (repo: string) => {
    setAsked(repo);
    try {
      const why = await make(agent, repo);
      if (why) sayError(new Error(why));
    } catch (e) {
      sayError(e);
    }
    setAsked('');
  };
  return (
    <Step step="qa" title="QA scripts">
      {kits.slice(0, 3).map((k) => (
        <Row
          key={k.repo}
          icon={<GlyphTile icon={k.making ? 'clock' : k.why ? 'alert' : 'plus'} tone={k.why ? 'warn' : undefined} />}
          title={<Wraps>{k.repo}</Wraps>}
          detail={
            <Wraps>
              {k.making ? 'Being made: this takes a while' : k.why || `${plural(k.reviews, 'review')} to learn from`}
            </Wraps>
          }
          wrap
          accessory={
            k.making ? undefined : (
              <Button
                variant="gray"
                size="sm"
                disabled={busy}
                loading={asked === k.repo}
                onClick={() => void ask(k.repo)}
              >
                {k.why ? 'Retry' : 'Make'}
              </Button>
            )
          }
        />
      ))}
    </Step>
  );
}
