import { Switch } from '../../ui/controls';
import { Setting, Settings } from '../../ui/Settings';
import { useAccountAct } from './useAccountAct';

/** The owner's opt-in to code mode: the agent's connectors also offered as functions it can script in a sandbox. */
export function CodeMode({ agent, on }: { agent: string; on: boolean }) {
  const act = useAccountAct(agent);
  return (
    <Settings>
      <Setting
        label="Code mode: let the agent run many tool calls as one script"
        help="Read-only, in a sandbox: for bulk reads across connectors; every change stays a direct tool call you see."
      >
        <Switch on={on} label="Code mode" onToggle={() => act({ action: 'code-mode', on: !on })} />
      </Setting>
    </Settings>
  );
}
