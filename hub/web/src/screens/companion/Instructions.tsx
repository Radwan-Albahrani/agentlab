import { useState } from 'react';
import { useCompanionInstructions } from '../../api/queries';
import type { ChatAppId, Companion } from '../../api/types';
import { useAct } from '../../api/useAct';
import { CHAT_APPS, chatApp } from '../../lib/companion';
import { overlaps, without } from '../../lib/instructions';
import { Button } from '../../ui/Button';
import { Field, TextArea } from '../../ui/inputs';
import { Inline, Stack } from '../../ui/layout';
import { Callout, Loading, Section } from '../../ui/page';

/** The owner's standing instructions in two layers that never repeat each other: the companion's, for everywhere,
 * then each channel's, for its conversations only. The prompt shows both, labelled. */
export function Instructions({ d }: { d: Companion }) {
  const saved = useCompanionInstructions(d.name).data?.instructions;
  if (!saved) return <Loading />;
  return <Boxes d={d} saved={saved} />;
}

function Boxes({ d, saved }: { d: Companion; saved: Record<string, string> }) {
  const act = useAct();
  const [text, setText] = useState(saved);
  const save = (scope: string, value = text[scope] ?? '') => {
    setText((old) => ({ ...old, [scope]: value }));
    return act(`/api/companions/${d.name}/instructions`, { scope, text: value });
  };
  const apps = Object.keys(saved).filter((s): s is ChatAppId => s in CHAT_APPS);
  const everywhere = text.companion ?? '';
  return (
    <Section
      title="Instructions"
      icon="edit"
      named
      sub={`What ${d.display} keeps in mind in every new conversation. A channel's box adds to the companion's; it never needs to repeat it.`}
    >
      <Stack gap="lg">
        <Field label="Everywhere">
          <TextArea
            label="Everywhere"
            value={everywhere}
            onChange={(v) => {
              setText((old) => ({ ...old, companion: v }));
            }}
            placeholder="Answer briefly. Never promise a deadline."
          />
        </Field>
        <Inline end>
          <Button
            label="Save for everywhere"
            small
            disabled={everywhere === (saved.companion ?? '')}
            onClick={() => save('companion')}
          />
        </Inline>
        {apps.map((app) => {
          const here = text[app] ?? '';
          const both = overlaps(everywhere, here);
          return (
            <Stack key={app} gap="sm">
              <Field label={`On ${chatApp(app).name}`}>
                <TextArea
                  label={`On ${chatApp(app).name}`}
                  value={here}
                  onChange={(v) => {
                    setText((old) => ({ ...old, [app]: v }));
                  }}
                  placeholder={`Only for conversations on ${chatApp(app).name}`}
                />
              </Field>
              {both.length > 0 && (
                <Callout
                  tone="warn"
                  icon="alert"
                  action={
                    <Inline>
                      <Button label="Keep only there" small onClick={() => save(app, without(here, both))} />
                      <Button label="Keep only here" small onClick={() => save('companion', without(everywhere, both))} />
                    </Inline>
                  }
                >
                  Also in the companion&apos;s instructions: {both.map((l) => `"${l.trim()}"`).join(', ')}
                </Callout>
              )}
              <Inline end>
                <Button
                  label={`Save for ${chatApp(app).name}`}
                  small
                  disabled={here === (saved[app] ?? '')}
                  onClick={() => save(app)}
                />
              </Inline>
            </Stack>
          );
        })}
      </Stack>
    </Section>
  );
}
