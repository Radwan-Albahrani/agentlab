import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import type { DiskImage } from '../api/types';
import { useAct } from '../api/useAct';
import { dateLabel, gb } from '../lib/format';
import { colors, font, space, text } from '../theme/tokens.stylex';
import { ActButton } from '../ui/actions';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Dialog, DialogActions } from '../ui/Dialog';
import { Field, TextInput } from '../ui/inputs';
import { Section } from '../ui/page';

const styles = stylex.create({
  row: {
    display: 'grid',
    gap: space.sm,
    paddingBlock: space.lg,
    paddingInline: space.xxl,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
    marginBlockStart: -1,
  },
  name: { fontFamily: font.mono, fontSize: text.sm, fontWeight: 500, overflowWrap: 'anywhere' },
  facts: { fontSize: text.xs, color: colors.muted },
  actions: { display: 'flex', flexWrap: 'wrap', gap: space.sm },
  folders: {
    display: 'grid',
    gap: space.xxs,
    margin: 0,
    padding: 0,
    listStyle: 'none',
    fontFamily: font.mono,
    fontSize: text.xs,
  },
  folder: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', columnGap: space.lg },
  path: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  size: { color: colors.muted, fontVariantNumeric: 'tabular-nums' },
  command: { fontFamily: font.mono, fontSize: text.xxs, color: colors.faint, overflowWrap: 'anywhere' },
});

/** Disk images no agent uses (a person's last agent was removed; the disk stays until someone acts): what each
 * holds and takes, a read-only look inside, and Delete or Archive behind a typed confirmation. */
export function UnusedDisks({ images }: { images: DiskImage[] }) {
  const unused = images.filter((i) => !i.used);
  if (!unused.length) return null;
  return (
    <Section
      title="Images not used by any agent"
      icon="disk"
      sub="Left by a removed agent. agentlab never deletes a disk by itself."
    >
      <Card>
        {unused.map((i) => (
          <Unused key={i.person} i={i} />
        ))}
      </Card>
    </Section>
  );
}

function Unused({ i }: { i: DiskImage }) {
  const [asking, setAsking] = useState<'delete' | 'archive' | null>(null);
  const url = `/api/storage/disk/${i.person}`;
  return (
    <div {...stylex.props(styles.row)}>
      <span {...stylex.props(styles.name)}>{i.person}</span>
      <span {...stylex.props(styles.facts)}>
        {gb(i.real)} on the server's disk (holds up to {gb(i.size, 0)}) · last changed {dateLabel(i.changed)}
      </span>
      {i.peek && (
        <ul {...stylex.props(styles.folders)} aria-label={`Inside ${i.person}`}>
          {i.peek.folders.slice(0, 8).map((f) => (
            <li key={f.path} {...stylex.props(styles.folder)}>
              <span {...stylex.props(styles.path)}>{f.path}</span>
              <span {...stylex.props(styles.size)}>{gb(f.bytes)}</span>
            </li>
          ))}
        </ul>
      )}
      <div {...stylex.props(styles.actions)}>
        <ActButton label="Look inside" icon="eye" small url={`${url}/peek`} />
        <Button
          label="Archive"
          icon="files"
          small
          onClick={() => {
            setAsking('archive');
          }}
        />
        <Button
          label="Delete"
          icon="trash"
          variant="danger"
          small
          onClick={() => {
            setAsking('delete');
          }}
        />
      </div>
      <span {...stylex.props(styles.command)}>sudo agentctl disk remove {i.person}</span>
      <Confirm
        i={i}
        what={asking}
        onClose={() => {
          setAsking(null);
        }}
      />
    </div>
  );
}

/** Delete (or archive) only once the disk's name is typed: it can't be undone. */
function Confirm({ i, what, onClose }: { i: DiskImage; what: 'delete' | 'archive' | null; onClose: () => void }) {
  const [typed, setTyped] = useState('');
  const act = useAct();
  const verb = what === 'archive' ? 'Archive' : 'Delete';
  return (
    <Dialog
      open={!!what}
      onClose={() => {
        setTyped('');
        onClose();
      }}
      title={`${verb} the ${i.person} disk · ${gb(i.real)}`}
      text={
        what === 'archive'
          ? 'It moves into the archive folder on the server, out of the way. Type its name to go on.'
          : "This can't be undone: every file on it goes. Type its name to go on."
      }
    >
      <Field label="Disk name">
        <TextInput value={typed} onChange={setTyped} mono label="Disk name" placeholder={i.person} />
      </Field>
      <DialogActions>
        <Button label="Cancel" onClick={onClose} />
        <Button
          label={verb}
          variant={what === 'archive' ? 'primary' : 'danger'}
          disabled={typed.trim() !== i.person}
          onClick={async () => {
            if (await act(`/api/storage/disk/${i.person}/${what}`)) onClose();
          }}
        />
      </DialogActions>
    </Dialog>
  );
}
