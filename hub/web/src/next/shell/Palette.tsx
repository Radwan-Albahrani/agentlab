import { useDeferredValue, useState } from 'react';
import { useNavigate } from 'react-router';
import { useRestart, useSearch, type Decisions } from '../../api/next';
import { useNav, useOverview } from '../../api/queries';
import { chooseNext } from '../../lib/nextHub';
import { useScheme } from '../../theme/mode';
import { ConfirmDialog, CommandPalette, Icon, Kbd, PaletteGroup, PaletteItem, say, sayError } from '../ds';
import { agentContainer, MACHINE, nextPath, PLACES } from './places';

/**
 * The palette: find anything and act on it. Places, then what waits on you (send or decline it from here), agents to
 * open or restart, a new issue named by what was typed, and what the hub's search finds.
 */
export function Palette({
  open,
  onOpenChange,
  decisions,
  onNewIssue,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  decisions: Decisions;
  onNewIssue: (title: string) => void;
}) {
  const navigate = useNavigate();
  const nav = useNav().data;
  const overview = useOverview().data;
  const restart = useRestart();
  const [scheme, toggleScheme] = useScheme();
  const [query, setQuery] = useState('');
  const words = useDeferredValue(query.trim());
  const found = useSearch(words, open).data?.results;
  const [restarting, setRestarting] = useState('');

  const close = () => {
    onOpenChange(false);
    setQuery('');
  };
  const go = (to: string) => {
    close();
    void navigate(to);
  };
  const asked = (overview?.needs ?? []).flatMap((need) =>
    (need.decisions ?? []).filter((d) => d.state === 'waiting').map((d) => ({ companion: need.companion?.name ?? '', d })),
  );
  const issueTitle = query.replace(/^new issue:?\s*/i, '').trim();

  return (
    <>
      <CommandPalette
        open={open}
        onOpenChange={(o) => {
          if (o) onOpenChange(true);
          else close();
        }}
        query={query}
        onQueryChange={setQuery}
        placeholder="Search, or type “approve”, “restart”…"
        footer={
          <>
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd> to choose · <Kbd>↵</Kbd> to run · <Kbd>esc</Kbd> to close
          </>
        }
      >
        <PaletteGroup label="Go to">
          {[...PLACES, ...MACHINE].map((p) => (
            <PaletteItem
              key={p.value}
              value={`go ${p.value}`}
              title={p.label}
              icon={<Icon name={p.icon} />}
              onSelect={() => {
                go(p.to);
              }}
            />
          ))}
        </PaletteGroup>
        {asked.length > 0 && (
          <PaletteGroup label="Waiting on you">
            {asked.flatMap((a) => [
              <PaletteItem
                key={`send ${a.d.id}`}
                value={`send ${a.d.id}`}
                title={`${a.d.yes || 'Approve'}: ${a.d.title}`}
                hint={a.d.who ? `For ${a.d.who}` : undefined}
                keywords={['approve', 'send', 'yes']}
                icon={<Icon name="send" />}
                onSelect={() => {
                  close();
                  void decisions.send(a);
                }}
              />,
              <PaletteItem
                key={`decline ${a.d.id}`}
                value={`decline ${a.d.id}`}
                title={`${a.d.no || 'Decline'}: ${a.d.title}`}
                keywords={['decline', 'no', 'reject']}
                icon={<Icon name="close" />}
                onSelect={() => {
                  close();
                  decisions.decline(a);
                }}
              />,
            ])}
          </PaletteGroup>
        )}
        <PaletteGroup label="Agents">
          {(nav?.agents ?? []).flatMap((a) => [
            <PaletteItem
              key={`open ${a.name}`}
              value={`open ${a.name}`}
              title={`Open ${a.name}`}
              hint={a.state}
              icon={<Icon name="bot" />}
              onSelect={() => {
                go(`/next/agents/${a.name}`);
              }}
            />,
            ...(a.mine
              ? [
                  <PaletteItem
                    key={`restart ${a.name}`}
                    value={`restart ${a.name}`}
                    title={`Restart ${a.name}`}
                    hint="Its chats pick up where they were"
                    icon={<Icon name="restart" />}
                    disabled={!agentContainer(overview?.stacks?.rows, a.name)}
                    onSelect={() => {
                      close();
                      setRestarting(a.name);
                    }}
                  />,
                ]
              : []),
          ])}
        </PaletteGroup>
        <PaletteGroup label="Companions">
          {(nav?.agents ?? []).flatMap((a) =>
            a.companions.map((c) => (
              <PaletteItem
                key={`companion ${c.name}`}
                value={`open ${c.display} ${c.name} companion`}
                title={`Open ${c.display}`}
                hint={c.waiting > 0 ? `${c.waiting} waiting` : `${a.name}'s companion`}
                icon={<Icon name="chat" />}
                onSelect={() => {
                  go(`/next/companions/${c.name}`);
                }}
              />
            )),
          )}
        </PaletteGroup>
        <PaletteGroup label="Make">
          <PaletteItem
            value="new issue"
            title={issueTitle ? `New issue “${issueTitle}”` : 'New issue'}
            keywords={['new', 'issue', 'create', 'docket', issueTitle]}
            icon={<Icon name="plus" />}
            onSelect={() => {
              close();
              onNewIssue(issueTitle);
            }}
          />
        </PaletteGroup>
        {found && found.length > 0 && (
          <PaletteGroup label="Found">
            {found.map((f) => (
              <PaletteItem
                key={`${f.kind} ${f.to}`}
                value={`found ${f.to}`}
                title={f.label}
                hint={`${f.kind} · ${f.hint}`}
                keywords={[words]}
                icon={<Icon name={f.kind === 'Person' ? 'person' : f.kind === 'Pull request' ? 'share' : 'chat'} />}
                onSelect={() => {
                  const here = nextPath(f.to);
                  if (here) go(here);
                  else location.assign(f.to);
                }}
              />
            ))}
          </PaletteGroup>
        )}
        <PaletteGroup label="Appearance">
          <PaletteItem
            value="theme"
            title={scheme === 'dark' ? 'Light appearance' : 'Dark appearance'}
            keywords={['theme', 'dark', 'light', 'appearance']}
            icon={<Icon name={scheme === 'dark' ? 'sun' : 'moon'} />}
            onSelect={() => {
              close();
              toggleScheme();
            }}
          />
          <PaletteItem
            value="classic"
            title="Back to the classic hub"
            keywords={['classic', 'old']}
            icon={<Icon name="back" />}
            onSelect={() => {
              chooseNext(false);
            }}
          />
        </PaletteGroup>
      </CommandPalette>
      <ConfirmDialog
        open={restarting !== ''}
        title={`Restart ${restarting}?`}
        text="It's away for about a minute. Its chats pick up where they were."
        confirmLabel="Restart"
        onAnswer={(yes) => {
          const name = restarting;
          setRestarting('');
          if (!yes) return;
          restart(agentContainer(overview?.stacks?.rows, name)).then(
            () => say(`Restarting ${name}`),
            (e: unknown) => sayError(e),
          );
        }}
      />
    </>
  );
}
