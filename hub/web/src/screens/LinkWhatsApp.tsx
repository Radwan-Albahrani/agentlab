import { useState } from 'react';
import { useWhatsappLink } from '../api/queries';
import type { Companion, CompanionApp, MyChannel, WhatsappLink } from '../api/types';
import { useNow } from '../lib/useNow';
import { FieldRow, GlyphTile, Group, Inline, press, Qr, Row, Text } from '../ds';
import { useAct } from './act';

const LINKED_DEVICES = 'WhatsApp → Settings → Linked devices → Link a device';

/** The QR code or the code WhatsApp gave, with where to use it; else what went wrong and the two ways to ask. */
function Linking({
  link,
  label,
  intro,
  refusedNote,
  ask,
}: {
  link: WhatsappLink | null;
  /** The QR code's name: "WhatsApp code to link Scout". */
  label: string;
  intro: string;
  /** Said under the ways to ask when the hub refused to show the code. */
  refusedNote?: string;
  ask: (body: Record<string, string>) => Promise<boolean>;
}) {
  const now = useNow(1000);
  const [byCode, setByCode] = useState(false);
  if (link?.state === 'qr' && link.qr)
    return (
      <>
        <Inline justify="center">
          <Qr image={link.qr} size={200} label={label} />
        </Inline>
        <Group footer="A new code takes its place every minute until your phone is linked. If WhatsApp asks for a passkey or your fingerprint, confirm it on the phone.">
          <Row
            icon={<GlyphTile icon="person" />}
            title="On your phone"
            detail={`${LINKED_DEVICES}, then point it at this code`}
            wrap
          />
        </Group>
      </>
    );
  if (link?.state === 'code' && link.code) {
    const left = link.expires ? link.expires - now : 0;
    return (
      <Group header="Type this code" footer="If WhatsApp asks for a passkey or your fingerprint, confirm it on the phone.">
        <Row title={<Text variant="title">{link.code}</Text>} />
        <Row
          icon={<GlyphTile icon="person" />}
          title="On this phone"
          detail={`${LINKED_DEVICES} → Link with phone number instead`}
          wrap
        />
        {link.expires ? (
          <Row
            icon={<GlyphTile icon="clock" tone={left > 0 ? 'warn' : 'bad'} />}
            title={left > 0 ? `Expires in ${left < 60 ? `${Math.ceil(left)} s` : `${Math.ceil(left / 60)} min`}` : 'Expired'}
          />
        ) : null}
      </Group>
    );
  }
  return (
    <>
      {link?.state === 'failed' && (
        <Group>
          <Row icon={<GlyphTile icon="alert" tone="bad" />} title="WhatsApp didn't give a code" detail={link.error} wrap />
        </Group>
      )}
      <Group
        header="Link your phone"
        footer={
          refusedNote ??
          (byCode
            ? 'On the phone you use WhatsApp on: you type the code WhatsApp gives in its Linked devices.'
            : 'The QR code is for scanning from another screen; on the phone itself, link with a code.')
        }
      >
        <Row icon={<GlyphTile icon="info" />} title={intro} wrap />
        {byCode ? (
          <FieldRow
            label="Your number, with its country code"
            placeholder="+49 170 1234567"
            button="Get a code"
            onSubmit={(phone) => ask({ phone })}
          />
        ) : (
          <>
            <Row icon={<GlyphTile icon="photo" />} title="Show a QR code" variant="action" render={press(() => void ask({}))} />
            <Row
              icon={<GlyphTile icon="key" />}
              title="Link with a code"
              variant="action"
              render={press(() => {
                setByCode(true);
              })}
            />
          </>
        )}
      </Group>
    </>
  );
}

/** Link your phone to a WhatsApp companion the way WhatsApp Web is linked: a QR code to scan from another screen, or
 * on the phone itself a code to type. The companion asks its bridge; the hub shows what came back, to you alone. */
export function LinkWhatsApp({ d, a }: { d: Companion; a: CompanionApp }) {
  const act = useAct();
  const [asked, setAsked] = useState(false);
  const query = useWhatsappLink(d.name, asked || a.detail === 'linking');
  const ask = (body: Record<string, string>) =>
    act(`/api/companions/${d.name}/whatsapp-link`, body).then((ok) => {
      if (ok) setAsked(true);
      return ok;
    });
  return (
    <Linking
      link={query.data?.link ?? null}
      label={`WhatsApp code to link ${d.display}`}
      intro={
        a.detail === 'logged out'
          ? `${d.display} was removed from your phone's Linked devices (or the phone was offline for 14 days). Link it again.`
          : `Link your own WhatsApp number to ${d.display}. It answers only you, in your "Message yourself" chat or where you start a message with its word, and never writes to anyone else.`
      }
      refusedNote={
        query.isError ? `Only the person ${d.display} works for links it: it acts as whoever links their phone.` : undefined
      }
      ask={ask}
    />
  );
}

/** Link your phone to a WhatsApp channel of yours: the channels service asks its bridge, and the code comes back
 * with the channel (`c.link`) while the page asks every couple of seconds (`onAsked`). */
export function LinkChannel({ c, onAsked }: { c: MyChannel; onAsked: () => void }) {
  const act = useAct();
  const ask = (body: Record<string, string>) =>
    act(`/api/channels/${c.id}/whatsapp-link`, body).then((ok) => {
      if (ok) onAsked();
      return ok;
    });
  return (
    <Linking
      link={c.link}
      label={`WhatsApp code to link ${c.label}`}
      intro={`Link your own WhatsApp number to ${c.label}, so the companions on it answer where they are called by their words.`}
      ask={ask}
    />
  );
}
