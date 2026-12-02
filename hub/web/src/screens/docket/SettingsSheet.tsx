import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import type { Docket, DocketReply, DocketSettings } from '../../api/types';
import { ago } from '../../lib/format';
import { colors, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { Segments, Switch } from '../../ui/controls';
import { Sheet } from '../../ui/Dialog';
import { InlineForm, TextInput } from '../../ui/inputs';
import { PickMenu } from '../../ui/Menu';
import { Setting, Settings } from '../../ui/Settings';
import { Pill } from '../../ui/status';

const styles = stylex.create({
  group: { margin: 0, paddingBlockStart: space.lg, fontSize: text.sm, fontWeight: 600, color: colors.faint },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, minWidth: 0 },
  number: { minWidth: 28, textAlign: 'center', fontSize: text.lg, fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
  note: { margin: 0, fontSize: text.sm, color: colors.muted },
});

type Act = (body: Record<string, unknown>) => Promise<DocketReply | null>;

/** How the agent works the board, and the Linear sync: each change is saved as it is made. */
export function SettingsSheet({ d, open, onClose, act }: { d: Docket; open: boolean; onClose: () => void; act: Act }) {
  const s = d.settings;
  const set = (values: Partial<DocketSettings>) => act({ op: 'settings', values });
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      label="Docket settings"
    >
      <Settings>
        <Setting
          label="Pickup"
          help="Auto: it takes cards from Ready on its own. Ask: it asks you before each start. Off: only Start now."
        >
          <Segments
            label="Pickup"
            value={s.pickup}
            options={[
              { value: 'auto', label: 'Auto' },
              { value: 'ask', label: 'Ask' },
              { value: 'off', label: 'Off' },
            ]}
            onChange={(pickup) => set({ pickup })}
          />
        </Setting>
        <Setting label="Pick up everything" help="Off: it takes only cards assigned to it. On: any card in Ready.">
          <Switch on={s.pickup_all} label="Pick up everything" onToggle={() => set({ pickup_all: !s.pickup_all })} />
        </Setting>
        <Setting label="At once" help="How many cards it works on at the same time (the Working limit).">
          <Stepper label="Cards at once" value={s.wip} onChange={(wip) => set({ wip })} />
        </Setting>
        <Setting
          label="Your OK on plans"
          help="Risky: plans that touch auth, migrations, infra, secrets, dependencies or deploys."
        >
          <Segments
            label="Your OK on plans"
            value={s.plans}
            options={[
              { value: 'always', label: 'Always' },
              { value: 'risky', label: 'Risky' },
              { value: 'never', label: 'Never' },
            ]}
            onChange={(plans) => set({ plans })}
          />
        </Setting>
        <Setting
          label="Merging"
          help="Ask: every merge waits for your OK. Low risk: a clean, green, low-risk PR merges alone. Never: you merge."
        >
          <Segments
            label="Merging"
            value={s.merge}
            options={[
              { value: 'ask', label: 'Ask' },
              { value: 'low_risk', label: 'Low risk' },
              { value: 'never', label: 'Never' },
            ]}
            onChange={(merge) => set({ merge })}
          />
        </Setting>
        <Setting label="Fix rounds" help="Review rounds before it stops and asks you.">
          <Stepper label="Fix rounds" value={s.rounds} onChange={(rounds) => set({ rounds })} />
        </Setting>
      </Settings>
      <h3 {...stylex.props(styles.group)}>Linear (optional)</h3>
      <p {...stylex.props(styles.note)}>
        {d.linear.state === 'ok'
          ? `Synced with ${d.linear.team}${d.linear.at ? `, last ${ago(d.linear.at)}` : ''}. Issues in the team assigned to you show here; the label assigns them to the agent.`
          : d.linear.note || 'Without Linear the board works on its own.'}
      </p>
      <Settings>
        <Setting label="API key" help="Your personal key: changes show as you. It is kept in the agent and never shown again.">
          <LinearKey saved={d.linear.key} act={act} />
        </Setting>
        <Setting label="Team">
          {d.linear.teams.length > 0 ? (
            <PickMenu
              label={s.linear_team || 'Pick a team'}
              icon="agents"
              value={s.linear_team}
              options={d.linear.teams.map((t) => ({ value: t.key, label: `${t.name} (${t.key})` }))}
              onChange={(linear_team) => {
                void set({ linear_team });
              }}
            />
          ) : (
            <TextField value={s.linear_team} label="Team key" placeholder="ENG" onSave={(linear_team) => set({ linear_team })} />
          )}
        </Setting>
        <Setting label="Label" help="Issues with this label are assigned to the agent.">
          <TextField
            value={s.linear_label}
            label="Label"
            placeholder={d.agent}
            onSave={(linear_label) => set({ linear_label })}
          />
        </Setting>
        <Setting label="Status comments" help="Short comments on the issue when it starts, opens a PR and merges.">
          <Switch on={s.linear_comments} label="Status comments" onToggle={() => set({ linear_comments: !s.linear_comments })} />
        </Setting>
      </Settings>
    </Sheet>
  );
}

function Stepper({ label, value, onChange }: { label: string; value: number; onChange: (n: number) => unknown }) {
  return (
    <div {...stylex.props(styles.row)}>
      <Button
        label={`Fewer ${label.toLowerCase()}`}
        icon="minus"
        iconOnly
        small
        disabled={value <= 1}
        onClick={() => onChange(value - 1)}
      />
      <output {...stylex.props(styles.number)} aria-label={label}>
        {value}
      </output>
      <Button
        label={`More ${label.toLowerCase()}`}
        icon="plus"
        iconOnly
        small
        disabled={value >= 10}
        onClick={() => onChange(value + 1)}
      />
    </div>
  );
}

function TextField({
  value,
  label,
  placeholder,
  onSave,
}: {
  value: string;
  label: string;
  placeholder: string;
  onSave: (v: string) => unknown;
}) {
  const [v, setV] = useState(value);
  return (
    <InlineForm onSubmit={() => onSave(v.trim())}>
      <TextInput value={v} onChange={setV} label={label} placeholder={placeholder} width="short" />
      <Button type="submit" label="Save" small disabled={v.trim() === value} />
    </InlineForm>
  );
}

/** The key as a secret field: it says whether one is saved, never what it is. */
function LinearKey({ saved, act }: { saved: boolean; act: Act }) {
  const [replacing, setReplacing] = useState(false);
  const [key, setKey] = useState('');
  if (saved && !replacing)
    return (
      <div {...stylex.props(styles.row)}>
        <Pill tone="ok">Saved</Pill>
        <Button
          label="Replace"
          small
          onClick={() => {
            setReplacing(true);
          }}
        />
        <Button label="Remove" small variant="danger" onClick={() => act({ op: 'linear_key', key: '' })} />
      </div>
    );
  return (
    <InlineForm
      onSubmit={async () => {
        if (key.trim() && (await act({ op: 'linear_key', key: key.trim() }))) {
          setKey('');
          setReplacing(false);
        }
      }}
    >
      <TextInput value={key} onChange={setKey} type="password" label="Linear API key" placeholder="lin_api_…" width="short" />
      <Button type="submit" label="Save" small variant="primary" disabled={!key.trim()} />
    </InlineForm>
  );
}
