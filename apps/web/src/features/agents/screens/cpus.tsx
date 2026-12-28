import { useState } from 'react';
import type { ManagedAgent } from '@agentlab/core/hub-system';
import { FormSheet, GlyphTile, Group, press, Row, SwitchRow, TextField, Wraps } from '@agentlab/ui';
import { useAct } from '@/shared/hooks/act';
import { plural } from '@/shared/utils/format';

export type Cpus = ManagedAgent['cpus'];

export const cpuWords = (cpus: Cpus): string => (cpus === 'auto' ? 'Shared CPUs' : plural(cpus, 'CPU'));

/** A CPU choice being made: share the machine, or a fixed number. An empty number is the default's. */
export function useCpus(now: Cpus | undefined, fallback: Cpus | undefined) {
  const [share, setShare] = useState((now ?? fallback) === 'auto');
  const [text, setText] = useState(typeof now === 'number' ? String(now) : '');
  const typed = text.trim();
  const picked: Cpus | undefined = share ? 'auto' : typed ? Number(typed) : fallback;
  const valid = share || (typed ? Number(typed) > 0 : typeof fallback === 'number');
  return { share, setShare, text, setText, picked, valid, fallback };
}

export function CpuRows({ cpus }: { cpus: ReturnType<typeof useCpus> }) {
  return (
    <>
      <SwitchRow title={<Wraps>Share the machine</Wraps>} checked={cpus.share} onCheckedChange={cpus.setShare} />
      {!cpus.share && (
        <Row
          title="CPUs"
          trailing={
            <TextField
              aria-label="CPUs"
              value={cpus.text}
              placeholder={typeof cpus.fallback === 'number' ? String(cpus.fallback) : '4'}
              inputMode="decimal"
              onChange={(e) => {
                cpus.setText(e.target.value);
              }}
            />
          }
        />
      )}
    </>
  );
}

/** What agents without a CPU setting of their own get. */
export function CpusForEveryone({ cpus, disabled }: { cpus: Cpus; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Group header="CPU" footer="Shared: an agent uses any idle CPU, and busy agents split it evenly.">
        <Row
          icon={<GlyphTile icon="bolt" />}
          title="CPUs for everyone"
          detail={cpus === 'auto' ? 'Share the machine' : `${cpuWords(cpus)} each`}
          chevron
          disabled={disabled}
          render={press(() => {
            setOpen(true);
          })}
        />
      </Group>
      {open && (
        <EveryoneSheet
          now={cpus}
          onClose={() => {
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

function EveryoneSheet({ now, onClose }: { now: Cpus; onClose: () => void }) {
  const act = useAct();
  const [busy, setBusy] = useState(false);
  const cpus = useCpus(now, now);
  return (
    <FormSheet
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="CPUs" // a longer one pushes Change off a narrow phone
      submit="Change"
      busy={busy}
      canSubmit={cpus.valid && cpus.picked !== now}
      onSubmit={() => {
        setBusy(true);
        void act('/api/manage/cpus', { cpus: String(cpus.picked) })
          .then((ok) => {
            if (ok) onClose();
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <Group footer="Agents with their own setting keep it. The others restart with the new limit; mid-task, the change waits for the task to end.">
        <CpuRows cpus={cpus} />
      </Group>
    </FormSheet>
  );
}
