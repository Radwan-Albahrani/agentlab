import { useState } from 'react';
import { usePeople } from '@/shared/api/queries';
import type { PersonRow, Suggestion } from '@agentlab/core/hub-people';
import { plural } from '@/shared/utils/format';
import { appNames, filterPeople, filterSuggestions, howLine, REASON_WORDS } from '@/features/channels/utils/people';
import {
  Button,
  EmptyState,
  Footnote,
  Group,
  GlyphTile,
  Icon,
  Inline,
  page as pageLink,
  PersonMark,
  press,
  Row,
  RowMenu,
  Screen,
  SearchField,
  SkeletonRows,
} from '@agentlab/ui';
import { AppTile } from '@/shared/components/AppTile';
import { useAct } from '@/shared/hooks/act';
import { CompanionsOrChannels } from '@/features/companions';
import { PersonSheet } from './PersonSheet';

/** Two people the matcher thinks are one: confirmed in one tap, or turned down for good. */
function SuggestionRow({ s }: { s: Suggestion }) {
  const act = useAct();
  return (
    <Row
      title={`${s.a.name} and ${s.b.name}`}
      detail={REASON_WORDS[s.reason]}
      wrap
      trailing={
        <Button
          variant="tinted"
          size="sm"
          onClick={() => {
            void act('/api/people', { do: 'merge', a: s.a.id, b: s.b.id });
          }}
        >
          Merge
        </Button>
      }
      accessory={
        <RowMenu
          label={`${s.a.name} and ${s.b.name}: actions`}
          actions={[
            {
              label: 'Not the same person',
              icon: 'close',
              danger: true,
              onSelect: () => {
                void act('/api/people', { do: 'dismiss', a: s.a.id, b: s.b.id });
              },
            },
          ]}
        />
      }
    />
  );
}

/** One person: a mark, their apps and how sure it is they are one, and the app tiles they are on. */
function PersonLine({ p, onOpen }: { p: PersonRow; onOpen: () => void }) {
  const apps = [...new Set(p.apps.map((a) => a.app))];
  return (
    <Row
      icon={<PersonMark name={p.name} />}
      title={p.name}
      detail={howLine(p) || appNames(p).join(' · ')}
      trailing={
        <Inline gap="sm">
          {apps.map((a) => (
            <AppTile key={a} app={a} />
          ))}
        </Inline>
      }
      chevron
      render={press(onOpen)}
    />
  );
}

/** Who your companions can reach, across your chat apps: the list fills itself from what each app lists; it joins the
 * same person on two apps by number, email or name, suggests the doubtful ones, and keeps what you decide. */
export default function People() {
  const query = usePeople();
  const [q, setQ] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const data = query.data;
  const shown = data ? filterPeople(data.people, q) : [];
  const suggested = data ? filterSuggestions(data.suggestions, q) : [];
  const open = data?.people.find((p) => p.id === openId);
  return (
    <Screen title="People">
      <CompanionsOrChannels value="people" />
      {query.isError ? (
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Couldn’t load your people">
          {query.error.message}
        </EmptyState>
      ) : !data ? (
        <SkeletonRows count={6} />
      ) : (
        <>
          {!data.reachable && (
            <Group>
              <Row
                icon={<GlyphTile icon="alert" tone="warn" />}
                title="Your channels service isn’t answering"
                detail="Your people show once it is back."
                wrap
              />
            </Group>
          )}
          {data.people.length === 0 ? (
            <EmptyState
              icon={<Icon name="people" />}
              title="No people yet"
              action={
                <Button variant="filled" render={pageLink('/channels')}>
                  Open channels
                </Button>
              }
            >
              This list fills itself from the chat apps you connect. The same person on two apps is joined by their
              number, email or name.
            </EmptyState>
          ) : (
            <>
              <SearchField
                aria-label="Search people"
                placeholder="Search people"
                value={q}
                onChange={(e) => {
                  setQ(e.target.value);
                }}
              />
              {suggested.length > 0 && (
                <Group
                  header={`Might be the same person · ${suggested.length}`}
                  footer="Merge joins them as one person; you can split them again any time."
                >
                  {suggested.map((s) => (
                    <SuggestionRow key={s.key} s={s} />
                  ))}
                </Group>
              )}
              {shown.length > 0 ? (
                <Group header={plural(shown.length, 'person', 'people')}>
                  {shown.map((p) => (
                    <PersonLine
                      key={p.id}
                      p={p}
                      onOpen={() => {
                        setOpenId(p.id);
                      }}
                    />
                  ))}
                </Group>
              ) : (
                <EmptyState icon={<Icon name="search" />} title="No one matches">
                  Try a name, a number or an app.
                </EmptyState>
              )}
              {data.ambiguous > 0 && (
                <Footnote>
                  {`${plural(data.ambiguous, 'name')} on one app belong to more than one person. They are never joined on their own: open one and merge them if they are the same.`}
                </Footnote>
              )}
            </>
          )}
          <PersonSheet
            person={open}
            others={data.people.filter((p) => p.id !== openId)}
            onClose={() => {
              setOpenId(null);
            }}
          />
        </>
      )}
    </Screen>
  );
}
