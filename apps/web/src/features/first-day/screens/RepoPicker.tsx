import { useState } from 'react';
import type { HubRepos } from '@agentlab/core/hub-first-day';
import {
  EmptyState,
  FormSheet,
  GlyphTile,
  Group,
  Icon,
  Row,
  SearchField,
  SkeletonRows,
  Wraps,
  check,
  sayError,
} from '@agentlab/ui';
import { plural } from '@/shared/utils/format';
import { useFirstDayActions, useRepos } from '@/features/first-day/api/firstDay';

type Repo = HubRepos['repos'][number];

const SHOWN = 60; // more is found by typing
const MOST = 50; // the hub takes no more at once

// the ones that can't be picked, and what each row says of itself
const SETTLED: Partial<Record<Repo['state'], string>> = { done: 'Added', queued: 'Waiting', cloning: 'Adding…' };
const NOTE: Partial<Record<Repo['state'], string>> = { cloned: 'Cloned, not in T3 yet', failed: 'Failed last time' };

/** Picking repositories to add, the most recently pushed first; several at once. */
export function RepoPicker({ agent, onClose }: { agent: string; onClose: () => void }) {
  const read = useRepos(agent);
  const { add } = useFirstDayActions();
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      const why = await add(agent, [...picked]);
      if (why) sayError(new Error(why));
      else onClose();
    } catch (e) {
      sayError(e);
    }
    setBusy(false);
  };
  const toggle = (repo: string) => {
    const next = new Set(picked);
    if (!next.delete(repo) && next.size < MOST) next.add(repo);
    setPicked(next);
  };
  return (
    <FormSheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Repos" // a longer title pushes Add off the narrowest phone's sheet
      submit={picked.size ? `Add ${picked.size}` : 'Add'}
      canSubmit={picked.size > 0}
      busy={busy}
      onSubmit={() => void submit()}
    >
      <SearchField
        aria-label="Search repositories"
        placeholder="Search"
        value={query}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        onChange={(e) => {
          setQuery(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.preventDefault(); // Enter never adds what is ticked
        }}
      />
      <List read={read} query={query} picked={picked} onToggle={toggle} />
    </FormSheet>
  );
}

function List({
  read,
  query,
  picked,
  onToggle,
}: {
  read: ReturnType<typeof useRepos>;
  query: string;
  picked: ReadonlySet<string>;
  onToggle: (repo: string) => void;
}) {
  const d = read.data;
  if (!d) {
    return read.isError ? (
      <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t list your repositories">
        {read.error.message}
      </EmptyState>
    ) : (
      <SkeletonRows count={6} />
    );
  }
  if (d.why || !d.github) {
    return (
      <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t list your repositories">
        {d.why || 'Sign in to GitHub first.'}
      </EmptyState>
    );
  }
  if (!d.repos.length) {
    return (
      <EmptyState icon={<Icon name="folder" />} title="No repositories yet">
        This GitHub account can’t reach any repository.
      </EmptyState>
    );
  }
  const words = query.trim().toLowerCase();
  const found = words ? d.repos.filter((r) => r.repo.toLowerCase().includes(words)) : d.repos;
  const more = found.length - SHOWN;
  return (
    <Group footer={more > 0 ? `${plural(more, 'more repository', 'more repositories')}: type to narrow` : undefined}>
      {found.length === 0 && <Row title="Nothing matches" disabled />}
      {found.slice(0, SHOWN).map((r) => (
        <RepoRow
          key={r.repo}
          repo={r}
          on={picked.has(r.repo)}
          onToggle={() => {
            onToggle(r.repo);
          }}
        />
      ))}
    </Group>
  );
}

function RepoRow({ repo, on, onToggle }: { repo: Repo; on: boolean; onToggle: () => void }) {
  const settled = SETTLED[repo.state];
  const [owner = '', name = ''] = repo.repo.split('/');
  return (
    <Row
      icon={<GlyphTile icon={settled ? 'check' : 'folder'} tone={repo.state === 'done' ? 'ok' : undefined} />}
      title={<Wraps>{name}</Wraps>}
      detail={<Wraps>{[owner, repo.private ? 'private' : '', NOTE[repo.state]].filter(Boolean).join(' · ')}</Wraps>}
      wrap
      value={settled}
      trailing={on ? <Icon name="check" /> : undefined}
      disabled={!!settled}
      render={settled ? undefined : check(on, onToggle)}
    />
  );
}
