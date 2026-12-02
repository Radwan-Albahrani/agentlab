import type { ReactNode } from 'react';
import type { Companion } from '../../api/types';
import { useAct } from '../../api/useAct';
import { useRestart } from '../../lib/restarting';
import { Button } from '../../ui/Button';
import { Pill } from '../../ui/status';

/** A restart asked for here: Restarting… until a new heartbeat says it is live again; Still down after 90 s. */
const useCompanionRestart = (d: Companion) => useRestart(`companion:${d.name}`, d.state === 'live', d.since ?? 0);

/** Where a restart asked for here stands, in place of its state pill (`children`, shown while none runs). */
export function RestartPill({ d, children }: { d: Companion; children: ReactNode }) {
  const { state } = useCompanionRestart(d);
  if (!state) return children;
  return (
    <output>
      {state === 'restarting' ? (
        <Pill tone="info" dot>
          Restarting…
        </Pill>
      ) : (
        <Pill tone="bad" dot>
          Still down
        </Pill>
      )}
    </output>
  );
}

/** Restart (asks first); still down after it, `onLogs` comes first as the next step. */
export function RestartCompanion({ d, onLogs }: { d: Companion; onLogs?: () => void }) {
  const act = useAct();
  const { state, begin } = useCompanionRestart(d);
  return (
    <>
      {state === 'down' && onLogs && <Button label="Logs" icon="log" small variant="primary" onClick={onLogs} />}
      <Button
        label="Restart"
        icon="power"
        small
        busy={state === 'restarting'}
        onClick={async () => {
          const confirm = {
            text: `Restart ${d.display}? Running tasks continue in T3 and are picked up again.`,
            action: 'Restart',
          };
          if (await act(`/api/companions/${d.name}/restart`, {}, { confirm })) begin();
        }}
      />
    </>
  );
}
