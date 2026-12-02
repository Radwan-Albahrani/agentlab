import { useState } from 'react';
import { useActivity } from '../api/queries';
import type { ActivityFilter } from '../api/types';
import { Screen } from '../app/Screen';
import { useWide } from '../lib/useMedia';
import { Card } from '../ui/Card';
import { Segments } from '../ui/controls';
import { Feed } from '../ui/Feed';
import { Inline } from '../ui/layout';
import { PageHead, Section } from '../ui/page';
import { Pager } from '../ui/Pager';
import { Select } from '../ui/Select';

const PAGE = 25; // hub/screens.py ACTIVITY_PAGE

const FILTERS: { value: ActivityFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'storage', label: 'Storage' },
  { value: 'companions', label: 'Companions' },
  { value: 'agents', label: 'Agents' },
  { value: 'deploys', label: 'Deploys' },
  { value: 'failed', label: 'Failed only' },
];

/** Everything that happened, newest first: the whole feed behind Home's Recent, a page at a time, by what it is about. */
export function Activity() {
  const wide = useWide();
  const [show, setShow] = useState<ActivityFilter>('all');
  const [page, setPage] = useState(0);
  const query = useActivity(show, page);
  const pick = (v: string) => {
    setShow(v as ActivityFilter);
    setPage(0);
  };
  return (
    <Screen title="Activity" query={query}>
      {(d) => {
        const options = FILTERS.map((f) => ({ ...f, count: d.counts[f.value] }));
        return (
          <>
            <PageHead title="Activity" sub="Everything your agents, companions and the server did, newest first." />
            <Section
              title={FILTERS.find((f) => f.value === show)?.label ?? 'All'}
              sub={`${d.total} event${d.total === 1 ? '' : 's'}`}
              right={
                <Inline gap="md">
                  {wide ? (
                    <Segments label="Show" value={show} options={options} onChange={pick} />
                  ) : (
                    <Select
                      label="Show"
                      value={show}
                      options={options.map((o) => ({ value: o.value, label: `${o.label} · ${o.count}` }))}
                      onChange={pick}
                    />
                  )}
                  <Pager page={d.page} pages={Math.max(1, Math.ceil(d.total / PAGE))} setPage={setPage} />
                </Inline>
              }
            >
              <Card>
                <Feed events={d.events} showSource empty={show === 'all' ? undefined : 'Nothing of this kind lately.'} />
              </Card>
            </Section>
          </>
        );
      }}
    </Screen>
  );
}
