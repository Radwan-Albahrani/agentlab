import { useState } from 'react';
import { useWhatsappLink } from '../../api/queries';
import type { Companion, CompanionApp, MyChannel, WhatsappLink } from '../../api/types';
import { useAct } from '../../api/useAct';
import { Button } from '../../ui/Button';
import { Countdown } from '../../ui/Countdown';
import { Field, InlineForm, TextInput } from '../../ui/inputs';
import { Inline, Stack } from '../../ui/layout';
import { Callout } from '../../ui/page';
import { Qr } from '../../ui/Qr';
import { Text } from '../../ui/text';

const LINKED_DEVICES = 'WhatsApp → Settings → Linked devices → Link a device';

/** The QR code or the code WhatsApp gave, with where to use it; null while there is neither. */
function shownLink(link: WhatsappLink | null, label: string) {
  const until = link?.expires ? new Date(link.expires * 1000).toISOString() : '';
  if (link?.state === 'qr' && link.qr)
    return (
      <Stack>
        <Inline gap="lg" top>
          <Qr image={link.qr} size={200} label={label} />
          <Stack gap="sm">
            <Text>
              On your phone: <b>{LINKED_DEVICES}</b>, then point it at this code.
            </Text>
            <Text tone="muted" size="md">
              A new code takes its place every minute until your phone is linked. If WhatsApp asks for a passkey or your
              fingerprint, confirm it on the phone.
            </Text>
          </Stack>
        </Inline>
      </Stack>
    );
  if (link?.state === 'code' && link.code)
    return (
      <Stack gap="sm">
        <Text>
          On this phone: <b>{LINKED_DEVICES} → Link with phone number instead</b>, then type
        </Text>
        <Text mono size="lg" weight="semibold">
          {link.code}
        </Text>
        {until && <Countdown until={until} />}
        <Text tone="muted" size="md">
          If WhatsApp asks for a passkey or your fingerprint, confirm it on the phone.
        </Text>
      </Stack>
    );
  return null;
}

/** Asks for a QR code, or a code for a number typed here. */
function Ask({
  ask,
  byCode,
  setByCode,
}: {
  ask: (body: Record<string, string>) => unknown;
  byCode: boolean;
  setByCode: (on: boolean) => void;
}) {
  const [phone, setPhone] = useState('');
  return byCode ? (
    <InlineForm onSubmit={() => ask({ phone })}>
      <Field label="Your number, with its country code">
        <TextInput value={phone} onChange={setPhone} type="tel" placeholder="+49 170 1234567" />
      </Field>
      <Button type="submit" label="Get a code" variant="primary" disabled={!phone.trim()} />
    </InlineForm>
  ) : (
    <Inline>
      <Button label="Show a QR code" icon="phone" variant="primary" onClick={() => ask({})} />
      <Button
        label="Link with a code"
        onClick={() => {
          setByCode(true);
        }}
      />
    </Inline>
  );
}

/** Link your phone to a WhatsApp companion, the way WhatsApp Web is linked: a QR code to scan from another screen, or
 * on the phone itself a code to type. The companion asks its bridge; the hub shows what came back, to you alone. */
export function LinkWhatsApp({ d, a }: { d: Companion; a: CompanionApp }) {
  const act = useAct();
  const [asked, setAsked] = useState(false);
  const [byCode, setByCode] = useState(false);
  const query = useWhatsappLink(d.name, asked || a.detail === 'linking');
  const link = query.data?.link ?? null;
  const ask = (body: Record<string, string>) =>
    act(`/api/companions/${d.name}/whatsapp-link`, body).then((ok) => {
      if (ok) setAsked(true);
    });
  const shown = shownLink(link, `WhatsApp code to link ${d.display}`);
  if (shown) return shown;
  return (
    <Stack>
      {link?.state === 'failed' && (
        <Callout tone="bad" icon="alert" title="WhatsApp didn't give a code">
          {link.error}
        </Callout>
      )}
      {query.isError && (
        <Text tone="muted" size="md">
          Only the person {d.display} works for links it: it acts as whoever links their phone.
        </Text>
      )}
      <Text>
        {a.detail === 'logged out'
          ? `${d.display} was removed from your phone's Linked devices (or the phone was offline for 14 days). Link it again:`
          : `Link your own WhatsApp number to ${d.display}. It answers only you, in your "Message yourself" chat or where you start a message with its word, and never writes to anyone else.`}
      </Text>
      <Ask ask={ask} byCode={byCode} setByCode={setByCode} />
      <Text tone="muted" size="md">
        {byCode
          ? 'On the phone you use WhatsApp on: you type the code WhatsApp gives in its Linked devices.'
          : 'The QR code is for scanning from another screen; on the phone itself, link with a code.'}
      </Text>
    </Stack>
  );
}

/** Link your phone to a WhatsApp channel of yours: the channels service asks its bridge, and the code it gets back
 * comes with the channel (`c.link`) while the page asks every couple of seconds (`onAsked`). */
export function LinkChannel({ c, onAsked }: { c: MyChannel; onAsked: () => void }) {
  const act = useAct();
  const [byCode, setByCode] = useState(false);
  const ask = (body: Record<string, string>) =>
    act(`/api/channels/${c.id}/whatsapp-link`, body).then((ok) => {
      if (ok) onAsked();
    });
  const shown = shownLink(c.link, `WhatsApp code to link ${c.label}`);
  if (shown) return shown;
  return (
    <Stack>
      {c.link?.state === 'failed' && (
        <Callout tone="bad" icon="alert" title="WhatsApp didn't give a code">
          {c.link.error}
        </Callout>
      )}
      <Ask ask={ask} byCode={byCode} setByCode={setByCode} />
      <Text tone="muted" size="md">
        {byCode
          ? 'Type the code WhatsApp gives in its Linked devices.'
          : 'Scan from another screen, or link with a code on this phone.'}
      </Text>
    </Stack>
  );
}
