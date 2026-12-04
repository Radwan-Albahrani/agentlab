import * as stylex from '@stylexjs/stylex';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '../../api/client';
import { useDocketImport } from '../../api/docket';
import type { DocketBoardKind, DocketLinearTeam, JobView } from '../../api/types';
import { useFeedback } from '../../lib/feedback';
import { thousands } from '../../lib/format';
import { colors, space, text } from '../../theme/tokens.stylex';
import { Button, LinkButton } from '../../ui/Button';
import { Dock, FullSheet } from '../../ui/Composer';
import { RadioCards, Segments } from '../../ui/controls';
import { Brand } from '../../ui/Icon';
import { Field, TextInput } from '../../ui/inputs';
import { LiveLine } from '../../ui/motion';
import { Callout } from '../../ui/page';
import { Meter } from '../../ui/status';

const styles = stylex.create({
  body: { display: 'grid', gap: space.xl, paddingBlockEnd: space.xl, minWidth: 0 },
  lead: { display: 'flex', alignItems: 'center', gap: space.sm, margin: 0, fontSize: text.lg, fontWeight: 600 },
  note: { margin: 0, fontSize: text.sm, color: colors.muted },
  progress: { display: 'grid', gap: space.sm },
  count: { margin: 0, fontSize: text.lg, fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
  actions: { display: 'flex', alignItems: 'center', gap: space.sm, paddingBlockEnd: space.xs },
  grow: { flexGrow: 1 },
});

// where a person makes a personal API key in Linear
export const LINEAR_KEYS = 'https://linear.app/settings/account/security';

type Step = 'key' | 'team' | 'board' | 'import';

const issues = (n: number) => `${thousands(n)} ${n === 1 ? 'issue' : 'issues'}`;

// the job's { done, total }, once it knows the total
function progressOf(job: JobView | undefined): { done: number; total: number } | null {
  const p = job?.progress;
  if (typeof p !== 'object' || p === null || typeof p.total !== 'number') return null;
  return { done: typeof p.done === 'number' ? p.done : 0, total: p.total };
}

/** The import's job in words: how far it got. */
export function importLine(job: JobView | undefined): string {
  const p = progressOf(job);
  if (!job || job.state === 'waiting' || job.state === 'delayed') return 'Starting the import…';
  if (job.state === 'completed') return p ? `Imported ${issues(p.total)}.` : 'Imported.';
  if (!p?.total) return 'Fetching the team’s issues from Linear…';
  return `Importing ${thousands(p.done)} of ${issues(p.total)}`;
}

/** A board from a Linear team, in four steps: a personal API key (checked by Docket, kept for the board's sync and
 * never shown again), the team, the kind of board and its name, then the import's progress until the board opens.
 * The whole screen on a phone, a dialog on a desktop. */
export function ImportLinear({ onClose }: { onClose: (board?: string) => void }) {
  const [step, setStep] = useState<Step>('key');
  const [key, setKey] = useState('');
  const [teams, setTeams] = useState<DocketLinearTeam[]>([]);
  const [team, setTeam] = useState('');
  const [kind, setKind] = useState<DocketBoardKind>('team');
  const [name, setName] = useState('');
  const [ownName, setOwnName] = useState(false);
  const [made, setMade] = useState<{ board: string; job: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const picked = teams.find((t) => t.id === team);

  const check = async () => {
    if (!key.trim() || busy) return;
    setBusy(true);
    setProblem('');
    try {
      const { teams: seen } = await api.docketLinearTeams(key.trim());
      setTeams(seen);
      setTeam((t) => (seen.some((s) => s.id === t) ? t : (seen[0]?.id ?? '')));
      setStep('team');
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const create = async () => {
    if (!picked || !name.trim() || busy) return;
    setBusy(true);
    setProblem('');
    try {
      const out = await api.docketLinearImport({ key: key.trim(), team: picked.id, kind, name: name.trim() });
      setKey(''); // Docket keeps it now
      setMade({ board: out.board, job: out.job });
      setStep('import');
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const back = (to: Step) => () => {
    setProblem('');
    setStep(to);
  };

  return (
    <FullSheet
      open
      onClose={() => {
        onClose(made?.board);
      }}
      label="Import from Linear"
      initialFocus={step === 'key' ? 'input' : 'content'}
    >
      <div {...stylex.props(styles.body)}>
        {step === 'key' && (
          <>
            <p {...stylex.props(styles.lead)}>
              <Brand name="linear" />
              Bring a Linear team onto a board
            </p>
            <p {...stylex.props(styles.note)}>
              Paste a personal API key. Docket checks it, keeps it for this board’s sync and never shows it again; changes it
              makes in Linear show as you.
            </p>
            <Field label="Linear API key">
              <TextInput
                value={key}
                onChange={setKey}
                type="password"
                label="Linear API key"
                placeholder="lin_api_…"
                onEnter={check}
              />
            </Field>
            <div>
              <LinkButton to={LINEAR_KEYS} label="Make a key in Linear’s settings" icon="ext" variant="quiet" small />
            </div>
          </>
        )}
        {step === 'team' && (
          <>
            <p {...stylex.props(styles.note)}>
              {teams.length === 1 ? 'The key sees one team.' : `The key sees ${teams.length} teams.`} Its issues, workflow and
              comments come in; changes go both ways from then on.
            </p>
            <RadioCards
              label="Linear team"
              value={team}
              options={teams.map((t) => ({ value: t.id, title: t.name, help: `${t.key} · ${issues(t.issues)}` }))}
              onChange={setTeam}
            />
          </>
        )}
        {step === 'board' && picked && (
          <>
            <Segments
              label="Kind of board"
              value={kind}
              options={[
                { value: 'team', label: 'Team' },
                { value: 'private', label: 'Private' },
              ]}
              onChange={setKind}
            />
            <p {...stylex.props(styles.note)}>
              {kind === 'team'
                ? 'A team board: you own it and add people as owners, members or viewers.'
                : 'A private board: only you ever see it. Admins see how many issues it has, never what.'}
            </p>
            <Field label="Board name">
              <TextInput
                value={name}
                onChange={(v) => {
                  setName(v);
                  setOwnName(true);
                }}
                label="Board name"
                placeholder={picked.name}
                onEnter={create}
              />
            </Field>
            <p {...stylex.props(styles.note)}>
              Linear’s workflow becomes its statuses. Each issue links to its Linear one, and changes go both ways.
            </p>
          </>
        )}
        {step === 'import' && made && <Progress made={made} onClose={onClose} />}
        {problem && (
          <div role="alert">
            <Callout tone="bad" icon="alert">
              {problem}
            </Callout>
          </div>
        )}
      </div>
      {step !== 'import' && (
        <Dock label="Steps">
          <div {...stylex.props(styles.actions)}>
            {step !== 'key' && (
              <Button label="Back" icon="back" variant="quiet" onClick={back(step === 'board' ? 'team' : 'key')} />
            )}
            <span {...stylex.props(styles.grow)} />
            {step === 'key' && <Button label="Continue" variant="primary" busy={busy} disabled={!key.trim()} onClick={check} />}
            {step === 'team' && (
              <Button
                label="Continue"
                variant="primary"
                disabled={!picked}
                onClick={() => {
                  // the name follows the team until the person writes their own
                  if (picked && !ownName) setName(picked.name);
                  setStep('board');
                }}
              />
            )}
            {step === 'board' && picked && (
              <Button
                label={picked.issues ? `Import ${issues(picked.issues)}` : 'Create board'}
                variant="primary"
                busy={busy}
                disabled={!name.trim()}
                onClick={create}
              />
            )}
          </div>
        </Dock>
      )}
    </FullSheet>
  );
}

/** The import's job, followed until it ends: then the board opens, or what went wrong is said. */
function Progress({ made, onClose }: { made: { board: string; job: string }; onClose: (board?: string) => void }) {
  const navigate = useNavigate();
  const { toast } = useFeedback();
  const job = useDocketImport(made.job).data?.job;
  const p = progressOf(job);
  const ended = job?.state === 'failed' || job?.state === 'cancelled';
  useEffect(() => {
    if (job?.state !== 'completed') return;
    toast(importLine(job));
    void navigate(`/docket/${made.board}`);
  }, [job, toast, navigate, made.board]);
  return (
    <>
      <output {...stylex.props(styles.progress)}>
        <p {...stylex.props(styles.count)}>{ended ? 'The import stopped' : importLine(job)}</p>
        {!ended && <Meter pct={p?.total ? (100 * p.done) / p.total : 0} share label="Imported" />}
        {!ended && !p?.total && <LiveLine inline />}
      </output>
      {job?.state === 'retrying' && (
        <Callout tone="warn" icon="clock" title="Trying again shortly">
          {job.failedReason}
        </Callout>
      )}
      {ended ? (
        <Callout tone="bad" icon="alert" title={job.failedReason ?? 'Linear stopped answering.'}>
          {made.board} is made and syncs every 30 seconds from now on, so the rest comes in on its own.
        </Callout>
      ) : (
        <p {...stylex.props(styles.note)}>
          {made.board} is made. The import keeps going if you close this: issues show on the board as they come in.
        </p>
      )}
      <div>
        <Button
          label={`Open ${made.board}`}
          variant={ended ? 'primary' : 'default'}
          onClick={() => {
            onClose(made.board);
          }}
        />
      </div>
    </>
  );
}
