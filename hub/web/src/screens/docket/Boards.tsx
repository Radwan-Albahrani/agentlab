import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useDocketAct } from '../../api/docket';
import type { DocketBoard, DocketBoards, DocketCounts } from '../../api/types';
import { plural } from '../../lib/format';
import { colors, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { SectionTitle } from '../../ui/chrome';
import { Segments } from '../../ui/controls';
import { Dialog, DialogActions } from '../../ui/Dialog';
import { TextInput } from '../../ui/inputs';
import { EmptyCard, PageHead, Section } from '../../ui/page';
import { List, Row } from '../../ui/Row';
import { BOARD_KEY } from './SettingsSheet';

const styles = stylex.create({
  form: { display: 'grid', gap: space.lg },
  note: { margin: 0, fontSize: text.sm, color: colors.muted },
  bad: { margin: 0, fontSize: text.sm, color: colors.bad },
});

type Kind = 'team' | 'private';

// the import's sheet, over whatever page is open (Docket's screen shows it)
export const IMPORT_LINEAR = { search: '?import=linear' };

/** The page's title: the board's name, and the switch to the viewer's other boards (team ones, then private ones)
 * or to a new board. */
export function BoardTitle({
  all,
  current,
  onNew,
}: {
  all: DocketBoards;
  current: DocketBoard | null;
  onNew?: (kind: Kind) => void;
}) {
  const navigate = useNavigate();
  const ordered = [...all.boards].toSorted((a, b) => Number(a.kind === 'private') - Number(b.kind === 'private'));
  const name = current?.board.name ?? 'Docket';
  return (
    <SectionTitle
      title={name}
      sections={[
        ...ordered.map((b) => ({
          value: b.key,
          label: b.kind === 'private' ? `${b.name} (private)` : b.name,
          icon: b.kind === 'private' ? 'lock' : 'agents',
          count: b.counts.open,
        })),
        ...(onNew
          ? [
              { value: '+team', label: 'New team board…', icon: 'plus' },
              { value: '+private', label: 'New private board…', icon: 'plus' },
              { value: '+linear', label: 'Import from Linear…', icon: 'link' },
            ]
          : []),
      ]}
      value={current?.board.key ?? ''}
      onChange={(v) => {
        if (v === '+team' || v === '+private') onNew?.(v === '+team' ? 'team' : 'private');
        else if (v === '+linear') void navigate(IMPORT_LINEAR);
        else void navigate(`/docket/${v}`);
      }}
    />
  );
}

/** The key a name suggests: its words' first letters, else its first letters, in capitals. */
export function keyFor(name: string): string {
  const words = name
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, '')
    .split(/\s+/)
    .filter(Boolean);
  const key = words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] ?? '').slice(0, 3);
  return key.replace(/^[^A-Z]+/, '').slice(0, 10);
}

/** Makes a board: a team's, whose owner adds people, or a private one only its owner ever sees. */
export function NewBoard({ kind, onClose }: { kind: Kind | null; onClose: () => void }) {
  return kind ? <NewBoardForm key={kind} start={kind} onClose={onClose} /> : null;
}

function NewBoardForm({ start, onClose }: { start: Kind; onClose: () => void }) {
  const navigate = useNavigate();
  const act = useDocketAct('');
  const [kind, setKind] = useState<Kind>(start);
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [ownKey, setOwnKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const shownKey = ownKey ? key : keyFor(name);
  const problem = shownKey && !BOARD_KEY.test(shownKey) ? 'A key is a capital letter, then up to 9 capitals or digits.' : '';
  const create = async () => {
    if (!name.trim() || !shownKey || problem || busy) return;
    setBusy(true);
    const reply = await act('create-board', { key: shownKey, name: name.trim(), kind });
    setBusy(false);
    if (!reply) return;
    onClose();
    void navigate(`/docket/${shownKey}`);
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title="New board"
      text={
        kind === 'team'
          ? 'A team board: you own it and add people as owners, members or viewers.'
          : 'A private board: only you ever see it. Admins see how many issues it has, never what.'
      }
    >
      <div {...stylex.props(styles.form)}>
        <Segments
          label="Kind of board"
          value={kind}
          options={[
            { value: 'team', label: 'Team' },
            { value: 'private', label: 'Private' },
          ]}
          onChange={setKind}
        />
        <TextInput
          value={name}
          onChange={setName}
          label="Board name"
          placeholder={kind === 'team' ? 'Engineering' : 'My things'}
          onEnter={create}
        />
        <TextInput
          value={shownKey}
          onChange={(v) => {
            setOwnKey(true);
            setKey(v.toUpperCase().replace(/[^A-Z0-9]/g, ''));
          }}
          label="Key"
          placeholder="ENG"
          width="short"
          onEnter={create}
        />
        {problem ? (
          <output {...stylex.props(styles.bad)}>{problem}</output>
        ) : (
          <p {...stylex.props(styles.note)}>
            {shownKey ? `Its issues are ${shownKey}-1, ${shownKey}-2…` : 'Its issues are numbered by its key.'}
          </p>
        )}
        <div>
          <Button
            label="Import from Linear instead"
            icon="link"
            variant="quiet"
            small
            onClick={() => {
              onClose();
              void navigate(IMPORT_LINEAR);
            }}
          />
        </div>
        <DialogActions>
          <Button label="Cancel" variant="quiet" onClick={onClose} />
          <Button
            label="Create board"
            variant="primary"
            busy={busy}
            disabled={!name.trim() || !shownKey || !!problem}
            onClick={create}
          />
        </DialogActions>
      </div>
    </Dialog>
  );
}

const countsLine = (c: DocketCounts) =>
  [plural(c.open, 'open issue'), c.working ? `${c.working} in progress` : '', c.waiting ? `${c.waiting} waiting` : '']
    .filter(Boolean)
    .join(' · ');

/** For an admin: the cluster's boards they are not on, as counts only (a private board never shows its name). */
export function OtherBoards({ others }: { others: DocketBoards['others'] }) {
  return (
    <Section title="Other boards" icon="eye" sub="You are not on these: counts only.">
      <Card>
        <List>
          {others.map((b) => (
            <Row key={b.id} icon={b.kind === 'private' ? 'lock' : 'agents'} title={b.label} detail={countsLine(b.counts)} />
          ))}
        </List>
      </Card>
    </Section>
  );
}

/** No board yet: what a board is, and the ways to start one: a team's, a private one, or one from Linear. */
export function NoBoards({ all }: { all: DocketBoards }) {
  const navigate = useNavigate();
  const [making, setMaking] = useState<Kind | null>(null);
  return (
    <>
      <PageHead title="Docket" sub="Issues for you, your people and your agents, on boards." />
      <section aria-label="No boards yet">
        <EmptyCard
          icon="board"
          title="No boards yet"
          text="A team board is shared with the people you add; a private one is only yours. Agents work issues on either, and either can bring a team over from Linear."
          action={
            <>
              <Button
                label="New team board"
                icon="plus"
                variant="primary"
                small
                onClick={() => {
                  setMaking('team');
                }}
              />
              <Button
                label="New private board"
                icon="lock"
                small
                onClick={() => {
                  setMaking('private');
                }}
              />
              <Button
                label="Import from Linear"
                icon="link"
                small
                onClick={() => {
                  void navigate(IMPORT_LINEAR);
                }}
              />
            </>
          }
        />
      </section>
      {all.others.length > 0 && <OtherBoards others={all.others} />}
      <NewBoard
        kind={making}
        onClose={() => {
          setMaking(null);
        }}
      />
    </>
  );
}
