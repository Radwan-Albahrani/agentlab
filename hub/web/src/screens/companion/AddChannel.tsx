import { useState } from 'react';
import type { ChatAppId, Companion } from '../../api/types';
import { useAct } from '../../api/useAct';
import { CHAT_APPS, COMING_APP } from '../../lib/companion';
import { Button } from '../../ui/Button';
import { RadioCards } from '../../ui/controls';
import { Sheet } from '../../ui/Dialog';
import { Inline, Stack } from '../../ui/layout';
import { Text } from '../../ui/text';

/** The apps a companion isn't on yet, in the hub's order. */
export const appsToAdd = (d: Pick<Companion, 'apps'>) =>
  Object.values(CHAT_APPS).filter((app) => !d.apps.some((a) => a.id === app.id));

/** Add a channel: pick an app the companion isn't on, then Add restarts it with that app; its card then walks you
 * through the setup. */
export function AddChannel({
  d,
  open,
  onOpenChange,
  onAdded,
}: {
  d: Companion;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded: (app: ChatAppId) => void;
}) {
  const act = useAct();
  const left = appsToAdd(d);
  const [pick, setPick] = useState<ChatAppId | null>(left[0]?.id ?? null);
  const chosen = left.find((app) => app.id === pick) ?? left[0];
  return (
    <Sheet open={open} onOpenChange={onOpenChange} label="Add a channel">
      <Stack gap="lg">
        <Text weight="semibold">Add a channel to {d.display}</Text>
        {chosen && (
          <RadioCards
            label="App"
            value={chosen.id}
            options={left.map((app) => ({ value: app.id, title: app.name, help: app.about }))}
            onChange={setPick}
          />
        )}
        <Text tone="muted" size="md">
          {COMING_APP.name} is coming: {COMING_APP.about}
        </Text>
        <Text tone="muted" size="md">
          {d.display} restarts with the new app (about a minute), then its card here walks you through the setup. For a separate
          companion instead, type /companion in the agent&apos;s chat.
        </Text>
        <Inline end>
          <Button
            label="Cancel"
            variant="quiet"
            onClick={() => {
              onOpenChange(false);
            }}
          />
          {chosen && (
            <Button
              label={`Add ${chosen.name}`}
              icon="plus"
              variant="primary"
              onClick={() =>
                act(`/api/companions/${d.name}/connect`, { app: chosen.id }).then((ok) => {
                  if (!ok) return;
                  onAdded(chosen.id);
                  onOpenChange(false);
                })
              }
            />
          )}
        </Inline>
      </Stack>
    </Sheet>
  );
}
