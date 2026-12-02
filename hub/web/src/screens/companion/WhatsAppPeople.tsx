import { useState } from 'react';
import type { SettingField } from '../../api/types';
import { useAct } from '../../api/useAct';
import { Button } from '../../ui/Button';
import { TextInput } from '../../ui/inputs';
import { Inline, Stack } from '../../ui/layout';
import { List, Row } from '../../ui/Row';
import { Avatar } from '../../ui/status';
import { Kbd, Note } from '../../ui/text';

/** The people who may call it in their WhatsApp chat with you: each with Remove, and Add by number. Changes go one
 * person at a time, so nobody you took off on your phone comes back from a page shown before. */
export function WhatsAppPeople({ name, field: f }: { name: string; field: SettingField }) {
  const act = useAct();
  const [phone, setPhone] = useState('');
  const people = Array.isArray(f.value) ? (f.value as string[]) : [];
  const label = (id: string) => f.options?.find((o) => o.value === id)?.label ?? `+${id.split('@')[0]}`;
  const add = async () => {
    if (phone.trim() && (await act(`/api/companions/${name}/whatsapp-allow`, { phone }))) setPhone('');
  };
  return (
    <Stack gap="md">
      <Note>
        In your chat with them (never a group), their messages that start with its word call it; anything sensitive waits for your
        OK. While it works they see 👀 and one status line (&quot;Working on it…&quot;) that turns into &quot;Done.&quot;. In
        their chat you can also send <Kbd>/{name} /allow</Kbd> or <Kbd>/{name} /deny</Kbd> (with your own word if you set one): it
        confirms right there, with a ✅ and a short line.
      </Note>
      {people.length ? (
        <List>
          {people.map((id) => (
            <Row
              key={id}
              flat
              lead={<Avatar name={label(id)} size={24} />}
              title={label(id)}
              actions={
                <Button
                  label="Remove"
                  icon="x"
                  small
                  variant="quiet"
                  onClick={() =>
                    act(
                      `/api/companions/${name}/whatsapp-deny`,
                      { person: id },
                      {
                        confirm: {
                          text: `Remove ${label(id)}? They can't call it any more until you add them again.`,
                          action: 'Remove',
                          danger: true,
                        },
                      },
                    )
                  }
                />
              }
            />
          ))}
        </List>
      ) : (
        <Note>Only you can call it on WhatsApp right now.</Note>
      )}
      <Inline>
        <TextInput
          value={phone}
          onChange={setPhone}
          type="tel"
          label="Their number"
          placeholder="Their number, e.g. +49 170 1234567"
          onEnter={add}
        />
        <Button label="Add" icon="plus" small onClick={add} disabled={!phone.trim()} />
      </Inline>
    </Stack>
  );
}
