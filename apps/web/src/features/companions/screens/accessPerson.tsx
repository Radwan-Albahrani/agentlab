import { useState } from 'react';
import { useCompanionProjects } from '@/shared/api/queries';
import { useAct } from '@/shared/hooks/act';
import type { ProjectChoices } from '@agentlab/core/hub-companions';
import { GlyphTile, Group, PageSheet, PickerSheet, press, Row } from '@agentlab/ui';

/** What one person's requests open in: nothing to say (automatic), a project's title, or gone from T3. */
export function projectLine(choices: ProjectChoices | undefined, id: string): { title: string; gone: boolean } {
  const root = choices?.people[id];
  if (!root) return { title: '', gone: false };
  const title = choices.projects.find((p) => p.root === root)?.title;
  return title ? { title, gone: false } : { title: '', gone: true };
}

/** The line under a person in the list: where their requests open, when that was set. */
export function projectDetail(choices: ProjectChoices | undefined, id: string): string | undefined {
  const { title, gone } = projectLine(choices, id);
  if (gone) return 'Project gone: pick another';
  return title ? `Opens in ${title}` : undefined;
}

/** One person who may call the companion: the project their requests open in, and taking their access back. */
export function AccessPerson({
  companion,
  person,
  onClose,
  onRemove,
}: {
  companion: string;
  /** Null: the sheet is closed. */
  person: { id: string; name: string } | null;
  onClose: () => void;
  onRemove: (id: string) => void;
}) {
  return (
    <PageSheet
      open={!!person}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={person?.name ?? ''}
      snug
    >
      {person && (
        <>
          <Project companion={companion} person={person} />
          <Group>
            <Row
              title="Remove access"
              variant="destructive"
              render={press(() => {
                onRemove(person.id);
              })}
            />
          </Group>
        </>
      )}
    </PageSheet>
  );
}

function Project({ companion, person }: { companion: string; person: { id: string; name: string } }) {
  const act = useAct();
  const query = useCompanionProjects(companion);
  const [picking, setPicking] = useState(false);
  const choices = query.data;
  const { title, gone } = projectLine(choices, person.id);
  // why nothing can be picked, if so
  const stuck =
    choices?.problem ??
    (query.isError ? 'The hub did not answer.' : undefined) ??
    (choices && !choices.projects.length && !gone ? 'No work projects yet: add one in T3.' : undefined);
  const footer = gone
    ? 'Pick another: theirs is gone from T3, so new chats are placed automatically for now.'
    : title
      ? `New chats from ${person.name} open here.`
      : `The project is guessed from each of ${person.name}’s requests.`;
  return (
    <Group footer={stuck ?? footer}>
      <Row
        icon={<GlyphTile icon={gone ? 'alert' : 'branch'} tone={gone ? 'warn' : undefined} />}
        title="Project"
        value={stuck ? undefined : gone ? 'Gone' : choices ? title || 'Automatic' : '…'}
        chevron={!!choices && !stuck}
        render={
          choices && !stuck
            ? press(() => {
                setPicking(true);
              })
            : undefined
        }
      />
      <PickerSheet
        open={picking}
        onOpenChange={setPicking}
        title="Project"
        items={(choices?.projects ?? []).map((p) => ({ value: p.root, label: p.title }))}
        value={choices?.people[person.id] ?? ''}
        none="Automatic"
        onPick={(root) =>
          void act(`/api/companions/${companion}/project`, { person: person.id, project: root || 'auto' })
        }
        placeholder="Search projects"
      />
    </Group>
  );
}
