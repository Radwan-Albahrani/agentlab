import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useDocketAct } from '../../api/docket';
import type { DocketBoard, DocketBoards, DocketCounts } from '../../api/types';
import { plural } from '../../lib/format';
import { colors, font, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { SectionTitle } from '../../ui/chrome';
import { Segments } from '../../ui/controls';
import { Dialog, DialogActions } from '../../ui/Dialog';
import { Icon } from '../../ui/Icon';
import { TextInput } from '../../ui/inputs';
import { PageHead, Section } from '../../ui/page';
import { List, Row } from '../../ui/Row';
import { BOARD_KEY } from './SettingsSheet';

const styles = stylex.create({
  form: { display: 'grid', gap: space.lg },
  note: { margin: 0, fontSize: text.sm, color: colors.muted },
  bad: { margin: 0, fontSize: text.sm, color: colors.bad },
  // no board yet, calm as an empty board: a mark, one line, the two ways to start
  welcome: {
    display: 'grid',
    justifyItems: 'center',
    gap: space.lg,
    paddingBlock: 'min(14vh,96px)',
    paddingInline: space.xxl,
    textAlign: 'center',
  },
  welcomeIcon: {
    display: 'grid',
    placeItems: 'center',
    width: 56,
    height: 56,
    borderRadius: '50%',
    backgroundColor: colors.idleSoft,
    color: colors.muted,
  },
  welcomeTitle: { margin: 0, fontFamily: font.display, fontSize: text.lg, fontWeight: 600 },
  welcomeText: { margin: 0, maxWidth: 360, fontSize: text.sm, color: colors.muted },
  buttons: { display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: space.sm },
});

type Kind = 'team' | 'private';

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
  const ordered = [...all.boards].sort((a, b) => Number(a.kind === 'private') - Number(b.kind === 'private'));
  const name = current?.board.name ?? 'Docket';
  return (
    <SectionTitle
      title={name}
      sections={[
        ...ordered.map((b) => ({
          value: b.key,
          label: b.kind === 'private' ? `${b.name} (private)` : b.name,
          icon: b.kind === 'private' ? 'lock' : 'board',
          count: b.counts.open,
        })),
        ...(onNew
          ? [
              { value: '+team', label: 'New team board…', icon: 'plus' },
              { value: '+private', label: 'New private board…', icon: 'plus' },
            ]
          : []),
      ]}
      value={current?.board.key ?? ''}
      onChange={(v) => {
        if (v === '+team' || v === '+private') onNew?.(v === '+team' ? 'team' : 'private');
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
  [plural(c.open, 'open issue'), c.working ? `${c.working} working` : '', c.waiting ? `${c.waiting} waiting` : '']
    .filter(Boolean)
    .join(' · ');

/** For an admin: the cluster's boards they are not on, as counts only (a private board never shows its name). */
export function OtherBoards({ others }: { others: DocketBoards['others'] }) {
  return (
    <Section title="Other boards" icon="eye" sub="You are not on these: counts only.">
      <Card>
        <List>
          {others.map((b) => (
            <Row key={b.id} icon={b.kind === 'private' ? 'lock' : 'board'} title={b.label} detail={countsLine(b.counts)} flat />
          ))}
        </List>
      </Card>
    </Section>
  );
}

/** No board yet: what a board is, and the two ways to start one. */
export function NoBoards({ all }: { all: DocketBoards }) {
  const [making, setMaking] = useState<Kind | null>(null);
  return (
    <>
      <PageHead title="Docket" />
      <section {...stylex.props(styles.welcome)} aria-label="No boards yet">
        <span {...stylex.props(styles.welcomeIcon)}>
          <Icon name="board" size={26} />
        </span>
        <h2 {...stylex.props(styles.welcomeTitle)}>No boards yet</h2>
        <p {...stylex.props(styles.welcomeText)}>
          A team board is shared with the people you add; a private one is only yours. Agents work issues on either.
        </p>
        <div {...stylex.props(styles.buttons)}>
          <Button
            label="New team board"
            icon="plus"
            variant="primary"
            onClick={() => {
              setMaking('team');
            }}
          />
          <Button
            label="New private board"
            icon="lock"
            onClick={() => {
              setMaking('private');
            }}
          />
        </div>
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
