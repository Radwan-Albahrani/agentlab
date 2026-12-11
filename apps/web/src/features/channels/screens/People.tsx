import { useDeferredValue, useMemo, useState } from 'react';
import { usePeople } from '@/shared/api/queries';
import type { PersonRow, Suggestion } from '@agentlab/core/hub-people';
import { plural } from '@/shared/utils/format';
import {
  ambiguousNote,
  appNames,
  filterPeople,
  filterSuggestions,
  howLine,
  PAGE_SIZE,
  REASON_WORDS,
  sortPeople,
} from '@/features/channels/utils/people';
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
  Text,
} from '@agentlab/ui';
import { AppTile } from '@/shared/components/AppTile';
import { useAct } from '@/shared/hooks/act';
import { IdentityRow } from '@/features/channels/components/IdentityRow';
import { CompanionsOrChannels } from '@/features/companions';
import { PersonSheet } from './PersonSheet';

/** Two people the matcher thinks are one: confirmed in one tap, or turned down for good. Under it are both sides' apps,
 * each opening that person in their app, to check who they are before confirming. */
function SuggestionRow({ s }: { s: Suggestion }) {
  const act = useAct();
  return (
    <>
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
      {[...s.a.apps, ...s.b.apps]
        .filter((a) => !a.gone)
        .map((a) => (
          <IdentityRow key={`${a.channel}:${a.id}`} app={a} />
        ))}
    </>
  );
}

/** One person: a mark, their apps and how sure it is they are one, and the app tiles they are on. */
function PersonLine({ p, onOpen }: { p: PersonRow; onOpen: () => void }) {
  const apps = [...new Set(p.apps.map((a) => a.app))];
  return (
    <Row
      icon={<PersonMark name={p.name} />}
      title={
        <>
          {p.name}
          <Text as="div" variant="footnote" tone="muted">
            {howLine(p) || appNames(p).join(' · ')}
          </Text>
        </>
      }
      wrap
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
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [openId, setOpenId] = useState<string | null>(null);
  const data = query.data;
  const wanted = useDeferredValue(q);
  const sorted = useMemo(() => sortPeople(data?.people ?? []), [data?.people]);
  const found = useMemo(() => filterPeople(sorted, wanted), [sorted, wanted]);
  const shown = found.slice(0, limit);
  const suggested = data ? filterSuggestions(data.suggestions, wanted) : [];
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
                  setLimit(PAGE_SIZE);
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
                <Group header={plural(found.length, 'person', 'people')}>
                  {shown.map((p) => (
                    <PersonLine
                      key={p.id}
                      p={p}
                      onOpen={() => {
                        setOpenId(p.id);
                      }}
                    />
                  ))}
                  {found.length > shown.length && (
                    <Row
                      title={`Show ${Math.min(PAGE_SIZE, found.length - shown.length)} more`}
                      detail={`${found.length - shown.length} not shown`}
                      variant="action"
                      render={press(() => {
                        setLimit(limit + PAGE_SIZE);
                      })}
                    />
                  )}
                </Group>
              ) : (
                <EmptyState icon={<Icon name="search" />} title="No one matches">
                  Try a name, a number or an app.
                </EmptyState>
              )}
              {data.ambiguous > 0 && <Footnote>{ambiguousNote(data.ambiguous)}</Footnote>}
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
